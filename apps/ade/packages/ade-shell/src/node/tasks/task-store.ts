/**
 * Atomic, versioned task store for one project (ADR-0004 §1.1, §3.1).
 *
 * Files under `<stateDir>/projects/<projectKey>/`:
 *   project.json          ProjectRecord (schemaVersion 1)
 *   tasks.json            TaskRegistryFile (schemaVersion 1)
 *   ui-state.json         backend-global unread cursors (non-Canon)
 *   runtime-journal.json  non-authoritative restart/attention hints
 *
 * Every write is atomic (temp + fsync + rename) with a `.bak` of the previous
 * valid file. Invalid persisted transitions and immutable-field changes are
 * rejected. A task record is never lost on a partial write: the old primary
 * or its backup remains readable.
 */
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import {
  TaskHostError,
  TaskStoreCorruptionError,
  sanitizeErrorCode,
  sanitizeErrorMessage,
  taskErrorSummaryFromLegacyString,
} from "./errors";
import { assertRecordTransition } from "./lifecycle";
import { isRecord, readJsonWithRecovery, writeJsonAtomic } from "./atomic-json";
import {
  TASK_ID_PATTERN,
  TASK_SLUG_PATTERN,
  type ProjectRecord,
  type RuntimeSlotState,
  type TaskErrorSummary,
  type TaskJournalEntry,
  type TaskJournalFile,
  type TaskRecord,
  type TaskRegistryFile,
  type TaskUiCursor,
  type TaskUiStateFile,
} from "./types";
import type { TaskStorageLayout } from "./storage-layout";

const IMMUTABLE_TASK_FIELDS = [
  "taskId",
  "baseCommit",
  "branchName",
  "canonBranchId",
  "storageDir",
  "worktreePath",
  "createdAt",
] as const;

const SLOT_STATES = new Set<RuntimeSlotState>([
  "cold",
  "starting",
  "live",
  "stopping",
  "failed",
]);

export interface TaskStoreOptions {
  stateDir: string;
  projectId: string;
  layout: TaskStorageLayout;
  now?: () => string;
}

export class TaskStore {
  readonly stateDir: string;
  readonly projectId: string;
  readonly layout: TaskStorageLayout;
  readonly projectStorageRoot: string;
  readonly tasksFile: string;
  readonly projectFile: string;
  readonly uiStateFile: string;
  readonly journalFile: string;
  protected readonly now: () => string;
  protected queue: Promise<void> = Promise.resolve();

  constructor(options: TaskStoreOptions) {
    this.stateDir = options.stateDir;
    this.projectId = options.projectId;
    this.layout = options.layout;
    this.projectStorageRoot = options.layout.projectStorageRoot;
    this.tasksFile = path.join(this.projectStorageRoot, "tasks.json");
    this.projectFile = path.join(this.projectStorageRoot, "project.json");
    this.uiStateFile = path.join(this.projectStorageRoot, "ui-state.json");
    this.journalFile = path.join(this.projectStorageRoot, "runtime-journal.json");
    this.now = options.now ?? (() => new Date().toISOString());
  }

  protected run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // ------------------------------------------------------------ registry

  async load(projectId: string = this.projectId): Promise<TaskRegistryFile> {
    if (projectId !== this.projectId) {
      throw new TaskHostError(
        "INVALID_PARAMS",
        `task registry belongs to project '${this.projectId}', not '${projectId}'`,
      );
    }
    return this.run(() => this.loadRegistryUnlocked());
  }

  async save(file: TaskRegistryFile): Promise<void> {
    return this.run(() => this.saveRegistryUnlocked(file));
  }

  async update(
    projectId: string,
    mutate: (file: TaskRegistryFile) => TaskRegistryFile,
  ): Promise<TaskRegistryFile> {
    if (projectId !== this.projectId) {
      throw new TaskHostError(
        "INVALID_PARAMS",
        `task registry belongs to project '${this.projectId}', not '${projectId}'`,
      );
    }
    return this.run(async () => {
      const current = await this.loadRegistryUnlocked();
      const next = mutate(clone(current));
      this.validateTransition(current, next);
      await this.writeRegistryUnlocked(next);
      return next;
    });
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const file = await this.load();
    return file.tasks.find(task => task.taskId === taskId) ?? null;
  }

  async archiveTask(taskId: string, at: string = this.now()): Promise<TaskRecord> {
    return this.run(async () => {
      const current = await this.loadRegistryUnlocked();
      const task = requireTask(current, taskId);
      assertRecordTransition(task, "archived");
      const updated: TaskRecord = { ...task, state: "archived", archivedAt: at };
      const next: TaskRegistryFile = {
        ...current,
        tasks: current.tasks.map(item => (item.taskId === taskId ? updated : item)),
      };
      this.validateTransition(current, next);
      this.validateRegistry(next);
      await this.writeRegistryUnlocked(next);
      return updated;
    });
  }

  async unarchiveTask(taskId: string, at: string = this.now()): Promise<TaskRecord> {
    return this.run(async () => {
      const current = await this.loadRegistryUnlocked();
      const task = requireTask(current, taskId);
      assertRecordTransition(task, "active");
      const updated: TaskRecord = {
        ...task,
        state: "active",
        archivedAt: null,
        lastActiveAt: at,
      };
      const next: TaskRegistryFile = {
        ...current,
        tasks: current.tasks.map(item => (item.taskId === taskId ? updated : item)),
      };
      this.validateTransition(current, next);
      this.validateRegistry(next);
      await this.writeRegistryUnlocked(next);
      return updated;
    });
  }

  async touchTask(
    taskId: string,
    at: string = this.now(),
    options: { title?: string } = {},
  ): Promise<TaskRecord> {
    return this.run(async () => {
      const current = await this.loadRegistryUnlocked();
      const task = requireTask(current, taskId);
      const title = options.title !== undefined ? validateTitle(options.title) : task.title;
      const updated: TaskRecord = { ...task, title, lastActiveAt: at };
      const next: TaskRegistryFile = {
        ...current,
        tasks: current.tasks.map(item => (item.taskId === taskId ? updated : item)),
      };
      this.validateTransition(current, next);
      this.validateRegistry(next);
      await this.writeRegistryUnlocked(next);
      return updated;
    });
  }

  protected async loadRegistryUnlocked(): Promise<TaskRegistryFile> {
    const result = await readJsonWithRecovery(this.tasksFile, value =>
      this.validateRegistry(value),
    );
    if (result.value === null) {
      return { schemaVersion: 1, projectId: this.projectId, tasks: [] };
    }
    if (result.value.projectId !== this.projectId) {
      throw new TaskStoreCorruptionError(
        this.tasksFile,
        `task registry is for project '${result.value.projectId}', expected '${this.projectId}'`,
        result.corruptPath,
      );
    }
    return result.value;
  }

  protected async saveRegistryUnlocked(file: TaskRegistryFile): Promise<void> {
    this.validateRegistry(file);
    if (file.projectId !== this.projectId) {
      throw new TaskHostError("INVALID_PARAMS", "task registry project id mismatch");
    }
    await writeJsonAtomic(this.tasksFile, file);
  }

  protected async writeRegistryUnlocked(file: TaskRegistryFile): Promise<void> {
    this.validateRegistry(file);
    await writeJsonAtomic(this.tasksFile, file);
  }

  protected validateRegistry(raw: unknown): TaskRegistryFile {
    if (!isRecord(raw)) {
      throw new TaskStoreCorruptionError(this.tasksFile, "task registry is not an object");
    }
    if (raw["schemaVersion"] !== 1) {
      throw new TaskStoreCorruptionError(
        this.tasksFile,
        `unsupported task registry schemaVersion ${String(raw["schemaVersion"])}`,
      );
    }
    if (typeof raw["projectId"] !== "string" || raw["projectId"].length === 0) {
      throw new TaskStoreCorruptionError(this.tasksFile, "task registry has no projectId");
    }
    if (!Array.isArray(raw["tasks"])) {
      throw new TaskStoreCorruptionError(this.tasksFile, "task registry tasks must be an array");
    }
    const tasks: TaskRecord[] = [];
    const seenIds = new Set<string>();
    const seenBranches = new Set<string>();
    for (const entry of raw["tasks"]) {
      const task = validateTaskRecord(entry, this.tasksFile);
      if (seenIds.has(task.taskId)) {
        throw new TaskStoreCorruptionError(
          this.tasksFile,
          `duplicate taskId '${task.taskId}' in task registry`,
        );
      }
      if (seenBranches.has(task.branchName)) {
        throw new TaskStoreCorruptionError(
          this.tasksFile,
          `duplicate task branch '${task.branchName}' in task registry`,
        );
      }
      seenIds.add(task.taskId);
      seenBranches.add(task.branchName);
      tasks.push(task);
    }
    // Path invariants (outside project root, no collision/escape).
    const file: TaskRegistryFile = {
      schemaVersion: 1,
      projectId: raw["projectId"],
      tasks,
    };
    for (const task of tasks) {
      try {
        this.layout.assertValid(task, tasks.filter(other => other.taskId !== task.taskId));
      } catch (error) {
        throw new TaskStoreCorruptionError(
          this.tasksFile,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return file;
  }

  protected validateTransition(previous: TaskRegistryFile, next: TaskRegistryFile): void {
    const byId = new Map(previous.tasks.map(task => [task.taskId, task]));
    for (const task of next.tasks) {
      const old = byId.get(task.taskId);
      if (old === undefined) continue;
      for (const field of IMMUTABLE_TASK_FIELDS) {
        if (old[field] !== task[field]) {
          throw new TaskHostError(
            "TASK_STATE_CONFLICT",
            `immutable task field '${field}' cannot change for ${task.taskId}`,
          );
        }
      }
      if (old.state !== task.state) {
        assertRecordTransition(old, task.state);
        if (task.state === "archived" && task.archivedAt === null) {
          throw new TaskHostError(
            "TASK_STATE_CONFLICT",
            "archiving requires a non-null archivedAt",
          );
        }
        if (task.state === "active" && task.archivedAt !== null) {
          throw new TaskHostError(
            "TASK_STATE_CONFLICT",
            "unarchiving requires a null archivedAt",
          );
        }
      } else if (old.archivedAt !== task.archivedAt) {
        throw new TaskHostError(
          "TASK_STATE_CONFLICT",
          "archivedAt can only change with a state transition",
        );
      }
    }
    const nextIds = new Set(next.tasks.map(task => task.taskId));
    for (const task of previous.tasks) {
      if (!nextIds.has(task.taskId)) {
        // v0.3.0 has no task deletion; mutating a registry must never drop a
        // task record silently.
        throw new TaskHostError(
          "TASK_STATE_CONFLICT",
          `task records cannot be removed in v0.3.0 (${task.taskId})`,
        );
      }
    }
  }

  // ------------------------------------------------------------- project

  async loadProject(): Promise<ProjectRecord | null> {
    return this.run(async () => {
      const result = await readJsonWithRecovery(this.projectFile, value =>
        validateProjectRecord(value, this.projectFile),
      );
      if (result.value === null) return null;
      if (result.value.projectId !== this.projectId) {
        throw new TaskStoreCorruptionError(
          this.projectFile,
          `project record is for '${result.value.projectId}', expected '${this.projectId}'`,
          result.corruptPath,
        );
      }
      return result.value;
    });
  }

  async saveProject(record: ProjectRecord): Promise<void> {
    return this.run(async () => {
      const validated = validateProjectRecord(record, this.projectFile);
      if (validated.projectId !== this.projectId) {
        throw new TaskHostError("INVALID_PARAMS", "project record project id mismatch");
      }
      await writeJsonAtomic(this.projectFile, validated);
    });
  }

  // ------------------------------------------------------------ ui state

  async loadUiState(): Promise<TaskUiStateFile> {
    return this.run(async () => {
      const result = await readJsonWithRecovery(this.uiStateFile, value =>
        validateUiState(value, this.uiStateFile, this.projectId),
      );
      return result.value ?? { schemaVersion: 1, projectId: this.projectId, tasks: {} };
    });
  }

  async markTaskViewed(taskId: string, throughSeq: number): Promise<TaskUiCursor> {
    if (!TASK_ID_PATTERN.test(taskId) || !TASK_SLUG_PATTERN.test(taskId)) {
      throw new TaskHostError("INVALID_PARAMS", `invalid task id '${taskId}'`);
    }
    if (!Number.isSafeInteger(throughSeq) || throughSeq < -1) {
      throw new TaskHostError("INVALID_PARAMS", "throughSeq must be an integer >= -1");
    }
    return this.run(async () => {
      const file = await this.loadUiStateUnlocked();
      const cursor = file.tasks[taskId] ?? { lastViewedSeq: -1, lastNotifiedSeq: -1 };
      const nextCursor: TaskUiCursor = {
        ...cursor,
        lastViewedSeq: Math.max(cursor.lastViewedSeq, throughSeq),
      };
      const next: TaskUiStateFile = {
        ...file,
        tasks: { ...file.tasks, [taskId]: nextCursor },
      };
      await writeJsonAtomic(this.uiStateFile, next);
      return nextCursor;
    });
  }

  async markTaskNotified(taskId: string, seq: number): Promise<TaskUiCursor> {
    if (!TASK_ID_PATTERN.test(taskId) || !TASK_SLUG_PATTERN.test(taskId)) {
      throw new TaskHostError("INVALID_PARAMS", `invalid task id '${taskId}'`);
    }
    if (!Number.isSafeInteger(seq) || seq < -1) {
      throw new TaskHostError("INVALID_PARAMS", "seq must be an integer >= -1");
    }
    return this.run(async () => {
      const file = await this.loadUiStateUnlocked();
      const cursor = file.tasks[taskId] ?? { lastViewedSeq: -1, lastNotifiedSeq: -1 };
      const nextCursor: TaskUiCursor = {
        ...cursor,
        lastNotifiedSeq: Math.max(cursor.lastNotifiedSeq, seq),
      };
      const next: TaskUiStateFile = {
        ...file,
        tasks: { ...file.tasks, [taskId]: nextCursor },
      };
      await writeJsonAtomic(this.uiStateFile, next);
      return nextCursor;
    });
  }

  protected async loadUiStateUnlocked(): Promise<TaskUiStateFile> {
    const result = await readJsonWithRecovery(this.uiStateFile, value =>
      validateUiState(value, this.uiStateFile, this.projectId),
    );
    return result.value ?? { schemaVersion: 1, projectId: this.projectId, tasks: {} };
  }

  // ------------------------------------------------------------- journal

  async loadJournal(): Promise<TaskJournalFile> {
    return this.run(async () => {
      const result = await readJsonWithRecovery(this.journalFile, value =>
        validateJournal(value, this.journalFile, this.projectId),
      );
      return result.value ?? { schemaVersion: 1, projectId: this.projectId, tasks: {} };
    });
  }

  async saveJournalEntry(taskId: string, entry: TaskJournalEntry): Promise<void> {
    if (!TASK_ID_PATTERN.test(taskId) || !TASK_SLUG_PATTERN.test(taskId)) {
      throw new TaskHostError("INVALID_PARAMS", `invalid task id '${taskId}'`);
    }
    return this.run(async () => {
      const file = await this.loadJournalUnlocked();
      const next: TaskJournalFile = {
        ...file,
        tasks: { ...file.tasks, [taskId]: validateJournalEntry(entry, this.journalFile) },
      };
      await writeJsonAtomic(this.journalFile, next);
    });
  }

  protected async loadJournalUnlocked(): Promise<TaskJournalFile> {
    const result = await readJsonWithRecovery(this.journalFile, value =>
      validateJournal(value, this.journalFile, this.projectId),
    );
    return result.value ?? { schemaVersion: 1, projectId: this.projectId, tasks: {} };
  }

  /** Resolve the task state file paths for tests/diagnostics. */
  paths(): { tasks: string; project: string; uiState: string; journal: string } {
    return {
      tasks: this.tasksFile,
      project: this.projectFile,
      uiState: this.uiStateFile,
      journal: this.journalFile,
    };
  }
}

export function validateTitle(title: string): string {
  if (typeof title !== "string") {
    throw new TaskHostError("INVALID_PARAMS", "task title must be a string");
  }
  const cleaned = title
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    throw new TaskHostError("INVALID_PARAMS", "task title is empty");
  }
  if (Array.from(cleaned).length > 512) {
    throw new TaskHostError("INVALID_PARAMS", "task title is too long (max 512 characters)");
  }
  return cleaned;
}

function requireTask(file: TaskRegistryFile, taskId: string): TaskRecord {
  const task = file.tasks.find(item => item.taskId === taskId);
  if (task === undefined) {
    throw new TaskHostError("TASK_NOT_FOUND", `task '${taskId}' was not found`);
  }
  return task;
}

function validateTaskRecord(raw: unknown, filePath: string): TaskRecord {
  if (!isRecord(raw)) {
    throw new TaskStoreCorruptionError(filePath, "task record is not an object");
  }
  const fields = [
    "taskId",
    "title",
    "baseCommit",
    "branchName",
    "worktreePath",
    "canonBranchId",
    "storageDir",
    "state",
    "createdAt",
    "lastActiveAt",
  ] as const;
  for (const field of fields) {
    if (typeof raw[field] !== "string" || (raw[field] as string).length === 0) {
      throw new TaskStoreCorruptionError(filePath, `task record has invalid ${field}`);
    }
  }
  const archivedAtRaw = raw["archivedAt"];
  if (archivedAtRaw !== null && typeof archivedAtRaw !== "string") {
    throw new TaskStoreCorruptionError(filePath, "task record has invalid archivedAt");
  }
  if (!TASK_ID_PATTERN.test(raw["taskId"] as string)) {
    throw new TaskStoreCorruptionError(filePath, `task record has invalid taskId '${String(raw["taskId"])}'`);
  }
  if (raw["state"] !== "active" && raw["state"] !== "archived") {
    throw new TaskStoreCorruptionError(filePath, `task record has invalid state '${String(raw["state"])}'`);
  }
  return {
    taskId: raw["taskId"] as string,
    title: raw["title"] as string,
    baseCommit: raw["baseCommit"] as string,
    branchName: raw["branchName"] as string,
    worktreePath: raw["worktreePath"] as string,
    canonBranchId: raw["canonBranchId"] as string,
    storageDir: raw["storageDir"] as string,
    state: raw["state"] as TaskRecord["state"],
    createdAt: raw["createdAt"] as string,
    lastActiveAt: raw["lastActiveAt"] as string,
    archivedAt: archivedAtRaw as string | null,
  };
}

function validateProjectRecord(raw: unknown, filePath: string): ProjectRecord {
  if (!isRecord(raw)) {
    throw new TaskStoreCorruptionError(filePath, "project record is not an object");
  }
  if (raw["schemaVersion"] !== 1) {
    throw new TaskStoreCorruptionError(filePath, "unsupported project record schemaVersion");
  }
  for (const field of ["projectId", "root", "baseBranch", "createdAt", "lastOpenedAt"] as const) {
    if (typeof raw[field] !== "string" || (raw[field] as string).length === 0) {
      throw new TaskStoreCorruptionError(filePath, `project record has invalid ${field}`);
    }
  }
  return {
    schemaVersion: 1,
    projectId: raw["projectId"] as string,
    root: raw["root"] as string,
    baseBranch: raw["baseBranch"] as string,
    createdAt: raw["createdAt"] as string,
    lastOpenedAt: raw["lastOpenedAt"] as string,
  };
}

function validateUiState(raw: unknown, filePath: string, projectId: string): TaskUiStateFile {
  if (!isRecord(raw) || raw["schemaVersion"] !== 1 || raw["projectId"] !== projectId) {
    throw new TaskStoreCorruptionError(filePath, "invalid ui-state file");
  }
  if (!isRecord(raw["tasks"])) {
    throw new TaskStoreCorruptionError(filePath, "ui-state tasks must be an object");
  }
  const tasks: Record<string, TaskUiCursor> = {};
  for (const [taskId, cursor] of Object.entries(raw["tasks"])) {
    if (!isRecord(cursor)) {
      throw new TaskStoreCorruptionError(filePath, `invalid ui-state cursor for ${taskId}`);
    }
    const viewed = cursor["lastViewedSeq"];
    const notified = cursor["lastNotifiedSeq"];
    if (
      typeof viewed !== "number" ||
      !Number.isSafeInteger(viewed) ||
      viewed < -1 ||
      typeof notified !== "number" ||
      !Number.isSafeInteger(notified) ||
      notified < -1
    ) {
      throw new TaskStoreCorruptionError(filePath, `invalid ui-state seq for ${taskId}`);
    }
    tasks[taskId] = { lastViewedSeq: viewed, lastNotifiedSeq: notified };
  }
  return { schemaVersion: 1, projectId, tasks };
}

function validateJournal(raw: unknown, filePath: string, projectId: string): TaskJournalFile {
  if (!isRecord(raw) || raw["schemaVersion"] !== 1 || raw["projectId"] !== projectId) {
    throw new TaskStoreCorruptionError(filePath, "invalid runtime journal file");
  }
  if (!isRecord(raw["tasks"])) {
    throw new TaskStoreCorruptionError(filePath, "runtime journal tasks must be an object");
  }
  const tasks: Record<string, TaskJournalEntry> = {};
  for (const [taskId, entry] of Object.entries(raw["tasks"])) {
    tasks[taskId] = validateJournalEntry(entry, filePath);
  }
  return { schemaVersion: 1, projectId, tasks };
}

function validateJournalEntry(raw: unknown, filePath: string): TaskJournalEntry {
  if (!isRecord(raw)) {
    throw new TaskStoreCorruptionError(filePath, "journal entry is not an object");
  }
  const lastSeq = raw["lastSeq"];
  const pendingApprovalCount = raw["pendingApprovalCount"];
  const unresolvedOutcomeCount = raw["unresolvedOutcomeCount"];
  const lastAttentionSeq = raw["lastAttentionSeq"];
  const lastTerminalSeq = raw["lastTerminalSeq"];
  const slot = raw["lastSlot"];
  if (
    typeof lastSeq !== "number" ||
    !Number.isSafeInteger(lastSeq) ||
    typeof pendingApprovalCount !== "number" ||
    typeof unresolvedOutcomeCount !== "number" ||
    typeof lastAttentionSeq !== "number" ||
    typeof lastTerminalSeq !== "number" ||
    typeof slot !== "string" ||
    !SLOT_STATES.has(slot as RuntimeSlotState)
  ) {
    throw new TaskStoreCorruptionError(filePath, "journal entry has invalid counters");
  }
  const activeRunId = raw["activeRunId"];
  if (activeRunId !== null && typeof activeRunId !== "string") {
    throw new TaskStoreCorruptionError(filePath, "journal entry has invalid activeRunId");
  }
  const lastErrorRaw = raw["lastError"];
  let lastError: TaskErrorSummary | null = null;
  if (lastErrorRaw === null) {
    lastError = null;
  } else if (typeof lastErrorRaw === "string") {
    // Legacy M1 journal entries stored a plain string; normalize to the
    // structured, sanitized summary on load.
    lastError = taskErrorSummaryFromLegacyString(lastErrorRaw);
  } else if (isRecord(lastErrorRaw)) {
    const code = sanitizeErrorCode(lastErrorRaw["code"]);
    const message = lastErrorRaw["message"];
    if (code === null || typeof message !== "string") {
      throw new TaskStoreCorruptionError(filePath, "journal entry has invalid lastError");
    }
    lastError = { code, message: sanitizeErrorMessage(message) };
  } else {
    throw new TaskStoreCorruptionError(filePath, "journal entry has invalid lastError");
  }
  const updatedAt = raw["updatedAt"];
  if (typeof updatedAt !== "string" || updatedAt.length === 0) {
    throw new TaskStoreCorruptionError(filePath, "journal entry has invalid updatedAt");
  }
  return {
    lastSeq,
    activeRunId,
    pendingApprovalCount: Math.max(0, pendingApprovalCount),
    unresolvedOutcomeCount: Math.max(0, unresolvedOutcomeCount),
    lastAttentionSeq,
    lastTerminalSeq,
    nonTerminalRun: raw["nonTerminalRun"] === true,
    pendingApproval: raw["pendingApproval"] === true,
    lastSlot: slot as RuntimeSlotState,
    lastError: lastError === null ? null : { ...lastError },
    updatedAt,
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function newProjectRecord(input: {
  projectId: string;
  root: string;
  baseBranch: string;
  now?: string;
}): ProjectRecord {
  const at = input.now ?? new Date().toISOString();
  return {
    schemaVersion: 1,
    projectId: input.projectId,
    root: input.root,
    baseBranch: input.baseBranch,
    createdAt: at,
    lastOpenedAt: at,
  };
}

export function newTaskId(): string {
  return `task-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
