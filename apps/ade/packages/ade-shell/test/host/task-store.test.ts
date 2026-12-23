import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { TaskStore } from "../../src/node/tasks/task-store";
import { TaskStorageLayout } from "../../src/node/tasks/storage-layout";
import { TaskHostError, TaskStoreCorruptionError } from "../../src/node/tasks/errors";
import type { TaskRecord } from "../../src/node/tasks/types";

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-task-store-"));
  const projectRoot = path.join(dir, "project");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const projectId = "project-store-test";
  const layout = new TaskStorageLayout({ stateDir, projectId, projectRoot });
  const store = new TaskStore({ stateDir, projectId, layout });
  return {
    dir,
    projectRoot,
    stateDir,
    projectId,
    layout,
    store,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeTask(
  layout: TaskStorageLayout,
  taskId: string,
  overrides: Partial<TaskRecord> = {},
): TaskRecord {
  const storageDir = layout.taskRoot(taskId);
  return {
    taskId,
    title: `Task ${taskId}`,
    baseCommit: "a".repeat(40),
    branchName: `violette/${taskId}`,
    worktreePath: path.join(storageDir, "worktree"),
    canonBranchId: taskId,
    storageDir,
    state: "active",
    createdAt: "2026-12-18T00:00:00.000Z",
    lastActiveAt: "2026-12-18T00:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

const TASK_A = "task-aaaaaaaaaaaaaaaa";
const TASK_B = "task-bbbbbbbbbbbbbbbb";

test("TaskStore writes versioned atomic JSON and recovers a corrupt primary from .bak", async () => {
  const env = makeEnv();
  try {
    const initial = await env.store.load(env.projectId);
    assert.deepEqual(initial, { schemaVersion: 1, projectId: env.projectId, tasks: [] });

    const taskA = makeTask(env.layout, TASK_A);
    await env.store.update(env.projectId, file => ({ ...file, tasks: [taskA] }));
    const taskB = makeTask(env.layout, TASK_B);
    await env.store.update(env.projectId, file => ({ ...file, tasks: [...file.tasks, taskB] }));

    const raw = JSON.parse(fs.readFileSync(env.store.tasksFile, "utf8")) as {
      schemaVersion: number;
      tasks: TaskRecord[];
    };
    assert.equal(raw.schemaVersion, 1);
    assert.equal(raw.tasks.length, 2);
    assert.equal(fs.existsSync(`${env.store.tasksFile}.bak`), true, "previous valid primary is backed up");

    // Simulate a torn/partial primary write; the backup (with task A) must win
    // and the corrupt bytes must be preserved for inspection.
    fs.writeFileSync(env.store.tasksFile, "{\"schemaVersion\":1,\"tasks\":[{", "utf8");
    const recovered = await env.store.load(env.projectId);
    assert.equal(recovered.tasks.length, 1);
    assert.equal(recovered.tasks[0]?.taskId, TASK_A);
    const files = fs.readdirSync(env.layout.projectStorageRoot);
    assert.equal(
      files.some(name => name.startsWith("tasks.json.corrupt-")),
      true,
      "corrupt primary is preserved",
    );
    // Restored primary is valid again.
    const again = await env.store.load(env.projectId);
    assert.equal(again.tasks[0]?.taskId, TASK_A);
  } finally {
    env.cleanup();
  }
});

test("TaskStore fails closed when primary and backup are both corrupt", async () => {
  const env = makeEnv();
  try {
    await env.store.update(env.projectId, file => ({
      ...file,
      tasks: [makeTask(env.layout, TASK_A)],
    }));
    await env.store.update(env.projectId, file => ({
      ...file,
      tasks: [...file.tasks, makeTask(env.layout, TASK_B)],
    }));
    fs.writeFileSync(env.store.tasksFile, "not json", "utf8");
    fs.writeFileSync(`${env.store.tasksFile}.bak`, "also not json", "utf8");
    await assert.rejects(
      env.store.load(env.projectId),
      (error: unknown) => error instanceof TaskStoreCorruptionError,
    );
  } finally {
    env.cleanup();
  }
});

test("TaskStore ignores leftover temp files and never overwrites a task on partial write", async () => {
  const env = makeEnv();
  try {
    await env.store.update(env.projectId, file => ({
      ...file,
      tasks: [makeTask(env.layout, TASK_A)],
    }));
    const temp = `${env.store.tasksFile}.tmp-dead-1`;
    fs.writeFileSync(temp, "{\"schemaVersion\":1,\"projectId\":\"x\"", "utf8");
    const loaded = await env.store.load(env.projectId);
    assert.equal(loaded.tasks.length, 1);
    assert.equal(loaded.tasks[0]?.taskId, TASK_A);
    fs.rmSync(temp, { force: true });
  } finally {
    env.cleanup();
  }
});

test("TaskStore rejects invalid transitions, immutable changes and task deletion", async () => {
  const env = makeEnv();
  try {
    const taskA = makeTask(env.layout, TASK_A);
    await env.store.update(env.projectId, file => ({ ...file, tasks: [taskA] }));

    const archived = await env.store.archiveTask(TASK_A, "2026-12-18T01:00:00.000Z");
    assert.equal(archived.state, "archived");
    assert.equal(archived.archivedAt, "2026-12-18T01:00:00.000Z");
    await assert.rejects(
      env.store.archiveTask(TASK_A),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );
    const unarchived = await env.store.unarchiveTask(TASK_A, "2026-12-18T02:00:00.000Z");
    assert.equal(unarchived.state, "active");
    assert.equal(unarchived.archivedAt, null);
    assert.equal(unarchived.lastActiveAt, "2026-12-18T02:00:00.000Z");
    await assert.rejects(
      env.store.unarchiveTask(TASK_A),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );

    await assert.rejects(
      env.store.update(env.projectId, file => ({
        ...file,
        tasks: file.tasks.map(task =>
          task.taskId === TASK_A ? { ...task, branchName: "violette/task-cccccccccccccccc" } : task,
        ),
      })),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );
    await assert.rejects(
      env.store.update(env.projectId, file => ({ ...file, tasks: [] })),
      (error: unknown) => error instanceof TaskHostError && error.code === "TASK_STATE_CONFLICT",
    );
    await assert.rejects(
      env.store.update(env.projectId, file => ({
        ...file,
        tasks: [...file.tasks, makeTask(env.layout, TASK_A)],
      })),
      (error: unknown) => error instanceof TaskStoreCorruptionError,
    );

    // Title is editable metadata and never changes taskId/branch/paths.
    const renamed = await env.store.touchTask(TASK_A, "2026-12-18T03:00:00.000Z", {
      title: "Renamed task",
    });
    assert.equal(renamed.title, "Renamed task");
    assert.equal(renamed.taskId, TASK_A);
    assert.equal(renamed.branchName, taskA.branchName);
    assert.equal(renamed.storageDir, taskA.storageDir);
  } finally {
    env.cleanup();
  }
});

test("TaskStore project record, unread cursors and journal round-trip atomically", async () => {
  const env = makeEnv();
  try {
    assert.equal(await env.store.loadProject(), null);
    await env.store.saveProject({
      schemaVersion: 1,
      projectId: env.projectId,
      root: env.projectRoot,
      baseBranch: "main",
      createdAt: "2026-12-18T00:00:00.000Z",
      lastOpenedAt: "2026-12-18T00:00:00.000Z",
    });
    const project = await env.store.loadProject();
    assert.equal(project?.baseBranch, "main");

    const first = await env.store.markTaskViewed(TASK_A, 4);
    assert.equal(first.lastViewedSeq, 4);
    const second = await env.store.markTaskViewed(TASK_A, 2);
    assert.equal(second.lastViewedSeq, 4, "viewed cursor is monotonic");
    const notified = await env.store.markTaskNotified(TASK_A, 5);
    assert.equal(notified.lastNotifiedSeq, 5);
    assert.equal(notified.lastViewedSeq, 4);
    const ui = await env.store.loadUiState();
    assert.equal(ui.tasks[TASK_A]?.lastNotifiedSeq, 5);

    const entry = {
      lastSeq: 7,
      activeRunId: "run-1" as string | null,
      pendingApprovalCount: 0,
      unresolvedOutcomeCount: 1,
      lastAttentionSeq: 6,
      lastTerminalSeq: -1,
      nonTerminalRun: true,
      pendingApproval: false,
      lastSlot: "live" as const,
      lastError: null,
      updatedAt: "2026-12-18T00:00:00.000Z",
    };
    await env.store.saveJournalEntry(TASK_A, entry);
    const journal = await env.store.loadJournal();
    assert.deepEqual(journal.tasks[TASK_A], entry);
  } finally {
    env.cleanup();
  }
});
