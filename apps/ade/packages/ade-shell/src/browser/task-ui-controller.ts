/**
 * Multi-task UI controller (framework-agnostic).
 *
 * One controller per frontend window. It owns this window's selection, one
 * `TaskStore` per subscribed task (branch-local sequences), task-scoped
 * action errors, the create-task progress machine and the merge flow state.
 * It never allocates a seq, never writes Canon, never spawns a sidecar and
 * never renders one task's data in another task's view.
 *
 * Unread state is NOT stored here as authoritative state: it comes from the
 * backend (`TaskUnreadState`) and is only advanced through
 * `markTaskViewed(taskId, displayedSeq)`.
 */
import type { EventEnvelope, StreamFrame } from "../common/contracts";
import type { CommandOutcome, ReviewDocument } from "../common/rpc";
import { TaskStore, type TaskSnapshot } from "../common/view-model";
import type {
  AdeMultiTaskService,
  CreateTaskProgress,
  MergeOutcome,
  MultiTaskShellState,
  TaskLimits,
  TaskNotification,
  TaskSummaryView,
  TaskUnreadState,
  TerminalOpenResult,
  ToolApprovalView,
} from "../common/tasks";
import {
  commandToolKey,
  isCommandProposalDetail,
  sanitizeCommandProposalDetail,
  type CommandApprovalCardView,
  type CommandOutputExcerpt,
  type CommandOutputState,
  type CommandProposalState,
} from "../common/command-view-model";
// `MergeFlowState` is imported type-only above from the pure view models.
import {
  buildMergePanelView,
  buildTaskHeaderView,
  buildTaskNotificationIfDue,
  buildToolDecisionInput,
  checkStartRunAllowed,
  createMergeConfirmation,
  isEventForTask,
  isMultiTaskShellState,
  markViewedThroughSeq,
  normalizeTaskTitle,
  sanitizeFailureReason,
  taskNotificationMessage,
  titleKey,
  toToolApprovalView,
  validateCreateTaskTitle,
  verifyApprovalBinding,
} from "../common/task-view-model";
import type { MergeFlowState } from "../common/task-view-model";

export type MultiTaskMode = "unknown" | "multi" | "legacy" | "error";

export type { MergeFlowState };

export interface TaskNotificationRecord {
  notification: TaskNotification;
  message: string;
  seq: number;
}

export interface MultiTaskUiControllerOptions {
  service: AdeMultiTaskService;
  onNotify?: (notification: TaskNotification) => void;
  pauseSupported?: boolean;
  windowFocused?: boolean;
}

export type ControllerListener = () => void;

export class MultiTaskUiController {
  readonly service: AdeMultiTaskService;
  protected modeInternal: MultiTaskMode = "unknown";
  protected stateInternal: MultiTaskShellState | null = null;
  protected selectedTaskIdInternal: string | null = null;
  protected projectIdInternal: string | null = null;
  protected readonly stores = new Map<string, TaskStore>();
  protected readonly subscribed = new Set<string>();
  protected readonly subscribing = new Map<string, Promise<void>>();
  protected readonly requestedViewedSeq = new Map<string, number>();
  protected readonly notifiedSeq = new Map<string, number>();
  protected readonly taskErrors = new Map<string, string>();
  protected readonly commandProposals = new Map<string, CommandProposalState>();
  protected readonly commandOutputs = new Map<string, CommandOutputState>();
  protected readonly commandLoading = new Set<string>();
  protected readonly commandOutputLoading = new Set<string>();
  protected readonly listeners = new Set<ControllerListener>();
  protected readonly pending = new Set<Promise<unknown>>();
  protected createProgressInternal: CreateTaskProgress = { kind: "idle" };
  protected createBusyInternal = false;
  protected creatingTitleKey: string | null = null;
  protected mergeFlowInternal: MergeFlowState = { kind: "idle" };
  protected windowFocusedInternal: boolean;
  protected pauseSupportedInternal: boolean;
  protected errorInternal: string | null = null;
  protected refreshPromise: Promise<void> | null = null;
  protected refreshQueued = false;
  protected initializePromise: Promise<MultiTaskMode> | null = null;
  protected disposed = false;
  protected notifyHandler: ((notification: TaskNotification) => void) | null;
  protected readonly notificationLogInternal: TaskNotificationRecord[] = [];

  constructor(options: MultiTaskUiControllerOptions) {
    this.service = options.service;
    this.notifyHandler = options.onNotify ?? null;
    this.windowFocusedInternal = options.windowFocused !== false;
    this.pauseSupportedInternal =
      options.pauseSupported ?? typeof (options.service as unknown as { pauseTask?: unknown }).pauseTask === "function";
  }

  // -- Public read surface --------------------------------------------------

  get mode(): MultiTaskMode {
    return this.modeInternal;
  }

  get state(): MultiTaskShellState | null {
    return this.stateInternal;
  }

  get selectedTaskId(): string | null {
    return this.selectedTaskIdInternal;
  }

  get createProgress(): CreateTaskProgress {
    return this.createProgressInternal;
  }

  get createBusy(): boolean {
    return this.createBusyInternal;
  }

  get mergeFlow(): MergeFlowState {
    return this.mergeFlowInternal;
  }

  get windowFocused(): boolean {
    return this.windowFocusedInternal;
  }

  get pauseSupported(): boolean {
    return this.pauseSupportedInternal;
  }

  get error(): string | null {
    return this.errorInternal;
  }

  get notificationLog(): readonly TaskNotificationRecord[] {
    return this.notificationLogInternal;
  }

  get limits(): TaskLimits | null {
    return this.stateInternal?.limits ?? null;
  }

  taskError(taskId: string): string | null {
    return this.taskErrors.get(taskId) ?? null;
  }

  selectedActionError(): string | null {
    const selected = this.selectedTaskIdInternal;
    return selected === null ? null : this.taskError(selected);
  }

  snapshotFor(taskId: string): TaskSnapshot | null {
    const store = this.stores.get(taskId);
    const stored = store?.snapshot() ?? null;
    if (this.subscribed.has(taskId) && stored !== null) {
      if (stored.lastSeq >= -1) return stored;
    }
    if (
      this.selectedTaskIdInternal === taskId &&
      this.stateInternal?.selectedSnapshot != null &&
      this.stateInternal.selectedSnapshot.taskId === taskId
    ) {
      return this.stateInternal.selectedSnapshot;
    }
    return stored;
  }

  readonly snapshotLookup = (taskId: string): TaskSnapshot | undefined => {
    return this.snapshotFor(taskId) ?? undefined;
  };

  setNotifyHandler(handler: ((notification: TaskNotification) => void) | null): void {
    this.notifyHandler = handler;
  }

  onChange(listener: ControllerListener): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  // -- Lifecycle / initialization ------------------------------------------

  initialize(): Promise<MultiTaskMode> {
    if (this.modeInternal !== "unknown") return Promise.resolve(this.modeInternal);
    if (this.initializePromise !== null) return this.initializePromise;
    this.initializePromise = this.doInitialize();
    return this.initializePromise;
  }

  protected async doInitialize(): Promise<MultiTaskMode> {
    try {
      const state = await (
        this.service as unknown as { getState: () => Promise<unknown> }
      ).getState();
      if (!isMultiTaskShellState(state)) {
        this.modeInternal = "legacy";
        this.emit();
        return "legacy";
      }
      this.modeInternal = "multi";
      this.applyState(state);
      await this.syncSubscriptions();
      const selected = this.selectedTaskIdInternal;
      if (selected !== null) {
        await this.markViewedIfNeeded(selected, true);
      }
      this.emit();
      return "multi";
    } catch (error) {
      this.modeInternal = "error";
      this.errorInternal = `Multi-task state unavailable: ${sanitizeFailureReason(error)}`;
      this.emit();
      return "error";
    } finally {
      this.initializePromise = null;
    }
  }

  protected applyState(state: MultiTaskShellState): void {
    const previousProjectId = this.projectIdInternal;
    const nextProjectId = state.project?.projectId ?? null;
    if (previousProjectId !== null && nextProjectId !== null && previousProjectId !== nextProjectId) {
      this.stores.clear();
      this.subscribed.clear();
      this.subscribing.clear();
      this.requestedViewedSeq.clear();
      this.notifiedSeq.clear();
      this.taskErrors.clear();
      this.clearCommandState();
      this.mergeFlowInternal = { kind: "idle" };
    }
    if (nextProjectId !== null) this.projectIdInternal = nextProjectId;
    this.stateInternal = state;
    this.selectedTaskIdInternal = state.selectedTaskId;
  }

  protected clearCommandState(): void {
    this.commandProposals.clear();
    this.commandOutputs.clear();
    this.commandLoading.clear();
    this.commandOutputLoading.clear();
  }

  /** Refresh task summaries from the backend (never a local source of truth). */
  refresh(): Promise<void> {
    if (this.modeInternal !== "multi") return Promise.resolve();
    if (this.refreshPromise !== null) return this.refreshPromise;
    this.refreshPromise = this.doRefresh().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  protected async doRefresh(): Promise<void> {
    try {
      const state = await (
        this.service as unknown as { getState: () => Promise<unknown> }
      ).getState();
      if (!isMultiTaskShellState(state)) return;
      this.applyState(state);
      await this.syncSubscriptions();
      await this.catchUpSubscriptions();
      if (
        this.selectedTaskIdInternal !== null &&
        this.windowFocusedInternal
      ) {
        await this.markViewedIfNeeded(this.selectedTaskIdInternal, false);
      }
      this.errorInternal = null;
      this.emit();
    } catch (error) {
      this.errorInternal = `Task state refresh failed: ${sanitizeFailureReason(error)}`;
      this.emit();
    }
  }

  protected scheduleRefresh(): void {
    if (this.refreshQueued || this.disposed) return;
    this.refreshQueued = true;
    this.track(
      Promise.resolve().then(async () => {
        this.refreshQueued = false;
        if (this.disposed || this.modeInternal !== "multi") return;
        try {
          await this.refresh();
        } catch {
          // refresh records its own error state
        }
      }),
    );
  }

  protected async syncSubscriptions(): Promise<void> {
    const state = this.stateInternal;
    if (state === null) return;
    const targets = new Set<string>();
    for (const task of state.tasks) {
      if (task.record.state === "active") targets.add(task.record.taskId);
    }
    if (this.selectedTaskIdInternal !== null) targets.add(this.selectedTaskIdInternal);
    const jobs: Array<Promise<void>> = [];
    for (const taskId of targets) {
      if (!this.subscribed.has(taskId) && !this.subscribing.has(taskId)) {
        jobs.push(this.ensureSubscribed(taskId, false));
      }
    }
    await Promise.allSettled(jobs);
  }

  /**
   * If a task summary reports a higher branch-local seq than the store we
   * rendered, replay the gap from the host (never fabricate or reorder seq).
   */
  protected async catchUpSubscriptions(): Promise<void> {
    const state = this.stateInternal;
    if (state === null) return;
    const jobs: Array<Promise<void>> = [];
    for (const task of state.tasks) {
      const taskId = task.record.taskId;
      if (!this.subscribed.has(taskId)) continue;
      if (task.record.state !== "active" && this.selectedTaskIdInternal !== taskId) {
        continue;
      }
      const stored = this.stores.get(taskId)?.snapshot().lastSeq ?? -1;
      if (task.counts.lastSeq > stored) {
        jobs.push(this.ensureSubscribed(taskId, true));
      }
    }
    await Promise.allSettled(jobs);
  }

  protected ensureSubscribed(taskId: string, resync: boolean): Promise<void> {
    if (this.modeInternal !== "multi") return Promise.resolve();
    const existing = this.subscribing.get(taskId);
    if (existing !== undefined && !resync) return existing;
    if (this.subscribed.has(taskId) && !resync) return Promise.resolve();
    const state = this.stateInternal;
    const task = state?.tasks.find(item => item.record.taskId === taskId);
    if (task === undefined) return Promise.resolve();
    const store = this.getOrCreateStore(taskId);
    const afterSeq = store.snapshot().lastSeq;
    const job = (async () => {
      try {
        const backlog = await this.service.subscribeTask(taskId, afterSeq);
        if (this.disposed) return;
        for (const event of backlog.events) {
          this.applyEventToTask(taskId, event);
        }
        this.subscribed.add(taskId);
        this.clearTaskError(taskId);
      } catch (error) {
        // A cold/archived task may legitimately have no live subscription.
        // Record it only for the selected active task; never fabricate events.
        const task = this.stateInternal?.tasks.find(
          item => item.record.taskId === taskId,
        );
        if (
          this.selectedTaskIdInternal === taskId &&
          task?.record.state !== "archived"
        ) {
          this.setTaskErrorSilent(taskId, sanitizeFailureReason(error));
        }
      }
    })().finally(() => {
      if (this.subscribing.get(taskId) === job) this.subscribing.delete(taskId);
    });
    this.subscribing.set(taskId, job);
    return job;
  }

  protected getOrCreateStore(taskId: string): TaskStore {
    const task = this.stateInternal?.tasks.find(item => item.record.taskId === taskId);
    const version = task?.runtime.connection.contractVersion ?? null;
    let store = this.stores.get(taskId);
    if (store === undefined) {
      store = new TaskStore(this.projectIdInternal ?? "project", taskId, version);
      this.stores.set(taskId, store);
    } else if (version !== null) {
      store.setContractVersion(version);
    }
    return store;
  }

  // -- Event delivery (push from backend) ----------------------------------

  /**
   * Deliver one durable event tagged with its owning task. `taskId === null`
   * routes a runtime-scoped event to the selected task only.
   */
  deliverTaskEvent(taskId: string | null, event: EventEnvelope): void {
    if (this.disposed || this.modeInternal !== "multi") return;
    let target = taskId ?? event.taskId;
    if (taskId !== null && event.taskId !== null && event.taskId !== taskId) {
      return; // Inconsistent cross-task push: never apply.
    }
    if (target === null) {
      // Only runtime-scoped events may omit a task id; attribute to selected.
      target = this.selectedTaskIdInternal;
    }
    if (target === null) return;
    const applied = this.applyEventToTask(target, event);
    if (applied === null) return;
    this.emit();
    if (applied === "applied" || applied === "out-of-order") {
      if (target === this.selectedTaskIdInternal && this.windowFocusedInternal) {
        this.track(this.markViewedIfNeeded(target, false).catch(() => undefined));
      }
      this.scheduleRefresh();
    }
  }

  /** Compatibility push: route by `event.taskId`; null -> selected task. */
  deliverEvent(event: EventEnvelope): void {
    this.deliverTaskEvent(event.taskId, event);
  }

  deliverTaskStream(taskId: string, frame: StreamFrame): void {
    if (this.disposed || this.modeInternal !== "multi") return;
    const record = this.stateInternal?.tasks.find(task => task.record.taskId === taskId);
    if (record === undefined) return;
    if (frame.taskId !== record.record.taskId) return;
    if (frame.projectId !== this.projectIdInternal) return;
    const store = this.stores.get(taskId);
    if (store === undefined) return;
    if (store.applyStream(frame)) this.emit();
  }

  protected applyEventToTask(
    taskId: string,
    event: EventEnvelope,
  ): "applied" | "duplicate" | "out-of-order" | "rejected" | null {
    const state = this.stateInternal;
    if (state === null) return null;
    const task = state.tasks.find(item => item.record.taskId === taskId);
    if (task === undefined) return null;
    if (!isEventForTask(task.record, this.projectIdInternal, event)) {
      return "rejected";
    }
    const store = this.getOrCreateStore(taskId);
    const result = store.apply(event);
    if (result === "invalid" || result === "wrong-scope" || result === "unsupported-version") {
      return "rejected";
    }
    if (result === "applied" || result === "duplicate") {
      const last = this.notifiedSeq.get(taskId) ?? -1;
      const notification = buildTaskNotificationIfDue({
        event,
        taskId,
        task,
        selectedTaskId: this.selectedTaskIdInternal,
        windowFocused: this.windowFocusedInternal,
        lastNotifiedSeq: last,
      });
      if (notification !== null) {
        this.notifiedSeq.set(taskId, event.seq);
        const record: TaskNotificationRecord = {
          notification,
          message: taskNotificationMessage(notification),
          seq: event.seq,
        };
        this.notificationLogInternal.push(record);
        if (this.notificationLogInternal.length > 100) this.notificationLogInternal.shift();
        this.notifyHandler?.(notification);
      }
    }
    return result;
  }

  // -- Selection / unread ---------------------------------------------------

  async selectTask(taskId: string): Promise<boolean> {
    if (this.modeInternal !== "multi") return false;
    this.mergeFlowInternal = { kind: "idle" };
    this.clearTaskError(taskId);
    try {
      const state = await this.service.selectTask(taskId);
      if (isMultiTaskShellState(state)) {
        this.applyState(state);
        if (this.selectedTaskIdInternal !== taskId) this.selectedTaskIdInternal = taskId;
      }
      // Command proposal/output reads are scoped to the backend session's
      // selected task; discard cached results so they are re-read only under
      // the newly selected task.
      this.clearCommandState();
      await this.ensureSubscribed(taskId, true);
      await this.markViewedIfNeeded(taskId, true);
      await this.refresh().catch(() => undefined);
      await this.markViewedIfNeeded(taskId, true);
      this.emit();
      return true;
    } catch (error) {
      this.setTaskErrorSilent(taskId, sanitizeFailureReason(error));
      this.emit();
      return false;
    }
  }

  protected async markViewedIfNeeded(taskId: string, explicit: boolean): Promise<void> {
    if (this.modeInternal !== "multi") return;
    if (!this.windowFocusedInternal && !explicit) return;
    const state = this.stateInternal;
    const task = state?.tasks.find(item => item.record.taskId === taskId);
    if (task === undefined) return;
    if (task.record.state === "archived") return;
    const snapshot = this.snapshotFor(taskId);
    const marker = markViewedThroughSeq(task, snapshot);
    if (marker === null) return;
    const lock = Math.max(
      task.unread.lastViewedSeq,
      this.requestedViewedSeq.get(taskId) ?? -1,
    );
    if (marker <= lock) return;
    this.requestedViewedSeq.set(taskId, marker);
    try {
      const unread = await this.service.markTaskViewed(taskId, marker);
      this.applyUnreadState(taskId, unread);
      this.emit();
    } catch (error) {
      if (this.selectedTaskIdInternal === taskId) {
        this.setTaskErrorSilent(taskId, sanitizeFailureReason(error));
      }
    }
  }

  protected applyUnreadState(taskId: string, unread: TaskUnreadState): void {
    const state = this.stateInternal;
    if (state === null) return;
    const tasks = state.tasks.map(task =>
      task.record.taskId === taskId ? { ...task, unread: { ...unread } } : task,
    );
    this.stateInternal = { ...state, tasks };
  }

  setWindowFocused(focused: boolean): void {
    if (this.windowFocusedInternal === focused) return;
    this.windowFocusedInternal = focused;
    this.emit();
    if (focused && this.selectedTaskIdInternal !== null) {
      this.track(this.markViewedIfNeeded(this.selectedTaskIdInternal, false).catch(() => undefined));
    }
  }

  // -- Create task ----------------------------------------------------------

  async createTask(rawTitle: string): Promise<TaskSummaryView | null> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return null;
    if (this.createBusyInternal) return null;
    const title = normalizeTaskTitle(rawTitle);
    const validation = validateCreateTaskTitle(
      rawTitle,
      this.stateInternal.tasks,
      this.stateInternal.limits,
    );
    const key = titleKey(title);
    if (!validation.ok) {
      this.createProgressInternal = {
        kind: "failed",
        title,
        reason: validation.error ?? "Task title is invalid.",
        taskCreated: false,
        taskId: null,
      };
      this.emit();
      return null;
    }
    if (this.creatingTitleKey === key) {
      // Never create a second task for a title already being created.
      this.createProgressInternal = {
        kind: "failed",
        title,
        reason: "A task with this title is already being created. Wait for it to finish.",
        taskCreated: false,
        taskId: null,
      };
      this.emit();
      return null;
    }
    this.createBusyInternal = true;
    this.creatingTitleKey = key;
    this.createProgressInternal = { kind: "creating_worktree", title };
    this.emit();
    let created: TaskSummaryView;
    try {
      created = await this.service.createTask({ title });
    } catch (error) {
      this.createBusyInternal = false;
      this.creatingTitleKey = null;
      this.createProgressInternal = {
        kind: "failed",
        title,
        reason: sanitizeFailureReason(error),
        taskCreated: false,
        taskId: null,
      };
      this.emit();
      return null;
    }
    this.createProgressInternal = {
      kind: "starting_sidecar",
      title: created.record.title,
      taskId: created.record.taskId,
    };
    this.emit();
    try {
      const selected = await this.service.selectTask(created.record.taskId);
      if (isMultiTaskShellState(selected)) {
        this.applyState(selected);
        if (this.selectedTaskIdInternal !== created.record.taskId) {
          this.selectedTaskIdInternal = created.record.taskId;
        }
      } else {
        await this.refresh();
      }
      this.creatingTitleKey = null;
      this.createBusyInternal = false;
      await this.ensureSubscribed(created.record.taskId, true);
      await this.markViewedIfNeeded(created.record.taskId, true);
      this.createProgressInternal = {
        kind: "ready",
        title: created.record.title,
        taskId: created.record.taskId,
        branchName: created.record.branchName,
        baseCommit: created.record.baseCommit,
        worktreePath: created.record.worktreePath,
      };
      this.emit();
      return created;
    } catch (error) {
      this.creatingTitleKey = null;
      this.createBusyInternal = false;
      this.createProgressInternal = {
        kind: "failed",
        title: created.record.title,
        reason: `Task was created, but its sidecar could not start: ${sanitizeFailureReason(error)}`,
        taskCreated: true,
        taskId: created.record.taskId,
      };
      await this.refresh().catch(() => undefined);
      this.emit();
      return null;
    }
  }

  resetCreateProgress(): void {
    if (this.createBusyInternal) return;
    if (this.createProgressInternal.kind === "idle") return;
    this.createProgressInternal = { kind: "idle" };
    this.emit();
  }

  // -- Task actions ---------------------------------------------------------

  async pauseTask(taskId: string): Promise<boolean> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return false;
    const task = this.findTask(taskId);
    if (task === undefined) return false;
    const header = buildTaskHeaderView({
      task,
      snapshot: this.snapshotFor(taskId),
      pauseSupported: this.pauseSupportedInternal,
    });
    if (!header.actions.pause.enabled) {
      this.setTaskErrorSilent(taskId, header.actions.pause.reason ?? "The task cannot be paused.");
      this.emit();
      return false;
    }
    const pause = (this.service as unknown as {
      pauseTask?: (id: string) => Promise<TaskSummaryView>;
    }).pauseTask;
    if (typeof pause !== "function") {
      this.pauseSupportedInternal = false;
      this.setTaskErrorSilent(
        taskId,
        "This host build does not expose an idle-task pause operation; no sidecar was stopped.",
      );
      this.emit();
      return false;
    }
    try {
      await pause.call(this.service, taskId);
      this.clearTaskError(taskId);
      await this.refresh();
      this.emit();
      return true;
    } catch (error) {
      const message = sanitizeFailureReason(error);
      if (/method not found|not a function|undefined/i.test(message)) {
        this.pauseSupportedInternal = false;
        this.setTaskErrorSilent(
          taskId,
          "This host build does not expose an idle-task pause operation; no sidecar was stopped.",
        );
      } else {
        this.setTaskErrorSilent(taskId, `Pause failed: ${message}`);
      }
      this.emit();
      return false;
    }
  }

  async resumeTask(taskId: string): Promise<boolean> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return false;
    const task = this.findTask(taskId);
    if (task === undefined) return false;
    const header = buildTaskHeaderView({
      task,
      snapshot: this.snapshotFor(taskId),
      pauseSupported: this.pauseSupportedInternal,
    });
    if (!header.actions.resume.enabled) {
      this.setTaskErrorSilent(taskId, header.actions.resume.reason ?? "The task cannot be resumed.");
      this.emit();
      return false;
    }
    // Resume is focus activation; the interface has no separate activate RPC.
    return this.selectTask(taskId);
  }

  async archiveTask(taskId: string): Promise<boolean> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return false;
    const task = this.findTask(taskId);
    if (task === undefined) return false;
    const header = buildTaskHeaderView({
      task,
      snapshot: this.snapshotFor(taskId),
      pauseSupported: this.pauseSupportedInternal,
    });
    if (!header.actions.archive.enabled) {
      this.setTaskErrorSilent(taskId, header.actions.archive.reason ?? "The task cannot be archived.");
      this.emit();
      return false;
    }
    try {
      await this.service.archiveTask(taskId);
      this.clearTaskError(taskId);
      if (this.mergeFlowInternal.kind !== "idle") this.mergeFlowInternal = { kind: "idle" };
      await this.refresh();
      this.emit();
      return true;
    } catch (error) {
      this.setTaskErrorSilent(taskId, `Archive failed: ${sanitizeFailureReason(error)}`);
      this.emit();
      return false;
    }
  }

  async unarchiveTask(taskId: string): Promise<boolean> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return false;
    const task = this.findTask(taskId);
    if (task === undefined) return false;
    const header = buildTaskHeaderView({
      task,
      snapshot: this.snapshotFor(taskId),
      pauseSupported: this.pauseSupportedInternal,
    });
    if (!header.actions.unarchive.enabled) {
      this.setTaskErrorSilent(taskId, header.actions.unarchive.reason ?? "The task cannot be unarchived.");
      this.emit();
      return false;
    }
    try {
      await this.service.unarchiveTask(taskId);
      this.clearTaskError(taskId);
      await this.refresh();
      await this.ensureSubscribed(taskId, true);
      this.emit();
      return true;
    } catch (error) {
      this.setTaskErrorSilent(taskId, `Unarchive failed: ${sanitizeFailureReason(error)}`);
      this.emit();
      return false;
    }
  }

  async startRun(
    taskId: string,
    objective: string,
    message: string,
  ): Promise<CommandOutcome | null> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return null;
    const task = this.findTask(taskId);
    if (task === undefined) return null;
    const gate = checkStartRunAllowed({
      task,
      tasks: this.stateInternal.tasks,
      limits: this.stateInternal.limits,
      snapshot: this.snapshotFor(taskId),
    });
    if (!gate.allowed) {
      // Refuse locally; never create a pending run that auto-sends later.
      this.setTaskErrorSilent(taskId, gate.reason ?? "A run cannot be started in this task.");
      this.emit();
      return null;
    }
    try {
      const outcome = await this.service.startRun(taskId, objective, message);
      if (!outcome.ok) {
        this.setTaskErrorSilent(
          taskId,
          sanitizeFailureReason(outcome.error) || "The run could not be started.",
        );
      } else {
        this.clearTaskError(taskId);
      }
      await this.refresh().catch(() => undefined);
      this.emit();
      return outcome;
    } catch (error) {
      this.setTaskErrorSilent(taskId, `Run start failed: ${sanitizeFailureReason(error)}`);
      this.emit();
      return null;
    }
  }

  async cancelRun(taskId: string, reason: string | null): Promise<CommandOutcome | null> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return null;
    if (this.findTask(taskId) === undefined) return null;
    try {
      const outcome = await this.service.cancelRun(taskId, reason);
      if (!outcome.ok) {
        this.setTaskErrorSilent(taskId, sanitizeFailureReason(outcome.error));
      } else {
        this.clearTaskError(taskId);
      }
      await this.refresh().catch(() => undefined);
      this.emit();
      return outcome;
    } catch (error) {
      this.setTaskErrorSilent(taskId, `Cancel failed: ${sanitizeFailureReason(error)}`);
      this.emit();
      return null;
    }
  }

  async decideTool(
    taskId: string,
    displayed: ToolApprovalView,
    decision: "approve" | "deny",
    reason: string | null,
  ): Promise<CommandOutcome | null> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return null;
    if (this.findTask(taskId) === undefined) return null;
    if (displayed.taskId !== taskId) {
      this.setTaskErrorSilent(
        taskId,
        "APPROVAL_MISMATCH: the displayed approval belongs to a different task; nothing was sent.",
      );
      this.emit();
      return null;
    }
    if (this.selectedTaskIdInternal !== taskId) {
      this.setTaskErrorSilent(
        taskId,
        "APPROVAL_MISMATCH: the task is not the one displayed in this window; nothing was sent.",
      );
      this.emit();
      return null;
    }
    const snapshot = this.snapshotFor(taskId);
    const binding = verifyApprovalBinding(displayed, this.selectedTaskIdInternal, snapshot);
    if (!binding.bound) {
      this.setTaskErrorSilent(
        taskId,
        `APPROVAL_MISMATCH: ${binding.reason ?? "the approval binding is stale"}; nothing was sent.`,
      );
      this.emit();
      return null;
    }
    const input = buildToolDecisionInput(taskId, displayed, decision, reason);
    if (input === null) return null;
    try {
      const outcome = await this.service.decideTool(input);
      if (!outcome.ok) {
        this.setTaskErrorSilent(taskId, sanitizeFailureReason(outcome.error));
      } else {
        this.clearTaskError(taskId);
      }
      await this.refresh().catch(() => undefined);
      this.emit();
      return outcome;
    } catch (error) {
      this.setTaskErrorSilent(taskId, `Decision failed: ${sanitizeFailureReason(error)}`);
      this.emit();
      return null;
    }
  }

  async reconcileTool(
    taskId: string,
    input: {
      toolCallId: string;
      resolution: "applied" | "not_applied";
      decisionId: string;
      note: string | null;
    },
  ): Promise<CommandOutcome | null> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return null;
    if (this.findTask(taskId) === undefined) return null;
    const snapshot = this.snapshotFor(taskId);
    const scoped =
      snapshot !== null && snapshot.taskId === taskId ? snapshot : null;
    if (
      scoped === null ||
      !scoped.unresolvedOutcomes.some(item => item.toolCallId === input.toolCallId)
    ) {
      this.setTaskErrorSilent(
        taskId,
        "This unresolved outcome does not belong to the displayed task; nothing was sent.",
      );
      this.emit();
      return null;
    }
    try {
      const outcome = await this.service.reconcileTool(taskId, input);
      if (!outcome.ok) {
        this.setTaskErrorSilent(taskId, sanitizeFailureReason(outcome.error));
      } else {
        this.clearTaskError(taskId);
      }
      await this.refresh().catch(() => undefined);
      this.emit();
      return outcome;
    } catch (error) {
      this.setTaskErrorSilent(taskId, `Reconciliation failed: ${sanitizeFailureReason(error)}`);
      this.emit();
      return null;
    }
  }

  async getReview(taskId: string, toolCallId: string): Promise<ReviewDocument> {
    if (this.findTask(taskId) === undefined) {
      throw new Error("The requested review task is not in this window's task list.");
    }
    return this.service.getReview(taskId, toolCallId);
  }

  // -- Command proposal / output (2.1.0, selected-task scoped) --------------

  commandProposalState(
    taskId: string,
    toolCallId: string,
    proposalHash: string,
  ): CommandProposalState | undefined {
    if (this.selectedTaskIdInternal !== taskId) return undefined;
    return this.commandProposals.get(`${taskId}\u0000${toolCallId}\u0000${proposalHash}`);
  }

  commandOutputState(taskId: string, toolCallId: string): CommandOutputState | undefined {
    if (this.selectedTaskIdInternal !== taskId) return undefined;
    return this.commandOutputs.get(commandToolKey(taskId, toolCallId));
  }

  /**
   * Read the verified local proposal blob through the backend-only port for
   * the selected task. No taskId is sent: the backend derives the task from
   * this window's selected-task session.
   */
  async ensureCommandProposal(
    taskId: string,
    tool: { toolCallId: string; proposalHash: string; proposalRef?: string | null },
  ): Promise<void> {
    if (this.modeInternal !== "multi") return;
    if (this.selectedTaskIdInternal !== taskId) return;
    const key = `${taskId}\u0000${tool.toolCallId}\u0000${tool.proposalHash}`;
    const existing = this.commandProposals.get(key);
    if (existing !== undefined && existing.status !== "loading") return;
    if (this.commandLoading.has(key)) return;
    const ref = typeof tool.proposalRef === "string" ? tool.proposalRef : null;
    if (ref === null || ref.length === 0) {
      this.commandProposals.set(key, {
        status: "missing",
        error: {
          code: "PROPOSAL_NOT_FOUND",
          message: "The local proposal blob reference is unavailable for this approval.",
        },
      });
      this.emit();
      return;
    }
    if (!/^[0-9a-f]{64}$/.test(ref)) {
      this.commandProposals.set(key, {
        status: "missing",
        error: {
          code: "PATH_ESCAPE",
          message: "The proposal reference is not a SHA-256 hex digest.",
        },
      });
      this.emit();
      return;
    }
    const getter = this.service.getCommandProposal;
    if (typeof getter !== "function") {
      this.commandProposals.set(key, {
        status: "missing",
        error: {
          code: "PROPOSAL_NOT_FOUND",
          message: "This host build does not expose the trusted command proposal reader.",
        },
      });
      this.emit();
      return;
    }
    this.commandLoading.add(key);
    this.commandProposals.set(key, { status: "loading" });
    this.emit();
    try {
      const result = await getter.call(this.service, {
        toolCallId: tool.toolCallId,
        proposalRef: ref,
        expectedProposalHash: tool.proposalHash,
      });
      if (this.selectedTaskIdInternal !== taskId) return;
      if (result !== null && typeof result === "object" && result.ok === true) {
        const detail = result.detail;
        if (
          isCommandProposalDetail(detail) &&
          detail.taskId === taskId &&
          detail.toolCallId === tool.toolCallId &&
          detail.proposalHash === tool.proposalHash
        ) {
          this.commandProposals.set(key, {
            status: "verified",
            detail: sanitizeCommandProposalDetail(detail),
          });
        } else {
          this.commandProposals.set(key, {
            status: "hash_mismatch",
            error: {
              code: "PROPOSAL_HASH_MISMATCH",
              message:
                "The verified proposal detail does not match the displayed task, tool call or proposal hash.",
            },
          });
        }
      } else if (result !== null && typeof result === "object" && result.ok === false) {
        const error = result.error as { code?: unknown; message?: unknown } | undefined;
        const code = typeof error?.code === "string" ? error.code : "PROPOSAL_NOT_FOUND";
        const message =
          typeof error?.message === "string"
            ? error.message
            : "The local proposal blob could not be read.";
        this.commandProposals.set(key, {
          status: code === "PROPOSAL_HASH_MISMATCH" ? "hash_mismatch" : "missing",
          error: { code, message },
        });
      } else {
        this.commandProposals.set(key, {
          status: "missing",
          error: {
            code: "PROPOSAL_NOT_FOUND",
            message: "The command proposal reader returned an invalid result.",
          },
        });
      }
    } catch (error) {
      if (this.selectedTaskIdInternal === taskId) {
        this.commandProposals.set(key, {
          status: "missing",
          error: { code: "PROPOSAL_NOT_FOUND", message: sanitizeFailureReason(error) },
        });
      }
    } finally {
      this.commandLoading.delete(key);
      this.emit();
    }
  }

  /** Read bounded, redacted stdout/stderr excerpts for one selected-task command. */
  async ensureCommandOutput(taskId: string, toolCallId: string): Promise<void> {
    if (this.modeInternal !== "multi") return;
    if (this.selectedTaskIdInternal !== taskId) return;
    const key = commandToolKey(taskId, toolCallId);
    if (this.commandOutputs.get(key)?.loaded === true) return;
    if (this.commandOutputLoading.has(key)) return;
    const getter = this.service.getCommandOutput;
    if (typeof getter !== "function") {
      this.commandOutputs.set(key, { stdout: null, stderr: null, loaded: true });
      this.emit();
      return;
    }
    this.commandOutputLoading.add(key);
    try {
      const result = await getter.call(this.service, { toolCallId });
      if (this.selectedTaskIdInternal !== taskId) return;
      if (result !== null && typeof result === "object" && result.ok === true) {
        this.commandOutputs.set(key, {
          stdout: sanitizeCommandOutputExcerpt(result.stdout),
          stderr: sanitizeCommandOutputExcerpt(result.stderr),
          loaded: true,
        });
      } else if (result !== null && typeof result === "object" && result.ok === false) {
        const error = result.error as { code?: unknown; message?: unknown } | undefined;
        this.commandOutputs.set(key, {
          stdout: null,
          stderr: null,
          loaded: true,
          error: {
            code: typeof error?.code === "string" ? error.code : "OUTPUT_NOT_FOUND",
            message:
              typeof error?.message === "string"
                ? error.message
                : "The command output excerpt could not be read.",
          },
        });
      } else {
        this.commandOutputs.set(key, {
          stdout: null,
          stderr: null,
          loaded: true,
          error: {
            code: "OUTPUT_NOT_FOUND",
            message: "The command output reader returned an invalid result.",
          },
        });
      }
    } catch (error) {
      if (this.selectedTaskIdInternal === taskId) {
        this.commandOutputs.set(key, {
          stdout: null,
          stderr: null,
          loaded: true,
          error: { code: "OUTPUT_NOT_FOUND", message: sanitizeFailureReason(error) },
        });
      }
    } finally {
      this.commandOutputLoading.delete(key);
      this.emit();
    }
  }

  /**
   * Decide one command approval. Approve requires the verified local proposal
   * detail; Deny remains possible for an unverifiable proposal under the same
   * exact binding. The normal decide -> execute flow is preserved.
   */
  async decideCommandTool(
    taskId: string,
    card: CommandApprovalCardView,
    decision: "approve" | "deny",
    reason: string | null = null,
  ): Promise<CommandOutcome | null> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return null;
    if (this.findTask(taskId) === undefined) return null;
    if (card.taskId !== taskId) {
      this.setTaskErrorSilent(
        taskId,
        "APPROVAL_MISMATCH: the displayed command approval belongs to a different task; nothing was sent.",
      );
      this.emit();
      return null;
    }
    if (this.selectedTaskIdInternal !== taskId) {
      this.setTaskErrorSilent(
        taskId,
        "APPROVAL_MISMATCH: the task is not the one displayed in this window; nothing was sent.",
      );
      this.emit();
      return null;
    }
    const snapshot = this.snapshotFor(taskId);
    const pending = snapshot?.pendingApprovals.find(
      item => item.toolCallId === card.toolCallId,
    );
    if (
      pending === undefined ||
      pending.toolName !== "command" ||
      pending.proposalHash !== card.proposalHash
    ) {
      this.setTaskErrorSilent(
        taskId,
        "APPROVAL_MISMATCH: the command approval is no longer pending for the displayed proposal; nothing was sent.",
      );
      this.emit();
      return null;
    }
    if (decision === "approve") {
      const key = `${taskId}\u0000${card.toolCallId}\u0000${card.proposalHash}`;
      const state = this.commandProposals.get(key);
      const detail = state?.status === "verified" ? state.detail : undefined;
      if (
        card.proposalIntegrity !== "verified" ||
        state?.status !== "verified" ||
        detail === undefined ||
        detail.taskId !== taskId ||
        detail.toolCallId !== pending.toolCallId ||
        detail.proposalHash !== pending.proposalHash
      ) {
        const code =
          card.proposalIntegrity === "hash_mismatch" ||
          state?.error?.code === "PROPOSAL_HASH_MISMATCH"
            ? "PROPOSAL_HASH_MISMATCH"
            : "PROPOSAL_NOT_FOUND";
        this.setTaskErrorSilent(
          taskId,
          `${code}: the verified local proposal blob is required before approving; nothing was sent.`,
        );
        this.emit();
        return null;
      }
    }
    return this.decideTool(taskId, toToolApprovalView(taskId, pending), decision, reason);
  }

  // -- Merge flow -----------------------------------------------------------

  openMergeDialog(taskId: string): boolean {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return false;
    const task = this.findTask(taskId);
    if (task === undefined) return false;
    if (this.selectedTaskIdInternal !== taskId) {
      this.setTaskErrorSilent(taskId, "Select the task before starting its merge flow.");
      this.emit();
      return false;
    }
    const panel = buildMergePanelView(task, this.stateInternal.project?.baseBranch ?? null);
    if (!panel.canOpenConfirm) {
      this.setTaskErrorSilent(
        taskId,
        panel.blockedExplanation ?? "This task is not ready to merge.",
      );
      this.emit();
      return false;
    }
    const confirmation = createMergeConfirmation(task);
    if (confirmation === null) {
      this.setTaskErrorSilent(taskId, "This task is not ready to merge.");
      this.emit();
      return false;
    }
    this.mergeFlowInternal = { kind: "confirm", confirmation };
    this.clearTaskError(taskId);
    this.emit();
    return true;
  }

  async confirmMerge(taskId: string): Promise<MergeOutcome | null> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return null;
    const flow = this.mergeFlowInternal;
    if (flow.kind !== "confirm" || flow.confirmation.taskId !== taskId) {
      this.setTaskErrorSilent(taskId, "There is no merge confirmation to submit for this task.");
      this.emit();
      return null;
    }
    const confirmation = flow.confirmation;
    this.mergeFlowInternal = { kind: "submitting", confirmation };
    this.emit();
    try {
      const outcome = await this.service.mergeTask({ ...confirmation, confirmed: true });
      this.mergeFlowInternal = { kind: "result", outcome };
      if (outcome.kind === "blocked" || outcome.kind === "confirmation_mismatch") {
        // Nothing changed; refresh so the UI re-reads current heads/state.
      }
      await this.refresh().catch(() => undefined);
      this.emit();
      return outcome;
    } catch (error) {
      this.mergeFlowInternal = { kind: "idle" };
      this.setTaskErrorSilent(taskId, `Merge failed: ${sanitizeFailureReason(error)}`);
      this.emit();
      return null;
    }
  }

  cancelMergeDialog(): void {
    if (this.mergeFlowInternal.kind === "submitting") return;
    this.mergeFlowInternal = { kind: "idle" };
    this.emit();
  }

  resetMergeFlow(): void {
    if (this.mergeFlowInternal.kind === "submitting") return;
    if (this.mergeFlowInternal.kind === "idle") return;
    this.mergeFlowInternal = { kind: "idle" };
    this.emit();
  }

  // -- Terminal -------------------------------------------------------------

  async openTerminalInWorktree(taskId: string): Promise<TerminalOpenResult | null> {
    if (this.modeInternal !== "multi" || this.stateInternal === null) return null;
    const task = this.findTask(taskId);
    if (task === undefined) return null;
    if (task.record.state === "archived") {
      this.setTaskErrorSilent(taskId, "Archived tasks are read-only.");
      this.emit();
      return null;
    }
    try {
      const result = await this.service.openTerminalInWorktree(taskId);
      if (!result.opened) {
        this.setTaskErrorSilent(
          taskId,
          result.reason === "unsupported"
            ? "The host does not support opening a terminal for this worktree."
            : "The host reports the task worktree is invalid; nothing was opened or repaired.",
        );
      } else {
        this.clearTaskError(taskId);
      }
      this.emit();
      return result;
    } catch (error) {
      this.setTaskErrorSilent(taskId, `Terminal open failed: ${sanitizeFailureReason(error)}`);
      this.emit();
      return null;
    }
  }

  // -- Helpers --------------------------------------------------------------

  protected findTask(taskId: string): TaskSummaryView | undefined {
    return this.stateInternal?.tasks.find(task => task.record.taskId === taskId);
  }

  protected setTaskErrorSilent(taskId: string, message: string): void {
    this.taskErrors.set(taskId, message);
  }

  clearTaskError(taskId: string): void {
    if (this.taskErrors.delete(taskId)) this.emit();
  }

  clearError(): void {
    if (this.errorInternal === null) return;
    this.errorInternal = null;
    this.emit();
  }

  protected track<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.finally(() => {
      this.pending.delete(tracked);
    });
    this.pending.add(tracked);
    return tracked;
  }

  /** Test/UI helper: wait for all background refreshes and cursor updates. */
  async whenIdle(): Promise<void> {
    for (let guard = 0; guard < 50; guard++) {
      if (this.pending.size === 0) {
        await Promise.resolve();
        if (this.pending.size === 0) return;
      }
      await Promise.allSettled([...this.pending]);
    }
  }

  protected emit(): void {
    if (this.disposed) return;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A listener failure must not break event routing.
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.pending.clear();
    this.subscribing.clear();
  }
}


// Re-exported type-only helper to keep imports in browser code narrow.
export type { MultiTaskShellState };

function sanitizeCommandOutputExcerpt(value: unknown): CommandOutputExcerpt | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as { text?: unknown; truncated?: unknown; redacted?: unknown };
  if (typeof candidate.text !== "string") return null;
  return {
    text: candidate.text,
    truncated: candidate.truncated === true,
    redacted: candidate.redacted === true,
  };
}
