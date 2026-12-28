import type { EventEnvelope, EventType } from "../src/common/contracts";
import type { CommandOutcome, ReviewDocument } from "../src/common/rpc";
import type {
  CommandOutputReadResult,
  CommandProposalReadResult,
  ProposeCommandInput,
} from "../src/common/command-view-model";
import { TaskStore } from "../src/common/view-model";
import type {
  AdeMultiTaskService,
  Backlog,
  CreateTaskInput,
  MergeOutcome,
  MergeTaskInput,
  MultiTaskShellState,
  TaskLimits,
  TaskSummaryView,
  TaskUnreadState,
  TerminalOpenResult,
  ToolDecisionInput,
} from "../src/common/tasks";
import { DEFAULT_TASK_LIMITS } from "../src/common/tasks";
import {
  BASE_COMMIT,
  BASE_HEAD,
  PROJECT_ID,
  TASK_HEAD,
  emptySnapshot,
  makeBackendInfo,
  makeConnection,
  makeProject,
  makeTaskEvent,
  makeTaskRecord,
} from "./task-fixtures";

export interface FakeBackendOptions {
  tasks?: TaskSummaryView[];
  project?: ReturnType<typeof makeProject> | null;
  selectedTaskId?: string | null;
  limits?: TaskLimits;
  baseHead?: string | null;
  pauseSupported?: boolean;
  /** Simulate the legacy single-task backend state. */
  legacyState?: unknown;
  failGetState?: boolean;
  subscribeFailure?: (taskId: string) => boolean;
  createTaskImpl?: (input: CreateTaskInput) => Promise<TaskSummaryView>;
  selectTaskImpl?: (taskId: string) => Promise<MultiTaskShellState>;
  startRunImpl?: (
    taskId: string,
    objective: string,
    message: string,
  ) => Promise<CommandOutcome>;
  mergeOutcomes?: Map<string, MergeOutcome>;
  terminalResult?: (taskId: string) => TerminalOpenResult;
  commandProposalImpl?: (input: {
    toolCallId: string;
    proposalRef: string;
    expectedProposalHash: string;
  }) => Promise<CommandProposalReadResult> | CommandProposalReadResult;
  commandOutputImpl?: (input: {
    toolCallId: string;
  }) => Promise<CommandOutputReadResult> | CommandOutputReadResult;
  proposeCommandImpl?: (input: ProposeCommandInput) => Promise<CommandOutcome>;
}

export interface FakeBackendHandle {
  service: AdeMultiTaskService;
  tasks: TaskSummaryView[];
  project: ReturnType<typeof makeProject> | null;
  selectedTaskId: string | null;
  calls: {
    getState: number;
    listTasks: number;
    createTask: CreateTaskInput[];
    selectTask: string[];
    subscribeTask: Array<{ taskId: string; afterSeq: number }>;
    startRun: Array<{ taskId: string; objective: string; message: string }>;
    cancelRun: Array<{ taskId: string; reason: string | null }>;
    decideTool: ToolDecisionInput[];
    reconcileTool: Array<{ taskId: string; input: Record<string, unknown> }>;
    getReview: Array<{ taskId: string; toolCallId: string }>;
    getCommandProposal: Array<{
      toolCallId: string;
      proposalRef: string;
      expectedProposalHash: string;
    }>;
    getCommandOutput: Array<{ toolCallId: string }>;
    proposeCommand: ProposeCommandInput[];
    markTaskViewed: Array<{ taskId: string; throughSeq: number }>;
    mergeTask: MergeTaskInput[];
    openTerminalInWorktree: string[];
    archiveTask: string[];
    unarchiveTask: string[];
    pauseTask: string[];
  };
  emit(
    taskId: string,
    type: EventType,
    payload: unknown,
    options?: {
      eventTaskId?: string | null;
      branchId?: string;
      projectId?: string;
      runId?: string | null;
      timestamp?: string;
      schemaVersion?: string;
    },
  ): EventEnvelope;
  subscribeEvents(taskId: string, afterSeq?: number): EventEnvelope[];
  task(taskId: string): TaskSummaryView;
  setSlot(taskId: string, slot: TaskSummaryView["runtime"]["slot"]): void;
  updateTask(taskId: string, patch: Partial<TaskSummaryView>): void;
  state(): MultiTaskShellState;
}

const ATTENTION_TYPES = new Set<string>([
  "tool.approval_requested",
  "run.blocked",
  "tool.outcome_unknown",
  "run.failed",
  "run.completed",
  "run.cancelled",
]);

function fakeOutcomeError(code: string, message: string): CommandOutcome {
  return {
    ok: false,
    commandId: null,
    error: { code, message, retryable: false } as unknown as CommandOutcome extends {
      ok: false;
      error: infer E;
    }
      ? E
      : never,
  } as unknown as CommandOutcome;
}

export function createFakeBackend(options: FakeBackendOptions = {}): FakeBackendHandle {
  const calls: FakeBackendHandle["calls"] = {
    getState: 0,
    listTasks: 0,
    createTask: [],
    selectTask: [],
    subscribeTask: [],
    startRun: [],
    cancelRun: [],
    decideTool: [],
    reconcileTool: [],
    getReview: [],
    getCommandProposal: [],
    getCommandOutput: [],
    proposeCommand: [],
    markTaskViewed: [],
    mergeTask: [],
    openTerminalInWorktree: [],
    archiveTask: [],
    unarchiveTask: [],
    pauseTask: [],
  };
  const project = options.project !== undefined ? options.project : makeProject();
  const limits = options.limits ?? { ...DEFAULT_TASK_LIMITS };
  const baseHead = options.baseHead !== undefined ? options.baseHead : BASE_HEAD;
  let selectedTaskId =
    options.selectedTaskId !== undefined
      ? options.selectedTaskId
      : options.tasks?.[0]?.record.taskId ?? null;
  const tasks = options.tasks ?? [];
  const projectId = project?.projectId ?? PROJECT_ID;
  const stores = new Map<string, TaskStore>();
  const eventsByTask = new Map<string, EventEnvelope[]>();
  const nextSeq = new Map<string, number>();
  const mergeOutcomes = options.mergeOutcomes ?? new Map<string, MergeOutcome>();
  let taskCounter = 0;

  const cloneUnread = (unread: TaskUnreadState): TaskUnreadState => ({ ...unread });

  const cloneTask = (task: TaskSummaryView): TaskSummaryView => ({
    record: { ...task.record },
    runtime: {
      ...task.runtime,
      connection: { ...task.runtime.connection, provider: { ...task.runtime.connection.provider } },
    },
    conditions: [...task.conditions],
    counts: { ...task.counts },
    metrics: {
      disk: { ...task.metrics.disk },
      canonSizeBytes: task.metrics.canonSizeBytes,
      canonWarning: task.metrics.canonWarning,
      diskWarning: task.metrics.diskWarning,
    },
    unread: cloneUnread(task.unread),
    merge: task.merge.ready ? { ...task.merge } : { ...task.merge },
  });

  const findTask = (taskId: string): TaskSummaryView | undefined =>
    tasks.find(task => task.record.taskId === taskId);

  const ensureStore = (taskId: string): TaskStore => {
    let store = stores.get(taskId);
    if (store === undefined) {
      store = new TaskStore(projectId, taskId);
      stores.set(taskId, store);
      eventsByTask.set(taskId, []);
      nextSeq.set(taskId, 0);
    }
    return store;
  };

  const buildState = (): MultiTaskShellState => {
    if (options.legacyState !== undefined) {
      return options.legacyState as unknown as MultiTaskShellState;
    }
    const selectedStore = selectedTaskId === null ? undefined : stores.get(selectedTaskId);
    const selectedSnapshot =
      selectedTaskId === null
        ? null
        : selectedStore !== undefined
          ? selectedStore.snapshot()
          : emptySnapshot(projectId, selectedTaskId);
    return {
      project,
      selectedTaskId,
      tasks: tasks.map(cloneTask),
      selectedSnapshot,
      connection: makeConnection(),
      backend: makeBackendInfo(),
      limits: { ...limits },
      baseHead,
    };
  };

  const emit: FakeBackendHandle["emit"] = (taskId, type, payload, eventOptions = {}) => {
    const task = findTask(taskId);
    if (task === undefined) throw new Error(`fake: unknown task ${taskId}`);
    const store = ensureStore(taskId);
    const seq = nextSeq.get(taskId) ?? 0;
    const event = makeTaskEvent(taskId, seq, {
      type,
      payload,
      runId: eventOptions.runId,
      eventTaskId: eventOptions.eventTaskId,
      branchId: eventOptions.branchId ?? task.record.canonBranchId,
      projectId: eventOptions.projectId ?? projectId,
      timestamp: eventOptions.timestamp,
      schemaVersion: eventOptions.schemaVersion,
    });
    nextSeq.set(taskId, seq + 1);
    eventsByTask.get(taskId)!.push(event);
    store.apply(event);
    task.counts.lastSeq = seq;
    switch (type) {
      case "run.started":
        task.counts.activeRunId = event.runId;
        task.unread.terminalSinceViewed = false;
        break;
      case "run.completed":
      case "run.cancelled":
      case "run.failed":
        task.counts.activeRunId = null;
        task.unread.terminalSinceViewed = true;
        break;
      case "tool.approval_requested":
        task.counts.pendingApprovalCount += 1;
        break;
      case "tool.approved":
      case "tool.denied":
        task.counts.pendingApprovalCount = Math.max(0, task.counts.pendingApprovalCount - 1);
        break;
      case "tool.outcome_unknown":
        task.counts.unresolvedOutcomeCount += 1;
        if (!task.conditions.includes("unresolved_outcomes")) {
          task.conditions.push("unresolved_outcomes");
        }
        break;
      case "tool.reconciled":
        task.counts.unresolvedOutcomeCount = Math.max(0, task.counts.unresolvedOutcomeCount - 1);
        if (task.counts.unresolvedOutcomeCount === 0) {
          task.conditions = task.conditions.filter(condition => condition !== "unresolved_outcomes");
        }
        break;
      default:
        break;
    }
    if (ATTENTION_TYPES.has(type) && seq > task.unread.lastViewedSeq) {
      task.unread.unread = true;
    }
    task.unread.pendingApprovalCount = task.counts.pendingApprovalCount;
    task.unread.unresolvedOutcomeCount = task.counts.unresolvedOutcomeCount;
    return event;
  };

  const serviceBase: Omit<AdeMultiTaskService, "pauseTask"> = {
    async getState() {
      calls.getState += 1;
      if (options.failGetState === true) {
        throw new Error("state failed at C:\\secret\\state.json");
      }
      return buildState() as unknown as MultiTaskShellState;
    },
    async listTasks() {
      calls.listTasks += 1;
      return tasks.map(cloneTask);
    },
    async createTask(input: CreateTaskInput) {
      calls.createTask.push({ ...input });
      if (options.createTaskImpl !== undefined) return options.createTaskImpl(input);
      const normalized = input.title.trim().toLowerCase();
      if (
        tasks.some(
          task =>
            task.record.title.trim().toLowerCase() === normalized,
        )
      ) {
        throw { code: "TASK_STATE_CONFLICT", message: "duplicate title or slug collision" };
      }
      const activeCount = tasks.filter(task => task.record.state === "active").length;
      if (activeCount >= limits.maxActiveTasks) {
        throw { code: "TASK_LIMIT_REACHED", message: "active limit reached" };
      }
      taskCounter += 1;
      const taskId = `task-${taskCounter.toString(16).padStart(16, "0")}`;
      const record = makeTaskRecord({
        taskId,
        title: input.title.trim(),
        baseCommit: baseHead ?? BASE_COMMIT,
        state: "active",
        lastActiveAt: "2026-12-18T12:00:00.000Z",
      });
      const created: TaskSummaryView = {
        record,
        runtime: { slot: "cold", sidecarPid: null, connection: makeConnection({ status: "not-started", pid: null }) },
        conditions: [],
        counts: { lastSeq: -1, activeRunId: null, pendingApprovalCount: 0, unresolvedOutcomeCount: 0 },
        metrics: {
          disk: {
            worktreeBytes: 0,
            canonBytes: 0,
            blobBytes: 0,
            otherBytes: 0,
            totalBytes: 0,
            measuredAt: "2026-12-18T12:00:00.000Z",
            partial: false,
          },
          canonSizeBytes: 0,
          canonWarning: false,
          diskWarning: false,
        },
        unread: {
          unread: false,
          pendingApprovalCount: 0,
          unresolvedOutcomeCount: 0,
          terminalSinceViewed: false,
          lastViewedSeq: -1,
          lastNotifiedSeq: -1,
        },
        merge: { ready: false, reason: "active_run" },
      };
      tasks.push(created);
      return cloneTask(created);
    },
    async selectTask(taskId: string) {
      calls.selectTask.push(taskId);
      if (options.selectTaskImpl !== undefined) return options.selectTaskImpl(taskId);
      const task = findTask(taskId);
      if (task === undefined) throw { code: "TASK_NOT_FOUND", message: "task not found" };
      selectedTaskId = taskId;
      if (task.record.state === "active" && task.runtime.slot === "cold") {
        task.runtime.slot = "live";
        task.runtime.sidecarPid = 4000;
      }
      return buildState();
    },
    async archiveTask(taskId: string) {
      calls.archiveTask.push(taskId);
      const task = findTask(taskId);
      if (task === undefined) throw { code: "TASK_NOT_FOUND", message: "task not found" };
      if (task.counts.activeRunId !== null) {
        throw { code: "TASK_STATE_CONFLICT", message: "cancel the active run first" };
      }
      task.record.state = "archived";
      task.record.archivedAt = "2026-12-18T13:00:00.000Z";
      task.runtime.slot = "cold";
      task.runtime.sidecarPid = null;
      return cloneTask(task);
    },
    async unarchiveTask(taskId: string) {
      calls.unarchiveTask.push(taskId);
      const task = findTask(taskId);
      if (task === undefined) throw { code: "TASK_NOT_FOUND", message: "task not found" };
      task.record.state = "active";
      task.record.archivedAt = null;
      return cloneTask(task);
    },
    async subscribeTask(taskId: string, afterSeq: number): Promise<Backlog> {
      calls.subscribeTask.push({ taskId, afterSeq });
      if (options.subscribeFailure?.(taskId) === true) {
        throw { code: "TASK_NOT_LIVE", message: "cannot subscribe" };
      }
      const task = findTask(taskId);
      if (task === undefined) throw { code: "TASK_NOT_FOUND", message: "task not found" };
      const store = ensureStore(taskId);
      const events = (eventsByTask.get(taskId) ?? []).filter(event => event.seq > afterSeq);
      return { taskId, fromSeq: afterSeq, events, task: store.snapshot() };
    },
    async startRun(taskId: string, objective: string, message: string): Promise<CommandOutcome> {
      calls.startRun.push({ taskId, objective, message });
      if (options.startRunImpl !== undefined) {
        return options.startRunImpl(taskId, objective, message);
      }
      const task = findTask(taskId);
      if (task === undefined) {
        return fakeOutcomeError("TASK_NOT_FOUND", "task not found");
      }
      if (task.record.state === "archived") {
        return fakeOutcomeError("TASK_ARCHIVED", "archived");
      }
      if (task.counts.activeRunId !== null) {
        return fakeOutcomeError("RUN_ALREADY_ACTIVE", "run active");
      }
      emit(taskId, "run.started", {
        objective,
        policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
      }, { runId: "run-1" });
      return { ok: true, commandId: "cmd-run", result: { runId: "run-1" }, replayed: false };
    },
    async cancelRun(taskId: string, reason: string | null) {
      calls.cancelRun.push({ taskId, reason });
      return { ok: true, commandId: "cmd-cancel", result: {}, replayed: false };
    },
    async decideTool(input: ToolDecisionInput) {
      calls.decideTool.push({ ...input });
      const task = findTask(input.taskId);
      const snapshot =
        task === undefined ? undefined : stores.get(input.taskId)?.snapshot();
      const approval = snapshot?.pendingApprovals.find(
        item => item.toolCallId === input.toolCallId,
      );
      if (
        task === undefined ||
        approval === undefined ||
        approval.proposalHash !== input.proposalHash ||
        approval.baseContentHash !== input.baseContentHash
      ) {
        return fakeOutcomeError("APPROVAL_MISMATCH", "approval mismatch");
      }
      emit(input.taskId, input.decision === "approve" ? "tool.approved" : "tool.denied", {
        toolCallId: input.toolCallId,
        approvalId: "approval-1",
        approvedBy: "user",
        reason: input.reason,
      }, { runId: approval.runId });
      return { ok: true, commandId: "cmd-decide", result: {}, replayed: false };
    },
    async reconcileTool(taskId: string, input) {
      calls.reconcileTool.push({ taskId, input: { ...input } });
      return { ok: true, commandId: "cmd-reconcile", result: {}, replayed: false };
    },
    async getCommandProposal(input) {
      calls.getCommandProposal.push({ ...input });
      if (options.commandProposalImpl !== undefined) {
        return options.commandProposalImpl(input);
      }
      return {
        ok: false,
        error: { code: "PROPOSAL_NOT_FOUND", message: "fake: no proposal blob" },
      };
    },
    async getCommandOutput(input) {
      calls.getCommandOutput.push({ ...input });
      if (options.commandOutputImpl !== undefined) {
        return options.commandOutputImpl(input);
      }
      return { ok: true, stdout: null, stderr: null };
    },
    async proposeCommand(input) {
      calls.proposeCommand.push({ ...input });
      if (options.proposeCommandImpl !== undefined) {
        return options.proposeCommandImpl(input);
      }
      return fakeOutcomeError("INVALID_PARAMS", "fake: proposeCommand not configured");
    },
    async getReview(taskId: string, toolCallId: string): Promise<ReviewDocument> {
      calls.getReview.push({ taskId, toolCallId });
      return {
        toolCallId,
        runId: "run-1",
        toolName: "write",
        targetPath: "src/greeter.ts",
        baseContentHash: null,
        postContentHash: null,
        before: { text: null, hash: null, bytes: null, missing: true },
        after: { text: null, hash: null, bytes: null, missing: true },
        source: "unavailable",
        note: `unavailable for ${taskId}`,
      };
    },
    async markTaskViewed(taskId: string, throughSeq: number): Promise<TaskUnreadState> {
      calls.markTaskViewed.push({ taskId, throughSeq });
      const task = findTask(taskId);
      if (task === undefined) throw { code: "TASK_NOT_FOUND", message: "task not found" };
      task.unread.lastViewedSeq = Math.max(task.unread.lastViewedSeq, throughSeq);
      const events = eventsByTask.get(taskId) ?? [];
      const unreadAfter = events.some(
        event => event.seq > task.unread.lastViewedSeq && ATTENTION_TYPES.has(event.type),
      );
      task.unread.unread = unreadAfter;
      if (task.unread.lastViewedSeq >= task.counts.lastSeq) {
        task.unread.terminalSinceViewed = false;
      }
      return cloneUnread(task.unread);
    },
    async mergeTask(input: MergeTaskInput): Promise<MergeOutcome> {
      calls.mergeTask.push({ ...input });
      const task = findTask(input.taskId);
      if (task === undefined) {
        return { kind: "blocked", taskId: input.taskId, reason: "worktree_invalid" };
      }
      const scripted = mergeOutcomes.get(input.taskId);
      if (scripted !== undefined) return scripted;
      if (!task.merge.ready) {
        return { kind: "blocked", taskId: input.taskId, reason: task.merge.reason };
      }
      if (task.merge.baseHead !== input.expectedBaseHead) {
        return {
          kind: "confirmation_mismatch",
          taskId: input.taskId,
          expectedBaseHead: input.expectedBaseHead,
          actualBaseHead: task.merge.baseHead,
          expectedTaskHead: input.expectedTaskHead,
          actualTaskHead: task.merge.taskHead,
        };
      }
      return {
        kind: "fast_forwarded",
        taskId: input.taskId,
        baseBranch: input.baseBranch,
        fromHead: input.expectedBaseHead,
        toHead: input.expectedTaskHead,
      };
    },
    async openTerminalInWorktree(taskId: string): Promise<TerminalOpenResult> {
      calls.openTerminalInWorktree.push(taskId);
      if (options.terminalResult !== undefined) return options.terminalResult(taskId);
      const task = findTask(taskId);
      if (task === undefined) {
        return { opened: false, taskId, reason: "worktree_invalid" };
      }
      if (
        task.conditions.includes("worktree_missing") ||
        task.conditions.includes("worktree_moved") ||
        task.conditions.includes("branch_mismatch")
      ) {
        return { opened: false, taskId, reason: "worktree_invalid" };
      }
      return { opened: true, taskId, worktreePath: task.record.worktreePath };
    },
  };

  const service: AdeMultiTaskService = {
    ...serviceBase,
    ...(options.pauseSupported === false
      ? {}
      : {
          async pauseTask(taskId: string) {
            calls.pauseTask.push(taskId);
            const task = findTask(taskId);
            if (task === undefined) {
              throw { code: "TASK_NOT_FOUND", message: "task not found" };
            }
            if (
              task.record.state !== "active" ||
              task.runtime.slot !== "live" ||
              task.counts.activeRunId !== null ||
              task.counts.pendingApprovalCount > 0
            ) {
              throw { code: "TASK_STATE_CONFLICT", message: "task is not idle" };
            }
            task.runtime.slot = "cold";
            task.runtime.sidecarPid = null;
            return cloneTask(task);
          },
        }),
  };

  return {
    service,
    tasks,
    get project() {
      return project;
    },
    get selectedTaskId() {
      return selectedTaskId;
    },
    calls,
    emit,
    subscribeEvents(taskId: string, afterSeq = -1) {
      return (eventsByTask.get(taskId) ?? []).filter(event => event.seq > afterSeq);
    },
    task(taskId: string) {
      const task = findTask(taskId);
      if (task === undefined) throw new Error(`fake: unknown task ${taskId}`);
      return task;
    },
    setSlot(taskId: string, slot: TaskSummaryView["runtime"]["slot"]) {
      const task = findTask(taskId);
      if (task === undefined) throw new Error(`fake: unknown task ${taskId}`);
      task.runtime.slot = slot;
    },
    updateTask(taskId: string, patch: Partial<TaskSummaryView>) {
      const task = findTask(taskId);
      if (task === undefined) throw new Error(`fake: unknown task ${taskId}`);
      Object.assign(task, patch);
    },
    state: buildState,
  };
}
