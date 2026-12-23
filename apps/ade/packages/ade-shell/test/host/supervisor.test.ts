import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { TaskHostError } from "../../src/node/tasks/errors";
import { TaskSupervisor } from "../../src/node/tasks/task-supervisor";
import type {
  TaskJournalEntry,
  TaskNotification,
  TaskRecord,
  TaskSummaryView,
} from "../../src/node/tasks/types";
import type { EventEnvelope } from "../../src/common/contracts";
import { CONTRACT_VERSION } from "../../src/common/contracts";
import { commitFile, createGitFixture, git, waitFor } from "./support/git-fixture";
import { FakeHostRegistry, eventFor } from "./support/fake-host";

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeEvent(
  projectId: string,
  taskId: string,
  branchId: string,
  seq: number,
  type: string,
  payload: Record<string, unknown>,
  runId: string | null,
): EventEnvelope {
  return {
    schemaVersion: CONTRACT_VERSION,
    eventId: `evt-${taskId}-${seq}`,
    commandId: null,
    seq,
    projectId,
    taskId,
    runId,
    causationId: null,
    correlationId: null,
    timestamp: "2026-12-18T00:00:00.000Z",
    canonRef: { branchId, rowIndex: seq },
    type,
    payload,
  } as unknown as EventEnvelope;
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

test("createTask allocates isolated per-task storage and enforces limits before Git mutation", async () => {
  const fixture = createGitFixture("sup-create");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry);
    const a = await sup.createTask({ title: "Alpha" });
    const b = await sup.createTask({ title: "Beta" });
    assert.match(a.record.taskId, /^task-[0-9a-f]{16}$/);
    assert.notEqual(a.record.taskId, b.record.taskId);
    assert.equal(a.record.baseCommit, fixture.baseCommit);
    assert.equal(a.record.canonBranchId, a.record.taskId);
    assert.equal(a.record.branchName, `violette/${a.record.taskId}`);
    assert.notEqual(a.record.storageDir, b.record.storageDir);
    assert.notEqual(a.record.worktreePath, b.record.worktreePath);
    assert.equal(a.record.worktreePath.startsWith(fixture.root), false);
    assert.equal(fs.statSync(a.record.worktreePath).isDirectory(), true);
    assert.equal(fs.statSync(path.join(a.record.storageDir, "canon")).isDirectory(), true);
    assert.equal(fs.statSync(path.join(a.record.storageDir, "blobs")).isDirectory(), true);
    assert.notEqual(
      path.join(a.record.storageDir, "canon"),
      path.join(b.record.storageDir, "canon"),
    );
    assert.equal(
      git(fixture.root, ["rev-parse", `refs/heads/${a.record.branchName}`]),
      fixture.baseCommit,
    );
    assert.equal((await sup.listTasks()).length, 2);
    await sup.stopAll();
  } finally {
    fixture.cleanup();
  }

  const limitsFixture = createGitFixture("sup-limits");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(limitsFixture, registry, { maxActiveTasks: 1 });
    await sup.createTask({ title: "One" });
    await assert.rejects(
      sup.createTask({ title: "Two" }),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_LIMIT_REACHED",
    );
    const branches = git(limitsFixture.root, ["branch", "--list"]);
    assert.equal(
      branches.split(/\r?\n/).filter(line => line.includes("violette/task-")).length,
      1,
      "limit enforced before Git branch/worktree creation",
    );
    const taskDirs = fs.readdirSync(path.join(sup.layout.projectStorageRoot, "tasks"));
    assert.equal(taskDirs.length, 1);
    await sup.stopAll();
  } finally {
    limitsFixture.cleanup();
  }
});

test("LRU evicts only idle tasks, pauses/resumes preserving state, and switching does not stop a run", async () => {
  const fixture = createGitFixture("sup-lru");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry, { maxLiveSidecars: 2 });
    const a = await sup.createTask({ title: "A" });
    const b = await sup.createTask({ title: "B" });
    const c = await sup.createTask({ title: "C" });
    assert.equal((await sup.activate(a.record.taskId, "focus")).state, "live");
    await sleep(25);
    assert.equal((await sup.activate(b.record.taskId, "focus")).state, "live");
    assert.equal(registry.liveCount, 2);
    await sleep(25);
    const activatedC = await sup.activate(c.record.taskId, "focus");
    assert.equal(activatedC.state, "live");
    assert.ok(registry.maxLive <= 2, `live sidecars never exceed bound (max ${registry.maxLive})`);
    assert.equal(registry.current(a.record.taskId)?.stopCount, 1, "LRU idle task A evicted");
    assert.equal(registry.current(a.record.taskId)?.started, false);
    assert.equal(registry.current(b.record.taskId)?.started, true);
    assert.equal(registry.current(c.record.taskId)?.started, true);
    assert.equal((await sup.getTask(a.record.taskId))?.record.state, "active");
    assert.equal(fs.statSync(a.record.worktreePath).isDirectory(), true, "eviction keeps files");

    // Resume A; B is now the least-recently-active idle task and is evicted.
    await sleep(25);
    assert.equal((await sup.activate(a.record.taskId, "focus")).state, "live");
    assert.equal(registry.current(b.record.taskId)?.stopCount, 1);
    assert.equal(registry.current(c.record.taskId)?.started, true);
    assert.equal(registry.current(a.record.taskId)?.started, true);

    // Switching tasks while A has a running run keeps A live and running.
    const outcome = await sup.startRun(a.record.taskId, "objective", "hello");
    assert.equal(outcome.ok, true);
    await sleep(10);
    const hostA = registry.current(a.record.taskId);
    assert.equal(hostA?.started, true);
    assert.equal(hostA?.snapshot().currentRun?.phase, "running");
    const stopsBefore = hostA?.stopCount ?? 0;
    await sleep(25);
    // C is idle; activating B evicts C, never A (non-idle).
    assert.equal((await sup.activate(b.record.taskId, "focus")).state, "live");
    assert.equal(registry.current(c.record.taskId)?.stopCount, 1);
    assert.equal(hostA?.started, true);
    assert.equal(hostA?.stopCount, stopsBefore, "running task never preempted");
    assert.equal((await sup.getTask(a.record.taskId))?.counts.activeRunId !== null, true);
    await sup.stopAll();
  } finally {
    fixture.cleanup();
  }
});

test("bound-full rejects command.task.start before sending, focus waits, and queue drains after idle", async () => {
  const fixture = createGitFixture("sup-bound");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry, { maxLiveSidecars: 2 });
    const a = await sup.createTask({ title: "A" });
    const b = await sup.createTask({ title: "B" });
    const c = await sup.createTask({ title: "C" });
    assert.equal((await sup.startRun(a.record.taskId, "a", "run a")).ok, true);
    assert.equal((await sup.startRun(b.record.taskId, "b", "run b")).ok, true);
    assert.equal(registry.liveCount, 2);

    const commandsBefore = registry.commandsFor(c.record.taskId).length;
    await assert.rejects(
      sup.startRun(c.record.taskId, "c", "run c"),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_CONCURRENCY_LIMIT",
    );
    assert.equal(
      registry.commandsFor(c.record.taskId).length,
      commandsBefore,
      "rejected before building/sending command.task.start",
    );
    const viewC = await sup.getTask(c.record.taskId);
    assert.equal(viewC?.counts.lastSeq, -1, "no Canon write for rejected task start");
    assert.equal(registry.current(a.record.taskId)?.started, true);
    assert.equal(registry.current(b.record.taskId)?.started, true);

    const focus = await sup.activate(c.record.taskId, "focus");
    assert.deepEqual(focus, {
      state: "waiting",
      reason: "concurrency_limit",
      queuePosition: 1,
    });
    assert.equal(registry.current(c.record.taskId), undefined, "focus waits without spawning");

    // Cancel A: it becomes idle and is evicted so the queued C activates.
    assert.equal((await sup.cancelRun(a.record.taskId, "done")).ok, true);
    const cStarted = await waitFor(() =>
      registry.current(c.record.taskId)?.started === true ? true : null,
    );
    assert.equal(cStarted, true, "queued task activates when a slot becomes idle");
    assert.equal(registry.current(a.record.taskId)?.stopCount, 1);
    assert.equal(registry.current(b.record.taskId)?.started, true);
    assert.ok(registry.maxLive <= 2);
    await sup.stopAll();
  } finally {
    fixture.cleanup();
  }
});

test("a task awaiting approval is never evicted to make room", async () => {
  const fixture = createGitFixture("sup-approval");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry, { maxLiveSidecars: 2 });
    const a = await sup.createTask({ title: "A" });
    const b = await sup.createTask({ title: "B" });
    const c = await sup.createTask({ title: "C" });
    assert.equal((await sup.startRun(a.record.taskId, "a", "run a")).ok, true);
    registry.current(a.record.taskId)?.injectApproval("tool-1");
    await sleep(5);
    assert.equal((await sup.getTask(a.record.taskId))?.counts.pendingApprovalCount, 1);
    assert.equal((await sup.startRun(b.record.taskId, "b", "run b")).ok, true);
    assert.equal(registry.liveCount, 2);

    const activation = await sup.activate(c.record.taskId, "focus");
    assert.equal(activation.state, "waiting");
    assert.equal(registry.current(a.record.taskId)?.started, true);
    assert.equal(registry.current(a.record.taskId)?.stopCount, 0);
    assert.equal(registry.current(b.record.taskId)?.started, true);
    assert.equal(registry.current(c.record.taskId), undefined);

    // B finishes; the idle B is evicted and A (awaiting approval) stays live.
    assert.equal((await sup.cancelRun(b.record.taskId, "stop")).ok, true);
    assert.equal(
      await waitFor(() => (registry.current(c.record.taskId)?.started === true ? true : null)),
      true,
    );
    assert.equal(registry.current(a.record.taskId)?.started, true);
    assert.equal(registry.current(a.record.taskId)?.stopCount, 0);
    assert.equal(registry.current(b.record.taskId)?.stopCount, 1);
    await sup.stopAll();
  } finally {
    fixture.cleanup();
  }
});

test("archive stops the sidecar, preserves files/branch/Canon, refuses active runs, and is not restored", async () => {
  const fixture = createGitFixture("sup-archive");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry, { maxLiveSidecars: 2 });
    const a = await sup.createTask({ title: "Archive me" });
    const b = await sup.createTask({ title: "Stay archived" });
    assert.equal((await sup.startRun(a.record.taskId, "a", "run a")).ok, true);
    await assert.rejects(
      sup.archiveTask(a.record.taskId),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );
    assert.equal((await sup.cancelRun(a.record.taskId, "stop")).ok, true);
    const archived = await sup.archiveTask(a.record.taskId);
    assert.equal(archived.record.state, "archived");
    assert.notEqual(archived.record.archivedAt, null);
    assert.equal(registry.current(a.record.taskId)?.started, false);
    assert.equal(fs.statSync(a.record.worktreePath).isDirectory(), true);
    assert.equal(fs.existsSync(path.join(a.record.storageDir, "canon")), true);
    assert.equal(
      git(fixture.root, ["rev-parse", `refs/heads/${a.record.branchName}`]),
      fixture.baseCommit,
    );
    await assert.rejects(
      sup.removeTask({
        taskId: a.record.taskId,
        confirmCleanWorktreeRemoval: true,
        confirmTaskStorageRemoval: true,
      }),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );
    await sup.archiveTask(b.record.taskId);
    await sup.stopAll();

    const registry2 = new FakeHostRegistry();
    const sup2 = await createSupervisor(fixture, registry2, { maxLiveSidecars: 2 });
    const restored = await sup2.restore();
    assert.equal(restored.length, 0, "archived tasks never auto-restore");
    assert.equal(registry2.startOrder.length, 0);
    const unarchived = await sup2.unarchiveTask(a.record.taskId);
    assert.equal(unarchived.record.state, "active");
    assert.equal(unarchived.record.archivedAt, null);
    await sup2.stopAll();
  } finally {
    fixture.cleanup();
  }
});

test("restore order is selected, attention, LRU; excess interrupted hints recover one at a time", async () => {
  const fixture = createGitFixture("sup-restore");
  try {
    const registry1 = new FakeHostRegistry();
    const sup1 = await createSupervisor(fixture, registry1);
    const selected = await sup1.createTask({ title: "Selected" });
    const attB = await sup1.createTask({ title: "Attention B" });
    const attC = await sup1.createTask({ title: "Attention C" });
    const normal = await sup1.createTask({ title: "Normal" });
    const archived = await sup1.createTask({ title: "Archived" });
    await sup1.archiveTask(archived.record.taskId);

    const runPayloadPolicy = {
      approvalMode: "mutations_only",
      maxOutputBytes: 65_536,
      maxToolIterations: 8,
    };
    const attentionEntry = (updatedAt: string): TaskJournalEntry => ({
      lastSeq: 1,
      activeRunId: "run-recover",
      pendingApprovalCount: 0,
      unresolvedOutcomeCount: 0,
      lastAttentionSeq: -1,
      lastTerminalSeq: -1,
      nonTerminalRun: true,
      pendingApproval: false,
      lastSlot: "live",
      lastError: null,
      updatedAt,
    });
    await sup1.stopAll();
    await sup1.taskStore.saveJournalEntry(attB.record.taskId, attentionEntry("2026-12-18T02:00:00.000Z"));
    await sup1.taskStore.saveJournalEntry(attC.record.taskId, attentionEntry("2026-12-18T01:00:00.000Z"));

    const registry2 = new FakeHostRegistry();
    for (const task of [attB, attC]) {
      const record = task.record;
      registry2.seed(record.taskId, fixture.projectId, [
        makeEvent(
          fixture.projectId,
          record.taskId,
          record.canonBranchId,
          0,
          "run.started",
          { objective: "recover", policy: runPayloadPolicy },
          "run-recover",
        ),
        makeEvent(
          fixture.projectId,
          record.taskId,
          record.canonBranchId,
          1,
          "user.message",
          { text: "hello", textHash: "d".repeat(64), bytes: 5 },
          "run-recover",
        ),
      ]);
      registry2.behaviors.set(record.taskId, {
        startEvents: [
          eventFor(
            {
              projectId: fixture.projectId,
              task: record,
              paths: sup1.layout.pathsFor(record),
              stateDir: fixture.stateDir,
            },
            2,
            "run.failed",
            {
              error: {
                code: "INTERNAL_ERROR",
                message: "interrupted by app close",
                retryable: false,
                details: { reason: "app_closed" },
              },
            },
            "run-recover",
          ),
        ],
      });
    }

    const sup2 = await createSupervisor(fixture, registry2, {
      maxLiveSidecars: 2,
      initialSelectedTaskId: selected.record.taskId,
    });
    const live = await sup2.restore();
    assert.ok(registry2.maxLive <= 2, `never exceeds bound (max ${registry2.maxLive})`);
    assert.equal(registry2.startOrder[0], selected.record.taskId, "selected task restored first");
    assert.equal(registry2.startOrder[1], attB.record.taskId, "attention task next (most recent)");
    assert.equal(
      registry2.startOrder.includes(attC.record.taskId),
      true,
      "excess interrupted task recovered in a bounded pass",
    );
    assert.equal(registry2.startOrder.includes(archived.record.taskId), false, "archived never restored");
    assert.equal(registry2.startOrder.includes(normal.record.taskId), false, "bound respected for LRU task");
    assert.equal(live.length, 2);
    assert.equal((await sup2.getTask(selected.record.taskId))?.runtime.slot, "live");
    assert.equal((await sup2.getTask(attB.record.taskId))?.runtime.slot, "live");
    assert.equal((await sup2.getTask(attC.record.taskId))?.runtime.slot, "cold");

    for (const task of [attB, attC]) {
      const snapshot = sup2.getTaskSnapshot(task.record.taskId);
      const failed = snapshot?.events.find(event => event.type === "run.failed");
      assert.ok(failed !== undefined, "interrupted run terminalized");
      assert.equal(failed?.runId, "run-recover");
      assert.equal(failed?.payload.error.code, "INTERNAL_ERROR");
      assert.deepEqual(failed?.payload.error.details, { reason: "app_closed" });
      assert.equal(sup2.getUnreadState(task.record.taskId).unread, true);
    }
    assert.equal(
      sup2.getTaskSnapshot(attC.record.taskId)?.runs[0]?.phase,
      "failed",
      "recovered run is terminal and never resumed",
    );
    await sup2.stopAll();
  } finally {
    fixture.cleanup();
  }
});

test("merge is fast-forward-only with stale confirmation, divergence, and precondition refusals", async () => {
  // FF success + stale + up_to_date.
  const ff = createGitFixture("sup-merge-ff");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(ff, registry);
    const task = await sup.createTask({ title: "FF task" });
    const taskHead = commitFile(task.record.worktreePath, "feature.txt", "feature\n", "feature");
    const baseHead = ff.baseCommit;
    const merged = await sup.mergeTask({
      taskId: task.record.taskId,
      baseBranch: "main",
      expectedBaseHead: baseHead,
      expectedTaskHead: taskHead,
      confirmed: true,
    });
    assert.equal(merged.kind, "fast_forwarded");
    if (merged.kind === "fast_forwarded") {
      assert.equal(merged.fromHead, baseHead);
      assert.equal(merged.toHead, taskHead);
    }
    assert.equal(git(ff.root, ["rev-parse", "main"]), taskHead);
    assert.equal(git(ff.root, ["rev-list", "--parents", "-n", "1", "main"]).split(" ").length, 2);
    assert.equal(fs.statSync(task.record.worktreePath).isDirectory(), true);
    assert.equal(git(ff.root, ["rev-parse", `refs/heads/${task.record.branchName}`]), taskHead);

    const stale = await sup.mergeTask({
      taskId: task.record.taskId,
      baseBranch: "main",
      expectedBaseHead: baseHead,
      expectedTaskHead: taskHead,
      confirmed: true,
    });
    assert.equal(stale.kind, "confirmation_mismatch");
    if (stale.kind === "confirmation_mismatch") {
      assert.equal(stale.actualBaseHead, taskHead);
      assert.equal(stale.expectedBaseHead, baseHead);
    }
    const upToDate = await sup.mergeTask({
      taskId: task.record.taskId,
      baseBranch: "main",
      expectedBaseHead: taskHead,
      expectedTaskHead: taskHead,
      confirmed: true,
    });
    assert.equal(upToDate.kind, "up_to_date");
    await sup.stopAll();
  } finally {
    ff.cleanup();
  }

  // Divergence -> manual_merge_required, no merge commit/rebase.
  const div = createGitFixture("sup-merge-div");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(div, registry);
    const task = await sup.createTask({ title: "Diverge" });
    const taskHead = commitFile(task.record.worktreePath, "feature.txt", "feature\n", "feature");
    const baseHead = commitFile(div.root, "base.txt", "base\n", "base advance");
    const result = await sup.mergeTask({
      taskId: task.record.taskId,
      baseBranch: "main",
      expectedBaseHead: baseHead,
      expectedTaskHead: taskHead,
      confirmed: true,
    });
    assert.equal(result.kind, "manual_merge_required");
    if (result.kind === "manual_merge_required") assert.equal(result.reason, "diverged");
    assert.equal(git(div.root, ["rev-parse", "main"]), baseHead);
    assert.equal(fs.existsSync(path.join(div.root, ".git", "MERGE_HEAD")), false);
    await sup.stopAll();
  } finally {
    div.cleanup();
  }

  // Dirty task, dirty base, active run, unresolved outcomes.
  const refusals = createGitFixture("sup-merge-block");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(refusals, registry, { maxLiveSidecars: 2 });
    const clean = await sup.createTask({ title: "Clean" });
    const dirtyTask = await sup.createTask({ title: "Dirty task" });
    const activeTask = await sup.createTask({ title: "Active run" });
    const unresolvedTask = await sup.createTask({ title: "Unresolved" });
    const baseHead = refusals.baseCommit;

    fs.writeFileSync(path.join(dirtyTask.record.worktreePath, "untracked.txt"), "x\n", "utf8");
    const dirty = await sup.mergeTask({
      taskId: dirtyTask.record.taskId,
      baseBranch: "main",
      expectedBaseHead: baseHead,
      expectedTaskHead: baseHead,
      confirmed: true,
    });
    assert.equal(dirty.kind, "blocked");
    if (dirty.kind === "blocked") assert.equal(dirty.reason, "dirty");

    fs.writeFileSync(path.join(refusals.root, "dirty-base.txt"), "x\n", "utf8");
    const dirtyBase = await sup.mergeTask({
      taskId: clean.record.taskId,
      baseBranch: "main",
      expectedBaseHead: baseHead,
      expectedTaskHead: baseHead,
      confirmed: true,
    });
    assert.equal(dirtyBase.kind, "blocked");
    if (dirtyBase.kind === "blocked") assert.equal(dirtyBase.reason, "base_dirty");
    fs.rmSync(path.join(refusals.root, "dirty-base.txt"), { force: true });

    assert.equal((await sup.startRun(activeTask.record.taskId, "a", "run a")).ok, true);
    const active = await sup.mergeTask({
      taskId: activeTask.record.taskId,
      baseBranch: "main",
      expectedBaseHead: baseHead,
      expectedTaskHead: baseHead,
      confirmed: true,
    });
    assert.equal(active.kind, "blocked");
    if (active.kind === "blocked") assert.equal(active.reason, "active_run");

    assert.equal((await sup.startRun(unresolvedTask.record.taskId, "u", "run u")).ok, true);
    assert.equal((await sup.cancelRun(unresolvedTask.record.taskId, "stop")).ok, true);
    const host = registry.current(unresolvedTask.record.taskId);
    assert.ok(host !== undefined);
    host!.syntheticUnresolved = [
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
    const unresolved = await sup.mergeTask({
      taskId: unresolvedTask.record.taskId,
      baseBranch: "main",
      expectedBaseHead: baseHead,
      expectedTaskHead: baseHead,
      confirmed: true,
    });
    assert.equal(unresolved.kind, "blocked");
    if (unresolved.kind === "blocked") assert.equal(unresolved.reason, "unresolved_outcomes");
    assert.equal(git(refusals.root, ["rev-parse", "main"]), baseHead);
    await sup.stopAll();
  } finally {
    refusals.cleanup();
  }
});

test("notifications are sanitized and unread state is backend-global per task", async () => {
  const fixture = createGitFixture("sup-notify");
  try {
    const notifications: TaskNotification[] = [];
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry, {
      onNotification: notification => notifications.push(notification),
    });
    const title = `  Secret\nTask ${"x".repeat(140)}`;
    const task = await sup.createTask({ title });
    assert.equal((await sup.startRun(task.record.taskId, "objective", "private message")).ok, true);
    registry.current(task.record.taskId)?.injectApproval("tool-1");
    await sleep(5);
    const approvalNotification = notifications.find(
      item => item.kind === "approval_requested",
    );
    assert.ok(approvalNotification !== undefined);
    assert.equal(approvalNotification!.taskId, task.record.taskId);
    assert.equal(approvalNotification!.title.includes("\n"), false);
    assert.ok(Array.from(approvalNotification!.title).length <= 80);
    const serialized = JSON.stringify(notifications);
    assert.equal(serialized.includes(fixture.root), false);
    assert.equal(serialized.includes("private message"), false);
    assert.equal(serialized.includes(task.record.worktreePath), false);

    let unread = sup.getUnreadState(task.record.taskId);
    assert.equal(unread.unread, true);
    const view = await sup.getTask(task.record.taskId);
    assert.ok(view !== null);
    unread = await sup.markTaskViewed(task.record.taskId, view!.counts.lastSeq);
    assert.equal(unread.unread, false);
    assert.equal(unread.lastViewedSeq, view!.counts.lastSeq);

    assert.equal((await sup.cancelRun(task.record.taskId, "stop")).ok, true);
    await sleep(5);
    assert.equal(
      notifications.some(item => item.kind === "run_finished"),
      true,
      "terminal run notification emitted",
    );
    unread = sup.getUnreadState(task.record.taskId);
    assert.equal(unread.unread, true);
    assert.equal(unread.terminalSinceViewed, true);
    const afterCancel = await sup.getTask(task.record.taskId);
    await sup.markTaskViewed(task.record.taskId, afterCancel!.counts.lastSeq);
    assert.equal(sup.getUnreadState(task.record.taskId).unread, false);
    await sup.stopAll();

    const registry2 = new FakeHostRegistry();
    const sup2 = await createSupervisor(fixture, registry2);
    assert.equal(
      sup2.getUnreadState(task.record.taskId).lastViewedSeq,
      afterCancel!.counts.lastSeq,
      "unread cursor persists backend-wide",
    );
    await sup2.stopAll();
  } finally {
    fixture.cleanup();
  }
});

test("notifications are suppressed for the focused task while the window is focused", async () => {
  const fixture = createGitFixture("sup-notify-focus");
  try {
    const notifications: TaskNotification[] = [];
    let focused = "";
    let windowFocused = true;
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry, {
      maxLiveSidecars: 3,
      onNotification: notification => notifications.push(notification),
      focusedTaskId: () => focused,
      isWindowFocused: () => windowFocused,
    });
    const a = await sup.createTask({ title: "Focused" });
    const b = await sup.createTask({ title: "Background" });
    focused = a.record.taskId;
    assert.equal((await sup.startRun(a.record.taskId, "a", "run a")).ok, true);
    registry.current(a.record.taskId)?.injectApproval("tool-1");
    await sleep(5);
    assert.equal(
      notifications.filter(item => item.taskId === a.record.taskId).length,
      0,
      "focused task notifications suppressed while window focused",
    );
    assert.equal((await sup.startRun(b.record.taskId, "b", "run b")).ok, true);
    registry.current(b.record.taskId)?.injectApproval("tool-1");
    await sleep(5);
    assert.equal(
      notifications.filter(item => item.taskId === b.record.taskId).length,
      1,
      "background task still notifies",
    );
    windowFocused = false;
    focused = b.record.taskId;
    // A new task C with the same focus/window state cleared proves no suppression
    // once the window is unfocused.
    const c = await sup.createTask({ title: "Unfocused" });
    focused = c.record.taskId;
    assert.equal((await sup.startRun(c.record.taskId, "c", "run c")).ok, true);
    registry.current(c.record.taskId)?.injectApproval("tool-1");
    await sleep(5);
    assert.equal(
      notifications.filter(item => item.taskId === c.record.taskId).length,
      1,
      "notifications are not suppressed after focus is lost",
    );
    await sup.stopAll();
  } finally {
    fixture.cleanup();
  }
});

test("metrics, terminal callback port, and task-limit/lifecycle summary projections", async () => {
  const fixture = createGitFixture("sup-metrics");
  try {
    const registry = new FakeHostRegistry();
    let terminalPath: string | null = null;
    const sup = await createSupervisor(fixture, registry, {
      canonSizeWarningBytes: 1,
      maxTaskDiskBytes: 1,
      openTerminal: input => {
        terminalPath = input.worktreePath;
        return true;
      },
    });
    const task = await sup.createTask({ title: "Measured" });
    fs.writeFileSync(path.join(task.record.worktreePath, "a.txt"), "hello", "utf8");
    fs.mkdirSync(path.join(task.record.storageDir, "canon"), { recursive: true });
    fs.writeFileSync(path.join(task.record.storageDir, "canon", "x.branch"), "12345", "utf8");
    const summary = (await sup.getTaskSummary(task.record.taskId)) as TaskSummaryView;
    assert.equal(summary.metrics.disk.worktreeBytes >= 5, true);
    assert.equal(summary.metrics.disk.canonBytes >= 5, true);
    assert.equal(summary.metrics.disk.totalBytes >= 10, true);
    assert.equal(summary.metrics.canonWarning, true);
    assert.equal(summary.metrics.diskWarning, true);
    assert.ok(summary.metrics.disk.measuredAt.length > 0);
    assert.equal(summary.effectiveState, "paused");

    const terminal = await sup.openTerminalInWorktree(task.record.taskId);
    assert.deepEqual(terminal, {
      opened: true,
      taskId: task.record.taskId,
      worktreePath: task.record.worktreePath,
    });
    assert.equal(terminalPath, task.record.worktreePath);

    const registry2 = new FakeHostRegistry();
    const supNoCallback = await createSupervisor(fixture, registry2);
    assert.deepEqual(await supNoCallback.openTerminalInWorktree(task.record.taskId), {
      opened: false,
      taskId: task.record.taskId,
      reason: "unsupported",
    });
    git(task.record.worktreePath, ["checkout", "--detach"]);
    assert.deepEqual(await supNoCallback.openTerminalInWorktree(task.record.taskId), {
      opened: false,
      taskId: task.record.taskId,
      reason: "worktree_invalid",
    });
    git(task.record.worktreePath, ["checkout", task.record.branchName]);
    await sup.stopAll();
    await supNoCallback.stopAll();
  } finally {
    fixture.cleanup();
  }
});
