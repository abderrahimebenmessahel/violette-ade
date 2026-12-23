/**
 * Multi-task host model (ADR-0004 / MULTITASK_INTERFACE §1–3).
 *
 * These are host-local types. Nothing here changes the frozen runtime wire
 * (contract 2.0.0, RPC 2.0, Canon 2.0.0).
 */
import type { EventEnvelope } from "../../common/contracts";
import type { ReviewDocument, RuntimeConnectionInfo } from "../../common/rpc";
import type { TaskSnapshot } from "../../common/view-model";

export type TaskId = string;
export type CanonBranchId = string;
export type GitBranchName = string;
export type TaskState = "active" | "archived";

/** Contract slug grammar plus the task-id shape (`task-<16 lowercase hex>`). */
export const TASK_ID_PATTERN = /^task-[0-9a-f]{16}$/;
export const TASK_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const TASK_BRANCH_PATTERN = /^violette\/task-[0-9a-f]{16}$/;

export interface TaskRecord {
  taskId: TaskId;
  title: string;
  /** Full Git commit OID of project base branch HEAD at task creation. */
  baseCommit: string;
  /** Git branch checked out in the task worktree. */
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
  /** Canonical realpath of the opened project root. */
  root: string;
  /** Branch checked out when the project was registered; v1 base branch. */
  baseBranch: string;
  createdAt: string;
  lastOpenedAt: string;
}

export interface TaskRegistryFile {
  schemaVersion: 1;
  projectId: string;
  tasks: TaskRecord[];
}

export type RuntimeSlotState = "cold" | "starting" | "live" | "stopping" | "failed";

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

export interface TaskRuntimePaths {
  /** Passed as sidecar --storage-root; the task storage root. */
  storageRoot: string;
  canonDir: string;
  blobDir: string;
  /** Sidecar --project-root; tool-confined worktree path. */
  projectRoot: string;
  worktreePath: string;
  /** <canonDir>/<encodeURIComponent(canonBranchId)>.branch */
  canonPath: string;
}

export interface TaskStorageLayoutApi {
  readonly stateDir: string;
  readonly projectStorageRoot: string;
  readonly projectId: string;
  readonly projectRoot: string;
  taskRoot(taskId: TaskId): string;
  pathsFor(
    task: Pick<TaskRecord, "taskId" | "storageDir" | "worktreePath" | "canonBranchId">,
  ): TaskRuntimePaths;
  assertValid(task: TaskRecord, otherTasks?: readonly TaskRecord[]): void;
}

export type TaskActivationReason = "focus" | "start_run" | "restore" | "approval";

export type TaskActivation =
  | { state: "live"; runtime: TaskRuntimeView }
  | { state: "waiting"; reason: "concurrency_limit"; queuePosition: number }
  | { state: "blocked"; conditions: TaskCondition[] };

/**
 * Effective lifecycle state for UI/automation projections. Persisted state is
 * only `active | archived`; the rest is computed from the runtime slot, run
 * state, approvals, unresolved outcomes and worktree health.
 */
export type TaskLifecycleState =
  | "idle"
  | "starting"
  | "running"
  | "awaiting_approval"
  | "blocked"
  | "paused"
  | "archived"
  | "unavailable";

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
  lastViewedSeq: number;
  lastNotifiedSeq: number;
}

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
  | { kind: "blocked"; taskId: TaskId; reason: MergeBlockerReason; detail?: string }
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
  | { opened: false; taskId: TaskId; reason: "unsupported" | "worktree_invalid" };

export interface RemoveTaskInput {
  taskId: TaskId;
  confirmCleanWorktreeRemoval: true;
  deleteBranch?: { confirmed: true; expectedHead: string };
  confirmTaskStorageRemoval: true;
}

export interface TaskErrorSummary {
  /** Sanitized cause code (for example `CANON_LOCKED`, `PROVIDER_CONFIG_REQUIRED`). */
  code: string;
  /** Sanitized single-line message; never raw stderr or file content. */
  message: string;
}

export interface TaskSummaryView {
  record: TaskRecord;
  runtime: TaskRuntimeView;
  conditions: TaskCondition[];
  counts: TaskCounts;
  metrics: TaskMetricsView;
  unread: TaskUnreadState;
  merge: MergeReadiness;
  /** Computed effective lifecycle state (never persisted). */
  effectiveState: TaskLifecycleState;
  /** Structured last error; typed startup refusals carry the sanitized cause code. */
  lastError: TaskErrorSummary | null;
}

export interface TaskJournalEntry {
  lastSeq: number;
  /** Non-terminal run id, or null. */
  activeRunId: string | null;
  pendingApprovalCount: number;
  unresolvedOutcomeCount: number;
  lastAttentionSeq: number;
  lastTerminalSeq: number;
  nonTerminalRun: boolean;
  pendingApproval: boolean;
  lastSlot: RuntimeSlotState;
  /** Structured, sanitized error summary; `null` when no error is recorded. */
  lastError: TaskErrorSummary | null;
  updatedAt: string;
}

export interface TaskJournalFile {
  schemaVersion: 1;
  projectId: string;
  tasks: Record<TaskId, TaskJournalEntry>;
}

export interface TaskUiCursor {
  lastViewedSeq: number;
  lastNotifiedSeq: number;
}

export interface TaskUiStateFile {
  schemaVersion: 1;
  projectId: string;
  tasks: Record<TaskId, TaskUiCursor>;
}

export interface TaskHostListener {
  onEvent(event: EventEnvelope): void;
  onStream(frame: unknown): void;
  onConnection(info: RuntimeConnectionInfo): void;
}

/** Host-side view of a task's live snapshot; retained when a task is paused. */
export interface TaskSnapshotSource {
  snapshot(): TaskSnapshot;
}

export interface TaskReviewToolLookup {
  toolCallId: string;
  tool: import("../../common/view-model").ToolView;
  projectRoot: string;
  blobDir: string;
  started: unknown;
  finished: unknown;
}

export type { EventEnvelope, ReviewDocument, RuntimeConnectionInfo, TaskSnapshot };
