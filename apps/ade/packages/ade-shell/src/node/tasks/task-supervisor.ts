/**
 * TaskSupervisor — the sole owner of per-task sidecar lifetimes (ADR-0004 §4).
 *
 * Invariants:
 *  - at most one live sidecar per task and at most `maxLiveSidecars` live
 *    sidecars (default 2, configurable 1..8);
 *  - LRU eviction of idle tasks only; a running/awaiting-approval task is never
 *    preempted;
 *  - `startRun` is rejected before building/sending `command.task.start` when
 *    no slot can be made available (no Canon write);
 *  - pause stops the sidecar cleanly (releasing the Canon lease) and keeps all
 *    files and task state; resume starts, verifies scope/Canon, replays,
 *    resubscribes;
 *  - startup restore order: selected, then attention tasks, then LRU; excess
 *    attention hints recover one at a time without exceeding the bound;
 *  - merge is fast-forward-only against exact confirmed heads;
 *  - notifications carry only task id, sanitized title and category.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  CommandPayloads,
  CommandType,
  EventEnvelope,
  VioletteError,
  StreamFrame,
} from "../../common/contracts";
import type {
  Backlog,
  CommandOutcome,
  ReviewDocument,
  RuntimeConnectionInfo,
} from "../../common/rpc";
import type {
  CommandOutputReadResult,
  CommandProposalReadResult,
} from "../../common/command-view-model";
import type { TaskSnapshot, ToolView } from "../../common/view-model";
import { CommandProposalReaderImpl } from "../command-proposal-reader";
import { CommandOutputReaderImpl } from "../command-output-reader";
import { emptyConnection, type RuntimeHostInfo } from "../runtime/host";
import {
  createTaskRuntimeHost,
  type TaskRuntimeHost,
  type TaskRuntimeHostCreateInput,
  type TaskRuntimeHostFactory,
} from "../runtime/task-host";
import type { RuntimeProviderConfig } from "../runtime/client-sdk-adapter";
import {
  FilesystemReviewSource,
  ReviewService,
  RuntimeHostReviewSource,
} from "../review-service";
import {
  TaskHostError,
  formatTaskErrorSummary,
  isTaskHostError,
  sanitizeErrorMessage,
  startupFailureFromError,
  taskErrorMessageOf,
  taskErrorSummaryFromLegacyString,
  taskErrorSummaryFromUnknown,
} from "./errors";
import { NodeGitPort, type TaskGitPort } from "./git-port";
import {
  assertSlotTransition,
  computeLifecycleState,
  lifecycleEffectiveConditions,
} from "./lifecycle";
import { TaskMetricsCache } from "./metrics";
import {
  classifyEventNotification,
  isTerminalRunEvent,
  sanitizeNotificationTitle,
} from "./notifications";
import { TaskStorageLayout } from "./storage-layout";
import { TaskStore, newProjectRecord, validateTitle } from "./task-store";
import type {
  MergeOutcome,
  MergeReadiness,
  MergeTaskInput,
  ProjectRecord,
  RemoveTaskInput,
  RuntimeSlotState,
  TaskActivation,
  TaskActivationReason,
  TaskCondition,
  TaskCounts,
  TaskErrorSummary,
  TaskJournalEntry,
  TaskMetricsView,
  TaskNotification,
  TaskRecord,
  TaskRegistryFile,
  TaskSummaryView,
  TaskUiCursor,
  TaskUnreadState,
  TaskView,
  TerminalOpenResult,
} from "./types";
import { WorktreeManager, type WorktreePreflight } from "./worktree-manager";

export interface TaskSupervisorOptions {
  stateDir: string;
  projectId: string;
  /** Canonical absolute project root. */
  projectRoot: string;
  /** Fixed base branch; resolved from the checked-out branch when omitted. */
  baseBranch?: string;
  maxLiveSidecars?: number;
  maxActiveTasks?: number;
  maxTotalTasks?: number;
  maxTaskDiskBytes?: number;
  canonSizeWarningBytes?: number;
  provider?: RuntimeProviderConfig | null;
  resourcesPath?: string;
  sidecarPath?: string;
  compositionPath?: string;
  restartDelayMs?: number;
  maxRestartDelayMs?: number;
  maxRestartAttempts?: number;
  hostFactory?: TaskRuntimeHostFactory;
  gitPort?: TaskGitPort;
  /** UI-only terminal escape hatch callback; host never runs commands itself. */
  openTerminal?: (input: {
    taskId: string;
    worktreePath: string;
  }) => Promise<boolean | void> | boolean | void;
  onNotification?: (notification: TaskNotification) => void;
  isWindowFocused?: () => boolean;
  focusedTaskId?: () => string | null;
  initialSelectedTaskId?: string | null;
  now?: () => Date;
}

interface TaskSlot {
  state: RuntimeSlotState;
  host: TaskRuntimeHost | null;
  connection: RuntimeConnectionInfo;
  lastError: TaskErrorSummary | null;
  lastErrorCode: string | null;
  /** True when the current failure is a typed pre-run startup refusal. */
  startupFailure: boolean;
  startPromise: Promise<void> | null;
  stopPromise: Promise<void> | null;
  lastSnapshot: TaskSnapshot | null;
  inFlightCommands: number;
  subscriptionOff: (() => Promise<void> | void) | null;
  conditions: TaskCondition[];
  knownSeq: number;
  lastAttentionSeq: number;
  lastTerminalSeq: number;
  journalTimer: ReturnType<typeof setTimeout> | null;
  generation: number;
}

interface WaitQueueEntry {
  taskId: string;
  requestedAt: number;
}

function localError(code: VioletteError["code"], message: string): CommandOutcome {
  return {
    ok: false,
    commandId: null,
    error: { code, message, retryable: false },
  };
}

function isRenderedEventForTask(event: EventEnvelope, taskId: string): boolean {
  return event.taskId === null || event.taskId === taskId;
}

function assertPositiveInt(value: number | undefined, fallback: number, name: string, min: number, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < min || resolved > max) {
    throw new TaskHostError(
      "INVALID_PARAMS",
      `${name} must be an integer between ${min} and ${max}`,
    );
  }
  return resolved;
}

function copyErrorSummary(error: TaskErrorSummary | null): TaskErrorSummary | null {
  return error === null ? null : { code: error.code, message: error.message };
}

/**
 * Admission half of a tool decision or explicit tool execution. The
 * supervisor serialization queue covers the durable admission (and starting an
 * approved execute request), never the awaited execution itself: a command may
 * run for minutes, and cancel, listing and other task commands must stay
 * responsive while it runs. Callers await `execution` (and resolve the
 * outcome) outside the serialization queue.
 */
export interface AdmittedToolDecision {
  /** The durable decision outcome (or the admission error). */
  decisionOutcome: CommandOutcome;
  /** The in-flight execute command for an approval; null when nothing executes. */
  execution: Promise<CommandOutcome> | null;
}

/** Admission half of an explicit tool execution (see `executeToolAdmitted`). */
export interface AdmittedToolExecution {
  /** The in-flight execute command; null when admission failed. */
  execution: Promise<CommandOutcome> | null;
  /** The admission error to return immediately when no execution started. */
  admissionError: CommandOutcome | null;
}

/** Await an admitted decision's execution (if any) outside the serialization queue. */
export async function finishAdmittedToolDecision(
  admitted: AdmittedToolDecision,
): Promise<CommandOutcome> {
  if (admitted.execution === null) return admitted.decisionOutcome;
  const executeOutcome = await admitted.execution;
  return executeOutcome.ok ? executeOutcome : admitted.decisionOutcome;
}

export class TaskSupervisor {
  readonly projectId: string;
  readonly limits: { maxLiveSidecars: number; maxActiveTasks: number; maxTotalTasks: number };
  readonly layout: TaskStorageLayout;
  readonly taskStore: TaskStore;
  readonly worktreeManager: WorktreeManager;
  readonly metrics: TaskMetricsCache;
  projectRecord: ProjectRecord;
  protected readonly options: TaskSupervisorOptions;
  protected readonly now: () => Date;
  protected readonly hostFactory: TaskRuntimeHostFactory;
  protected readonly git: TaskGitPort;
  protected readonly tasks = new Map<string, TaskRecord>();
  protected readonly slots = new Map<string, TaskSlot>();
  protected readonly journalEntries = new Map<string, TaskJournalEntry>();
  protected readonly uiCursors = new Map<string, TaskUiCursor>();
  protected readonly durableListeners = new Set<(event: EventEnvelope, taskId: string) => void>();
  protected readonly streamListeners = new Set<(frame: StreamFrame, taskId: string) => void>();
  protected readonly waitQueue: WaitQueueEntry[] = [];
  protected chain: Promise<void> = Promise.resolve();
  protected stopping = false;
  protected restorePromise: Promise<TaskView[]> | null = null;
  protected pumpScheduled = false;
  selectedTaskId: string | null;

  private constructor(options: TaskSupervisorOptions, projectRecord: ProjectRecord) {
    this.options = options;
    this.projectId = options.projectId;
    this.now = options.now ?? (() => new Date());
    const maxLiveSidecars = assertPositiveInt(options.maxLiveSidecars, 2, "maxLiveSidecars", 1, 8);
    const maxActiveTasks = assertPositiveInt(options.maxActiveTasks, 20, "maxActiveTasks", 1, 10_000);
    const maxTotalTasks = assertPositiveInt(options.maxTotalTasks, 100, "maxTotalTasks", maxActiveTasks, 100_000);
    this.limits = { maxLiveSidecars, maxActiveTasks, maxTotalTasks };
    this.layout = new TaskStorageLayout({
      stateDir: options.stateDir,
      projectId: options.projectId,
      projectRoot: options.projectRoot,
    });
    this.taskStore = new TaskStore({
      stateDir: options.stateDir,
      projectId: options.projectId,
      layout: this.layout,
      now: () => this.now().toISOString(),
    });
    this.git = options.gitPort ?? new NodeGitPort();
    this.worktreeManager = new WorktreeManager({ git: this.git });
    this.metrics = new TaskMetricsCache({
      ...(options.maxTaskDiskBytes === undefined
        ? {}
        : { diskWarningBytes: options.maxTaskDiskBytes }),
      ...(options.canonSizeWarningBytes === undefined
        ? {}
        : { canonWarningBytes: options.canonSizeWarningBytes }),
      now: this.now,
    });
    this.hostFactory =
      options.hostFactory ??
      (input => createTaskRuntimeHost(input));
    this.projectRecord = projectRecord;
    this.selectedTaskId = options.initialSelectedTaskId ?? null;
  }

  /** Create and initialize a supervisor (loads registry, project record, hints). */
  static async create(options: TaskSupervisorOptions): Promise<TaskSupervisor> {
    const root = path.resolve(options.projectRoot);
    if (!fs.existsSync(root)) {
      throw new TaskHostError("INVALID_PARAMS", `project root does not exist: ${root}`);
    }
    if (!fs.statSync(root).isDirectory()) {
      throw new TaskHostError("INVALID_PARAMS", `project root is not a directory: ${root}`);
    }
    const canonicalRoot = fs.realpathSync.native(root);
    const nowIso = (options.now ?? (() => new Date()))().toISOString();
    const layout = new TaskStorageLayout({
      stateDir: options.stateDir,
      projectId: options.projectId,
      projectRoot: canonicalRoot,
    });
    const probeStore = new TaskStore({
      stateDir: options.stateDir,
      projectId: options.projectId,
      layout,
      now: () => (options.now ?? (() => new Date()))().toISOString(),
    });
    const git = options.gitPort ?? new NodeGitPort();
    if (!(await git.isGitRepository(canonicalRoot))) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        "the opened project is not a Git repository",
      );
    }
    let record = await probeStore.loadProject();
    if (record !== null) {
      const sameRoot =
        process.platform === "win32"
          ? path.resolve(record.root).toLowerCase() === canonicalRoot.toLowerCase()
          : path.resolve(record.root) === canonicalRoot;
      if (!sameRoot) {
        throw new TaskHostError(
          "TASK_STATE_CONFLICT",
          "project task storage belongs to a different project root",
        );
      }
      if (options.baseBranch !== undefined && options.baseBranch !== record.baseBranch) {
        throw new TaskHostError(
          "INVALID_PARAMS",
          `project base branch is fixed at '${record.baseBranch}'; cannot change to '${options.baseBranch}'`,
        );
      }
      record = { ...record, root: canonicalRoot, lastOpenedAt: nowIso };
      await probeStore.saveProject(record);
    } else {
      const current = await git.currentBranch(canonicalRoot);
      if (current === null) {
        throw new TaskHostError(
          "TASK_STATE_CONFLICT",
          "the project root is in detached-HEAD state; cannot register a base branch",
        );
      }
      const baseBranch = options.baseBranch ?? current;
      if (!(await git.branchExists(canonicalRoot, baseBranch))) {
        throw new TaskHostError(
          "INVALID_PARAMS",
          `project base branch '${baseBranch}' does not exist`,
        );
      }
      record = newProjectRecord({
        projectId: options.projectId,
        root: canonicalRoot,
        baseBranch,
        now: nowIso,
      });
      await probeStore.saveProject(record);
    }

    const supervisor = new TaskSupervisor({ ...options, projectRoot: canonicalRoot }, record);
    await supervisor.loadState();
    return supervisor;
  }

  protected async loadState(): Promise<void> {
    const registry = await this.taskStore.load(this.projectId);
    for (const task of registry.tasks) {
      this.tasks.set(task.taskId, task);
    }
    const journal = await this.taskStore.loadJournal();
    for (const [taskId, entry] of Object.entries(journal.tasks)) {
      this.journalEntries.set(taskId, entry);
      const slot = this.slotFor(taskId);
      slot.knownSeq = entry.lastSeq;
      slot.lastAttentionSeq = entry.lastAttentionSeq;
      slot.lastTerminalSeq = entry.lastTerminalSeq;
      slot.lastError = copyErrorSummary(entry.lastError);
      slot.lastErrorCode = entry.lastError?.code ?? null;
      slot.startupFailure = entry.lastError?.code === "CANON_LOCKED";
      slot.conditions = [];
    }
    const ui = await this.taskStore.loadUiState();
    for (const [taskId, cursor] of Object.entries(ui.tasks)) {
      this.uiCursors.set(taskId, cursor);
    }
  }

  // ------------------------------------------------------------- utilities

  protected serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.chain.then(operation, operation);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  protected task(taskId: string): TaskRecord {
    const record = this.tasks.get(taskId);
    if (record === undefined) {
      throw new TaskHostError("TASK_NOT_FOUND", `task '${taskId}' was not found`);
    }
    return record;
  }

  protected allTasks(): TaskRecord[] {
    return [...this.tasks.values()];
  }

  protected others(taskId: string): TaskRecord[] {
    return this.allTasks().filter(task => task.taskId !== taskId);
  }

  protected slotFor(taskId: string): TaskSlot {
    let slot = this.slots.get(taskId);
    if (slot === undefined) {
      slot = {
        state: "cold",
        host: null,
        connection: emptyConnection(),
        lastError: null,
        lastErrorCode: null,
        startupFailure: false,
        startPromise: null,
        stopPromise: null,
        lastSnapshot: null,
        inFlightCommands: 0,
        subscriptionOff: null,
        conditions: [],
        knownSeq: -1,
        lastAttentionSeq: -1,
        lastTerminalSeq: -1,
        journalTimer: null,
        generation: 0,
      };
      this.slots.set(taskId, slot);
    }
    return slot;
  }

  protected slotStateOf(taskId: string): RuntimeSlotState {
    const slot = this.slots.get(taskId);
    if (slot === undefined) return "cold";
    if (slot.host === null) {
      return slot.state === "failed" ? "failed" : "cold";
    }
    const status = slot.host.connectionInfo.status;
    if (status === "ready") return "live";
    if (status === "failed") return "failed";
    if (status === "starting" || status === "restarting" || status === "not-started") {
      return "starting";
    }
    if (status === "stopped") return slot.state === "stopping" ? "stopping" : "cold";
    return slot.state;
  }

  protected isLiveSlot(slot: TaskSlot): boolean {
    if (slot.host === null) return false;
    const state = slot.state;
    if (state === "live" || state === "starting" || state === "stopping") {
      const status = slot.host.connectionInfo.status;
      return status !== "failed" && status !== "stopped";
    }
    return false;
  }

  protected liveSlotCount(): number {
    let count = 0;
    for (const [taskId, slot] of this.slots) {
      if (this.isLiveSlot(slot)) count += 1;
      void taskId;
    }
    return count;
  }

  protected snapshotOf(taskId: string): TaskSnapshot | null {
    const slot = this.slots.get(taskId);
    if (slot === undefined) return null;
    if (slot.host !== null) {
      const snapshot = slot.host.snapshot();
      if (snapshot.lastSeq >= 0) return snapshot;
      if (slot.lastSnapshot !== null) return slot.lastSnapshot;
      return snapshot;
    }
    return slot.lastSnapshot;
  }

  protected countsFor(record: TaskRecord): TaskCounts {
    const slot = this.slots.get(record.taskId);
    const journal = this.journalEntries.get(record.taskId);
    const snapshot = this.snapshotOf(record.taskId);
    if (snapshot !== null && snapshot.lastSeq >= 0) {
      const run = snapshot.currentRun;
      const active =
        run !== null &&
        (run.phase === "running" || run.phase === "blocked" || run.phase === "cancelling")
          ? run.runId
          : null;
      return {
        lastSeq: snapshot.lastSeq,
        activeRunId: active,
        pendingApprovalCount: snapshot.pendingApprovals.length,
        unresolvedOutcomeCount: snapshot.unresolvedOutcomes.length,
      };
    }
    if (journal !== undefined) {
      return {
        lastSeq: journal.lastSeq,
        activeRunId: journal.activeRunId,
        pendingApprovalCount: journal.pendingApprovalCount,
        unresolvedOutcomeCount: journal.unresolvedOutcomeCount,
      };
    }
    void slot;
    return {
      lastSeq: -1,
      activeRunId: null,
      pendingApprovalCount: 0,
      unresolvedOutcomeCount: 0,
    };
  }

  protected conditionsFor(
    record: TaskRecord,
    preflight?: WorktreePreflight,
  ): TaskCondition[] {
    const slot = this.slots.get(record.taskId);
    const base =
      preflight?.conditions ??
      (slot !== undefined && slot.conditions.length > 0
        ? slot.conditions
        : this.worktreeManager.cachedConditions(record.taskId));
    const counts = this.countsFor(record);
    return lifecycleEffectiveConditions(base, {
      activeRun: counts.activeRunId !== null,
      unresolved: counts.unresolvedOutcomeCount > 0,
      canonLocked: slot?.lastErrorCode === "CANON_LOCKED",
      // A typed startup refusal before any run exists is surfaced through its
      // typed cause/condition (`canon_locked`, or `lastError`) and the failed
      // slot, not as a generic `runtime_failed` condition.
      runtimeFailed: this.slotStateOf(record.taskId) === "failed" && slot?.startupFailure !== true,
    });
  }

  protected buildRuntimeView(record: TaskRecord): {
    slot: RuntimeSlotState;
    sidecarPid: number | null;
    connection: RuntimeConnectionInfo;
  } {
    const slot = this.slots.get(record.taskId);
    const state = this.slotStateOf(record.taskId);
    const connection =
      slot?.host !== undefined && slot.host !== null
        ? slot.host.connectionInfo
        : slot?.connection ?? emptyConnection();
    return {
      slot: state,
      sidecarPid: state === "live" ? connection.pid : null,
      connection,
    };
  }

  protected buildTaskView(record: TaskRecord, preflight?: WorktreePreflight): TaskView {
    return {
      record: { ...record },
      runtime: this.buildRuntimeView(record),
      conditions: this.conditionsFor(record, preflight),
      counts: this.countsFor(record),
    };
  }

  protected async preflightSafe(record: TaskRecord): Promise<WorktreePreflight> {
    let preflight: WorktreePreflight;
    try {
      preflight = await this.worktreeManager.preflight(record, this.projectRecord);
    } catch (error) {
      preflight = {
        conditions: ["storage_invalid"],
        unavailable: true,
        dirty: false,
        worktreeExists: false,
        info: null,
        observedWorktreePath: null,
        status: null,
        branchHead: null,
        baseCommit: record.baseCommit,
        projectBaseHead: null,
        baseAncestor: null,
        diverged: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    try {
      this.layout.assertValid(record, this.others(record.taskId));
    } catch (error) {
      if (!preflight.conditions.includes("storage_invalid")) {
        preflight.conditions = [...preflight.conditions, "storage_invalid"];
      }
      preflight.unavailable = true;
      preflight.detail = error instanceof Error ? error.message : String(error);
    }
    const slot = this.slots.get(record.taskId);
    if (slot !== undefined) slot.conditions = [...preflight.conditions];
    return preflight;
  }

  protected async touchTaskUnlocked(taskId: string): Promise<TaskRecord> {
    const record = this.task(taskId);
    const updated = await this.taskStore.touchTask(taskId, this.now().toISOString());
    this.tasks.set(taskId, updated);
    void record;
    return updated;
  }

  protected journalEntryFor(taskId: string): TaskJournalEntry {
    const existing = this.journalEntries.get(taskId);
    if (existing !== undefined) return existing;
    const slot = this.slotFor(taskId);
    return {
      lastSeq: Math.max(slot.knownSeq, -1),
      activeRunId: null,
      pendingApprovalCount: 0,
      unresolvedOutcomeCount: 0,
      lastAttentionSeq: slot.lastAttentionSeq,
      lastTerminalSeq: slot.lastTerminalSeq,
      nonTerminalRun: false,
      pendingApproval: false,
      lastSlot: "cold",
      lastError: copyErrorSummary(slot.lastError),
      updatedAt: this.now().toISOString(),
    };
  }

  protected buildJournalEntry(taskId: string): TaskJournalEntry {
    const record = this.tasks.get(taskId);
    const slot = this.slotFor(taskId);
    const existing = this.journalEntries.get(taskId);
    const snapshot = this.snapshotOf(taskId);
    const counts =
      record !== undefined
        ? this.countsFor(record)
        : {
            lastSeq: existing?.lastSeq ?? -1,
            activeRunId: existing?.activeRunId ?? null,
            pendingApprovalCount: existing?.pendingApprovalCount ?? 0,
            unresolvedOutcomeCount: existing?.unresolvedOutcomeCount ?? 0,
          };
    const snapshotSeq = snapshot !== null && snapshot.lastSeq >= 0 ? snapshot.lastSeq : -1;
    const lastSeq = Math.max(snapshotSeq, slot.knownSeq, existing?.lastSeq ?? -1);
    const pendingApproval =
      counts.pendingApprovalCount > 0 ||
      (snapshot !== null &&
        Object.values(snapshot.tools).some(
          tool => tool.phase === "awaiting_approval" || tool.phase === "approved",
        ));
    const nonTerminalRun = counts.activeRunId !== null;
    return {
      lastSeq,
      activeRunId: counts.activeRunId,
      pendingApprovalCount: counts.pendingApprovalCount,
      unresolvedOutcomeCount: counts.unresolvedOutcomeCount,
      lastAttentionSeq: slot.lastAttentionSeq,
      lastTerminalSeq: slot.lastTerminalSeq,
      nonTerminalRun,
      pendingApproval,
      lastSlot: this.slotStateOf(taskId),
      lastError: copyErrorSummary(slot.lastError),
      updatedAt: this.now().toISOString(),
    };
  }

  protected updateJournal(taskId: string, immediate: boolean): void {
    const entry = this.buildJournalEntry(taskId);
    this.journalEntries.set(taskId, entry);
    const slot = this.slotFor(taskId);
    if (immediate) {
      if (slot.journalTimer !== null) {
        clearTimeout(slot.journalTimer);
        slot.journalTimer = null;
      }
      void this.taskStore.saveJournalEntry(taskId, entry).catch(() => undefined);
      return;
    }
    if (slot.journalTimer !== null) return;
    slot.journalTimer = setTimeout(() => {
      slot.journalTimer = null;
      const latest = this.journalEntries.get(taskId);
      if (latest === undefined) return;
      void this.taskStore.saveJournalEntry(taskId, latest).catch(() => undefined);
    }, 100);
    slot.journalTimer.unref?.();
  }

  protected async flushJournal(taskId: string): Promise<void> {
    const slot = this.slots.get(taskId);
    if (slot !== undefined && slot.journalTimer !== null) {
      clearTimeout(slot.journalTimer);
      slot.journalTimer = null;
    }
    const entry = this.buildJournalEntry(taskId);
    this.journalEntries.set(taskId, entry);
    await this.taskStore.saveJournalEntry(taskId, entry).catch(() => undefined);
  }

  protected unreadStateFor(record: TaskRecord): TaskUnreadState {
    const cursor = this.uiCursors.get(record.taskId) ?? {
      lastViewedSeq: -1,
      lastNotifiedSeq: -1,
    };
    const entry = this.journalEntries.get(record.taskId);
    const counts = this.countsFor(record);
    const lastAttentionSeq = entry?.lastAttentionSeq ?? -1;
    const lastTerminalSeq = entry?.lastTerminalSeq ?? -1;
    const terminalSinceViewed = lastTerminalSeq > cursor.lastViewedSeq;
    const pendingWithoutSeq =
      lastAttentionSeq === -1 &&
      (counts.pendingApprovalCount > 0 || counts.unresolvedOutcomeCount > 0);
    const unread =
      lastAttentionSeq > cursor.lastViewedSeq || terminalSinceViewed || pendingWithoutSeq;
    return {
      unread,
      pendingApprovalCount: counts.pendingApprovalCount,
      unresolvedOutcomeCount: counts.unresolvedOutcomeCount,
      terminalSinceViewed,
      lastViewedSeq: cursor.lastViewedSeq,
      lastNotifiedSeq: cursor.lastNotifiedSeq,
    };
  }

  // ---------------------------------------------------------- public views

  async listTasks(): Promise<TaskView[]> {
    const records = this.allTasks();
    const views: TaskView[] = [];
    for (const record of records) {
      if (!this.tasks.has(record.taskId)) continue;
      const preflight = await this.preflightSafe(record);
      const current = this.tasks.get(record.taskId) ?? record;
      views.push(this.buildTaskView(current, preflight));
    }
    return views;
  }

  async getTask(taskId: string): Promise<TaskView | null> {
    const record = this.tasks.get(taskId);
    if (record === undefined) return null;
    const preflight = await this.preflightSafe(record);
    return this.buildTaskView(record, preflight);
  }

  async listTaskSummaries(): Promise<TaskSummaryView[]> {
    const records = this.allTasks();
    const summaries: TaskSummaryView[] = [];
    for (const record of records) {
      if (!this.tasks.has(record.taskId)) continue;
      const summariesForTask = await this.summaryFor(record);
      summaries.push(summariesForTask);
    }
    return summaries;
  }

  async getTaskSummary(taskId: string): Promise<TaskSummaryView | null> {
    const record = this.tasks.get(taskId);
    if (record === undefined) return null;
    return this.summaryFor(record);
  }

  protected async summaryFor(record: TaskRecord): Promise<TaskSummaryView> {
    const preflight = await this.preflightSafe(record);
    const view = this.buildTaskView(record, preflight);
    let metrics: TaskMetricsView;
    try {
      metrics = await this.metrics.get(record, this.layout);
    } catch {
      metrics = {
        disk: {
          worktreeBytes: 0,
          canonBytes: 0,
          blobBytes: 0,
          otherBytes: 0,
          totalBytes: 0,
          measuredAt: this.now().toISOString(),
          partial: true,
        },
        canonSizeBytes: 0,
        canonWarning: false,
        diskWarning: false,
      };
    }
    const snapshot = this.snapshotOf(record.taskId);
    const effectiveState = computeLifecycleState({
      record,
      slot: view.runtime.slot,
      conditions: view.conditions,
      counts: view.counts,
      runPhase: snapshot?.currentRun?.phase ?? null,
    });
    const merge = await this.mergeReadinessFor(record, preflight);
    const slot = this.slots.get(record.taskId);
    return {
      record: view.record,
      runtime: view.runtime,
      conditions: view.conditions,
      counts: view.counts,
      metrics,
      unread: this.unreadStateFor(record),
      merge,
      effectiveState,
      lastError: copyErrorSummary(
        slot?.lastError ?? this.journalEntries.get(record.taskId)?.lastError ?? null,
      ),
    };
  }

  // ----------------------------------------------------------- task create

  createTask(input: { title: string }): Promise<TaskView> {
    return this.serialize(() => this.createTaskUnlocked(input.title));
  }

  protected async createTaskUnlocked(titleInput: string): Promise<TaskView> {
    if (this.stopping) {
      throw new TaskHostError("TASK_STATE_CONFLICT", "task supervisor is stopped");
    }
    const title = validateTitle(titleInput);
    // Count limits are enforced before any Git mutation.
    const activeCount = this.allTasks().filter(task => task.state === "active").length;
    const totalCount = this.tasks.size;
    if (activeCount >= this.limits.maxActiveTasks) {
      throw new TaskHostError(
        "TASK_LIMIT_REACHED",
        `active task limit reached (${this.limits.maxActiveTasks})`,
      );
    }
    if (totalCount >= this.limits.maxTotalTasks) {
      throw new TaskHostError(
        "TASK_LIMIT_REACHED",
        `total task limit reached (${this.limits.maxTotalTasks})`,
      );
    }
    if (!(await this.git.isGitRepository(this.projectRecord.root))) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        "the opened project is not a Git repository",
      );
    }
    const baseCommit = await this.worktreeManager.resolveBaseBranchHead(
      this.projectRecord.root,
      this.projectRecord.baseBranch,
    );
    let taskId: string | null = null;
    let record: TaskRecord | null = null;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `task-${randomBytes(8).toString("hex")}`;
      const branchName = `violette/${candidate}`;
      if (this.tasks.has(candidate)) continue;
      if (await this.git.branchExists(this.projectRecord.root, branchName)) continue;
      const storageDir = this.layout.taskRoot(candidate);
      const worktreePath = path.join(storageDir, "worktree");
      if (fs.existsSync(storageDir) || fs.existsSync(worktreePath)) continue;
      const at = this.now().toISOString();
      const candidateRecord: TaskRecord = {
        taskId: candidate,
        title,
        baseCommit,
        branchName,
        worktreePath,
        canonBranchId: candidate,
        storageDir,
        state: "active",
        createdAt: at,
        lastActiveAt: at,
        archivedAt: null,
      };
      try {
        this.layout.assertValid(candidateRecord, this.allTasks());
      } catch (error) {
        throw new TaskHostError(
          "TASK_WORKTREE_INVALID",
          error instanceof Error ? error.message : String(error),
        );
      }
      taskId = candidate;
      record = candidateRecord;
      break;
    }
    if (taskId === null || record === null) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        "could not allocate a unique task id/branch",
      );
    }
    const paths = this.layout.pathsFor(record);
    await fs.promises.mkdir(paths.storageRoot, { recursive: true });
    await fs.promises.mkdir(paths.canonDir, { recursive: true });
    await fs.promises.mkdir(paths.blobDir, { recursive: true });
    await this.worktreeManager.createTaskWorktree({
      projectRoot: this.projectRecord.root,
      baseBranch: this.projectRecord.baseBranch,
      baseCommit,
      record,
    });
    try {
      const updated = await this.taskStore.update(this.projectId, file => ({
        ...file,
        tasks: [...file.tasks, record!],
      }));
      this.tasks.clear();
      for (const task of updated.tasks) this.tasks.set(task.taskId, task);
    } catch (error) {
      // Only the just-created clean worktree is rolled back; no branch
      // deletion and no deletion of user work.
      await this.worktreeManager
        .rollbackCreation(this.projectRecord.root, record)
        .catch(() => undefined);
      throw error;
    }
    const slot = this.slotFor(taskId);
    slot.knownSeq = -1;
    slot.lastAttentionSeq = -1;
    slot.lastTerminalSeq = -1;
    slot.conditions = [];
    this.updateJournal(taskId, true);
    return this.buildTaskView(record);
  }

  // --------------------------------------------------------- archive/remove

  archiveTask(taskId: string): Promise<TaskView> {
    return this.serialize(() => this.archiveTaskUnlocked(taskId));
  }

  protected async archiveTaskUnlocked(taskId: string): Promise<TaskView> {
    const record = this.task(taskId);
    if (record.state === "archived") {
      throw new TaskHostError("TASK_STATE_CONFLICT", "task is already archived");
    }
    const slot = this.slots.get(taskId);
    const counts = this.countsFor(record);
    const snapshot = this.snapshotOf(taskId);
    const runPhase = snapshot?.currentRun?.phase ?? null;
    const activeRun =
      counts.activeRunId !== null ||
      runPhase === "running" ||
      runPhase === "blocked" ||
      runPhase === "cancelling" ||
      this.journalEntries.get(taskId)?.nonTerminalRun === true;
    if (activeRun) {
      throw new TaskHostError(
        "TASK_STATE_CONFLICT",
        "cannot archive a task with a non-terminal run; cancel or finish the run first",
      );
    }
    if ((slot?.inFlightCommands ?? 0) > 0) {
      throw new TaskHostError(
        "TASK_STATE_CONFLICT",
        "cannot archive a task with an in-flight command",
      );
    }
    if (counts.pendingApprovalCount > 0) {
      throw new TaskHostError(
        "TASK_STATE_CONFLICT",
        "cannot archive a task with a pending approval or execution",
      );
    }
    if (slot !== undefined && slot.host !== null) {
      await this.stopSlotUnlocked(taskId, "archive");
    }
    const updated = await this.taskStore.archiveTask(taskId, this.now().toISOString());
    this.tasks.set(taskId, updated);
    this.updateJournal(taskId, true);
    await this.flushJournal(taskId);
    const preflight = await this.preflightSafe(updated);
    return this.buildTaskView(updated, preflight);
  }

  unarchiveTask(taskId: string): Promise<TaskView> {
    return this.serialize(() => this.unarchiveTaskUnlocked(taskId));
  }

  protected async unarchiveTaskUnlocked(taskId: string): Promise<TaskView> {
    const record = this.task(taskId);
    if (record.state !== "archived") {
      throw new TaskHostError("TASK_STATE_CONFLICT", "task is already active");
    }
    const preflight = await this.preflightSafe(record);
    if (preflight.unavailable) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        `cannot unarchive task: ${preflight.conditions.join(", ")}`,
      );
    }
    const updated = await this.taskStore.unarchiveTask(taskId, this.now().toISOString());
    this.tasks.set(taskId, updated);
    this.updateJournal(taskId, true);
    return this.buildTaskView(updated, preflight);
  }

  async removeTask(input: RemoveTaskInput): Promise<void> {
    void input;
    throw new TaskHostError(
      "TASK_STATE_CONFLICT",
      "task removal is not available in v0.3.0; archive the task instead",
    );
  }

  // ------------------------------------------------------------- activation

  activate(taskId: string, reason: TaskActivationReason): Promise<TaskActivation> {
    return this.serialize(() => this.activateUnlocked(taskId, reason, true));
  }

  protected async activateUnlocked(
    taskId: string,
    reason: TaskActivationReason,
    allowQueue: boolean,
  ): Promise<TaskActivation> {
    if (this.stopping) {
      throw new TaskHostError("TASK_STATE_CONFLICT", "task supervisor is stopped");
    }
    let record = this.task(taskId);
    if (record.state === "archived") {
      throw new TaskHostError("TASK_ARCHIVED", `task '${taskId}' is archived`);
    }
    const existing = this.slotFor(taskId);
    if (existing.host !== null) {
      const state = this.slotStateOf(taskId);
      if (state === "live") {
        record = await this.touchTaskUnlocked(taskId);
        return { state: "live", runtime: this.buildRuntimeView(record) };
      }
      if (state === "starting" || state === "stopping") {
        if (state === "starting") {
          try {
            await existing.host.start();
          } catch (error) {
            return this.failStartUnlocked(taskId, error);
          }
          if (this.slotStateOf(taskId) === "live") {
            record = await this.touchTaskUnlocked(taskId);
            await this.refreshSlotAfterStart(taskId);
            return { state: "live", runtime: this.buildRuntimeView(record) };
          }
        }
        // A stopping host cannot be started concurrently.
        if (this.slotStateOf(taskId) !== "live") {
          return { state: "waiting", reason: "concurrency_limit", queuePosition: 0 };
        }
      }
      if (this.slotStateOf(taskId) === "failed" || this.slotStateOf(taskId) === "cold") {
        await this.disposeHostUnlocked(taskId);
      }
    }

    const preflight = await this.preflightSafe(record);
    existing.conditions = [...preflight.conditions];
    if (preflight.unavailable) {
      return { state: "blocked", conditions: this.conditionsFor(record, preflight) };
    }

    if (this.liveSlotCount() >= this.limits.maxLiveSidecars) {
      const idleSlots = [...this.slots.entries()]
        .filter(
          ([id, slot]) =>
            id !== taskId && this.isLiveSlot(slot) && this.slotStateOf(id) === "live" && this.isIdle(id),
        )
        .sort((left, right) => {
          const leftTask = this.tasks.get(left[0]);
          const rightTask = this.tasks.get(right[0]);
          const leftTime = leftTask?.lastActiveAt ?? "";
          const rightTime = rightTask?.lastActiveAt ?? "";
          if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
          return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
        });
      const evictable = idleSlots[0];
      if (evictable === undefined) {
        if (reason === "focus" && allowQueue) {
          const existingIndex = this.waitQueue.findIndex(entry => entry.taskId === taskId);
          if (existingIndex >= 0) {
            return {
              state: "waiting",
              reason: "concurrency_limit",
              queuePosition: existingIndex + 1,
            };
          }
          this.waitQueue.push({ taskId, requestedAt: Date.now() });
          return {
            state: "waiting",
            reason: "concurrency_limit",
            queuePosition: this.waitQueue.length,
          };
        }
        return { state: "waiting", reason: "concurrency_limit", queuePosition: 0 };
      }
      await this.pauseTaskUnlocked(evictable[0], "lru_evict");
    }

    return this.startTaskHostUnlocked(taskId, reason);
  }

  protected async startTaskHostUnlocked(
    taskId: string,
    _reason: TaskActivationReason,
  ): Promise<TaskActivation> {
    let record = this.task(taskId);
    const slot = this.slotFor(taskId);
    const previousState = this.slotStateOf(taskId);
    if (slot.host !== null) {
      await this.disposeHostUnlocked(taskId);
    }
    if (previousState !== "starting") {
      try {
        assertSlotTransition(previousState === "live" ? "cold" : previousState, "starting");
      } catch {
        // failed -> starting and cold -> starting are legal; a computed
        // "starting" from a dead host is normalized below.
      }
    }
    slot.state = "starting";
    slot.generation += 1;
    const generation = slot.generation;
    slot.lastError = null;
    slot.lastErrorCode = null;
    slot.startupFailure = false;
    slot.startPromise = null;
    let paths;
    try {
      paths = this.layout.pathsFor(record);
      this.layout.assertValid(record, this.others(taskId));
    } catch (error) {
      slot.state = "failed";
      slot.lastError = {
        code: "STORAGE_INVALID",
        message: sanitizeErrorMessage(taskErrorMessageOf(error)),
      };
      slot.lastErrorCode = "STORAGE_INVALID";
      slot.startupFailure = false;
      this.updateJournal(taskId, true);
      return { state: "blocked", conditions: this.conditionsFor(record) };
    }
    let host: TaskRuntimeHost;
    try {
      const input: TaskRuntimeHostCreateInput = {
        projectId: this.projectId,
        task: record,
        paths,
        stateDir: this.options.stateDir,
        provider: this.options.provider ?? null,
        ...(this.options.resourcesPath === undefined
          ? {}
          : { resourcesPath: this.options.resourcesPath }),
        ...(this.options.sidecarPath === undefined
          ? {}
          : { sidecarPath: this.options.sidecarPath }),
        ...(this.options.compositionPath === undefined
          ? {}
          : { compositionPath: this.options.compositionPath }),
        ...(this.options.restartDelayMs === undefined
          ? {}
          : { restartDelayMs: this.options.restartDelayMs }),
        ...(this.options.maxRestartDelayMs === undefined
          ? {}
          : { maxRestartDelayMs: this.options.maxRestartDelayMs }),
        ...(this.options.maxRestartAttempts === undefined
          ? {}
          : { maxRestartAttempts: this.options.maxRestartAttempts }),
      };
      host = this.hostFactory(input);
    } catch (error) {
      this.recordStartFailure(slot, error);
      this.updateJournal(taskId, true);
      return { state: "blocked", conditions: this.conditionsFor(record) };
    }
    slot.host = host;
    slot.connection = host.connectionInfo;
    const knownSeq = slot.knownSeq;
    const subscription = await host
      .subscribe(knownSeq, {
        onEvent: event => this.handleTaskEvent(taskId, generation, event),
        onStream: frame => this.handleTaskStream(taskId, generation, frame),
        onConnection: info => this.handleTaskConnection(taskId, generation, info),
      })
      .catch(() => null);
    slot.subscriptionOff = subscription === null ? null : () => subscription.unsubscribe();
    try {
      slot.startPromise = host.start();
      await slot.startPromise;
      slot.startPromise = null;
    } catch (error) {
      slot.startPromise = null;
      return this.failStartUnlocked(taskId, error);
    }
    const initialized = host.initializedScope;
    if (
      initialized === null ||
      initialized.projectId !== this.projectId ||
      initialized.taskId !== taskId ||
      initialized.branchId !== record.canonBranchId
    ) {
      return this.failStartUnlocked(
        taskId,
        new TaskHostError(
          "TASK_STATE_CONFLICT",
          "sidecar initialized for another task scope; failing the task",
        ),
      );
    }
    slot.state = "live";
    slot.connection = host.connectionInfo;
    slot.lastError = null;
    slot.lastErrorCode = null;
    slot.startupFailure = false;
    await waitForReplay(host);
    record = await this.touchTaskUnlocked(taskId);
    await this.refreshSlotAfterStart(taskId);
    return { state: "live", runtime: this.buildRuntimeView(record) };
  }

  protected async refreshSlotAfterStart(taskId: string): Promise<void> {
    const slot = this.slotFor(taskId);
    if (slot.host === null) return;
    await waitForReplay(slot.host);
    const snapshot = slot.host.snapshot();
    if (snapshot.lastSeq >= 0) slot.lastSnapshot = snapshot;
    this.updateJournal(taskId, true);
  }

  protected recordStartFailure(slot: TaskSlot, error: unknown): TaskErrorSummary {
    const startup = startupFailureFromError(error);
    slot.state = "failed";
    if (startup !== null) {
      const summary: TaskErrorSummary = { code: startup.code, message: startup.message };
      slot.lastError = summary;
      slot.lastErrorCode = summary.code;
      slot.startupFailure = true;
      if (summary.code === "CANON_LOCKED" && !slot.conditions.includes("canon_locked")) {
        slot.conditions = [...slot.conditions, "canon_locked"];
      }
      return summary;
    }
    const summary = taskErrorSummaryFromUnknown(error);
    slot.lastError = summary;
    slot.lastErrorCode = summary.code;
    slot.startupFailure = false;
    return summary;
  }

  protected async failStartUnlocked(
    taskId: string,
    error: unknown,
  ): Promise<TaskActivation> {
    const slot = this.slotFor(taskId);
    const summary = this.recordStartFailure(slot, error);
    const host = slot.host;
    const off = slot.subscriptionOff;
    slot.subscriptionOff = null;
    if (host !== null) {
      try {
        await host.stop();
      } catch {
        // The child is stopped/killed by the host; recovery relies on Canon.
      }
      slot.connection = {
        ...host.connectionInfo,
        status: "failed",
        pid: null,
        lastError: formatTaskErrorSummary(summary),
      };
    }
    if (off !== null) {
      try {
        await off();
      } catch {
        // Ignore.
      }
    }
    slot.host = null;
    this.updateJournal(taskId, true);
    const record = this.task(taskId);
    return { state: "blocked", conditions: this.conditionsFor(record) };
  }

  protected async disposeHostUnlocked(taskId: string): Promise<void> {
    const slot = this.slotFor(taskId);
    const host = slot.host;
    const off = slot.subscriptionOff;
    slot.host = null;
    slot.subscriptionOff = null;
    if (host !== null) {
      try {
        await host.stop();
      } catch {
        // Best effort; waitForExit is inside stop.
      }
      slot.connection = { ...host.connectionInfo, status: "stopped", pid: null };
    }
    if (off !== null) {
      try {
        await off();
      } catch {
        // Ignore.
      }
    }
    slot.state = "cold";
  }

  // ------------------------------------------------------------- slot stop

  protected async stopSlotUnlocked(taskId: string, _reason: string): Promise<void> {
    const slot = this.slots.get(taskId);
    if (slot === undefined) return;
    const host = slot.host;
    if (host === null) {
      slot.state = "cold";
      return;
    }
    slot.state = "stopping";
    const snapshot = host.snapshot();
    if (snapshot.lastSeq >= 0) slot.lastSnapshot = snapshot;
    const infoBefore = host.connectionInfo;
    try {
      await host.stop();
    } finally {
      const off = slot.subscriptionOff;
      slot.subscriptionOff = null;
      slot.host = null;
      slot.state = "cold";
      slot.connection = {
        ...infoBefore,
        status: "stopped",
        pid: null,
        lastError: formatTaskErrorSummary(slot.lastError),
      };
      if (off !== null) {
        try {
          await off();
        } catch {
          // Ignore.
        }
      }
      this.updateJournal(taskId, true);
      await this.flushJournal(taskId);
    }
  }

  /**
   * Pause one task: allowed only when the task is live and idle (no active or
   * non-terminal run, no pending approval/execution, no unresolved mutation,
   * no in-flight command). Otherwise TASK_STATE_CONFLICT without stopping the
   * sidecar. LRU eviction uses the same `isIdle` predicate.
   */
  pauseTask(taskId: string): Promise<TaskSummaryView> {
    return this.serialize(() => this.pauseTaskPublicUnlocked(taskId));
  }

  protected async pauseTaskPublicUnlocked(taskId: string): Promise<TaskSummaryView> {
    const record = this.task(taskId);
    if (record.state === "archived") {
      throw new TaskHostError(
        "TASK_STATE_CONFLICT",
        `cannot pause archived task '${taskId}'`,
      );
    }
    if (!this.isIdle(taskId)) {
      throw new TaskHostError(
        "TASK_STATE_CONFLICT",
        `task '${taskId}' is not idle; refusing to pause with an active run, pending approval or unresolved mutation`,
      );
    }
    await this.pauseTaskUnlocked(taskId, "pause");
    const updated = this.tasks.get(taskId) ?? record;
    return this.summaryFor(updated);
  }

  protected async pauseTaskUnlocked(taskId: string, reason: string): Promise<void> {
    const slot = this.slots.get(taskId);
    if (slot === undefined || slot.host === null) return;
    if ((reason === "lru_evict" || reason === "pause") && !this.isIdle(taskId)) {
      throw new TaskHostError(
        "TASK_STATE_CONFLICT",
        reason === "lru_evict"
          ? `refusing to evict non-idle task ${taskId}`
          : `refusing to pause non-idle task ${taskId}`,
      );
    }
    await this.stopSlotUnlocked(taskId, reason);
  }

  isIdle(taskId: string): boolean {
    const record = this.tasks.get(taskId);
    if (record === undefined || record.state === "archived") return false;
    const slot = this.slots.get(taskId);
    if (slot === undefined || slot.host === null || this.slotStateOf(taskId) !== "live") {
      return false;
    }
    if (slot.startPromise !== null || slot.inFlightCommands > 0) return false;
    const snapshot = slot.host.snapshot();
    const entry = this.journalEntries.get(taskId);
    if (
      entry !== undefined &&
      snapshot.lastSeq < entry.lastSeq &&
      (entry.nonTerminalRun || entry.pendingApproval || entry.unresolvedOutcomeCount > 0)
    ) {
      return false;
    }
    const counts = this.countsFor(record);
    if (
      counts.activeRunId !== null ||
      counts.pendingApprovalCount > 0 ||
      counts.unresolvedOutcomeCount > 0
    ) {
      return false;
    }
    const run = snapshot.currentRun;
    if (
      run !== null &&
      (run.phase === "running" || run.phase === "blocked" || run.phase === "cancelling")
    ) {
      return false;
    }
    if (snapshot.pendingApprovals.length > 0) return false;
    if (snapshot.unresolvedOutcomes.length > 0) return false;
    for (const tool of Object.values(snapshot.tools)) {
      if (
        tool.phase === "awaiting_approval" ||
        tool.phase === "approved" ||
        tool.phase === "executing"
      ) {
        return false;
      }
    }
    return true;
  }

  // --------------------------------------------------------------- events

  protected handleTaskEvent(taskId: string, generation: number, event: EventEnvelope): void {
    const slot = this.slots.get(taskId);
    if (slot === undefined || slot.generation !== generation) return;
    if (!isRenderedEventForTask(event, taskId)) return;
    if (event.seq <= slot.knownSeq) return;
    slot.knownSeq = event.seq;
    const record = this.tasks.get(taskId);
    if (record === undefined) return;
    if (slot.host !== null) {
      const snapshot = slot.host.snapshot();
      if (snapshot.lastSeq >= 0) slot.lastSnapshot = snapshot;
    }
    const classification = classifyEventNotification(event);
    let attentionChanged = false;
    if (classification !== null && classification.attention) {
      slot.lastAttentionSeq = Math.max(slot.lastAttentionSeq, event.seq);
      attentionChanged = true;
      if (classification.terminal) {
        slot.lastTerminalSeq = Math.max(slot.lastTerminalSeq, event.seq);
      }
      const focused = this.options.focusedTaskId?.() ?? this.selectedTaskId;
      const windowFocused = this.options.isWindowFocused?.() ?? false;
      const suppressed = focused === taskId && windowFocused;
      if (!suppressed && this.options.onNotification !== undefined) {
        try {
          this.options.onNotification({
            taskId,
            title: sanitizeNotificationTitle(record.title),
            kind: classification.kind,
            at: event.timestamp,
          });
        } catch {
          // A broken notification sink must not affect supervision.
        }
      }
      void this.taskStore
        .markTaskNotified(taskId, event.seq)
        .then(cursor => {
          this.uiCursors.set(taskId, cursor);
        })
        .catch(() => undefined);
    }
    for (const listener of [...this.durableListeners]) {
      try {
        listener(event, taskId);
      } catch {
        // A broken observer must never affect the product path.
      }
    }
    const runTransition =
      event.type === "run.started" ||
      event.type === "run.blocked" ||
      isTerminalRunEvent(event) ||
      event.type === "tool.approval_requested" ||
      event.type === "tool.outcome_unknown" ||
      event.type === "tool.reconciled" ||
      event.type === "run.unblocked";
    if (event.type === "run.started" || event.type === "run.blocked" || isTerminalRunEvent(event)) {
      void this.taskStore
        .touchTask(taskId, this.now().toISOString())
        .then(updated => {
          this.tasks.set(taskId, updated);
        })
        .catch(() => undefined);
    }
    this.updateJournal(taskId, attentionChanged || runTransition);
    if (
      isTerminalRunEvent(event) ||
      event.type === "tool.reconciled" ||
      event.type === "run.unblocked" ||
      event.type === "tool.approved" ||
      event.type === "tool.denied" ||
      event.type === "tool.cancelled"
    ) {
      this.schedulePump();
    }
  }

  protected handleTaskStream(taskId: string, generation: number, frame: StreamFrame): void {
    const slot = this.slots.get(taskId);
    if (slot === undefined || slot.generation !== generation) return;
    for (const listener of [...this.streamListeners]) {
      try {
        listener(frame, taskId);
      } catch {
        // A broken observer must never affect supervision.
      }
    }
  }

  protected handleTaskConnection(
    taskId: string,
    generation: number,
    info: RuntimeConnectionInfo,
  ): void {
    const slot = this.slots.get(taskId);
    if (slot === undefined || slot.generation !== generation) return;
    slot.connection = info;
    const desired = this.slotStateOf(taskId);
    if (desired === "live" && slot.state !== "live") {
      try {
        assertSlotTransition(slot.state, "live");
      } catch {
        // Normalize the computed state below.
      }
      slot.state = "live";
      slot.lastError = null;
      slot.lastErrorCode = null;
      slot.startupFailure = false;
    } else if (desired === "starting" && slot.state === "live") {
      try {
        assertSlotTransition(slot.state, "starting");
      } catch {
        // Ignore; the computed state is authoritative.
      }
      slot.state = "starting";
    } else if (info.status === "failed") {
      if (slot.state !== "failed") {
        try {
          assertSlotTransition(slot.state, "failed");
        } catch {
          // Ignore.
        }
      }
      slot.state = "failed";
      if (typeof info.lastError === "string" && info.lastError.length > 0) {
        const summary = taskErrorSummaryFromLegacyString(info.lastError);
        const typed = startupFailureFromError(summary);
        slot.lastError = summary;
        slot.lastErrorCode = summary.code;
        slot.startupFailure = typed !== null;
        if (
          typed !== null &&
          summary.code === "CANON_LOCKED" &&
          !slot.conditions.includes("canon_locked")
        ) {
          slot.conditions = [...slot.conditions, "canon_locked"];
        }
      }
      this.updateJournal(taskId, true);
    }
  }

  // ------------------------------------------------------------ commands

  startRun(taskId: string, objective: string, message: string): Promise<CommandOutcome> {
    return this.serialize(() => this.startRunUnlocked(taskId, objective, message));
  }

  protected async startRunUnlocked(
    taskId: string,
    objective: string,
    message: string,
  ): Promise<CommandOutcome> {
    if (message.trim().length === 0) {
      return localError("INVALID_PARAMS", "The user message is empty.");
    }
    const activation = await this.activateUnlocked(taskId, "start_run", false);
    if (activation.state === "waiting") {
      // Rejected before building or sending command.task.start; no Canon write.
      throw new TaskHostError(
        "TASK_CONCURRENCY_LIMIT",
        "all live sidecar slots are occupied by non-idle tasks",
      );
    }
    if (activation.state === "blocked") {
      const slot = this.slotFor(taskId);
      const conditionsText = activation.conditions.join(", ") || "runtime unavailable";
      if (
        activation.conditions.includes("canon_locked") ||
        slot.lastError?.code === "CANON_LOCKED"
      ) {
        const cause: TaskErrorSummary = slot.lastError ?? {
          code: "CANON_LOCKED",
          message: "Canon lease is locked by another writer",
        };
        throw new TaskHostError(
          "TASK_CANON_LOCKED",
          `CANON_LOCKED: ${cause.message}`,
          false,
          { code: "CANON_LOCKED", message: cause.message },
        );
      }
      if (slot.startupFailure && slot.lastError !== null) {
        throw new TaskHostError(
          "TASK_STARTUP_FAILED",
          `${slot.lastError.code}: ${slot.lastError.message}`,
          false,
          { code: slot.lastError.code, message: slot.lastError.message },
        );
      }
      throw new TaskHostError(
        activation.conditions.some(condition =>
          ["worktree_missing", "worktree_moved", "branch_missing", "branch_mismatch", "storage_invalid"].includes(condition),
        )
          ? "TASK_WORKTREE_INVALID"
          : "TASK_STATE_CONFLICT",
        `task cannot start a run: ${conditionsText}`,
      );
    }
    const slot = this.slotFor(taskId);
    const host = slot.host;
    if (host === null) {
      throw new TaskHostError("TASK_NOT_LIVE", "task runtime is not live");
    }
    const summary = Array.from(objective.length > 0 ? objective : message)
      .slice(0, 4096)
      .join("");
    slot.inFlightCommands += 1;
    try {
      await this.touchTaskUnlocked(taskId);
      const outcome = await host.command(
        "command.task.start",
        { objective: summary, message },
        null,
      );
      return outcome;
    } finally {
      slot.inFlightCommands -= 1;
      if (slot.host !== null) {
        const snapshot = slot.host.snapshot();
        if (snapshot.lastSeq >= 0) slot.lastSnapshot = snapshot;
        this.updateJournal(taskId, false);
      }
    }
  }

  cancelRun(taskId: string, reason: string | null): Promise<CommandOutcome> {
    return this.serialize(() => this.cancelRunUnlocked(taskId, reason));
  }

  protected async cancelRunUnlocked(taskId: string, reason: string | null): Promise<CommandOutcome> {
    const record = this.task(taskId);
    if (record.state === "archived") {
      throw new TaskHostError("TASK_ARCHIVED", `task '${taskId}' is archived`);
    }
    const slot = this.slotFor(taskId);
    if (slot.host === null) {
      return localError("RUN_NOT_FOUND", "There is no live run to cancel.");
    }
    if (slot.host.connectionInfo.status !== "ready") {
      return {
        ok: false,
        commandId: null,
        error: {
          code: "INTERNAL_ERROR",
          message: `runtime is ${slot.host.connectionInfo.status}`,
          retryable: true,
        },
      };
    }
    const snapshot = slot.host.snapshot();
    const runId = snapshot.currentRunId;
    if (runId === null) {
      return localError("RUN_NOT_FOUND", "There is no run to cancel.");
    }
    slot.inFlightCommands += 1;
    try {
      await this.touchTaskUnlocked(taskId);
      return await slot.host.command("command.run.cancel", { reason }, runId);
    } finally {
      slot.inFlightCommands -= 1;
    }
  }

  /**
   * Admission half of a tool decision. The serialization queue covers the
   * durable decision and starting an approved execute request — never the
   * awaited execution: a command may run for minutes, and cancel, listing and
   * other task commands must stay responsive while it runs.
   */
  async decideToolAdmitted(
    taskId: string,
    input: {
      taskId?: string;
      toolCallId: string;
      proposalHash: string;
      baseContentHash: string | null;
      decision: "approve" | "deny";
      reason: string | null;
    },
    options: { executeAfterApproval?: boolean } = {},
  ): Promise<AdmittedToolDecision> {
    return this.serialize(() => this.decideToolUnlocked(taskId, input, options));
  }

  async decideTool(
    taskId: string,
    input: {
      taskId?: string;
      toolCallId: string;
      proposalHash: string;
      baseContentHash: string | null;
      decision: "approve" | "deny";
      reason: string | null;
    },
    options: { executeAfterApproval?: boolean } = {},
  ): Promise<CommandOutcome> {
    return finishAdmittedToolDecision(
      await this.decideToolAdmitted(taskId, input, options),
    );
  }

  protected async decideToolUnlocked(
    taskId: string,
    input: {
      taskId?: string;
      toolCallId: string;
      proposalHash: string;
      baseContentHash: string | null;
      decision: "approve" | "deny";
      reason: string | null;
    },
    options: { executeAfterApproval?: boolean },
  ): Promise<AdmittedToolDecision> {
    if (input.taskId !== undefined && input.taskId !== taskId) {
      return {
        decisionOutcome: localError(
          "APPROVAL_MISMATCH",
          "The approval is bound to another task; refusing to route it.",
        ),
        execution: null,
      };
    }
    const record = this.task(taskId);
    if (record.state === "archived") {
      throw new TaskHostError("TASK_ARCHIVED", `task '${taskId}' is archived`);
    }
    const activation = await this.activateUnlocked(taskId, "approval", true);
    if (activation.state !== "live") {
      throw new TaskHostError(
        activation.state === "waiting" ? "TASK_CONCURRENCY_LIMIT" : "TASK_STATE_CONFLICT",
        activation.state === "waiting"
          ? "all live sidecar slots are occupied"
          : `task runtime is blocked: ${activation.conditions.join(", ")}`,
      );
    }
    const slot = this.slotFor(taskId);
    const host = slot.host;
    if (host === null) throw new TaskHostError("TASK_NOT_LIVE", "task runtime is not live");
    const snapshot = host.snapshot();
    const pending = snapshot.pendingApprovals.find(item => item.toolCallId === input.toolCallId);
    if (pending !== undefined) {
      if (pending.proposalHash !== input.proposalHash) {
        return {
          decisionOutcome: localError(
            "APPROVAL_MISMATCH",
            "The approval does not match the exact proposal hash. Re-read the proposal.",
          ),
          execution: null,
        };
      }
      if ((pending.baseContentHash ?? null) !== (input.baseContentHash ?? null)) {
        return {
          decisionOutcome: localError(
            "APPROVAL_MISMATCH",
            "The approval base content hash does not match the displayed proposal.",
          ),
          execution: null,
        };
      }
    } else {
      const tool = snapshot.tools[input.toolCallId];
      if (tool === undefined) {
        return {
          decisionOutcome: localError(
            "TOOL_NOT_APPROVED",
            "That proposal is no longer awaiting approval.",
          ),
          execution: null,
        };
      }
      if (
        tool.proposalHash !== input.proposalHash ||
        (input.baseContentHash !== null &&
          tool.baseContentHash !== null &&
          tool.baseContentHash !== input.baseContentHash)
      ) {
        return {
          decisionOutcome: localError(
            "APPROVAL_MISMATCH",
            "The approval does not match the task's durable proposal.",
          ),
          execution: null,
        };
      }
    }
    const tool = snapshot.tools[input.toolCallId];
    const runId = pending?.runId ?? tool?.runId ?? null;
    if (runId === null) {
      return {
        decisionOutcome: localError(
          "TOOL_NOT_APPROVED",
          "That proposal is no longer awaiting approval.",
        ),
        execution: null,
      };
    }
    slot.inFlightCommands += 1;
    let handedOff = false;
    try {
      await this.touchTaskUnlocked(taskId);
      const decisionOutcome = await host.command(
        "command.tool.decide",
        {
          toolCallId: input.toolCallId,
          proposalHash: input.proposalHash,
          decision: input.decision,
          approvalId: null,
          reason: input.reason,
        },
        runId,
      );
      if (!decisionOutcome.ok) return { decisionOutcome, execution: null };
      if (input.decision === "deny" || options.executeAfterApproval === false) {
        return { decisionOutcome, execution: null };
      }
      // Start the execute request now (its frame is written synchronously in
      // command order) but hand the await to the caller outside the queue.
      const execution = host
        .command(
          "command.tool.execute",
          { toolCallId: input.toolCallId, proposalHash: input.proposalHash },
          runId,
        )
        .finally(() => {
          slot.inFlightCommands -= 1;
        });
      handedOff = true;
      return { decisionOutcome, execution };
    } finally {
      if (!handedOff) slot.inFlightCommands -= 1;
    }
  }

  /**
   * Admission half of an explicit tool execution: the execute request is
   * started under the serialization queue, its completion is awaited by the
   * caller outside it (long commands must not hold the queue).
   */
  async executeToolAdmitted(
    taskId: string,
    toolCallId: string,
    proposalHash: string,
  ): Promise<AdmittedToolExecution> {
    return this.serialize(async () => {
      const record = this.task(taskId);
      if (record.state === "archived") {
        throw new TaskHostError("TASK_ARCHIVED", `task '${taskId}' is archived`);
      }
      const activation = await this.activateUnlocked(taskId, "focus", true);
      if (activation.state !== "live") {
        throw new TaskHostError(
          activation.state === "waiting" ? "TASK_CONCURRENCY_LIMIT" : "TASK_STATE_CONFLICT",
          "task runtime is not live",
        );
      }
      const slot = this.slotFor(taskId);
      const host = slot.host;
      if (host === null) throw new TaskHostError("TASK_NOT_LIVE", "task runtime is not live");
      const snapshot = host.snapshot();
      const runId =
        snapshot.tools[toolCallId]?.runId ??
        snapshot.pendingApprovals.find(item => item.toolCallId === toolCallId)?.runId ??
        null;
      if (runId === null) {
        return {
          execution: null,
          admissionError: localError("TOOL_NOT_FOUND", `Unknown tool call ${toolCallId}.`),
        };
      }
      slot.inFlightCommands += 1;
      let handedOff = false;
      try {
        await this.touchTaskUnlocked(taskId);
        const execution = host
          .command("command.tool.execute", { toolCallId, proposalHash }, runId)
          .finally(() => {
            slot.inFlightCommands -= 1;
          });
        handedOff = true;
        return { execution, admissionError: null };
      } finally {
        if (!handedOff) slot.inFlightCommands -= 1;
      }
    });
  }

  async executeTool(
    taskId: string,
    toolCallId: string,
    proposalHash: string,
  ): Promise<CommandOutcome> {
    const admitted = await this.executeToolAdmitted(taskId, toolCallId, proposalHash);
    if (admitted.admissionError !== null) return admitted.admissionError;
    return await (admitted.execution as Promise<CommandOutcome>);
  }

  reconcileTool(
    taskId: string,
    input: {
      toolCallId: string;
      resolution: "applied" | "not_applied";
      decisionId: string;
      note: string | null;
    },
  ): Promise<CommandOutcome> {
    return this.serialize(async () => {
      const record = this.task(taskId);
      if (record.state === "archived") {
        throw new TaskHostError("TASK_ARCHIVED", `task '${taskId}' is archived`);
      }
      if (input.decisionId.trim().length === 0) {
        return localError("INVALID_PARAMS", "A non-empty human decisionId is required to reconcile.");
      }
      const activation = await this.activateUnlocked(taskId, "focus", true);
      if (activation.state !== "live") {
        throw new TaskHostError(
          activation.state === "waiting" ? "TASK_CONCURRENCY_LIMIT" : "TASK_STATE_CONFLICT",
          "task runtime is not live",
        );
      }
      const slot = this.slotFor(taskId);
      const host = slot.host;
      if (host === null) throw new TaskHostError("TASK_NOT_LIVE", "task runtime is not live");
      const snapshot = host.snapshot();
      const unresolved = snapshot.unresolvedOutcomes.find(
        item => item.toolCallId === input.toolCallId,
      );
      if (unresolved === undefined) {
        return localError("TOOL_NOT_FOUND", "That tool call has no unresolved outcome.");
      }
      slot.inFlightCommands += 1;
      try {
        await this.touchTaskUnlocked(taskId);
        return await host.command(
          "command.tool.reconcile",
          {
            toolCallId: input.toolCallId,
            resolution: input.resolution,
            decisionId: input.decisionId,
            note: input.note,
          },
          unresolved.runId,
        );
      } finally {
        slot.inFlightCommands -= 1;
      }
    });
  }

  // --------------------------------------------------------------- review

  async getReview(taskId: string, toolCallId: string): Promise<ReviewDocument> {
    return this.serialize(async () => {
      const record = this.task(taskId);
      const slot = this.slotFor(taskId);
      if (record.state === "active" && (slot.host === null || this.slotStateOf(taskId) !== "live")) {
        if (slot.host === null) {
          const activation = await this.activateUnlocked(taskId, "focus", true);
          if (activation.state !== "live") {
            throw new TaskHostError(
              activation.state === "waiting" ? "TASK_CONCURRENCY_LIMIT" : "TASK_NOT_LIVE",
              "task runtime is not live for review",
            );
          }
        }
      }
      const snapshot = slot.host?.snapshot() ?? slot.lastSnapshot;
      if (snapshot === null) {
        throw new TaskHostError("TASK_NOT_LIVE", "task has no retained snapshot for review");
      }
      const tool = snapshot.tools[toolCallId];
      if (tool === undefined) {
        return unavailableReviewDocument(toolCallId, "That tool call does not belong to this task.");
      }
      const paths = this.layout.pathsFor(record);
      let started: unknown = null;
      let finished: unknown = null;
      for (const event of snapshot.events) {
        if (event.taskId !== null && event.taskId !== taskId) continue;
        if (event.type === "tool.started" && payloadToolCallId(event.payload) === toolCallId) {
          started = event.payload;
        } else if (
          event.type === "tool.finished" &&
          payloadToolCallId(event.payload) === toolCallId
        ) {
          finished = event.payload;
        }
      }
      const lookup = () =>
        started !== null && finished !== null
          ? {
              projectRoot: paths.projectRoot,
              blobDir: paths.blobDir,
              started,
              finished,
            }
          : null;
      const reviewService = new ReviewService({
        sources: [
          new RuntimeHostReviewSource(() => lookup()),
          new FilesystemReviewSource(),
        ],
      });
      return reviewService.getReview({ projectRoot: paths.projectRoot, tool });
    });
  }

  // -------------------------------------------------------- command reads

  /**
   * Backend-only command proposal reader for the selected task. The task id
   * comes from the trusted session; this method never searches or falls back
   * to another task's blob store. It verifies the proposal is the durable
   * command proposal for this task/tool/hash before returning its detail.
   */
  async readCommandProposal(
    sessionTaskId: string,
    input: {
      toolCallId: string;
      proposalRef: string;
      expectedProposalHash: string;
    },
  ): Promise<CommandProposalReadResult> {
    const notFound = (message: string): CommandProposalReadResult => ({
      ok: false,
      error: { code: "PROPOSAL_NOT_FOUND", message },
    });
    const mismatch = (message: string): CommandProposalReadResult => ({
      ok: false,
      error: { code: "PROPOSAL_HASH_MISMATCH", message },
    });
    const record = this.peekTask(sessionTaskId);
    if (record === null) {
      return notFound("The selected task does not exist.");
    }
    const snapshot = this.getTaskSnapshot(sessionTaskId);
    const tool = snapshot?.tools[input.toolCallId];
    if (snapshot === null || tool === undefined) {
      return notFound("The command proposal for this tool call was not found in the selected task.");
    }
    if (tool.toolName !== "command") {
      return notFound("The selected tool call is not a command proposal.");
    }
    if (tool.proposalHash !== input.expectedProposalHash) {
      return mismatch("The expected proposal hash does not match the task's durable proposal.");
    }
    let paths: ReturnType<TaskStorageLayout["pathsFor"]>;
    try {
      paths = this.layout.pathsFor(record);
    } catch {
      return notFound("The selected task has no valid blob store.");
    }
    const reader = new CommandProposalReaderImpl(id =>
      id === record.taskId
        ? { projectId: this.projectId, taskId: record.taskId, blobDir: paths.blobDir }
        : null,
    );
    return reader.readCommandProposal({
      sessionTaskId,
      toolCallId: input.toolCallId,
      proposalRef: input.proposalRef,
      expectedProposalHash: input.expectedProposalHash,
    });
  }

  /** Backend-only bounded/redacted command output excerpt reader for one task. */
  async readCommandOutput(
    sessionTaskId: string,
    toolCallId: string,
  ): Promise<CommandOutputReadResult> {
    const record = this.peekTask(sessionTaskId);
    if (record === null) {
      return {
        ok: false,
        error: { code: "TASK_NOT_FOUND", message: "The selected task does not exist." },
      };
    }
    const snapshot = this.getTaskSnapshot(sessionTaskId);
    const tool = snapshot?.tools[toolCallId];
    if (snapshot === null || tool === undefined || tool.toolName !== "command") {
      return {
        ok: false,
        error: {
          code: "TOOL_NOT_FOUND",
          message: "The command tool call was not found in the selected task.",
        },
      };
    }
    const summary = tool.command ?? null;
    if (summary === null) {
      return {
        ok: false,
        error: {
          code: "OUTPUT_NOT_FOUND",
          message: "No command result summary is available for this tool call.",
        },
      };
    }
    let paths: ReturnType<TaskStorageLayout["pathsFor"]>;
    try {
      paths = this.layout.pathsFor(record);
    } catch {
      return {
        ok: false,
        error: { code: "TASK_NOT_FOUND", message: "The selected task has no valid blob store." },
      };
    }
    const reader = new CommandOutputReaderImpl(id =>
      id === record.taskId ? { blobDir: paths.blobDir } : null,
    );
    return reader.readCommandOutput({
      sessionTaskId,
      toolCallId,
      stdout: summary.stdout,
      stderr: summary.stderr,
    });
  }

  /** E2E-only: propose a command through the fixed command tool surface. */
  async proposeCommand(
    taskId: string,
    input: { command: string; cwd?: string | null; timeoutMs?: number | null },
  ): Promise<CommandOutcome> {
    return this.serialize(async () => {
      const record = this.task(taskId);
      if (record.state === "archived") {
        throw new TaskHostError("TASK_ARCHIVED", `task '${taskId}' is archived`);
      }
      const activation = await this.activateUnlocked(taskId, "focus", true);
      if (activation.state !== "live") {
        throw new TaskHostError(
          activation.state === "waiting" ? "TASK_CONCURRENCY_LIMIT" : "TASK_STATE_CONFLICT",
          "task runtime is not live",
        );
      }
      const slot = this.slotFor(taskId);
      const host = slot.host;
      if (host === null) throw new TaskHostError("TASK_NOT_LIVE", "task runtime is not live");
      const snapshot = host.snapshot();
      const runId = snapshot.currentRunId;
      if (runId === null) {
        return localError("RUN_NOT_FOUND", "Start a task before proposing a command.");
      }
      const args: Record<string, unknown> = { command: input.command };
      if (typeof input.cwd === "string" && input.cwd.length > 0) args.cwd = input.cwd;
      if (
        typeof input.timeoutMs === "number" &&
        Number.isSafeInteger(input.timeoutMs)
      ) {
        args.timeoutMs = input.timeoutMs;
      }
      slot.inFlightCommands += 1;
      try {
        await this.touchTaskUnlocked(taskId);
        return await host.command(
          "command.tool.propose",
          {
            toolName: "command",
            arguments: args as unknown as CommandPayloads["command.tool.propose"]["arguments"],
          },
          runId,
        );
      } finally {
        slot.inFlightCommands -= 1;
      }
    });
  }

  // ---------------------------------------------------------------- merge

  async mergeReadiness(taskId: string): Promise<MergeReadiness> {
    const record = this.task(taskId);
    const preflight = await this.preflightSafe(record);
    return this.mergeReadinessFor(record, preflight);
  }

  protected async mergeReadinessFor(
    record: TaskRecord,
    preflight?: WorktreePreflight,
  ): Promise<MergeReadiness> {
    if (record.state !== "active") {
      return { ready: false, reason: "worktree_invalid", detail: "task is archived" };
    }
    const pf = preflight ?? (await this.preflightSafe(record));
    if (pf.unavailable || !pf.worktreeExists) {
      return {
        ready: false,
        reason: "worktree_invalid",
        detail: pf.detail ?? pf.conditions.join(", "),
      };
    }
    const counts = this.countsFor(record);
    const slot = this.slots.get(record.taskId);
    if (counts.activeRunId !== null || (slot?.inFlightCommands ?? 0) > 0) {
      return { ready: false, reason: "active_run" };
    }
    if (counts.unresolvedOutcomeCount > 0) {
      return { ready: false, reason: "unresolved_outcomes" };
    }
    if (pf.dirty) return { ready: false, reason: "dirty" };
    let branch: string | null;
    try {
      branch = await this.git.currentBranch(this.projectRecord.root);
    } catch {
      branch = null;
    }
    if (branch !== this.projectRecord.baseBranch) {
      return { ready: false, reason: "base_not_checked_out" };
    }
    try {
      const status = await this.git.status(this.projectRecord.root);
      if (!status.clean) return { ready: false, reason: "base_dirty" };
    } catch {
      return { ready: false, reason: "base_dirty" };
    }
    let baseHead: string;
    try {
      baseHead = await this.worktreeManager.resolveBaseBranchHead(
        this.projectRecord.root,
        this.projectRecord.baseBranch,
      );
    } catch {
      return { ready: false, reason: "base_not_checked_out" };
    }
    const branchHead = pf.branchHead;
    if (branchHead === null) {
      return { ready: false, reason: "worktree_invalid" };
    }
    if (branchHead !== baseHead) {
      try {
        const baseIsAncestor = await this.git.isAncestor(
          this.projectRecord.root,
          baseHead,
          branchHead,
        );
        if (!baseIsAncestor) {
          const taskIsAncestor = await this.git.isAncestor(
            this.projectRecord.root,
            branchHead,
            baseHead,
          );
          if (!taskIsAncestor) {
            return { ready: false, reason: "manual_merge_required" };
          }
        }
      } catch {
        return { ready: false, reason: "manual_merge_required" };
      }
    }
    return {
      ready: true,
      baseBranch: this.projectRecord.baseBranch,
      baseHead,
      taskHead: branchHead,
    };
  }

  mergeTask(input: MergeTaskInput): Promise<MergeOutcome> {
    return this.serialize(() => this.mergeTaskUnlocked(input));
  }

  protected async mergeTaskUnlocked(input: MergeTaskInput): Promise<MergeOutcome> {
    const taskId = input.taskId;
    const record = this.task(taskId);
    if (input.confirmed !== true) {
      return {
        kind: "blocked",
        taskId,
        reason: "worktree_invalid",
        detail: "explicit confirmation is required",
      };
    }
    if (record.state !== "active") {
      return { kind: "blocked", taskId, reason: "worktree_invalid", detail: "task is archived" };
    }
    if (input.baseBranch !== this.projectRecord.baseBranch) {
      return {
        kind: "blocked",
        taskId,
        reason: "base_not_checked_out",
        detail: "confirmed base branch does not match the project base branch",
      };
    }
    const pf = await this.preflightSafe(record);
    if (pf.unavailable || !pf.worktreeExists) {
      return {
        kind: "blocked",
        taskId,
        reason: "worktree_invalid",
        detail: pf.detail ?? pf.conditions.join(", "),
      };
    }
    const counts = this.countsFor(record);
    const slot = this.slots.get(taskId);
    if (counts.activeRunId !== null || (slot?.inFlightCommands ?? 0) > 0) {
      return { kind: "blocked", taskId, reason: "active_run" };
    }
    if (counts.unresolvedOutcomeCount > 0) {
      return { kind: "blocked", taskId, reason: "unresolved_outcomes" };
    }
    if (pf.dirty) return { kind: "blocked", taskId, reason: "dirty" };
    let branch: string | null;
    try {
      branch = await this.git.currentBranch(this.projectRecord.root);
    } catch {
      branch = null;
    }
    if (branch !== this.projectRecord.baseBranch) {
      return { kind: "blocked", taskId, reason: "base_not_checked_out" };
    }
    try {
      const status = await this.git.status(this.projectRecord.root);
      if (!status.clean) return { kind: "blocked", taskId, reason: "base_dirty" };
    } catch {
      return { kind: "blocked", taskId, reason: "base_dirty" };
    }
    let actualBaseHead: string;
    let actualTaskHead: string;
    try {
      actualBaseHead = await this.worktreeManager.resolveBaseBranchHead(
        this.projectRecord.root,
        this.projectRecord.baseBranch,
      );
    } catch {
      return { kind: "blocked", taskId, reason: "base_not_checked_out" };
    }
    try {
      actualTaskHead = await this.git.resolveCommit(
        this.projectRecord.root,
        `refs/heads/${record.branchName}^{commit}`,
      );
    } catch {
      return {
        kind: "blocked",
        taskId,
        reason: "worktree_invalid",
        detail: "task branch is missing",
      };
    }
    if (
      input.expectedBaseHead !== actualBaseHead ||
      input.expectedTaskHead !== actualTaskHead
    ) {
      return {
        kind: "confirmation_mismatch",
        taskId,
        expectedBaseHead: input.expectedBaseHead,
        actualBaseHead,
        expectedTaskHead: input.expectedTaskHead,
        actualTaskHead,
      };
    }
    // Readiness rechecked with fresh heads: divergence produces manual merge.
    try {
      if (actualBaseHead !== actualTaskHead) {
        const baseIsAncestor = await this.git.isAncestor(
          this.projectRecord.root,
          actualBaseHead,
          actualTaskHead,
        );
        if (!baseIsAncestor) {
          const taskIsAncestor = await this.git.isAncestor(
            this.projectRecord.root,
            actualTaskHead,
            actualBaseHead,
          );
          return taskIsAncestor
            ? { kind: "up_to_date", taskId, baseBranch: this.projectRecord.baseBranch, head: actualBaseHead }
            : {
                kind: "manual_merge_required",
                taskId,
                reason: "diverged",
                baseHead: actualBaseHead,
                taskHead: actualTaskHead,
              };
        }
      }
    } catch {
      return {
        kind: "manual_merge_required",
        taskId,
        reason: "base_not_ancestor",
        baseHead: actualBaseHead,
        taskHead: actualTaskHead,
      };
    }
    let result;
    try {
      result = await this.worktreeManager.mergeFastForward({
        projectRoot: this.projectRecord.root,
        expectedBaseHead: actualBaseHead,
        expectedTaskHead: actualTaskHead,
      });
    } catch (error) {
      throw new TaskHostError(
        "TASK_MERGE_MANUAL_REQUIRED",
        `fast-forward merge failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (result.kind === "fast_forwarded") {
      return {
        kind: "fast_forwarded",
        taskId,
        baseBranch: this.projectRecord.baseBranch,
        fromHead: result.fromHead,
        toHead: result.toHead,
      };
    }
    if (result.kind === "up_to_date") {
      return {
        kind: "up_to_date",
        taskId,
        baseBranch: this.projectRecord.baseBranch,
        head: result.head,
      };
    }
    if (result.kind === "manual_merge_required") {
      return {
        kind: "manual_merge_required",
        taskId,
        reason: result.reason,
        baseHead: actualBaseHead,
        taskHead: actualTaskHead,
      };
    }
    if (result.reason === "base_dirty") {
      return { kind: "blocked", taskId, reason: "base_dirty" };
    }
    if (result.reason === "base_not_checked_out") {
      return { kind: "blocked", taskId, reason: "base_not_checked_out" };
    }
    // Concurrent head change after confirmation: return a fresh mismatch.
    const nowBase = await this.worktreeManager
      .resolveBaseBranchHead(this.projectRecord.root, this.projectRecord.baseBranch)
      .catch(() => actualBaseHead);
    const nowTask = await this.git
      .resolveCommit(this.projectRecord.root, `refs/heads/${record.branchName}^{commit}`)
      .catch(() => actualTaskHead);
    return {
      kind: "confirmation_mismatch",
      taskId,
      expectedBaseHead: input.expectedBaseHead,
      actualBaseHead: nowBase,
      expectedTaskHead: input.expectedTaskHead,
      actualTaskHead: nowTask,
    };
  }

  // ------------------------------------------------------------- terminal

  async openTerminalInWorktree(taskId: string): Promise<TerminalOpenResult> {
    const record = this.tasks.get(taskId);
    if (record === undefined) {
      return { opened: false, taskId, reason: "worktree_invalid" };
    }
    const preflight = await this.preflightSafe(record);
    if (preflight.unavailable || !preflight.worktreeExists) {
      return { opened: false, taskId, reason: "worktree_invalid" };
    }
    if (this.options.openTerminal === undefined) {
      return { opened: false, taskId, reason: "unsupported" };
    }
    try {
      const result = await this.options.openTerminal({
        taskId,
        worktreePath: record.worktreePath,
      });
      if (result === false) return { opened: false, taskId, reason: "unsupported" };
      return { opened: true, taskId, worktreePath: record.worktreePath };
    } catch {
      return { opened: false, taskId, reason: "unsupported" };
    }
  }

  // -------------------------------------------------------------- restore

  restore(selectedTaskId?: string | null): Promise<TaskView[]> {
    if (this.restorePromise !== null) return this.restorePromise;
    this.restorePromise = this.serialize(() => this.restoreUnlocked(selectedTaskId));
    return this.restorePromise;
  }

  async initialize(selectedTaskId?: string | null): Promise<TaskView[]> {
    return this.restore(selectedTaskId);
  }

  protected async restoreUnlocked(selectedTaskId?: string | null): Promise<TaskView[]> {
    if (this.stopping) {
      throw new TaskHostError("TASK_STATE_CONFLICT", "task supervisor is stopped");
    }
    const selected = selectedTaskId ?? this.options.initialSelectedTaskId ?? this.selectedTaskId;
    const activeTasks = this.allTasks().filter(task => task.state === "active");
    const preflightById = new Map<string, WorktreePreflight>();
    for (const task of activeTasks) {
      const pf = await this.preflightSafe(task);
      preflightById.set(task.taskId, pf);
    }
    const valid = (task: TaskRecord): boolean => {
      const pf = preflightById.get(task.taskId);
      return pf !== undefined && !pf.unavailable;
    };
    const attention = (task: TaskRecord): boolean => {
      const entry = this.journalEntries.get(task.taskId);
      if (entry === undefined) return false;
      return entry.nonTerminalRun || entry.pendingApproval || entry.unresolvedOutcomeCount > 0;
    };
    const ordered: TaskRecord[] = [];
    const used = new Set<string>();
    const selectedTask = selected !== null && selected !== undefined
      ? activeTasks.find(task => task.taskId === selected)
      : undefined;
    if (selectedTask !== undefined && valid(selectedTask)) {
      ordered.push(selectedTask);
      used.add(selectedTask.taskId);
    }
    const attentionTasks = activeTasks
      .filter(task => !used.has(task.taskId) && valid(task) && attention(task))
      .sort((left, right) => {
        const leftEntry = this.journalEntries.get(left.taskId);
        const rightEntry = this.journalEntries.get(right.taskId);
        const leftUpdated = leftEntry?.updatedAt ?? "";
        const rightUpdated = rightEntry?.updatedAt ?? "";
        if (leftUpdated !== rightUpdated) return leftUpdated < rightUpdated ? 1 : -1;
        if (left.lastActiveAt !== right.lastActiveAt) {
          return left.lastActiveAt < right.lastActiveAt ? 1 : -1;
        }
        if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 1 : -1;
        return left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0;
      });
    for (const task of attentionTasks) {
      ordered.push(task);
      used.add(task.taskId);
    }
    const remaining = activeTasks
      .filter(task => !used.has(task.taskId) && valid(task))
      .sort((left, right) => {
        if (left.lastActiveAt !== right.lastActiveAt) {
          return left.lastActiveAt < right.lastActiveAt ? 1 : -1;
        }
        if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 1 : -1;
        return left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0;
      });
    for (const task of remaining) {
      ordered.push(task);
      used.add(task.taskId);
    }
    const liveTargets = ordered.slice(0, this.limits.maxLiveSidecars);
    for (const task of liveTargets) {
      try {
        await this.activateUnlocked(task.taskId, "restore", false);
      } catch {
        // A task that cannot start is reported through its conditions.
      }
    }
    // Excess attention hints: recover one at a time without exceeding bound.
    const liveTaskIds = new Set(liveTargets.map(task => task.taskId));
    const excessAttention = attentionTasks.filter(task => !liveTaskIds.has(task.taskId));
    const pausedForRecovery: string[] = [];
    for (const task of excessAttention) {
      if (this.slotStateOf(task.taskId) === "live") continue;
      while (this.liveSlotCount() >= this.limits.maxLiveSidecars) {
        const idleSlots = [...this.slots.entries()]
          .filter(
            ([id, slot]) =>
              this.isLiveSlot(slot) && this.slotStateOf(id) === "live" && this.isIdle(id),
          )
          .sort((left, right) => {
            const leftTask = this.tasks.get(left[0]);
            const rightTask = this.tasks.get(right[0]);
            const leftTime = leftTask?.lastActiveAt ?? "";
            const rightTime = rightTask?.lastActiveAt ?? "";
            if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
            return left[0] < right[0] ? -1 : 1;
          });
        const victim = idleSlots[0];
        if (victim === undefined) break;
        await this.pauseTaskUnlocked(victim[0], "recovery_pass");
        pausedForRecovery.push(victim[0]);
      }
      if (this.liveSlotCount() >= this.limits.maxLiveSidecars) break;
      try {
        const activation = await this.activateUnlocked(task.taskId, "restore", false);
        if (activation.state === "live") {
          // Sidecar init recovery has completed (terminalization is durable
          // before initialize returns). Stop and wait for exit before next.
          await this.pauseTaskUnlocked(task.taskId, "recovery_pass");
        }
      } catch {
        // Report through conditions; continue with the next hint.
      }
    }
    for (const taskId of pausedForRecovery) {
      if (this.liveSlotCount() >= this.limits.maxLiveSidecars) break;
      const record = this.tasks.get(taskId);
      if (record === undefined || record.state !== "active") continue;
      try {
        await this.activateUnlocked(taskId, "restore", false);
      } catch {
        // Ignore; remains cold.
      }
    }
    for (const taskId of [...this.slots.keys()]) {
      if (this.slotStateOf(taskId) === "live") await this.flushJournal(taskId);
    }
    const liveViews: TaskView[] = [];
    for (const [taskId, slot] of this.slots) {
      if (!this.isLiveSlot(slot)) continue;
      const record = this.tasks.get(taskId);
      if (record === undefined) continue;
      liveViews.push(this.buildTaskView(record, preflightById.get(taskId)));
    }
    return liveViews;
  }

  // --------------------------------------------------------------- queue

  protected schedulePump(): void {
    if (this.pumpScheduled || this.stopping || this.waitQueue.length === 0) return;
    this.pumpScheduled = true;
    setImmediate(() => {
      this.pumpScheduled = false;
      void this.serialize(async () => {
        if (this.stopping) return;
        await this.pumpQueueUnlocked();
      }).catch(() => undefined);
    });
  }

  protected async pumpQueueUnlocked(): Promise<void> {
    while (this.waitQueue.length > 0 && !this.stopping) {
      const entry = this.waitQueue[0];
      if (entry === undefined) break;
      const record = this.tasks.get(entry.taskId);
      if (record === undefined || record.state === "archived") {
        this.waitQueue.shift();
        continue;
      }
      try {
        const activation = await this.activateUnlocked(entry.taskId, "focus", false);
        if (activation.state === "live") {
          this.waitQueue.shift();
          continue;
        }
        if (activation.state === "waiting") break;
        // blocked: cannot become live; drop from queue.
        this.waitQueue.shift();
      } catch {
        this.waitQueue.shift();
      }
    }
  }

  /** Restart the task sidecar after the previous child has exited (E2E control). */
  restartTaskSidecar(taskId: string): Promise<TaskView> {
    return this.serialize(async () => {
      const record = this.task(taskId);
      if (record.state === "archived") {
        throw new TaskHostError("TASK_ARCHIVED", `task '${taskId}' is archived`);
      }
      const slot = this.slotFor(taskId);
      if (slot.host !== null) {
        await this.stopSlotUnlocked(taskId, "restart");
      }
      const activation = await this.activateUnlocked(taskId, "focus", false);
      if (activation.state !== "live") {
        throw new TaskHostError(
          activation.state === "waiting" ? "TASK_CONCURRENCY_LIMIT" : "TASK_STATE_CONFLICT",
          "task sidecar could not be restarted",
        );
      }
      return this.buildTaskView(this.task(taskId));
    });
  }

  getFocusedTaskId(): string | null {
    return this.options.focusedTaskId?.() ?? this.selectedTaskId;
  }

  /** Synchronous read used by the Automation 1.1 projector. */
  peekTask(taskId: string): TaskRecord | null {
    return this.tasks.get(taskId) ?? null;
  }

  /** Synchronous runtime slot/connection read for the focused projection. */
  peekRuntime(taskId: string): { slot: RuntimeSlotState; connection: RuntimeConnectionInfo } {
    const slot = this.slots.get(taskId);
    return {
      slot: this.slotStateOf(taskId),
      connection:
        slot?.host !== undefined && slot.host !== null
          ? slot.host.connectionInfo
          : slot?.connection ?? emptyConnection(),
    };
  }

  /**
   * Read-only diagnostic projection of one task's live runtime host (the E2E
   * control surface reports it for the focused task in multi-task mode).
   * Never starts or mutates a host; null when no host is live for the task.
   */
  peekRuntimeInfo(taskId: string): RuntimeHostInfo | null {
    const slot = this.slots.get(taskId);
    return slot?.host?.runtimeInfo() ?? null;
  }

  // ------------------------------------------------------------- unread

  async markTaskViewed(taskId: string, throughSeq: number): Promise<TaskUnreadState> {
    const record = this.task(taskId);
    const cursor = await this.taskStore.markTaskViewed(taskId, throughSeq);
    this.uiCursors.set(taskId, cursor);
    return this.unreadStateFor(record);
  }

  getUnreadState(taskId: string): TaskUnreadState {
    return this.unreadStateFor(this.task(taskId));
  }

  // ------------------------------------------------------------ events API

  onDurableEvent(listener: (event: EventEnvelope, taskId: string) => void): () => void {
    this.durableListeners.add(listener);
    return () => {
      this.durableListeners.delete(listener);
    };
  }

  /**
   * Ephemeral stream frames (`provider.delta`, `tool.progress`) for one task,
   * delivered in order. A broken listener never affects supervision.
   */
  onTaskStream(listener: (frame: StreamFrame, taskId: string) => void): () => void {
    this.streamListeners.add(listener);
    return () => {
      this.streamListeners.delete(listener);
    };
  }

  /** M2: subscribe to one task's branch-local stream. */
  async subscribeTask(
    taskId: string,
    afterSeq: number,
    handlers: {
      onEvent(event: EventEnvelope): void;
      onStream(frame: StreamFrame): void;
      onConnection(info: RuntimeConnectionInfo): void;
    },
  ): Promise<{ unsubscribe(): Promise<void> }> {
    const record = this.task(taskId);
    const slot = this.slots.get(taskId);
    if (slot?.host !== undefined && slot.host !== null) {
      const subscription = await slot.host.subscribe(afterSeq, handlers);
      void record;
      return subscription;
    }
    const snapshot = slot?.lastSnapshot ?? null;
    if (snapshot !== null) {
      for (const event of snapshot.events) {
        if (event.seq <= afterSeq) continue;
        if (event.taskId !== null && event.taskId !== taskId) continue;
        try {
          handlers.onEvent(event);
        } catch {
          // Ignore a broken subscriber.
        }
      }
    }
    try {
      handlers.onConnection(slot?.connection ?? emptyConnection());
    } catch {
      // Ignore.
    }
    return { unsubscribe: async () => undefined };
  }

  getTaskSnapshot(taskId: string): TaskSnapshot | null {
    return this.snapshotOf(taskId);
  }

  // ------------------------------------------------------------- shutdown

  stopAll(): Promise<void> {
    this.stopping = true;
    return this.serialize(async () => {
      this.waitQueue.length = 0;
      const liveTasks = [...this.slots.entries()]
        .filter(([, slot]) => slot.host !== null)
        .map(([taskId]) => taskId)
        .sort((left, right) => {
          const leftTask = this.tasks.get(left);
          const rightTask = this.tasks.get(right);
          const leftTime = leftTask?.lastActiveAt ?? "";
          const rightTime = rightTask?.lastActiveAt ?? "";
          if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1;
          return left < right ? -1 : left > right ? 1 : 0;
        });
      for (const taskId of liveTasks) {
        try {
          await this.stopSlotUnlocked(taskId, "shutdown");
        } catch {
          // Continue stopping the remaining sidecars in order.
        }
      }
      for (const taskId of [...this.tasks.keys()]) {
        if (this.slots.has(taskId)) await this.flushJournal(taskId);
      }
    });
  }

  async dispose(): Promise<void> {
    await this.stopAll();
  }

  get isStopped(): boolean {
    return this.stopping;
  }
}

/**
 * Wait (bounded) until the host's durable snapshot reflects the sidecar's
 * initialized head seq, so a task is ready before commands/subscriptions are
 * accepted and recovery rows are visible.
 */
async function waitForReplay(host: TaskRuntimeHost): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const head = host.connectionInfo.headSeq;
    const snapshot = host.snapshot();
    const status = host.connectionInfo.status;
    if (status !== "ready" && status !== "starting" && status !== "restarting") return;
    if (head === null || snapshot.lastSeq >= head) return;
    if (Date.now() >= deadline) return;
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
}

function payloadToolCallId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const value = (payload as { toolCallId?: unknown }).toolCallId;
  return typeof value === "string" ? value : null;
}

function unavailableReviewDocument(toolCallId: string, note: string): ReviewDocument {
  const missing = {
    text: null,
    hash: null,
    bytes: null,
    missing: true,
  };
  return {
    toolCallId,
    runId: "",
    toolName: "read",
    targetPath: "",
    baseContentHash: null,
    postContentHash: null,
    before: missing,
    after: missing,
    source: "unavailable",
    note,
  };
}

export type { TaskHostError };
export { isTaskHostError };
