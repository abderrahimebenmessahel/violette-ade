import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { TaskSupervisor } from "../../src/node/tasks/task-supervisor";
import { createGitFixture, waitFor } from "./support/git-fixture";

function findRepoRoot(start: string): string {
  let dir = start;
  for (let index = 0; index < 12; index += 1) {
    if (fs.existsSync(path.join(dir, "packages", "runtime-host", "dist", "bin", "sidecar.js"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(start);
}

const repoRoot = findRepoRoot(__dirname);
const sidecarPath = path.join(repoRoot, "packages", "runtime-host", "dist", "bin", "sidecar.js");
const compositionPath = path.join(
  repoRoot,
  "packages",
  "skeleton-composition",
  "dist",
  "index.js",
);

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

test("real sidecars: independent Canon branches, seq and leases; restart terminalizes interrupted run", async () => {
  assert.ok(fs.existsSync(sidecarPath), `missing sidecar at ${sidecarPath}; run root build`);
  assert.ok(fs.existsSync(compositionPath), `missing composition at ${compositionPath}`);

  const fixture = createGitFixture("sup-real");
  let sup: TaskSupervisor | null = null;
  let sup2: TaskSupervisor | null = null;
  try {
    sup = await TaskSupervisor.create({
      stateDir: fixture.stateDir,
      projectId: fixture.projectId,
      projectRoot: fixture.root,
      sidecarPath,
      compositionPath,
      maxLiveSidecars: 2,
      restartDelayMs: 50,
      maxRestartDelayMs: 250,
      maxRestartAttempts: 3,
    });
    const a = await sup.createTask({ title: "Real A" });
    const b = await sup.createTask({ title: "Real B" });
    const activationA = await sup.activate(a.record.taskId, "focus");
    assert.equal(activationA.state, "live");
    const runA = await sup.startRun(a.record.taskId, "objective A", "hello A");
    assert.equal(runA.ok, true, JSON.stringify(runA));

    const activationB = await sup.activate(b.record.taskId, "focus");
    assert.equal(activationB.state, "live");
    const runB = await sup.startRun(b.record.taskId, "objective B", "hello B");
    assert.equal(runB.ok, true, JSON.stringify(runB));

    const startedA = await waitFor(() =>
      sup!.getTaskSnapshot(a.record.taskId)?.events.some(event => event.type === "run.started")
        ? true
        : null,
    );
    const startedB = await waitFor(() =>
      sup!.getTaskSnapshot(b.record.taskId)?.events.some(event => event.type === "run.started")
        ? true
        : null,
    );
    assert.equal(startedA, true);
    assert.equal(startedB, true);

    const snapshotA = sup.getTaskSnapshot(a.record.taskId)!;
    const snapshotB = sup.getTaskSnapshot(b.record.taskId)!;
    for (const [label, snapshot, taskId] of [
      ["A", snapshotA, a.record.taskId],
      ["B", snapshotB, b.record.taskId],
    ] as const) {
      assert.ok(snapshot.lastSeq >= 1, `${label} has durable events`);
      assert.equal(
        snapshot.events.every(
          (event, index) =>
            event.seq === index && (event.taskId === null || event.taskId === taskId),
        ),
        true,
        `${label} events are contiguous and task-scoped`,
      );
    }
    assert.notEqual(
      snapshotA.events.find(event => event.type === "run.started")?.runId,
      snapshotB.events.find(event => event.type === "run.started")?.runId,
    );

    const pathsA = sup.layout.pathsFor(a.record);
    const pathsB = sup.layout.pathsFor(b.record);
    assert.notEqual(pathsA.canonDir, pathsB.canonDir);
    assert.equal(fs.existsSync(pathsA.canonPath), true);
    assert.equal(fs.existsSync(pathsB.canonPath), true);
    assert.notEqual(
      fs.readFileSync(pathsA.canonPath, "utf8"),
      fs.readFileSync(pathsB.canonPath, "utf8"),
    );
    assert.equal(fs.readFileSync(pathsA.canonPath, "utf8").includes(b.record.taskId), false);

    const viewA = await sup.getTask(a.record.taskId);
    const viewB = await sup.getTask(b.record.taskId);
    assert.equal(viewA?.runtime.slot, "live");
    assert.equal(viewB?.runtime.slot, "live");
    const pidA = viewA?.runtime.sidecarPid;
    const pidB = viewB?.runtime.sidecarPid;
    assert.ok(typeof pidA === "number" && pidA > 0);
    assert.ok(typeof pidB === "number" && pidB > 0 && pidB !== pidA);

    // Restart A's sidecar only: the previous child exits before replacement,
    // A's interrupted run is terminalized using the existing run.failed event,
    // and B keeps its sidecar, seq, and running run untouched.
    const bSeqBefore = snapshotB.lastSeq;
    const restartedA = await sup.restartTaskSidecar(a.record.taskId);
    assert.equal(restartedA.runtime.slot, "live");
    assert.notEqual(restartedA.runtime.sidecarPid, pidA);
    assert.equal(isProcessAlive(pidA!), false, "old A sidecar exited before replacement");
    assert.equal(isProcessAlive(pidB!), true, "B sidecar remained alive");
    const viewBAfter = await sup.getTask(b.record.taskId);
    assert.equal(viewBAfter?.runtime.sidecarPid, pidB);
    assert.equal(sup.getTaskSnapshot(b.record.taskId)?.lastSeq, bSeqBefore);

    const failedA = await waitFor(() => {
      const snapshot = sup!.getTaskSnapshot(a.record.taskId);
      return snapshot?.events.find(event => event.type === "run.failed") ?? null;
    });
    assert.ok(failedA !== null, "A interrupted run terminalized");
    assert.equal(failedA!.payload.error.code, "INTERNAL_ERROR");
    assert.deepEqual(failedA!.payload.error.details, { reason: "app_closed" });
    assert.equal(
      sup.getTaskSnapshot(a.record.taskId)?.events.filter(event => event.type === "run.started").length,
      1,
      "no automatic resume starts a second run",
    );
    assert.equal(sup.getTaskSnapshot(b.record.taskId)?.currentRun?.phase, "running");

    // Graceful app quit stops every sidecar; B's run remains interrupted in
    // durable state and is terminalized on the next startup with no resume.
    await sup.stopAll();
    assert.equal(isProcessAlive(pidB!), false, "B sidecar stopped on app quit");
    const newPidA = restartedA.runtime.sidecarPid!;
    assert.equal(isProcessAlive(newPidA), false, "A sidecar stopped on app quit");

    sup2 = await TaskSupervisor.create({
      stateDir: fixture.stateDir,
      projectId: fixture.projectId,
      projectRoot: fixture.root,
      sidecarPath,
      compositionPath,
      maxLiveSidecars: 2,
      restartDelayMs: 50,
      maxRestartDelayMs: 250,
      maxRestartAttempts: 3,
    });
    await sup2.restore(b.record.taskId);
    const failedB = await waitFor(() => {
      const snapshot = sup2!.getTaskSnapshot(b.record.taskId);
      return snapshot?.events.find(event => event.type === "run.failed") ?? null;
    }, 15_000);
    assert.ok(failedB !== null, "B interrupted run terminalized on restart");
    assert.equal(failedB!.payload.error.code, "INTERNAL_ERROR");
    assert.deepEqual(failedB!.payload.error.details, { reason: "app_closed" });
    assert.equal(
      sup2.getTaskSnapshot(b.record.taskId)?.events.filter(event => event.type === "run.started").length,
      1,
    );
    assert.ok(
      (sup2.getTaskSnapshot(a.record.taskId)?.lastSeq ?? -1) >=
        (sup.getTaskSnapshot(a.record.taskId)?.lastSeq ?? 0),
      "A durable history is retained across restart",
    );
    assert.equal(
      sup2.getTaskSnapshot(a.record.taskId)?.events.filter(event => event.type === "run.started").length,
      1,
      "A's terminalized run is never resumed on restore",
    );
    const viewB2 = await sup2.getTask(b.record.taskId);
    assert.equal(viewB2?.runtime.slot, "live");
    assert.equal(viewB2?.runtime.sidecarPid !== pidB, true);
    await sup2.stopAll();
  } finally {
    if (sup !== null) await sup.stopAll().catch(() => undefined);
    if (sup2 !== null) await sup2.stopAll().catch(() => undefined);
    fixture.cleanup();
  }
});
