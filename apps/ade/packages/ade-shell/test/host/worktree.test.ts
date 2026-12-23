import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { NodeGitPort } from "../../src/node/tasks/git-port";
import { TaskStorageLayout, normalizePathForCompare } from "../../src/node/tasks/storage-layout";
import { TaskHostError } from "../../src/node/tasks/errors";
import { WorktreeManager } from "../../src/node/tasks/worktree-manager";
import type { ProjectRecord, TaskRecord } from "../../src/node/tasks/types";
import { commitFile, createGitFixture, git, gitAllowFailure } from "./support/git-fixture";

function makeRecord(
  layout: TaskStorageLayout,
  taskId: string,
  baseCommit: string,
): TaskRecord {
  const storageDir = layout.taskRoot(taskId);
  return {
    taskId,
    title: "Worktree task",
    baseCommit,
    branchName: `violette/${taskId}`,
    worktreePath: path.join(storageDir, "worktree"),
    canonBranchId: taskId,
    storageDir,
    state: "active",
    createdAt: "2026-12-18T00:00:00.000Z",
    lastActiveAt: "2026-12-18T00:00:00.000Z",
    archivedAt: null,
  };
}

async function createTaskWorktree(fixture: ReturnType<typeof createGitFixture>, taskId = "task-aaaaaaaaaaaaaaaa") {
  const layout = new TaskStorageLayout({
    stateDir: fixture.stateDir,
    projectId: fixture.projectId,
    projectRoot: fixture.root,
  });
  const gitPort = new NodeGitPort();
  const manager = new WorktreeManager({ git: gitPort });
  const record = makeRecord(layout, taskId, fixture.baseCommit);
  fs.mkdirSync(layout.pathsFor(record).storageRoot, { recursive: true });
  fs.mkdirSync(layout.pathsFor(record).canonDir, { recursive: true });
  fs.mkdirSync(layout.pathsFor(record).blobDir, { recursive: true });
  await manager.createTaskWorktree({
    projectRoot: fixture.root,
    baseBranch: "main",
    baseCommit: fixture.baseCommit,
    record,
  });
  const project: ProjectRecord = {
    schemaVersion: 1,
    projectId: fixture.projectId,
    root: fixture.root,
    baseBranch: "main",
    createdAt: "2026-12-18T00:00:00.000Z",
    lastOpenedAt: "2026-12-18T00:00:00.000Z",
  };
  return { layout, gitPort, manager, record, project };
}

test("WorktreeManager creates a branch/worktree at baseCommit and refuses overwrite/non-git roots", async () => {
  const fixture = createGitFixture("wt-create");
  try {
    const { manager, record, project, gitPort } = await createTaskWorktree(fixture);
    assert.equal(fs.statSync(record.worktreePath).isDirectory(), true);
    assert.equal(await gitPort.currentBranch(record.worktreePath), record.branchName);
    assert.equal(git(record.worktreePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
    const info = await gitPort.inspectWorktree(fixture.root, record.worktreePath);
    assert.equal(info?.branch, record.branchName);
    const preflight = await manager.preflight(record, project);
    assert.equal(preflight.unavailable, false);
    assert.equal(preflight.dirty, false);
    assert.deepEqual(preflight.conditions, []);
    assert.equal(preflight.branchHead, fixture.baseCommit);
    assert.equal(preflight.baseAncestor, true);

    // Never overwrite an existing path.
    await assert.rejects(
      manager.createTaskWorktree({
        projectRoot: fixture.root,
        baseBranch: "main",
        baseCommit: fixture.baseCommit,
        record,
      }),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_WORKTREE_INVALID",
    );

    // Refuse a non-Git project root.
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "violette-nongit-"));
    try {
      const layout = new TaskStorageLayout({
        stateDir: fixture.stateDir,
        projectId: "nongit-project",
        projectRoot: nonGit,
      });
      const record2 = makeRecord(layout, "task-bbbbbbbbbbbbbbbb", fixture.baseCommit);
      await assert.rejects(
        manager.createTaskWorktree({
          projectRoot: nonGit,
          baseBranch: "main",
          baseCommit: fixture.baseCommit,
          record: record2,
        }),
        (error: unknown) => error instanceof TaskHostError && error.code === "TASK_WORKTREE_INVALID",
      );
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
    }
  } finally {
    fixture.cleanup();
  }
});

test("WorktreeManager preflight reports dirty/missing/moved/detached without destructive repair", async () => {
  const fixture = createGitFixture("wt-anomalies");
  try {
    const { manager, record, project } = await createTaskWorktree(fixture);

    // Dirty (untracked) is informational for work and never cleaned/stashed.
    const dirtyFile = path.join(record.worktreePath, "notes.txt");
    fs.writeFileSync(dirtyFile, "uncommitted work\n", "utf8");
    const dirty = await manager.preflight(record, project);
    assert.equal(dirty.conditions.includes("worktree_dirty"), true);
    assert.equal(dirty.unavailable, false);
    assert.equal(fs.readFileSync(dirtyFile, "utf8"), "uncommitted work\n");
    assert.equal(git(record.worktreePath, ["status", "--porcelain"]).includes("notes.txt"), true);

    // Detached HEAD / branch mismatch is reported and left as-is.
    git(record.worktreePath, ["checkout", "--detach"]);
    const detached = await manager.preflight(record, project);
    assert.equal(detached.conditions.includes("branch_mismatch"), true);
    assert.equal(detached.unavailable, true);
    assert.equal(
      (await new NodeGitPort().inspectWorktree(fixture.root, record.worktreePath))?.detached,
      true,
      "preflight must not repair detached HEAD",
    );
    git(record.worktreePath, ["checkout", record.branchName]);
    fs.rmSync(dirtyFile, { force: true });

    // Missing worktree directory: reported; branch/worktree not recreated.
    const movedAside = `${record.worktreePath}-aside`;
    fs.renameSync(record.worktreePath, movedAside);
    const missing = await manager.preflight(record, project);
    assert.equal(missing.conditions.includes("worktree_missing"), true);
    assert.equal(missing.unavailable, true);
    assert.equal(fs.existsSync(record.worktreePath), false, "missing worktree must not be recreated");
    fs.renameSync(movedAside, record.worktreePath);
    const restored = await manager.preflight(record, project);
    assert.equal(restored.unavailable, false);

    // Git-recorded move: reported with observed path; never auto-adopted.
    const newPath = path.join(fixture.stateDir, "moved-worktree");
    git(fixture.root, ["worktree", "move", record.worktreePath, newPath]);
    const moved = await manager.preflight(record, project);
    assert.equal(moved.conditions.includes("worktree_moved"), true);
    assert.equal(moved.unavailable, true);
    assert.equal(
      normalizePathForCompare(moved.observedWorktreePath ?? ""),
      normalizePathForCompare(newPath),
      "observed worktree path matches the moved location (Windows 8.3 short paths normalized)",
    );
    assert.equal(record.worktreePath, path.join(record.storageDir, "worktree"), "record path unchanged");
  } finally {
    fixture.cleanup();
  }
});

test("WorktreeManager rollback removes only a just-created clean worktree and keeps the branch", async () => {
  const fixture = createGitFixture("wt-rollback");
  try {
    const { manager, record, gitPort } = await createTaskWorktree(fixture, "task-aaaaaaaaaaaaaaaa");
    await manager.rollbackCreation(fixture.root, record);
    assert.equal(fs.existsSync(record.worktreePath), false);
    assert.equal(
      await gitPort.branchExists(fixture.root, record.branchName),
      true,
      "no automatic branch deletion",
    );
  } finally {
    fixture.cleanup();
  }
});

test("NodeGitPort fast-forward merge: success, divergence, dirty base and stale head", async () => {
  const fixture = createGitFixture("wt-ff");
  try {
    const { manager, record } = await createTaskWorktree(fixture);
    const taskHead = commitFile(record.worktreePath, "feature.txt", "feature\n", "task commit");
    const result = await manager.mergeFastForward({
      projectRoot: fixture.root,
      expectedBaseHead: fixture.baseCommit,
      expectedTaskHead: taskHead,
    });
    assert.equal(result.kind, "fast_forwarded");
    if (result.kind === "fast_forwarded") {
      assert.equal(result.fromHead, fixture.baseCommit);
      assert.equal(result.toHead, taskHead);
    }
    assert.equal(git(fixture.root, ["rev-parse", "main"]), taskHead);
    assert.equal(git(fixture.root, ["rev-list", "--parents", "-n", "1", "main"]).split(" ").length, 2);

    // Stale expected base head.
    const stale = await manager.mergeFastForward({
      projectRoot: fixture.root,
      expectedBaseHead: fixture.baseCommit,
      expectedTaskHead: taskHead,
    });
    assert.equal(stale.kind, "blocked");
    if (stale.kind === "blocked") assert.equal(stale.reason, "base_head_changed");
  } finally {
    fixture.cleanup();
  }
});

test("NodeGitPort fast-forward merge refuses divergence and a dirty project root", async () => {
  const fixture = createGitFixture("wt-diverge");
  try {
    const { manager, record } = await createTaskWorktree(fixture);
    const taskHead = commitFile(record.worktreePath, "feature.txt", "feature\n", "task commit");
    const baseAdvance = commitFile(fixture.root, "base.txt", "base advance\n", "base commit");

    const diverged = await manager.mergeFastForward({
      projectRoot: fixture.root,
      expectedBaseHead: baseAdvance,
      expectedTaskHead: taskHead,
    });
    assert.deepEqual(diverged, { kind: "manual_merge_required", reason: "diverged" });
    assert.equal(git(fixture.root, ["rev-parse", "main"]), baseAdvance);
    assert.equal(gitAllowFailure(fixture.root, ["ls-files", "--unmerged"]).stdout.trim(), "");

    // Dirty project root: blocked without git changes.
    fs.writeFileSync(path.join(fixture.root, "base.txt"), "dirty\n", "utf8");
    const dirty = await manager.mergeFastForward({
      projectRoot: fixture.root,
      expectedBaseHead: baseAdvance,
      expectedTaskHead: baseAdvance,
    });
    assert.equal(dirty.kind, "blocked");
    if (dirty.kind === "blocked") assert.equal(dirty.reason, "base_dirty");
    assert.equal(git(fixture.root, ["rev-parse", "main"]), baseAdvance);
  } finally {
    fixture.cleanup();
  }
});
