import assert from "node:assert/strict";
import test from "node:test";
import { TaskHostError } from "../../src/node/tasks/errors";
import { TaskSupervisor } from "../../src/node/tasks/task-supervisor";
import { createGitFixture } from "./support/git-fixture";
import { FakeHostRegistry } from "./support/fake-host";

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function createSupervisor(
  fixture: ReturnType<typeof createGitFixture>,
  registry: FakeHostRegistry,
  overrides: Partial<Parameters<typeof TaskSupervisor.create>[0]> = {},
): Promise<TaskSupervisor> {
  return TaskSupervisor.create({
    stateDir: fixture.stateDir,
    projectId: fixture.projectId,
    projectRoot: fixture.root,
    hostFactory: input => registry.create(input),
    ...overrides,
  });
}

test("pauseTask pauses only idle tasks and refuses running, awaiting and unresolved", async () => {
  const fixture = createGitFixture("pause-task");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry, { maxLiveSidecars: 3 });

    // Idle live task: pause is allowed, releases the slot and keeps task/files.
    const idle = await sup.createTask({ title: "Idle" });
    assert.equal((await sup.activate(idle.record.taskId, "focus")).state, "live");
    const idleHost = registry.current(idle.record.taskId);
    assert.ok(idleHost !== undefined);
    const paused = await sup.pauseTask(idle.record.taskId);
    assert.equal(paused.record.state, "active");
    assert.equal(paused.runtime.slot, "cold");
    assert.equal(paused.runtime.sidecarPid, null);
    assert.equal(paused.effectiveState, "paused");
    assert.equal(paused.lastError, null);
    assert.equal(idleHost.started, false);
    assert.equal(idleHost.stopCount, 1);
    assert.equal((await sup.getTask(idle.record.taskId))?.runtime.slot, "cold");
    await assert.rejects(
      sup.pauseTask(idle.record.taskId),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );

    // Running task: pause is refused and the sidecar stays live.
    const running = await sup.createTask({ title: "Running" });
    assert.equal((await sup.startRun(running.record.taskId, "objective", "message")).ok, true);
    const runningHost = registry.current(running.record.taskId);
    assert.ok(runningHost !== undefined);
    await assert.rejects(
      sup.pauseTask(running.record.taskId),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );
    assert.equal(runningHost.started, true);
    assert.equal(runningHost.stopCount, 0);
    assert.equal(runningHost.snapshot().currentRun?.phase, "running");

    // Awaiting-approval task: pause is refused.
    const awaiting = await sup.createTask({ title: "Awaiting" });
    assert.equal((await sup.startRun(awaiting.record.taskId, "objective", "message")).ok, true);
    const awaitingHost = registry.current(awaiting.record.taskId);
    assert.ok(awaitingHost !== undefined);
    awaitingHost.injectApproval("tool-pause-1");
    await sleep(5);
    assert.equal((await sup.getTask(awaiting.record.taskId))?.counts.pendingApprovalCount, 1);
    await assert.rejects(
      sup.pauseTask(awaiting.record.taskId),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );
    assert.equal(awaitingHost.started, true);
    assert.equal(awaitingHost.stopCount, 0);

    // Task with an unresolved mutation (no active run): pause is refused.
    const unresolved = await sup.createTask({ title: "Unresolved" });
    const unresolvedStart = await sup.startRun(unresolved.record.taskId, "objective", "message");
    assert.equal(unresolvedStart.ok, true);
    const unresolvedHost = registry.current(unresolved.record.taskId);
    assert.ok(unresolvedHost !== undefined);
    assert.equal((await sup.cancelRun(unresolved.record.taskId, "stop")).ok, true);
    unresolvedHost.syntheticUnresolved = [
      {
        toolCallId: "tool-unknown",
        runId: "run-1",
        proposalHash: "b".repeat(64),
        reason: "crash",
        evidence: {
          targetPath: "file.txt",
          baseContentHash: "a".repeat(64),
          plannedPostContentHash: null,
          observedContentHash: null,
          tempPresent: false,
          preImageRef: null,
        },
        unknownSeq: 2,
      },
    ];
    await assert.rejects(
      sup.pauseTask(unresolved.record.taskId),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );
    assert.equal(unresolvedHost.started, true);
    assert.equal(unresolvedHost.stopCount, 0);

    await sup.stopAll();
  } finally {
    fixture.cleanup();
  }
});

test("LRU eviction uses the same idle predicate and never evicts a task with an unresolved mutation", async () => {
  const fixture = createGitFixture("pause-lru-unresolved");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry, { maxLiveSidecars: 2 });
    const a = await sup.createTask({ title: "Unresolved A" });
    const b = await sup.createTask({ title: "Idle B" });
    const c = await sup.createTask({ title: "Target C" });
    assert.equal((await sup.startRun(a.record.taskId, "a", "run a")).ok, true);
    const hostA = registry.current(a.record.taskId);
    assert.ok(hostA !== undefined);
    assert.equal((await sup.cancelRun(a.record.taskId, "stop")).ok, true);
    hostA.syntheticUnresolved = [
      {
        toolCallId: "tool-unknown",
        runId: "run-1",
        proposalHash: "b".repeat(64),
        reason: "crash",
        evidence: {
          targetPath: "file.txt",
          baseContentHash: "a".repeat(64),
          plannedPostContentHash: null,
          observedContentHash: null,
          tempPresent: false,
          preImageRef: null,
        },
        unknownSeq: 1,
      },
    ];
    assert.equal((await sup.activate(b.record.taskId, "focus")).state, "live");
    assert.equal(registry.liveCount, 2);
    assert.equal((await sup.activate(c.record.taskId, "focus")).state, "live");
    assert.equal(hostA.started, true, "unresolved task is not evicted");
    assert.equal(hostA.stopCount, 0);
    assert.equal(registry.current(b.record.taskId)?.started, false, "idle B is evicted");
    assert.equal(registry.current(b.record.taskId)?.stopCount, 1);
    assert.equal(registry.maxLive <= 2, true);
    await sup.stopAll();
  } finally {
    fixture.cleanup();
  }
});
