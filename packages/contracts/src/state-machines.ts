import type { CommandType } from "./commands.ts";
import type { VioletteError, VioletteErrorCode } from "./errors.ts";
import { isMutatingTool, type ToolName } from "./tool-types.ts";

/**
 * Explicit run lifecycle. Run state is keyed by `runId`; `idle` is the
 * task-level state before any run exists. A terminal run record is immutable
 * and a later run starts with a new `runId` (RUN-3a).
 *
 *   idle ──run.started──▶ running ──run.completed──▶ completed
 *                          │  ▲
 *             run.blocked  │  │ run.unblocked
 *                          ▼  │
 *                        blocked
 *   running/blocked ──run.cancel_requested──▶ cancelling ──run.cancelled──▶ cancelled
 *   running/blocked ──run.failed──▶ failed
 */
export type RunState =
  | "idle"
  | "running"
  | "blocked"
  | "cancelling"
  | "cancelled"
  | "completed"
  | "failed";

export type RunEventType =
  | "run.started"
  | "run.blocked"
  | "run.unblocked"
  | "run.cancel_requested"
  | "run.cancelled"
  | "run.completed"
  | "run.failed";

export type ToolState =
  | "proposed"
  | "awaiting_approval"
  | "approved"
  | "executing"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "denied"
  | "aborted"
  | "outcome_unknown"
  | "reconciled_applied"
  | "reconciled_not_applied";

export type ToolEventType =
  | "tool.approval_requested"
  | "tool.approved"
  | "tool.denied"
  | "tool.cancelled"
  | "tool.aborted"
  | "tool.started"
  | "tool.finished"
  | "tool.failed"
  | "tool.outcome_unknown"
  | "tool.reconciled";

export interface TransitionOk<TState extends string> {
  ok: true;
  next: TState;
}

export interface TransitionRejected {
  ok: false;
  code: VioletteErrorCode;
  message: string;
}

export type TransitionResult<TState extends string> = TransitionOk<TState> | TransitionRejected;

const TERMINAL_RUN_STATES: ReadonlySet<RunState> = new Set([
  "cancelled",
  "completed",
  "failed",
]);

const TERMINAL_TOOL_STATES: ReadonlySet<ToolState> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "denied",
  "aborted",
  "reconciled_applied",
  "reconciled_not_applied",
]);

export function isTerminalRunState(state: RunState): boolean {
  return TERMINAL_RUN_STATES.has(state);
}

export function isTerminalToolState(state: ToolState): boolean {
  return TERMINAL_TOOL_STATES.has(state);
}

/**
 * Tool states that count as "outstanding": exactly one may exist per run
 * (F10/§5). A tool in `outcome_unknown` is parked pending reconciliation and
 * does not block an independent read.
 */
export function isOutstandingToolState(state: ToolState): boolean {
  return state === "awaiting_approval" || state === "approved" || state === "executing";
}

const RUN_TRANSITIONS: Readonly<Record<RunState, Partial<Record<RunEventType, RunState>>>> = {
  idle: {
    "run.started": "running",
  },
  running: {
    "run.blocked": "blocked",
    "run.cancel_requested": "cancelling",
    "run.cancelled": "cancelled",
    "run.completed": "completed",
    "run.failed": "failed",
  },
  blocked: {
    "run.unblocked": "running",
    "run.cancel_requested": "cancelling",
    "run.failed": "failed",
  },
  cancelling: {
    "run.cancelled": "cancelled",
    "run.failed": "failed",
  },
  cancelled: {},
  completed: {},
  failed: {},
};

export function applyRunEvent(state: RunState, event: RunEventType): TransitionResult<RunState> {
  if (state === "blocked" && event === "run.completed") {
    return {
      ok: false,
      code: "RUN_HAS_UNRESOLVED_OUTCOMES",
      message: "a blocked run cannot complete until unresolved side effects are reconciled",
    };
  }
  if (isTerminalRunState(state)) {
    return {
      ok: false,
      code: "RUN_TERMINAL",
      message: `run is already ${state}`,
    };
  }
  const next = RUN_TRANSITIONS[state][event];
  if (next === undefined) {
    return {
      ok: false,
      code: "ILLEGAL_TRANSITION",
      message: `${event} is not legal from run state ${state}`,
    };
  }
  return { ok: true, next };
}

const TOOL_TRANSITIONS: Readonly<Record<ToolState, Partial<Record<ToolEventType, ToolState>>>> = {
  proposed: {
    "tool.approval_requested": "awaiting_approval",
    // `read` is approved by policy under mutations_only (TOOL-9).
    "tool.approved": "approved",
    "tool.denied": "denied",
    "tool.cancelled": "cancelled",
  },
  awaiting_approval: {
    "tool.approved": "approved",
    "tool.denied": "denied",
    "tool.cancelled": "cancelled",
  },
  approved: {
    "tool.started": "executing",
    "tool.cancelled": "cancelled",
    "tool.aborted": "aborted",
    // A preflight rejection (stale base, path escape) happens before any
    // side effect. It is a failed execution attempt, not an unknown outcome.
    "tool.failed": "failed",
  },
  executing: {
    "tool.finished": "succeeded",
    "tool.failed": "failed",
    // A read that crashed mid-execution is aborted, not left unknown (REC-1).
    "tool.aborted": "aborted",
    "tool.outcome_unknown": "outcome_unknown",
  },
  outcome_unknown: {
    "tool.reconciled": "reconciled_applied",
  },
  succeeded: {},
  failed: {},
  cancelled: {},
  denied: {},
  aborted: {},
  reconciled_applied: {},
  reconciled_not_applied: {},
};

export function applyToolEvent(
  state: ToolState,
  event: ToolEventType,
  detail?: { reconciliationResolution?: "applied" | "not_applied" },
): TransitionResult<ToolState> {
  if (isTerminalToolState(state)) {
    return {
      ok: false,
      code: "ILLEGAL_TRANSITION",
      message: `tool is already ${state}`,
    };
  }
  if (event === "tool.reconciled" && state === "outcome_unknown") {
    const resolution = detail?.reconciliationResolution;
    if (resolution === "applied") return { ok: true, next: "reconciled_applied" };
    if (resolution === "not_applied") return { ok: true, next: "reconciled_not_applied" };
    return {
      ok: false,
      code: "INVALID_PARAMS",
      message: "tool.reconciled requires an explicit resolution",
    };
  }
  const next = TOOL_TRANSITIONS[state][event];
  if (next === undefined) {
    return {
      ok: false,
      code: "ILLEGAL_TRANSITION",
      message: `${event} is not legal from tool state ${state}`,
    };
  }
  return { ok: true, next };
}

export interface CommandAdmission {
  commandType: CommandType;
  runState: RunState;
  unresolvedOutcomes: number;
  /** Present for propose/decide/execute. */
  toolName?: ToolName | undefined;
}

export type AdmissionResult = { ok: true } | { ok: false; error: VioletteError };

function reject(code: VioletteErrorCode, message: string): AdmissionResult {
  return { ok: false, error: { code, message, retryable: false } };
}

/**
 * Admission policy applied before a command handler runs. It is intentionally
 * stricter than the handlers themselves: a blocked run must not accrue new
 * side effects, even if an individual handler would reject them later.
 */
export function admitCommand(input: CommandAdmission): AdmissionResult {
  const { commandType, runState } = input;

  // REC-14, erratum 2.0.1. Reconciliation is a task-scoped safety operation,
  // not a reopening of the run. It stays available while the task has
  // unresolved outcomes, including when the owning run is terminal and no
  // later run is active. It never mutates a file and appends no run
  // transition, so it is admitted before the run-state gates below. When the
  // task has no unresolved outcome the handler rejects the command; admission
  // does not invent work.
  if (commandType === "command.tool.reconcile" && input.unresolvedOutcomes > 0) {
    return { ok: true };
  }

  if (runState === "idle") {
    return commandType === "command.task.start"
      ? { ok: true }
      : reject("RUN_NOT_FOUND", "no active run; start a task first");
  }

  // Cancellation is idempotent and always admissible while a run exists.
  if (commandType === "command.run.cancel") {
    if (runState === "cancelled" || runState === "completed" || runState === "failed") {
      return reject("RUN_TERMINAL", `run is already ${runState}`);
    }
    return { ok: true };
  }

  if (isTerminalRunState(runState)) {
    return reject("RUN_TERMINAL", `run is ${runState}`);
  }

  if (runState === "cancelling") {
    return reject("ILLEGAL_TRANSITION", "run is cancelling; new commands are not admitted");
  }

  if (commandType === "command.task.start") {
    return reject("RUN_ALREADY_ACTIVE", "a run is already active for this task");
  }

  const sideEffecting =
    input.toolName !== undefined && isMutatingTool(input.toolName)
      ? true
      : commandType === "command.tool.execute" && input.toolName === undefined;

  if (runState === "blocked" && sideEffecting) {
    return reject(
      "RUN_BLOCKED",
      "run is blocked by an unresolved side effect; only read-only work and reconciliation are admitted",
    );
  }

  if (input.unresolvedOutcomes > 0 && sideEffecting) {
    return reject(
      "RUN_BLOCKED",
      "unresolved side-effect outcomes forbid further mutating work until reconciled",
    );
  }

  return { ok: true };
}
