/**
 * Multi-task shell DTOs and UI service interface.
 *
 * These types mirror `docs/integration/MULTITASK_INTERFACE.md` §1 and §3 and
 * `docs/integration/MULTITASK_DECISIONS.md`. They are shell/common types, not
 * runtime wire types: the frozen runtime contract (`2.0.0`), RPC (`2.0`), and
 * Canon format (`2.0.0`) are untouched.
 *
 * The existing frozen runtime projections in `./view-model` (`TaskSnapshot`,
 * `RunView`, `ToolView`, ...) are reused rather than copied. The only
 * additions to the documented interface are explicitly optional and marked
 * `UI extension`: the host may provide them, and the UI degrades clearly when
 * it does not (see docs/integration/MT_UI.md).
 */
import type { ReviewDocument } from "./rpc";
import type {
  BackendInfo,
  Backlog,
  CommandOutcome,
  RuntimeConnectionInfo,
} from "./rpc";
import type { ToolName } from "./contracts";
import type {
  CommandOutputReadResult,
  CommandOutputRequest,
  CommandProposalReadResult,
  CommandProposalRequest,
  ProposeCommandInput,
} from "./command-view-model";
import type { TaskSnapshot } from "./view-model";

export type { Backlog } from "./rpc";

export type TaskId = string;
export type CanonBranchId = string;
export type GitBranchName = string;

export type TaskState = "active" | "archived";

export interface TaskRecord {
  taskId: TaskId;
  title: string;
  /** Full Git commit OID of project base branch HEAD at task creation. */
  baseCommit: string;
  /** Git branch checked out in the task worktree (`violette/<taskId>`). */
  branchName: GitBranchName;
  /** Absolute path under userData; outside the opened project root. */
  worktreePath: string;
  /** Canon branch id passed to this task's sidecar. */
  canonBranchId: CanonBranchId;
  /** Absolute task storage root: <stateDir>/projects/<projectKey>/tasks/<taskId>. */
  storageDir: string;
  state: TaskState;
  createdAt: string;
  lastActiveAt: string;
  archivedAt: string | null;
}

export interface ProjectRecord {
  schemaVersion: 1;
  projectId: string;
  root: string;
  /** Branch checked out when the project was registered; v1 base branch. */
  baseBranch: string;
  createdAt: string;
  lastOpenedAt: string;
  /**
   * UI extension: current resolved base branch HEAD, when the host reports it.
   * Used by the create-task dialog to show the exact base commit. The
   * documented ProjectRecord does not carry it; see MT_UI.md deviations.
   */
  baseHead?: string | null;
}

export interface TaskRegistryFile {
  schemaVersion: 1;
  projectId: string;
  tasks: TaskRecord[];
}

export type RuntimeSlotState =
  | "cold"
  | "starting"
  | "live"
  | "stopping"
  | "failed";

export type TaskCondition =
  | "worktree_missing"
  | "worktree_moved"
  | "worktree_dirty"
  | "branch_missing"
  | "branch_mismatch"
  | "storage_invalid"
  | "canon_locked"
  | "runtime_failed"
  | "active_run"
  | "unresolved_outcomes"
  | "manual_merge_required";

export interface TaskRuntimeView {
  slot: RuntimeSlotState;
  sidecarPid: number | null;
  connection: RuntimeConnectionInfo;
}

export interface TaskCounts {
  lastSeq: number;
  activeRunId: string | null;
  pendingApprovalCount: number;
  unresolvedOutcomeCount: number;
}

export interface TaskView {
  record: TaskRecord;
  runtime: TaskRuntimeView;
  conditions: TaskCondition[];
  counts: TaskCounts;
}

export interface TaskMetricsView {
  disk: {
    worktreeBytes: number;
    canonBytes: number;
    blobBytes: number;
    otherBytes: number;
    totalBytes: number;
    measuredAt: string;
    partial: boolean;
  };
  canonSizeBytes: number;
  canonWarning: boolean;
  diskWarning: boolean;
}

export interface TaskUnreadState {
  unread: boolean;
  pendingApprovalCount: number;
  unresolvedOutcomeCount: number;
  terminalSinceViewed: boolean;
  /** Branch-local cursor persisted in non-Canon UI state. */
  lastViewedSeq: number;
  lastNotifiedSeq: number;
}

export type MergeBlockerReason =
  | "dirty"
  | "base_dirty"
  | "base_not_checked_out"
  | "unresolved_outcomes"
  | "active_run"
  | "worktree_invalid"
  | "manual_merge_required";

export type MergeReadiness =
  | { ready: true; baseBranch: string; baseHead: string; taskHead: string }
  | { ready: false; reason: MergeBlockerReason; detail?: string };

export interface TaskSummaryView {
  record: TaskRecord;
  runtime: TaskRuntimeView;
  conditions: TaskCondition[];
  counts: TaskCounts;
  metrics: TaskMetricsView;
  unread: TaskUnreadState;
  merge: MergeReadiness;
}

export interface TaskLimits {
  maxLiveSidecars: number;
  maxActiveTasks: number;
  maxTotalTasks: number;
}

/** ADR-0004 §8 defaults. */
export const DEFAULT_TASK_LIMITS: TaskLimits = {
  maxLiveSidecars: 2,
  maxActiveTasks: 20,
  maxTotalTasks: 100,
};

export interface MultiTaskShellState {
  project: ProjectRecord | null;
  /** Per frontend connection/window. Never stops or pauses another task. */
  selectedTaskId: TaskId | null;
  tasks: TaskSummaryView[];
  /** Full snapshot loaded only for the selected task. */
  selectedSnapshot: TaskSnapshot | null;
  connection: RuntimeConnectionInfo;
  backend: BackendInfo;
  /**
   * UI extension: supervisor limits when the host reports them in state.
   * Absent -> the counter shows limits as unknown. See MT_UI.md.
   */
  limits?: TaskLimits;
  /**
   * UI extension: current resolved project base branch HEAD used by the next
   * createTask. Prefer `project.baseHead`; this mirror is accepted too.
   */
  baseHead?: string | null;
}

export interface ToolApprovalView {
  taskId: TaskId;
  toolCallId: string;
  runId: string;
  toolName: ToolName;
  targetPath: string;
  proposalHash: string;
  baseContentHash: string | null;
  summary: string;
  /** Local proposal blob ref from tool.proposed (2.1.0 command). */
  proposalRef?: string;
}

export interface ToolDecisionInput {
  taskId: TaskId;
  toolCallId: string;
  proposalHash: string;
  /** Must equal the base hash shown in the task's proposal. */
  baseContentHash: string | null;
  decision: "approve" | "deny";
  reason: string | null;
}

export interface CreateTaskInput {
  title: string;
}

/** UI progress states for the create-task dialog. */
export type CreateTaskProgress =
  | { kind: "idle" }
  | { kind: "creating_worktree"; title: string }
  | { kind: "starting_sidecar"; title: string; taskId: TaskId }
  | {
      kind: "ready";
      title: string;
      taskId: TaskId;
      branchName: GitBranchName;
      baseCommit: string;
      worktreePath: string;
    }
  | {
      kind: "failed";
      title: string;
      reason: string;
      taskCreated: boolean;
      taskId: TaskId | null;
    };

export type TaskNotificationKind =
  | "approval_requested"
  | "run_blocked"
  | "run_interrupted"
  | "run_finished";

export interface TaskNotification {
  taskId: TaskId;
  /** Sanitized/truncated task title only. */
  title: string;
  kind: TaskNotificationKind;
  at: string;
}

export interface MergeConfirmation {
  taskId: TaskId;
  baseBranch: string;
  expectedBaseHead: string;
  expectedTaskHead: string;
  /** Explicit user confirmation; all head ids are shown in the confirmation UI. */
  confirmed: true;
}

export type MergeTaskInput = MergeConfirmation;

export type MergeOutcome =
  | {
      kind: "fast_forwarded";
      taskId: TaskId;
      baseBranch: string;
      fromHead: string;
      toHead: string;
    }
  | { kind: "up_to_date"; taskId: TaskId; baseBranch: string; head: string }
  | {
      kind: "manual_merge_required";
      taskId: TaskId;
      reason: "diverged" | "base_not_ancestor";
      baseHead: string;
      taskHead: string;
    }
  | {
      kind: "blocked";
      taskId: TaskId;
      reason: MergeBlockerReason;
      detail?: string;
    }
  | {
      kind: "confirmation_mismatch";
      taskId: TaskId;
      expectedBaseHead: string;
      actualBaseHead: string;
      expectedTaskHead: string;
      actualTaskHead: string;
    };

export type TerminalOpenResult =
  | { opened: true; taskId: TaskId; worktreePath: string }
  | {
      opened: false;
      taskId: TaskId;
      reason: "unsupported" | "worktree_invalid";
    };

/** v0.3.0 archives and keeps files; there is no task/branch deletion UI. */
export interface RemoveTaskInput {
  taskId: TaskId;
  confirmCleanWorktreeRemoval: true;
  deleteBranch?: { confirmed: true; expectedHead: string };
  confirmTaskStorageRemoval: true;
}

export type TaskActivationReason = "focus" | "start_run" | "restore" | "approval";

export type TaskActivation =
  | { state: "live"; runtime: TaskRuntimeView }
  | { state: "waiting"; reason: "concurrency_limit"; queuePosition: number }
  | { state: "blocked"; conditions: TaskCondition[] };

/**
 * Shell backend <-> frontend multi-task RPC surface.
 *
 * UI extensions (optional, feature-detected):
 * - `pauseTask`: requested by the UI milestone ("Pause (idle only)") but not
 *   present in MULTITASK_INTERFACE.md §3.2/ADR-0004 §4.2. When absent the UI
 *   refuses to pretend it paused a sidecar and reports that the host build
 *   cannot pause an idle task. See docs/integration/MT_UI.md.
 * - `getLimits`: optional alternative to `MultiTaskShellState.limits`.
 */
export interface AdeMultiTaskService {
  getState(): Promise<MultiTaskShellState>;
  listTasks(): Promise<TaskSummaryView[]>;
  createTask(input: CreateTaskInput): Promise<TaskSummaryView>;
  selectTask(taskId: TaskId): Promise<MultiTaskShellState>;
  archiveTask(taskId: TaskId): Promise<TaskSummaryView>;
  unarchiveTask(taskId: TaskId): Promise<TaskSummaryView>;
  removeTask?(input: RemoveTaskInput): Promise<void>;

  /** Subscribes/targets exactly one task's branch-local sequence. */
  subscribeTask(taskId: TaskId, afterSeq: number): Promise<Backlog>;
  startRun(
    taskId: TaskId,
    objective: string,
    message: string,
  ): Promise<CommandOutcome>;
  cancelRun(taskId: TaskId, reason: string | null): Promise<CommandOutcome>;
  decideTool(input: ToolDecisionInput): Promise<CommandOutcome>;
  reconcileTool(
    taskId: TaskId,
    input: {
      toolCallId: string;
      resolution: "applied" | "not_applied";
      decisionId: string;
      note: string | null;
    },
  ): Promise<CommandOutcome>;

  getReview(taskId: TaskId, toolCallId: string): Promise<ReviewDocument>;
  /**
   * Trusted selected-task command proposal presentation port (2.1.0). The
   * backend derives the task from this window's selected task; there is no
   * caller taskId. The renderer receives only CommandProposalDetail.
   */
  getCommandProposal?(input: CommandProposalRequest): Promise<CommandProposalReadResult>;
  /** Trusted selected-task bounded/redacted stdout/stderr excerpt reader. */
  getCommandOutput?(input: CommandOutputRequest): Promise<CommandOutputReadResult>;
  /** E2E-only: propose a command under the normal approval flow. */
  proposeCommand?(input: ProposeCommandInput): Promise<CommandOutcome>;
  markTaskViewed(taskId: TaskId, throughSeq: number): Promise<TaskUnreadState>;
  mergeTask(input: MergeTaskInput): Promise<MergeOutcome>;
  openTerminalInWorktree(taskId: TaskId): Promise<TerminalOpenResult>;

  /** UI extension; see interface comment above. */
  pauseTask?(taskId: TaskId): Promise<TaskSummaryView>;
  /** UI extension; see interface comment above. */
  getLimits?(): Promise<TaskLimits>;
}
