/**
 * Pure multi-task UI view models.
 *
 * No Theia, Electron, React, filesystem or clock dependency. The React widgets
 * and the frontend controller both derive everything they display from these
 * functions so states, badges, merge copy, limit behavior, notification
 * filtering and unread semantics are unit-testable in isolation.
 */
import {
  RUNTIME_SCOPED_EVENT_TYPES,
  type EventEnvelope,
  type ReconciliationEvidence,
} from "./contracts";
import {
  buildCommandApprovalCardView,
  buildCommandTranscriptViews,
  type CommandApprovalCardView,
  type CommandConsoleLookup,
  type CommandTranscriptView,
} from "./command-view-model";
import type { CommandOutcome } from "./rpc";
import type {
  CreateTaskProgress,
  MergeBlockerReason,
  MergeConfirmation,
  MergeOutcome,
  MergeReadiness,
  MultiTaskShellState,
  ProjectRecord,
  TaskCondition,
  TaskNotification,
  TaskNotificationKind,
  TaskRecord,
  TaskSummaryView,
  TaskUnreadState,
  TaskLimits,
  ToolApprovalView,
  ToolDecisionInput,
} from "./tasks";
import { DEFAULT_TASK_LIMITS } from "./tasks";
import type {
  ApprovalView,
  RunPhase,
  TaskSnapshot,
} from "./view-model";

// ---------------------------------------------------------------------------
// State badges
// ---------------------------------------------------------------------------

export type TaskBadge =
  | "idle"
  | "starting"
  | "running"
  | "awaiting_approval"
  | "blocked"
  | "unresolved"
  | "completed"
  | "paused"
  | "unavailable"
  | "archived";

export type TaskBadgeTone =
  | "neutral"
  | "info"
  | "active"
  | "warning"
  | "danger"
  | "success";

export interface TaskBadgeInfo {
  badge: TaskBadge;
  label: string;
  tone: TaskBadgeTone;
}

const BADGE_INFO: Record<TaskBadge, TaskBadgeInfo> = {
  idle: { badge: "idle", label: "Idle", tone: "neutral" },
  starting: { badge: "starting", label: "Starting", tone: "info" },
  running: { badge: "running", label: "Running", tone: "active" },
  awaiting_approval: {
    badge: "awaiting_approval",
    label: "Awaiting approval",
    tone: "warning",
  },
  blocked: { badge: "blocked", label: "Blocked", tone: "danger" },
  unresolved: { badge: "unresolved", label: "Unresolved", tone: "danger" },
  completed: { badge: "completed", label: "Completed", tone: "success" },
  paused: { badge: "paused", label: "Paused", tone: "neutral" },
  unavailable: { badge: "unavailable", label: "Unavailable", tone: "danger" },
  archived: { badge: "archived", label: "Archived", tone: "neutral" },
};

export function badgeInfo(badge: TaskBadge): TaskBadgeInfo {
  return BADGE_INFO[badge];
}

export const HARD_UNAVAILABLE_CONDITIONS: ReadonlySet<TaskCondition> = new Set<TaskCondition>([
  "worktree_missing",
  "worktree_moved",
  "branch_missing",
  "branch_mismatch",
  "storage_invalid",
  "canon_locked",
  "runtime_failed",
]);

export const UNARCHIVE_BLOCKING_CONDITIONS: ReadonlySet<TaskCondition> = new Set<TaskCondition>([
  "worktree_missing",
  "worktree_moved",
  "branch_missing",
  "branch_mismatch",
  "storage_invalid",
  "canon_locked",
]);

export function isForeignSnapshot(
  snapshot: TaskSnapshot | null | undefined,
  taskId: string,
): boolean {
  return snapshot !== null && snapshot !== undefined && snapshot.taskId !== taskId;
}

/** A snapshot from another task is never displayed on this task. */
export function scopeSnapshotToTask(
  snapshot: TaskSnapshot | null | undefined,
  taskId: string,
): TaskSnapshot | null {
  if (snapshot === null || snapshot === undefined) return null;
  return snapshot.taskId === taskId ? snapshot : null;
}

/**
 * True when `event` belongs to this task's branch-local stream.
 *
 * Foreign task rows never enter a task's store; runtime-scoped events
 * (`taskId === null`) are permitted only for their own task's subscription.
 */
export function isEventForTask(
  record: Pick<TaskRecord, "taskId" | "canonBranchId">,
  projectId: string | null,
  event: EventEnvelope,
): boolean {
  if (projectId !== null && event.projectId !== projectId) return false;
  if (event.canonRef.rowIndex !== event.seq) return false;
  if (event.canonRef.branchId !== record.canonBranchId) return false;
  if (event.taskId === null) return RUNTIME_SCOPED_EVENT_TYPES.has(event.type);
  return event.taskId === record.taskId;
}

function runPhaseFor(
  task: TaskSummaryView,
  snapshot: TaskSnapshot | null | undefined,
): RunPhase | null {
  const scoped = scopeSnapshotToTask(snapshot, task.record.taskId);
  return scoped?.currentRun?.phase ?? null;
}

export function isTaskUnavailable(task: TaskSummaryView): boolean {
  if (task.runtime.slot === "failed") return true;
  return task.conditions.some(condition => HARD_UNAVAILABLE_CONDITIONS.has(condition));
}

export function isActiveRunPhase(phase: RunPhase | null): boolean {
  return phase === "running" || phase === "blocked" || phase === "cancelling";
}

/**
 * Badge derivation:
 * archived > unavailable > unresolved > awaiting approval > blocked/running >
 * starting > completed > paused (cold/stopping idle) > idle.
 */
export function deriveTaskBadge(
  task: TaskSummaryView,
  snapshot?: TaskSnapshot | null,
): TaskBadgeInfo {
  if (task.record.state === "archived") return BADGE_INFO.archived;
  if (isTaskUnavailable(task)) return BADGE_INFO.unavailable;
  if (
    task.counts.unresolvedOutcomeCount > 0 ||
    task.conditions.includes("unresolved_outcomes")
  ) {
    return BADGE_INFO.unresolved;
  }
  if (task.counts.pendingApprovalCount > 0) return BADGE_INFO.awaiting_approval;
  const phase = runPhaseFor(task, snapshot);
  const activeFromSnapshot = isActiveRunPhase(phase);
  if (task.counts.activeRunId !== null || activeFromSnapshot) {
    return phase === "blocked" ? BADGE_INFO.blocked : BADGE_INFO.running;
  }
  switch (task.runtime.slot) {
    case "starting":
      return BADGE_INFO.starting;
    case "failed":
      return BADGE_INFO.unavailable;
    case "cold":
    case "stopping":
      return BADGE_INFO.paused;
    case "live":
      if (phase === "completed") return BADGE_INFO.completed;
      if (phase === "failed") return BADGE_INFO.blocked;
      return BADGE_INFO.idle;
    default:
      return BADGE_INFO.idle;
  }
}

export function isTaskIdle(
  task: TaskSummaryView,
  snapshot?: TaskSnapshot | null,
): boolean {
  if (task.record.state !== "active") return false;
  if (task.counts.activeRunId !== null) return false;
  if (task.counts.pendingApprovalCount > 0) return false;
  const phase = runPhaseFor(task, snapshot);
  if (isActiveRunPhase(phase)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Anomalies / unavailable task panel
// ---------------------------------------------------------------------------

export interface TaskAnomalyView {
  condition: TaskCondition;
  title: string;
  detail: string;
  severity: "error" | "warning";
  blocksRun: boolean;
}

export const TASK_CONDITION_COPY: Record<TaskCondition, { title: string; detail: string }> = {
  worktree_missing: {
    title: "Worktree is missing",
    detail:
      "The recorded worktree path does not exist or is not a directory. Nothing was recreated, reset, or deleted.",
  },
  worktree_moved: {
    title: "Worktree moved",
    detail:
      "Git reports this task's branch checked out at another path. Violette ADE never adopts it automatically; inspect it in the task terminal.",
  },
  worktree_dirty: {
    title: "Dirty worktree",
    detail:
      "The worktree has staged, unstaged, or untracked changes. This is informational for normal work and blocks merge. Nothing was reset, stashed, or cleaned.",
  },
  branch_missing: {
    title: "Task branch is missing",
    detail:
      "The generated task branch is absent from Git. Nothing was recreated automatically; manual action in the terminal is required.",
  },
  branch_mismatch: {
    title: "Worktree branch mismatch or detached HEAD",
    detail:
      "The worktree is detached or on another branch. Violette ADE will not switch or reset branches automatically.",
  },
  storage_invalid: {
    title: "Task storage is invalid",
    detail:
      "Task storage paths overlap the project or another task (or escape through a link). The sidecar will not start until this is resolved manually.",
  },
  canon_locked: {
    title: "Task Canon is locked",
    detail:
      "Another writer holds the Canon lease or the lease is ambiguous. Nothing is auto-overridden; use the existing human override path if you have verified the other writer is gone.",
  },
  runtime_failed: {
    title: "Task runtime failed",
    detail:
      "This task's sidecar failed. Other tasks are unaffected. Inspect the anomaly in the task terminal; a new start may be attempted explicitly.",
  },
  active_run: {
    title: "Active run",
    detail: "A run is currently active or non-terminal in this task.",
  },
  unresolved_outcomes: {
    title: "Unresolved outcomes",
    detail:
      "This task has unresolved side effects. Cancelling the run does not resolve the unknown side effect; reconcile them before new mutations or merge.",
  },
  manual_merge_required: {
    title: "Manual merge required",
    detail:
      "The task branch and project base branch have diverged. Resolve the merge manually in the task terminal.",
  },
};

export function buildTaskAnomalies(task: TaskSummaryView): TaskAnomalyView[] {
  return task.conditions.map(condition => {
    const copy = TASK_CONDITION_COPY[condition];
    const hard = HARD_UNAVAILABLE_CONDITIONS.has(condition);
    return {
      condition,
      title: copy.title,
      detail: copy.detail,
      severity: hard ? "error" : "warning",
      blocksRun: hard,
    };
  });
}

export interface AnomalyPanelView {
  visible: boolean;
  unavailable: boolean;
  anomalies: TaskAnomalyView[];
  worktreePath: string;
  copyPathEnabled: boolean;
  terminalEnabled: boolean;
  /** There is deliberately no automatic repair action. */
  autoRepairActions: readonly never[];
  explanation: string;
}

export function buildAnomalyPanelView(task: TaskSummaryView): AnomalyPanelView {
  const anomalies = buildTaskAnomalies(task);
  const unavailable = isTaskUnavailable(task);
  const archived = task.record.state === "archived";
  return {
    visible: anomalies.length > 0 || unavailable,
    unavailable,
    anomalies,
    worktreePath: task.record.worktreePath,
    copyPathEnabled: task.record.worktreePath.length > 0,
    terminalEnabled: !archived,
    autoRepairActions: [],
    explanation: unavailable
      ? "This task is unavailable. Inspect the anomaly below, copy the worktree path, or open the task terminal. Violette ADE does not repair, reset, stash, or recreate worktrees automatically."
      : "Anomalies are reported for the task. Nothing is repaired, reset, stashed, or cleaned automatically; merge is blocked while any blocker applies.",
  };
}

// ---------------------------------------------------------------------------
// Runtime state discrimination
// ---------------------------------------------------------------------------

/** Distinguish the documented multi-task shell state from legacy ShellState. */
export function isMultiTaskShellState(value: unknown): value is MultiTaskShellState {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<MultiTaskShellState>;
  if (!Array.isArray(candidate.tasks)) return false;
  if (!("selectedTaskId" in candidate)) return false;
  if (candidate.selectedTaskId !== null && typeof candidate.selectedTaskId !== "string") {
    return false;
  }
  if (typeof candidate.connection !== "object" || candidate.connection === null) return false;
  if (typeof candidate.backend !== "object" || candidate.backend === null) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Merge copy / views
// ---------------------------------------------------------------------------

export interface MergeBlockerInfo {
  reason: MergeBlockerReason;
  title: string;
  explanation: string;
}

export const MERGE_BLOCKER_COPY: Record<MergeBlockerReason, MergeBlockerInfo> = {
  dirty: {
    reason: "dirty",
    title: "Dirty worktree",
    explanation:
      "The task worktree has uncommitted or untracked changes. Commit them (for example in the task terminal) before merging. Nothing was reset, stashed, or cleaned.",
  },
  base_dirty: {
    reason: "base_dirty",
    title: "Project base worktree is dirty",
    explanation:
      "The project base checkout has uncommitted or untracked changes. It must be clean before a fast-forward merge. Nothing was reset, stashed, or cleaned.",
  },
  base_not_checked_out: {
    reason: "base_not_checked_out",
    title: "Project base branch is not checked out",
    explanation:
      "The project root must have the base branch checked out to receive the merge. Violette ADE will not switch branches or reset the checkout.",
  },
  unresolved_outcomes: {
    reason: "unresolved_outcomes",
    title: "Unresolved outcomes",
    explanation:
      "This task has unresolved side effects. Reconcile every unresolved outcome before merging. Cancelling the run does not resolve the unknown side effect.",
  },
  active_run: {
    reason: "active_run",
    title: "Active run",
    explanation:
      "This task has an active run or pending approval. Finish or cancel the run before merging. Switching tasks or merging never stops the run.",
  },
  worktree_invalid: {
    reason: "worktree_invalid",
    title: "Invalid worktree or branch",
    explanation:
      "The task worktree is missing, moved, or on the wrong branch. Inspect it in the task terminal; nothing is repaired automatically.",
  },
  manual_merge_required: {
    reason: "manual_merge_required",
    title: "Manual merge required",
    explanation:
      "The task branch and the project base branch have diverged, so a fast-forward merge is not possible. Resolve the merge manually in the task terminal. No merge commit, rebase, or conflict auto-resolution is performed.",
  },
};

export const NO_FORBIDDEN_MERGE_NOTICE =
  "Only a fast-forward merge is offered. History is never rewritten and conflicts are never auto-resolved.";

export const MANUAL_MERGE_EXPLANATION =
  "The task branch and the project base branch have diverged (or the base is not an ancestor of the task head). A fast-forward merge is impossible. Open the terminal in the task worktree and resolve the merge manually. Violette ADE does not create a merge commit, rebase, force-update a branch, or auto-resolve conflicts.";

export interface MergeBlockerView extends MergeBlockerInfo {
  detail: string | null;
}

export interface MergePanelView {
  taskId: string;
  taskBranch: string;
  baseBranch: string | null;
  status: "ready" | "blocked" | "manual_merge_required";
  ready: boolean;
  baseHead: string | null;
  taskHead: string | null;
  blockers: MergeBlockerView[];
  blockedExplanation: string | null;
  manualMergeExplanation: string | null;
  canOpenConfirm: boolean;
  showTerminalEscape: boolean;
  noForbiddenOperationsNotice: string;
  offeredOperations: readonly ["fast_forward_only"];
}

export function mergeBlockerView(
  reason: MergeBlockerReason,
  detail?: string,
): MergeBlockerView {
  const copy = MERGE_BLOCKER_COPY[reason];
  return {
    ...copy,
    detail: detail !== undefined && detail.length > 0 ? detail : null,
  };
}

export function buildMergePanelView(
  task: TaskSummaryView,
  projectBaseBranch: string | null = null,
): MergePanelView {
  const readiness = task.merge;
  const active = task.record.state === "active";
  if (readiness.ready) {
    return {
      taskId: task.record.taskId,
      taskBranch: task.record.branchName,
      baseBranch: readiness.baseBranch,
      status: "ready",
      ready: true,
      baseHead: readiness.baseHead,
      taskHead: readiness.taskHead,
      blockers: [],
      blockedExplanation: null,
      manualMergeExplanation: null,
      canOpenConfirm: active,
      showTerminalEscape: false,
      noForbiddenOperationsNotice: NO_FORBIDDEN_MERGE_NOTICE,
      offeredOperations: ["fast_forward_only"],
    };
  }
  const blocker = mergeBlockerView(readiness.reason, readiness.detail);
  const manual = readiness.reason === "manual_merge_required";
  const blockedExplanation = manual
    ? MANUAL_MERGE_EXPLANATION
    : `${blocker.title}: ${blocker.explanation}${blocker.detail ? ` (${blocker.detail})` : ""}`;
  return {
    taskId: task.record.taskId,
    taskBranch: task.record.branchName,
    baseBranch: projectBaseBranch,
    status: manual ? "manual_merge_required" : "blocked",
    ready: false,
    baseHead: null,
    taskHead: null,
    blockers: [blocker],
    blockedExplanation,
    manualMergeExplanation: manual ? MANUAL_MERGE_EXPLANATION : null,
    canOpenConfirm: false,
    showTerminalEscape: manual && active,
    noForbiddenOperationsNotice: NO_FORBIDDEN_MERGE_NOTICE,
    offeredOperations: ["fast_forward_only"],
  };
}

export function createMergeConfirmation(task: TaskSummaryView): MergeConfirmation | null {
  if (task.record.state !== "active") return null;
  const readiness = task.merge;
  if (!readiness.ready) return null;
  return {
    taskId: task.record.taskId,
    baseBranch: readiness.baseBranch,
    expectedBaseHead: readiness.baseHead,
    expectedTaskHead: readiness.taskHead,
    confirmed: true,
  };
}

export type MergeFlowState =
  | { kind: "idle" }
  | { kind: "confirm"; confirmation: MergeConfirmation }
  | { kind: "submitting"; confirmation: MergeConfirmation }
  | { kind: "result"; outcome: MergeOutcome };

export interface MergeConfirmDialogView {
  open: boolean;
  taskId: string;
  taskTitle: string;
  taskBranch: string;
  baseBranch: string;
  expectedBaseHead: string;
  expectedTaskHead: string;
  explanation: string;
  targetLine: string;
  headRows: Array<{ label: string; value: string }>;
  confirmLabel: string;
  cancelLabel: string;
  canConfirm: boolean;
  submitting: boolean;
  noForbiddenOperationsNotice: string;
}

export function buildMergeConfirmDialogView(
  task: TaskSummaryView,
  flow: MergeFlowState | undefined,
): MergeConfirmDialogView | null {
  if (flow === undefined || flow.kind === "idle" || flow.kind === "result") return null;
  const confirmation = flow.confirmation;
  if (confirmation.taskId !== task.record.taskId) return null;
  return {
    open: true,
    taskId: confirmation.taskId,
    taskTitle: task.record.title,
    taskBranch: task.record.branchName,
    baseBranch: confirmation.baseBranch,
    expectedBaseHead: confirmation.expectedBaseHead,
    expectedTaskHead: confirmation.expectedTaskHead,
    explanation:
      "This merges the task branch into the project base branch using fast-forward only. The confirmation is bound to the exact commit ids shown below; if either head changed, the host rejects it instead of merging.",
    targetLine: `Merge ${task.record.branchName} into ${confirmation.baseBranch} (fast-forward only)`,
    headRows: [
      { label: "Project base head (expected)", value: confirmation.expectedBaseHead },
      { label: "Task head (expected)", value: confirmation.expectedTaskHead },
      { label: "Base commit at task creation", value: task.record.baseCommit },
    ],
    confirmLabel: "Merge (fast-forward only)",
    cancelLabel: "Cancel",
    canConfirm: flow.kind === "confirm",
    submitting: flow.kind === "submitting",
    noForbiddenOperationsNotice: NO_FORBIDDEN_MERGE_NOTICE,
  };
}

export interface MergeOutcomeView {
  kind: MergeOutcome["kind"];
  title: string;
  detail: string;
  baseBranch: string | null;
  fromHead: string | null;
  toHead: string | null;
  head: string | null;
  manualMerge: {
    reason: "diverged" | "base_not_ancestor";
    baseHead: string;
    taskHead: string;
  } | null;
  blocked: MergeBlockerView | null;
  mismatch: {
    expectedBaseHead: string;
    actualBaseHead: string;
    expectedTaskHead: string;
    actualTaskHead: string;
  } | null;
  showTerminalEscape: boolean;
  canRetryAfterRefresh: boolean;
}

export function buildMergeOutcomeView(outcome: MergeOutcome): MergeOutcomeView {
  switch (outcome.kind) {
    case "fast_forwarded":
      return {
        kind: "fast_forwarded",
        title: "Fast-forwarded",
        detail: `Fast-forwarded ${outcome.baseBranch} from ${outcome.fromHead} to ${outcome.toHead}. The task branch, worktree, and task storage remain in place.`,
        baseBranch: outcome.baseBranch,
        fromHead: outcome.fromHead,
        toHead: outcome.toHead,
        head: null,
        manualMerge: null,
        blocked: null,
        mismatch: null,
        showTerminalEscape: false,
        canRetryAfterRefresh: false,
      };
    case "up_to_date":
      return {
        kind: "up_to_date",
        title: "Already up to date",
        detail: `${outcome.baseBranch} already includes the task head ${outcome.head}. Nothing changed.`,
        baseBranch: outcome.baseBranch,
        fromHead: null,
        toHead: null,
        head: outcome.head,
        manualMerge: null,
        blocked: null,
        mismatch: null,
        showTerminalEscape: false,
        canRetryAfterRefresh: false,
      };
    case "manual_merge_required":
      return {
        kind: "manual_merge_required",
        title: "Manual merge required",
        detail: MANUAL_MERGE_EXPLANATION,
        baseBranch: null,
        fromHead: null,
        toHead: null,
        head: null,
        manualMerge: {
          reason: outcome.reason,
          baseHead: outcome.baseHead,
          taskHead: outcome.taskHead,
        },
        blocked: null,
        mismatch: null,
        showTerminalEscape: true,
        canRetryAfterRefresh: false,
      };
    case "blocked": {
      const blocked = mergeBlockerView(outcome.reason, outcome.detail);
      return {
        kind: "blocked",
        title: blocked.title,
        detail: `${blocked.explanation}${blocked.detail ? ` (${blocked.detail})` : ""}`,
        baseBranch: null,
        fromHead: null,
        toHead: null,
        head: null,
        manualMerge: null,
        blocked,
        mismatch: null,
        showTerminalEscape: outcome.reason === "worktree_invalid",
        canRetryAfterRefresh: true,
      };
    }
    case "confirmation_mismatch":
      return {
        kind: "confirmation_mismatch",
        title: "Confirmation is stale — nothing was merged",
        detail:
          "The project base head or the task head changed after you opened the merge confirmation, so the host rejected it. Nothing was merged. Refresh the task and review the new heads before confirming again.",
        baseBranch: null,
        fromHead: null,
        toHead: null,
        head: null,
        manualMerge: null,
        blocked: null,
        mismatch: {
          expectedBaseHead: outcome.expectedBaseHead,
          actualBaseHead: outcome.actualBaseHead,
          expectedTaskHead: outcome.expectedTaskHead,
          actualTaskHead: outcome.actualTaskHead,
        },
        showTerminalEscape: false,
        canRetryAfterRefresh: true,
      };
  }
}

// ---------------------------------------------------------------------------
// Create task dialog
// ---------------------------------------------------------------------------

export const CREATE_TITLE_MAX = 120;

export interface CreateTaskValidation {
  ok: boolean;
  error: string | null;
  trimmedTitle: string;
}

export function normalizeTaskTitle(title: string): string {
  return title.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

export function titleKey(title: string): string {
  return normalizeTaskTitle(title).toLowerCase();
}

export function validateCreateTaskTitle(
  rawTitle: string,
  tasks: readonly TaskSummaryView[],
  limits: TaskLimits = DEFAULT_TASK_LIMITS,
): CreateTaskValidation {
  const trimmedTitle = normalizeTaskTitle(rawTitle);
  if (trimmedTitle.length === 0) {
    return { ok: false, error: "Task title is required.", trimmedTitle };
  }
  if (trimmedTitle.length > CREATE_TITLE_MAX) {
    return {
      ok: false,
      error: `Task title must be ${CREATE_TITLE_MAX} characters or fewer.`,
      trimmedTitle,
    };
  }
  const key = trimmedTitle.toLowerCase();
  const duplicate = tasks.find(task => titleKey(task.record.title) === key);
  if (duplicate !== undefined) {
    return {
      ok: false,
      error: `A task titled "${duplicate.record.title}" already exists. Task titles must be unique; choose a different title.`,
      trimmedTitle,
    };
  }
  const activeCount = tasks.filter(task => task.record.state === "active").length;
  if (activeCount >= limits.maxActiveTasks) {
    return {
      ok: false,
      error: `Active task limit reached (${activeCount} of ${limits.maxActiveTasks}). Archive a task before creating another.`,
      trimmedTitle,
    };
  }
  const totalCount = tasks.length;
  if (totalCount >= limits.maxTotalTasks) {
    return {
      ok: false,
      error: `Task limit reached (${totalCount} of ${limits.maxTotalTasks}). No more tasks can be created for this project.`,
      trimmedTitle,
    };
  }
  return { ok: true, error: null, trimmedTitle };
}

export const CREATE_SLUG_NOTE =
  "The task id, branch name, and worktree slug are generated by the host and are not user-editable. A slug collision is never resolved by reusing or suffixing an existing task.";

export interface CreateTaskDialogView {
  open: boolean;
  title: string;
  projectBranch: string | null;
  baseCommit: string | null;
  baseCommitKnown: boolean;
  baseCommitLabel: string;
  titleError: string | null;
  canSubmit: boolean;
  submitDisabledReason: string | null;
  slugEditable: false;
  slugNote: string;
  progress: CreateTaskProgress;
  progressLabel: string | null;
  busy: boolean;
  error: string | null;
}

export interface BuildCreateTaskDialogInput {
  open: boolean;
  title: string;
  project: ProjectRecord | null;
  baseHead?: string | null;
  tasks: readonly TaskSummaryView[];
  limits?: TaskLimits | null;
  progress?: CreateTaskProgress;
  busy?: boolean;
  error?: string | null;
}

export function resolveBaseHead(
  project: ProjectRecord | null,
  stateBaseHead?: string | null,
): string | null {
  const candidate = stateBaseHead ?? project?.baseHead ?? null;
  if (candidate === null || candidate === undefined) return null;
  const trimmed = candidate.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function createProgressLabel(progress: CreateTaskProgress | undefined): string | null {
  if (progress === undefined || progress.kind === "idle") return null;
  switch (progress.kind) {
    case "creating_worktree":
      return "Creating worktree…";
    case "starting_sidecar":
      return "Starting sidecar…";
    case "ready":
      return "Task ready";
    case "failed":
      return `Failed: ${progress.reason}`;
  }
}

export function buildCreateTaskDialogView(
  input: BuildCreateTaskDialogInput,
): CreateTaskDialogView {
  const limits = input.limits ?? DEFAULT_TASK_LIMITS;
  const title = input.title;
  const trimmed = normalizeTaskTitle(title);
  const baseCommit = resolveBaseHead(input.project, input.baseHead);
  const validation = validateCreateTaskTitle(title, input.tasks, limits);
  const progress: CreateTaskProgress = input.progress ?? { kind: "idle" };
  const busy = input.busy === true || progress.kind === "creating_worktree" || progress.kind === "starting_sidecar";
  const titleError = trimmed.length === 0 && input.title.length === 0 && progress.kind === "idle"
    ? null
    : validation.error;

  let submitDisabledReason: string | null = null;
  if (input.project === null) {
    submitDisabledReason = "Open a project before creating a task.";
  } else if (baseCommit === null) {
    submitDisabledReason =
      "The host has not reported the exact base commit for this project, so task creation is disabled.";
  } else if (!validation.ok) {
    submitDisabledReason = validation.error;
  } else if (busy) {
    submitDisabledReason = "Task creation is already in progress.";
  }

  return {
    open: input.open,
    title,
    projectBranch: input.project?.baseBranch ?? null,
    baseCommit,
    baseCommitKnown: baseCommit !== null,
    baseCommitLabel:
      baseCommit !== null
        ? baseCommit
        : "unknown — the host did not report the current base branch head",
    titleError: trimmed.length > 0 ? titleError : null,
    canSubmit: submitDisabledReason === null,
    submitDisabledReason,
    slugEditable: false,
    slugNote: CREATE_SLUG_NOTE,
    progress,
    progressLabel: createProgressLabel(progress),
    busy,
    error: input.error ?? (progress.kind === "failed" ? progress.reason : null),
  };
}

// ---------------------------------------------------------------------------
// Failure sanitization
// ---------------------------------------------------------------------------

export const SANITIZED_FAILURE_MAX = 220;

/**
 * Sanitize a host/runtime error into a bounded, path-free reason. Never
 * includes prompt text, file contents, or raw stack traces.
 */
export function sanitizeFailureReason(error: unknown): string {
  let code: string | null = null;
  let message = "";
  if (typeof error === "string") {
    message = error;
  } else if (typeof error === "object" && error !== null) {
    const candidate = error as { code?: unknown; message?: unknown };
    if (typeof candidate.code === "string" && candidate.code.length > 0) code = candidate.code;
    if (typeof candidate.message === "string") message = candidate.message;
    else if (error instanceof Error) message = error.message;
  } else if (error !== undefined && error !== null) {
    message = String(error);
  }

  const known: Record<string, string> = {
    TASK_LIMIT_REACHED:
      "Task limit reached. Archive a task or use a fresh project, then try again.",
    TASK_CONCURRENCY_LIMIT:
      "All live sidecar slots are occupied by non-idle tasks. No sidecar could be started and no run was queued.",
    TASK_STATE_CONFLICT:
      "The host rejected the request because of a conflicting task state (for example a title or slug collision). Nothing was created.",
    TASK_WORKTREE_INVALID:
      "The host could not create a valid Git worktree for this task. Nothing was created.",
    TASK_NOT_FOUND: "The task no longer exists in the host registry.",
    TASK_ARCHIVED: "The task is archived and read-only.",
    TASK_NOT_LIVE: "The task's sidecar is not live.",
    TASK_UNRESOLVED_OUTCOMES:
      "The task has unresolved side effects. Reconcile them first; cancelling the run does not resolve the unknown side effect.",
    TASK_MERGE_MANUAL_REQUIRED:
      "The branches diverged; a manual merge is required.",
  };
  if (code !== null && known[code] !== undefined) return known[code];

  let cleaned = message.replace(/[\u0000-\u001f\u007f]+/g, " ");
  // Strip stack frames / "at ...:line:col" tails.
  cleaned = cleaned.replace(/\s+at\s+[^\s]+.*$/i, "");
  // Strip absolute Windows and POSIX paths.
  cleaned = cleaned.replace(/[A-Za-z]:\\[^\s"',;)]+/g, "<path>");
  cleaned = cleaned.replace(/(^|\s)\/(?:[^\s"'`,;)]+\/)+[^\s"'`,;)]*/g, "$1<path>");
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return code !== null ? `Task operation failed (${code}).` : "Task operation failed.";
  }
  const bounded =
    cleaned.length > SANITIZED_FAILURE_MAX
      ? `${cleaned.slice(0, SANITIZED_FAILURE_MAX - 1)}…`
      : cleaned;
  return code !== null ? `${code}: ${bounded}` : bounded;
}

export function sanitizeOutcomeFailure(outcome: CommandOutcome): string | null {
  if (outcome.ok) return null;
  return sanitizeFailureReason(outcome.error);
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

export const NOTIFICATION_TITLE_MAX = 80;

export function sanitizeTaskTitle(title: string, max = NOTIFICATION_TITLE_MAX): string {
  const cleaned = title
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return "Untitled task";
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(1, max - 1))}…`;
}

export function classifyTaskEvent(event: EventEnvelope): TaskNotificationKind | null {
  switch (event.type) {
    case "tool.approval_requested":
      return "approval_requested";
    case "run.blocked":
      return "run_blocked";
    case "tool.outcome_unknown":
      return "run_blocked";
    case "run.failed":
      return "run_interrupted";
    case "run.completed":
    case "run.cancelled":
      return "run_finished";
    default:
      return null;
  }
}

export const NOTIFICATION_CATEGORY_LABEL: Record<TaskNotificationKind, string> = {
  approval_requested: "approval requested",
  run_blocked: "run blocked",
  run_interrupted: "run interrupted",
  run_finished: "run finished",
};

export function taskNotificationMessage(notification: TaskNotification): string {
  return `Task "${notification.title}" — ${NOTIFICATION_CATEGORY_LABEL[notification.kind]}`;
}

export interface ShouldNotifyInput {
  event: EventEnvelope;
  taskId: string;
  task: TaskSummaryView;
  selectedTaskId: string | null;
  windowFocused: boolean;
  lastNotifiedSeq?: number;
}

/**
 * Returns the sanitized notification to emit, or null when suppressed.
 *
 * Rules: only attention categories; never a foreign task's event; suppressed
 * while that task is focused and the window is focused; branch-local seq must
 * exceed the notified cursor (backend cursor or in-memory dedupe).
 */
export function buildTaskNotificationIfDue(
  input: ShouldNotifyInput,
): TaskNotification | null {
  const { event, taskId, task } = input;
  if (event.taskId !== null && event.taskId !== taskId) return null;
  if (event.taskId === null && !RUNTIME_SCOPED_EVENT_TYPES.has(event.type)) return null;
  const kind = classifyTaskEvent(event);
  if (kind === null) return null;
  if (input.selectedTaskId === taskId && input.windowFocused) return null;
  const cursor = Math.max(task.unread.lastNotifiedSeq, input.lastNotifiedSeq ?? -1);
  if (event.seq <= cursor) return null;
  return {
    taskId,
    title: sanitizeTaskTitle(task.record.title),
    kind,
    at: event.timestamp,
  };
}

// ---------------------------------------------------------------------------
// Unread helpers (backend-global per task)
// ---------------------------------------------------------------------------

/**
 * The seq through which an explicit view may advance the backend cursor.
 * It never exceeds the displayed sequence (or the task's known last seq).
 */
export function markViewedThroughSeq(
  task: TaskSummaryView,
  snapshot: TaskSnapshot | null | undefined,
  displayedSeq?: number,
): number | null {
  const scoped = scopeSnapshotToTask(snapshot, task.record.taskId);
  if (scoped === null) return null;
  const displayed = displayedSeq ?? scoped.lastSeq;
  if (!Number.isSafeInteger(displayed) || displayed < 0) return null;
  if (displayed > scoped.lastSeq) return null;
  if (displayed <= task.unread.lastViewedSeq) return null;
  return displayed;
}

export function unreadDotVisible(task: TaskSummaryView): boolean {
  return task.unread.unread;
}

export function mergeUnreadStateAfterView(
  current: TaskUnreadState,
  next: TaskUnreadState,
): TaskUnreadState {
  // The backend returned state is authoritative; never derive a local clear.
  return { ...next, pendingApprovalCount: current.pendingApprovalCount };
}

// ---------------------------------------------------------------------------
// Approvals / unresolved outcomes (task-scoped)
// ---------------------------------------------------------------------------

export function toToolApprovalView(taskId: string, approval: ApprovalView): ToolApprovalView {
  return {
    taskId,
    toolCallId: approval.toolCallId,
    runId: approval.runId,
    toolName: approval.toolName,
    targetPath: approval.targetPath,
    proposalHash: approval.proposalHash,
    baseContentHash: approval.baseContentHash,
    summary: approval.summary,
    ...(approval.proposalRef === undefined ? {} : { proposalRef: approval.proposalRef }),
  };
}

export interface ApprovalBindingResult {
  bound: boolean;
  reason: string | null;
  current: ApprovalView | null;
}

/**
 * The approve/deny control is enabled only while the displayed tuple
 * (taskId, toolCallId, proposalHash, baseContentHash) equals the task's
 * current durable proposal.
 */
export function verifyApprovalBinding(
  displayed: ToolApprovalView,
  currentTaskId: string | null,
  currentSnapshot: TaskSnapshot | null | undefined,
): ApprovalBindingResult {
  if (currentTaskId === null || displayed.taskId !== currentTaskId) {
    return {
      bound: false,
      reason: "This approval belongs to a different task and cannot be decided here.",
      current: null,
    };
  }
  const scoped = scopeSnapshotToTask(currentSnapshot, displayed.taskId);
  if (scoped === null) {
    return {
      bound: false,
      reason: "No snapshot is displayed for this task; the approval cannot be decided.",
      current: null,
    };
  }
  const current = scoped.pendingApprovals.find(
    item => item.toolCallId === displayed.toolCallId,
  );
  if (current === undefined) {
    return {
      bound: false,
      reason: "This approval is no longer pending in this task.",
      current: null,
    };
  }
  if (current.proposalHash !== displayed.proposalHash) {
    return {
      bound: false,
      reason: "The proposal hash changed; refresh and review the current proposal.",
      current,
    };
  }
  if (current.baseContentHash !== displayed.baseContentHash) {
    return {
      bound: false,
      reason: "The base content hash changed; refresh and review the current proposal.",
      current,
    };
  }
  return { bound: true, reason: null, current };
}

export interface ApprovalCardView extends ToolApprovalView {
  bound: boolean;
  mismatchReason: string | null;
  canDecide: boolean;
  disabledReason: string | null;
}

export function buildApprovalCards(
  task: TaskSummaryView,
  snapshot: TaskSnapshot | null | undefined,
  busy = false,
): ApprovalCardView[] {
  const scoped = scopeSnapshotToTask(snapshot, task.record.taskId);
  if (scoped === null) return [];
  const unresolved = scoped.unresolvedOutcomes.length > 0;
  return scoped.pendingApprovals.map(approval => {
    const displayed = toToolApprovalView(task.record.taskId, approval);
    const binding = verifyApprovalBinding(displayed, task.record.taskId, scoped);
    const archived = task.record.state === "archived";
    const disabledReason = archived
      ? "Archived tasks are read-only."
      : busy
        ? "Another action is in progress."
        : unresolved
          ? "This task has unresolved side effects. Reconcile them before new mutations."
          : binding.reason;
    return {
      ...displayed,
      bound: binding.bound,
      mismatchReason: binding.reason,
      canDecide: binding.bound && !archived && !busy && !unresolved,
      disabledReason,
    };
  });
}

export interface BuildCommandApprovalOptions {
  commands?: CommandConsoleLookup | null;
  platform?: string | null;
  busy?: boolean;
}

/**
 * Build command approval cards from the task's current durable pending
 * approvals plus the verified local proposal detail state. Missing/mismatched
 * blobs keep the card visible but disable Approve with the typed code.
 */
export function buildCommandApprovalCards(
  task: TaskSummaryView,
  snapshot: TaskSnapshot | null | undefined,
  options: BuildCommandApprovalOptions = {},
): CommandApprovalCardView[] {
  const scoped = scopeSnapshotToTask(snapshot, task.record.taskId);
  if (scoped === null) return [];
  const unresolvedCount = scoped.unresolvedOutcomes.length;
  const platform =
    options.platform ?? task.runtime.connection.platform ?? null;
  return scoped.pendingApprovals
    .filter(approval => approval.toolName === "command")
    .map(approval => {
      const displayed = toToolApprovalView(task.record.taskId, approval);
      const binding = verifyApprovalBinding(displayed, task.record.taskId, scoped);
      const loaded = options.commands?.proposal?.(
        task.record.taskId,
        approval.toolCallId,
        approval.proposalHash,
      );
      const state =
        loaded ??
        (approval.proposalRef === undefined
          ? {
              status: "missing" as const,
              error: {
                code: "PROPOSAL_NOT_FOUND",
                message: "The local proposal blob reference is unavailable for this approval.",
              },
            }
          : undefined);
      return buildCommandApprovalCardView({
        taskId: task.record.taskId,
        approval: {
          toolCallId: approval.toolCallId,
          proposalHash: approval.proposalHash,
          proposalRef: approval.proposalRef ?? null,
          summary: approval.summary,
          targetPath: approval.targetPath,
          baseContentHash: approval.baseContentHash,
        },
        worktreePath: task.record.worktreePath,
        platform,
        state: state ?? null,
        busy: options.busy === true,
        archived: task.record.state === "archived",
        bound: binding.bound,
        bindingReason: binding.reason,
        unresolvedOutcomeCount: unresolvedCount,
      });
    });
}

export function buildToolDecisionInput(
  taskId: string,
  approval: ToolApprovalView,
  decision: "approve" | "deny",
  reason: string | null,
): ToolDecisionInput | null {
  if (approval.taskId !== taskId) return null;
  return {
    taskId,
    toolCallId: approval.toolCallId,
    proposalHash: approval.proposalHash,
    baseContentHash: approval.baseContentHash,
    decision,
    reason,
  };
}

export const CANCEL_DOES_NOT_RESOLVE_WORDING =
  "Cancelling the run does not resolve the unknown side effect. It remains task-scoped and blocks new mutations in this task until you reconcile it.";

export interface UnresolvedCardView {
  taskId: string;
  toolCallId: string;
  runId: string;
  proposalHash: string;
  reason: string;
  evidence: ReconciliationEvidence;
  unknownSeq: number;
  toolName: string | null;
  targetPath: string;
  cancellationWording: string;
  canResolve: boolean;
  disabledReason: string | null;
}

export function buildUnresolvedCards(
  task: TaskSummaryView,
  snapshot: TaskSnapshot | null | undefined,
  busy = false,
): UnresolvedCardView[] {
  const scoped = scopeSnapshotToTask(snapshot, task.record.taskId);
  if (scoped === null) return [];
  const archived = task.record.state === "archived";
  return scoped.unresolvedOutcomes.map(unresolved => ({
    taskId: task.record.taskId,
    toolCallId: unresolved.toolCallId,
    runId: unresolved.runId,
    proposalHash: unresolved.proposalHash,
    reason: unresolved.reason,
    evidence: unresolved.evidence,
    unknownSeq: unresolved.unknownSeq,
    toolName: scoped.tools[unresolved.toolCallId]?.toolName ?? null,
    targetPath: unresolved.evidence.targetPath,
    cancellationWording: CANCEL_DOES_NOT_RESOLVE_WORDING,
    canResolve: !archived && !busy,
    disabledReason: archived
      ? "Archived tasks are read-only."
      : busy
        ? "Another action is in progress."
        : null,
  }));
}

/** Visible events for one task only; a foreign task's rows are never shown. */
export function taskScopedEvents(
  snapshot: TaskSnapshot | null | undefined,
  taskId: string,
): EventEnvelope[] {
  const scoped = scopeSnapshotToTask(snapshot, taskId);
  if (scoped === null) return [];
  return scoped.visibleEvents.filter(
    event => event.taskId === null || event.taskId === taskId,
  );
}

// ---------------------------------------------------------------------------
// Limits, bound-full, and start-run gate
// ---------------------------------------------------------------------------

export interface ResolvedLimits {
  limits: TaskLimits;
  source: "host" | "default";
}

export function resolveTaskLimits(limits?: TaskLimits | null): ResolvedLimits {
  if (
    limits !== undefined &&
    limits !== null &&
    Number.isFinite(limits.maxLiveSidecars) &&
    limits.maxLiveSidecars >= 1 &&
    Number.isFinite(limits.maxActiveTasks) &&
    limits.maxActiveTasks >= 1 &&
    Number.isFinite(limits.maxTotalTasks) &&
    limits.maxTotalTasks >= 1
  ) {
    return { limits: { ...limits }, source: "host" };
  }
  return { limits: { ...DEFAULT_TASK_LIMITS }, source: "default" };
}

export interface TaskCounterView {
  activeTasks: number;
  archivedTasks: number;
  totalTasks: number;
  liveSidecars: number;
  limits: TaskLimits;
  limitsSource: "host" | "default";
  indicator: string;
  liveLimitReached: boolean;
  activeLimitReached: boolean;
  totalLimitReached: boolean;
}

export function buildTaskCounters(
  tasks: readonly TaskSummaryView[],
  limits?: TaskLimits | null,
): TaskCounterView {
  const resolved = resolveTaskLimits(limits);
  const activeTasks = tasks.filter(task => task.record.state === "active").length;
  const archivedTasks = tasks.filter(task => task.record.state === "archived").length;
  const totalTasks = tasks.length;
  const liveSidecars = tasks.filter(
    task => task.record.state === "active" && task.runtime.slot === "live",
  ).length;
  return {
    activeTasks,
    archivedTasks,
    totalTasks,
    liveSidecars,
    limits: resolved.limits,
    limitsSource: resolved.source,
    indicator: `Active ${activeTasks}/${resolved.limits.maxActiveTasks} · Live sidecars ${liveSidecars}/${resolved.limits.maxLiveSidecars} · Total ${totalTasks}/${resolved.limits.maxTotalTasks}`,
    liveLimitReached: liveSidecars >= resolved.limits.maxLiveSidecars,
    activeLimitReached: activeTasks >= resolved.limits.maxActiveTasks,
    totalLimitReached: totalTasks >= resolved.limits.maxTotalTasks,
  };
}

export interface TaskBoundReference {
  taskId: string;
  title: string;
  displayTitle: string;
}

export interface TaskBoundView {
  full: boolean;
  liveSidecars: number;
  maxLiveSidecars: number;
  pausableIdleTasks: TaskBoundReference[];
  busyTasks: TaskBoundReference[];
  message: string | null;
  refusalMessage: string | null;
}

export type TaskSnapshotLookup = (taskId: string) => TaskSnapshot | undefined;

export function buildTaskBoundView(
  tasks: readonly TaskSummaryView[],
  limits?: TaskLimits | null,
  snapshots?: TaskSnapshotLookup,
): TaskBoundView {
  const resolved = resolveTaskLimits(limits);
  const active = tasks.filter(task => task.record.state === "active");
  const live = active.filter(task => task.runtime.slot === "live");
  const full = live.length >= resolved.limits.maxLiveSidecars;
  const pausableIdleTasks: TaskBoundReference[] = [];
  const busyTasks: TaskBoundReference[] = [];
  for (const task of live) {
    const ref: TaskBoundReference = {
      taskId: task.record.taskId,
      title: task.record.title,
      displayTitle: sanitizeTaskTitle(task.record.title, 60),
    };
    if (isTaskIdle(task, snapshots?.(task.record.taskId))) pausableIdleTasks.push(ref);
    else busyTasks.push(ref);
  }
  if (!full) {
    return {
      full: false,
      liveSidecars: live.length,
      maxLiveSidecars: resolved.limits.maxLiveSidecars,
      pausableIdleTasks,
      busyTasks,
      message: null,
      refusalMessage: null,
    };
  }
  const pausableText =
    pausableIdleTasks.length > 0
      ? ` Pause an idle task to free a slot: ${pausableIdleTasks.map(task => `"${task.displayTitle}"`).join(", ")}.`
      : "";
  const busyText =
    busyTasks.length > 0
      ? ` Sidecars not idle (cannot be paused): ${busyTasks.map(task => `"${task.displayTitle}"`).join(", ")}.`
      : "";
  const message = `Live sidecar limit reached (${live.length}/${resolved.limits.maxLiveSidecars}). New runs are refused until a sidecar slot is free — no run is queued.${pausableText}${busyText}`;
  const refusalMessage = `Cannot start a run: Live sidecar limit reached (${live.length}/${resolved.limits.maxLiveSidecars}).${pausableText}${busyText} No run was queued; try again after a slot is free.`;
  return {
    full: true,
    liveSidecars: live.length,
    maxLiveSidecars: resolved.limits.maxLiveSidecars,
    pausableIdleTasks,
    busyTasks,
    message,
    refusalMessage,
  };
}

export interface StartRunGate {
  allowed: boolean;
  reason: string | null;
  boundFull: boolean;
  bound: TaskBoundView;
}

export interface CheckStartRunInput {
  task: TaskSummaryView;
  tasks: readonly TaskSummaryView[];
  limits?: TaskLimits | null;
  snapshot?: TaskSnapshot | null;
}

/**
 * Decide whether the UI may send `startRun` for this task. The host remains
 * authoritative; the UI refuses locally when a start cannot succeed and never
 * creates a locally queued "pending run".
 */
export function checkStartRunAllowed(input: CheckStartRunInput): StartRunGate {
  const bound = buildTaskBoundView(input.tasks, input.limits, taskId => {
    if (taskId === input.task.record.taskId) return input.snapshot ?? undefined;
    return undefined;
  });
  const deny = (reason: string, boundFull = false): StartRunGate => ({
    allowed: false,
    reason,
    boundFull,
    bound,
  });
  const task = input.task;
  if (task.record.state === "archived") {
    return deny("Archived tasks are read-only.");
  }
  if (isTaskUnavailable(task)) {
    const titles = task.conditions
      .filter(condition => HARD_UNAVAILABLE_CONDITIONS.has(condition))
      .map(condition => TASK_CONDITION_COPY[condition].title);
    return deny(
      `Task is unavailable${titles.length > 0 ? ` (${titles.join(", ")})` : ""}. Inspect the anomaly and use the task terminal; nothing is repaired automatically.`,
    );
  }
  const phase = runPhaseFor(task, input.snapshot);
  if (task.counts.activeRunId !== null || isActiveRunPhase(phase)) {
    return deny("A run is already active in this task.");
  }
  if (
    task.counts.unresolvedOutcomeCount > 0 ||
    task.conditions.includes("unresolved_outcomes") ||
    (input.snapshot?.unresolvedOutcomes.length ?? 0) > 0
  ) {
    return deny(
      "This task has unresolved side effects. Reconcile them before starting a new run.",
    );
  }
  if (task.runtime.slot === "starting") {
    return deny("The sidecar is starting; wait until the task is ready before starting a run.");
  }
  if (task.runtime.slot === "stopping") {
    return deny("The sidecar is stopping; wait until it has stopped before starting a run.");
  }
  if (task.runtime.slot !== "live" && bound.full) {
    return deny(bound.refusalMessage ?? "Live sidecar limit reached; no run was queued.", true);
  }
  return { allowed: true, reason: null, boundFull: false, bound };
}

// ---------------------------------------------------------------------------
// Header + sidebar + console composition
// ---------------------------------------------------------------------------

export interface TaskActionView {
  enabled: boolean;
  reason: string | null;
}

export interface TaskHeaderActions {
  pause: TaskActionView;
  resume: TaskActionView;
  archive: TaskActionView;
  unarchive: TaskActionView;
  merge: TaskActionView;
  openTerminal: TaskActionView;
  copyPath: TaskActionView;
}

export interface HeaderRunView {
  runId: string;
  phase: string;
  active: boolean;
}

export interface TaskHeaderView {
  taskId: string;
  title: string;
  displayTitle: string;
  state: "active" | "archived";
  badge: TaskBadge;
  badgeLabel: string;
  badgeTone: TaskBadgeTone;
  branchName: string;
  baseCommit: string;
  worktreePath: string;
  worktreePathCopyable: boolean;
  currentRun: HeaderRunView | null;
  conditions: TaskCondition[];
  anomalies: TaskAnomalyView[];
  unavailable: boolean;
  archivedReadOnly: boolean;
  actions: TaskHeaderActions;
  mergeReadiness: MergeReadiness;
}

export interface BuildTaskHeaderInput {
  task: TaskSummaryView;
  snapshot?: TaskSnapshot | null;
  projectBaseBranch?: string | null;
  pauseSupported?: boolean;
  busy?: boolean;
}

export function buildTaskHeaderView(input: BuildTaskHeaderInput): TaskHeaderView {
  const { task, snapshot } = input;
  const active = task.record.state === "active";
  const archived = !active;
  const unavailable = isTaskUnavailable(task);
  const idle = isTaskIdle(task, snapshot);
  const phase = runPhaseFor(task, snapshot);
  const pauseSupported = input.pauseSupported !== false;
  const busy = input.busy === true;
  const busyReason = busy ? "Another task action is in progress." : null;
  const readiness = task.merge;

  const action = (enabled: boolean, reason: string | null): TaskActionView => ({
    enabled,
    reason: enabled ? null : reason,
  });

  let pauseReason: string | null = null;
  let canPause = false;
  if (archived) pauseReason = "Archived tasks are read-only.";
  else if (unavailable) pauseReason = "The task is unavailable; no sidecar can be paused.";
  else if (!pauseSupported) {
    pauseReason =
      "This host build does not expose an idle-task pause operation; no sidecar was stopped.";
  } else if (task.runtime.slot === "cold" || task.runtime.slot === "stopping") {
    pauseReason = "The task is already paused (no live sidecar).";
  } else if (task.runtime.slot === "starting") {
    pauseReason = "The sidecar is starting; wait until the task is idle.";
  } else if (task.runtime.slot !== "live") {
    pauseReason = "The task has no live sidecar to pause.";
  } else if (!idle) {
    pauseReason = "Pause is available only while this task is idle (no active run or pending approval).";
  } else {
    canPause = true;
  }
  if (canPause && busy) {
    canPause = false;
    pauseReason = busyReason;
  }

  let resumeReason: string | null = null;
  let canResume = false;
  if (archived) resumeReason = "Archived tasks are read-only.";
  else if (unavailable) resumeReason = "The task is unavailable; resolve the anomaly first.";
  else if (task.runtime.slot === "cold" || task.runtime.slot === "stopping") {
    canResume = true;
  } else if (task.runtime.slot === "live") {
    resumeReason = "The task is already live.";
  } else if (task.runtime.slot === "starting") {
    resumeReason = "The sidecar is already starting.";
  } else {
    resumeReason = "The task cannot be resumed right now.";
  }
  if (canResume && busy) {
    canResume = false;
    resumeReason = busyReason;
  }

  let archiveReason: string | null = null;
  let canArchive = false;
  if (archived) archiveReason = "The task is already archived.";
  else if (task.counts.activeRunId !== null || isActiveRunPhase(phase)) {
    archiveReason = "Cancel or finish the active run before archiving.";
  } else if (task.counts.pendingApprovalCount > 0) {
    archiveReason = "Resolve the pending approval before archiving.";
  } else {
    canArchive = true;
  }
  if (canArchive && busy) {
    canArchive = false;
    archiveReason = busyReason;
  }

  let unarchiveReason: string | null = null;
  let canUnarchive = false;
  if (!archived) {
    unarchiveReason = "The task is not archived.";
  } else if (task.conditions.some(condition => UNARCHIVE_BLOCKING_CONDITIONS.has(condition))) {
    unarchiveReason =
      "The worktree/branch preflight failed; inspect the anomaly in the task terminal before unarchiving.";
  } else {
    canUnarchive = true;
  }
  if (canUnarchive && busy) {
    canUnarchive = false;
    unarchiveReason = busyReason;
  }

  let mergeReason: string | null = null;
  let canMerge = false;
  if (archived) mergeReason = "Archived tasks are read-only.";
  else if (readiness.ready) canMerge = true;
  else mergeReason = MERGE_BLOCKER_COPY[readiness.reason].explanation;
  if (canMerge && busy) {
    canMerge = false;
    mergeReason = busyReason;
  }

  let terminalReason: string | null = null;
  let canTerminal = false;
  if (archived) terminalReason = "Archived tasks are read-only.";
  else canTerminal = true;
  if (canTerminal && busy) {
    canTerminal = false;
    terminalReason = busyReason;
  }

  const scoped = scopeSnapshotToTask(snapshot, task.record.taskId);
  let currentRun: HeaderRunView | null = null;
  if (scoped?.currentRun != null) {
    currentRun = {
      runId: scoped.currentRun.runId,
      phase: scoped.currentRun.phase,
      active: isActiveRunPhase(scoped.currentRun.phase),
    };
  } else if (task.counts.activeRunId !== null) {
    currentRun = { runId: task.counts.activeRunId, phase: "active", active: true };
  }

  const badge = deriveTaskBadge(task, snapshot);
  return {
    taskId: task.record.taskId,
    title: task.record.title,
    displayTitle: sanitizeTaskTitle(task.record.title, 120),
    state: task.record.state,
    badge: badge.badge,
    badgeLabel: badge.label,
    badgeTone: badge.tone,
    branchName: task.record.branchName,
    baseCommit: task.record.baseCommit,
    worktreePath: task.record.worktreePath,
    worktreePathCopyable: task.record.worktreePath.length > 0,
    currentRun,
    conditions: [...task.conditions],
    anomalies: buildTaskAnomalies(task),
    unavailable,
    archivedReadOnly: archived,
    actions: {
      pause: action(canPause, pauseReason),
      resume: action(canResume, resumeReason),
      archive: action(canArchive, archiveReason),
      unarchive: action(canUnarchive, unarchiveReason),
      merge: action(canMerge, mergeReason),
      openTerminal: action(canTerminal, terminalReason),
      copyPath: action(task.record.worktreePath.length > 0, "The task has no recorded worktree path."),
    },
    mergeReadiness: readiness,
  };
}

export interface TaskSidebarItemView {
  taskId: string;
  title: string;
  displayTitle: string;
  state: "active" | "archived";
  badge: TaskBadge;
  badgeLabel: string;
  badgeTone: TaskBadgeTone;
  branchName: string;
  lastActiveAt: string;
  lastActivityLabel: string;
  unread: boolean;
  running: boolean;
  backgroundRunning: boolean;
  isSelected: boolean;
  readOnly: boolean;
  unavailable: boolean;
  archived: boolean;
  conditions: TaskCondition[];
}

export interface TaskSidebarView {
  active: TaskSidebarItemView[];
  archived: TaskSidebarItemView[];
  archivedExpanded: boolean;
  archivedCount: number;
  counters: TaskCounterView;
  selectedTaskId: string | null;
  emptyActive: boolean;
  emptyAll: boolean;
}

export function formatActivityTimestamp(timestamp: string): string {
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) return timestamp;
  const iso = parsed.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export interface BuildSidebarInput {
  tasks: readonly TaskSummaryView[];
  selectedTaskId: string | null;
  snapshots?: TaskSnapshotLookup;
  archivedExpanded?: boolean;
  limits?: TaskLimits | null;
}

export function buildSidebarView(input: BuildSidebarInput): TaskSidebarView {
  const toItem = (task: TaskSummaryView): TaskSidebarItemView => {
    const snapshot = input.snapshots?.(task.record.taskId);
    const badge = deriveTaskBadge(task, snapshot);
    const isSelected = task.record.taskId === input.selectedTaskId;
    const running = badge.badge === "running";
    const archived = task.record.state === "archived";
    return {
      taskId: task.record.taskId,
      title: task.record.title,
      displayTitle: sanitizeTaskTitle(task.record.title, 120),
      state: task.record.state,
      badge: badge.badge,
      badgeLabel: badge.label,
      badgeTone: badge.tone,
      branchName: task.record.branchName,
      lastActiveAt: task.record.lastActiveAt,
      lastActivityLabel: formatActivityTimestamp(task.record.lastActiveAt),
      unread: unreadDotVisible(task),
      running,
      backgroundRunning: running && !isSelected,
      isSelected,
      readOnly: archived,
      unavailable: isTaskUnavailable(task),
      archived,
      conditions: [...task.conditions],
    };
  };
  const active = input.tasks
    .filter(task => task.record.state === "active")
    .sort(
      (left, right) =>
        right.record.lastActiveAt.localeCompare(left.record.lastActiveAt) ||
        left.record.taskId.localeCompare(right.record.taskId),
    )
    .map(toItem);
  const archived = input.tasks
    .filter(task => task.record.state === "archived")
    .sort(
      (left, right) =>
        (right.record.archivedAt ?? "").localeCompare(left.record.archivedAt ?? "") ||
        right.record.lastActiveAt.localeCompare(left.record.lastActiveAt) ||
        left.record.taskId.localeCompare(right.record.taskId),
    )
    .map(toItem);
  return {
    active,
    archived,
    archivedExpanded: input.archivedExpanded === true,
    archivedCount: archived.length,
    counters: buildTaskCounters(input.tasks, input.limits),
    selectedTaskId: input.selectedTaskId,
    emptyActive: active.length === 0,
    emptyAll: active.length === 0 && archived.length === 0,
  };
}

export interface TaskDetailView {
  task: TaskSummaryView;
  header: TaskHeaderView;
  merge: MergePanelView;
  mergeConfirmDialog: MergeConfirmDialogView | null;
  mergeOutcome: MergeOutcomeView | null;
  bound: TaskBoundView;
  startGate: StartRunGate;
  snapshot: TaskSnapshot | null;
  snapshotMismatch: boolean;
  approvals: ApprovalCardView[];
  commandApprovals: CommandApprovalCardView[];
  commandTranscripts: CommandTranscriptView[];
  unresolved: UnresolvedCardView[];
  events: EventEnvelope[];
  anomalyPanel: AnomalyPanelView;
  archivedReadOnly: boolean;
  actionError: string | null;
}

export interface TaskConsoleView {
  project: ProjectRecord | null;
  sidebar: TaskSidebarView;
  selected: TaskDetailView | null;
  bound: TaskBoundView;
  connection: MultiTaskShellState["connection"] | null;
  backend: MultiTaskShellState["backend"] | null;
  /** True when the selected id is absent from the task list (stale selection). */
  selectionMissing: boolean;
  error: string | null;
}

export interface BuildTaskConsoleOptions {
  snapshots?: TaskSnapshotLookup;
  archivedExpanded?: boolean;
  limits?: TaskLimits | null;
  windowFocused?: boolean;
  pauseSupported?: boolean;
  busy?: boolean;
  selectedActionError?: string | null;
  error?: string | null;
  mergeFlow?: MergeFlowState;
  /** 2.1.0 trusted command proposal/output state lookup from the controller. */
  commands?: CommandConsoleLookup | null;
  /** Runtime platform for the fixed-shell display label. */
  platform?: string | null;
}

export function buildTaskConsoleView(
  state: MultiTaskShellState | null,
  options: BuildTaskConsoleOptions = {},
): TaskConsoleView {
  const limits = options.limits ?? state?.limits ?? null;
  const bound = buildTaskBoundView(state?.tasks ?? [], limits, options.snapshots);
  if (state === null) {
    return {
      project: null,
      sidebar: buildSidebarView({
        tasks: [],
        selectedTaskId: null,
        snapshots: options.snapshots,
        archivedExpanded: options.archivedExpanded,
        limits,
      }),
      selected: null,
      bound,
      connection: null,
      backend: null,
      selectionMissing: false,
      error: options.error ?? null,
    };
  }
  const sidebar = buildSidebarView({
    tasks: state.tasks,
    selectedTaskId: state.selectedTaskId,
    snapshots: options.snapshots,
    archivedExpanded: options.archivedExpanded,
    limits,
  });
  const selectedTask =
    state.selectedTaskId === null
      ? null
      : state.tasks.find(task => task.record.taskId === state.selectedTaskId) ?? null;
  const selectionMissing = state.selectedTaskId !== null && selectedTask === null;
  const selected =
    selectedTask === null
      ? null
      : buildTaskDetailView(selectedTask, state, options, limits, bound);
  return {
    project: state.project,
    sidebar,
    selected,
    bound,
    connection: state.connection,
    backend: state.backend,
    selectionMissing,
    error: options.error ?? null,
  };
}

function buildTaskDetailView(
  task: TaskSummaryView,
  state: MultiTaskShellState,
  options: BuildTaskConsoleOptions,
  limits: TaskLimits | null,
  bound: TaskBoundView,
): TaskDetailView {
  const taskId = task.record.taskId;
  const snapshot = options.snapshots?.(taskId) ?? state.selectedSnapshot ?? null;
  const scoped = scopeSnapshotToTask(snapshot, taskId);
  const header = buildTaskHeaderView({
    task,
    snapshot: scoped,
    projectBaseBranch: state.project?.baseBranch ?? null,
    pauseSupported: options.pauseSupported,
    busy: options.busy,
  });
  const merge = buildMergePanelView(task, state.project?.baseBranch ?? null);
  const mergeConfirmDialog = buildMergeConfirmDialogView(task, options.mergeFlow);
  const mergeOutcome =
    options.mergeFlow !== undefined &&
    options.mergeFlow.kind === "result" &&
    options.mergeFlow.outcome.taskId === taskId
      ? buildMergeOutcomeView(options.mergeFlow.outcome)
      : null;
  const startGate = checkStartRunAllowed({
    task,
    tasks: state.tasks,
    limits,
    snapshot: scoped,
  });
  const platform =
    options.platform ??
    state.connection.platform ??
    task.runtime.connection.platform ??
    null;
  const allApprovals = buildApprovalCards(task, scoped, options.busy === true);
  return {
    task,
    header,
    merge,
    mergeConfirmDialog,
    mergeOutcome,
    bound,
    startGate,
    snapshot: scoped,
    snapshotMismatch: isForeignSnapshot(snapshot, taskId),
    approvals: allApprovals.filter(card => card.toolName !== "command"),
    commandApprovals: buildCommandApprovalCards(task, scoped, {
      commands: options.commands,
      platform,
      busy: options.busy === true,
    }),
    commandTranscripts: buildCommandTranscriptViews({
      taskId,
      tools: scoped?.tools ?? {},
      lookup: options.commands ?? null,
      platform,
      taskBlocked: (scoped?.unresolvedOutcomes.length ?? 0) > 0,
    }),
    unresolved: buildUnresolvedCards(task, scoped, options.busy === true),
    events: taskScopedEvents(scoped, taskId),
    anomalyPanel: buildAnomalyPanelView(task),
    archivedReadOnly: task.record.state === "archived",
    actionError: options.selectedActionError ?? null,
  };
}
