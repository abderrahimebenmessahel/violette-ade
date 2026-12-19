/**
 * Pure lifecycle projections and slot transition guards.
 *
 * Persisted task state is only `active | archived`; the 8-value lifecycle
 * state used by UI/automation is derived from the runtime slot, run state,
 * pending approvals, unresolved outcomes and worktree health.
 */
import { TaskHostError } from "./errors";
import type {
  RuntimeSlotState,
  TaskCondition,
  TaskCounts,
  TaskLifecycleState,
  TaskRecord,
} from "./types";

export interface LifecycleInput {
  record: TaskRecord;
  slot: RuntimeSlotState;
  conditions: readonly TaskCondition[];
  counts: TaskCounts;
  /** Current run phase from the live/retained snapshot, if any. */
  runPhase: "running" | "blocked" | "cancelling" | "completed" | "cancelled" | "failed" | null;
}

const UNAVAILABLE_CONDITIONS: ReadonlySet<TaskCondition> = new Set([
  "worktree_missing",
  "worktree_moved",
  "branch_missing",
  "branch_mismatch",
  "storage_invalid",
  "canon_locked",
  "runtime_failed",
]);

export function isUnavailableCondition(condition: TaskCondition): boolean {
  return UNAVAILABLE_CONDITIONS.has(condition);
}

export function computeLifecycleState(input: LifecycleInput): TaskLifecycleState {
  if (input.record.state === "archived") return "archived";
  if (input.slot === "failed" || input.conditions.some(isUnavailableCondition)) {
    return "unavailable";
  }
  if (input.counts.pendingApprovalCount > 0) return "awaiting_approval";
  if (input.runPhase === "running" || input.runPhase === "cancelling") return "running";
  if (input.runPhase === "blocked" || input.counts.unresolvedOutcomeCount > 0) return "blocked";
  if (input.slot === "starting") return "starting";
  if (input.slot === "live") return "idle";
  // Active but cold, before first activation or after LRU eviction/restart.
  return "paused";
}

/** Runtime slot transition matrix. Invalid transitions fail closed. */
const SLOT_TRANSITIONS: Readonly<Record<RuntimeSlotState, readonly RuntimeSlotState[]>> = {
  cold: ["starting", "failed"],
  starting: ["live", "failed", "cold"],
  live: ["stopping", "starting", "failed"],
  stopping: ["cold", "failed"],
  failed: ["starting", "cold"],
};

export function assertSlotTransition(from: RuntimeSlotState, to: RuntimeSlotState): void {
  if (from === to) return;
  if (!SLOT_TRANSITIONS[from].includes(to)) {
    throw new TaskHostError(
      "TASK_STATE_CONFLICT",
      `invalid runtime slot transition ${from} -> ${to}`,
    );
  }
}

/** Persisted state transition: only active <-> archived are legal. */
export function assertRecordTransition(
  record: TaskRecord,
  nextState: TaskRecord["state"],
): void {
  if (record.state === nextState) {
    throw new TaskHostError(
      "TASK_STATE_CONFLICT",
      nextState === "archived" ? "task is already archived" : "task is already active",
    );
  }
  if (record.state === "active" && nextState === "archived" && record.archivedAt !== null) {
    throw new TaskHostError("TASK_STATE_CONFLICT", "active task has archivedAt set");
  }
  if (record.state === "archived" && nextState === "active" && record.archivedAt === null) {
    throw new TaskHostError("TASK_STATE_CONFLICT", "archived task has no archivedAt");
  }
}

export function lifecycleEffectiveConditions(
  base: readonly TaskCondition[],
  extra: { activeRun: boolean; unresolved: boolean; canonLocked: boolean; runtimeFailed: boolean },
): TaskCondition[] {
  const conditions = new Set<TaskCondition>(base);
  if (extra.activeRun) conditions.add("active_run");
  if (extra.unresolved) conditions.add("unresolved_outcomes");
  if (extra.canonLocked) conditions.add("canon_locked");
  if (extra.runtimeFailed) conditions.add("runtime_failed");
  return [...conditions];
}
