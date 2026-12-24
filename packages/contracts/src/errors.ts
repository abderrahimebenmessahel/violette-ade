import type { JsonObject } from "./canonical-json.ts";

/**
 * Stable error codes. Implementations MUST NOT invent ad-hoc codes on the
 * wire; additive codes require a MINOR contract bump.
 *
 * Contract v2 rule (F12): a code listed here either has a producer in the
 * reference implementation or is documented in CONTRACTS.md as a port-level
 * obligation. Codes that named unimplemented behaviour in v1
 * (`APPROVAL_EXPIRED`, `APPROVAL_CONSUMED`, `EVENT_TRUNCATED`,
 * `COMMAND_CONFLICT`, `NOT_IMPLEMENTED`) were removed rather than left dead.
 */
export type VioletteErrorCode =
  | "SCHEMA_VERSION_UNSUPPORTED"
  | "ENVELOPE_INVALID"
  | "EVENT_TOO_LARGE"
  | "ILLEGAL_TRANSITION"
  | "RUN_ALREADY_ACTIVE"
  | "RUN_NOT_FOUND"
  | "RUN_TERMINAL"
  | "RUN_BLOCKED"
  | "RUN_HAS_UNRESOLVED_OUTCOMES"
  | "TOOL_NOT_ALLOWED"
  | "TOOL_NOT_FOUND"
  | "TOOL_NOT_APPROVED"
  | "TOOL_ALREADY_FINISHED"
  | "APPROVAL_MISMATCH"
  | "TOOL_IN_PROGRESS"
  | "TOOL_OUTCOME_UNKNOWN"
  | "TURN_IN_PROGRESS"
  | "STALE_BASE"
  | "PATH_ESCAPE"
  | "PATH_CHANGED"
  | "PATH_HARD_LINK"
  | "TARGET_NOT_FILE"
  | "POST_HASH_MISMATCH"
  | "PROPOSAL_NOT_FOUND"
  | "PROPOSAL_HASH_MISMATCH"
  | "COMMAND_IN_PROGRESS"
  | "COMMAND_OUTCOME_UNKNOWN"
  | "EVENT_GAP"
  | "BACKPRESSURE"
  | "CANON_LOCKED"
  | "CANON_INTEGRITY"
  | "CANON_TRUNCATED_TAIL"
  | "CANON_MALFORMED_ROW"
  | "CANON_HASH_MISMATCH"
  | "CANON_ROW_INDEX_GAP"
  | "CANON_REPAIR_REFUSED"
  | "COMPILE_BUDGET_EXCEEDED"
  | "COMPILE_UNVERIFIED_CANON"
  | "COMPILE_UNRESOLVED_MISSING"
  | "COMPILE_UNRESOLVED_INVALID"
  | "COMPILE_INVALID_REQUEST"
  | "PROVIDER_CONFIG_REQUIRED"
  | "PROVIDER_OUTPUT_TOO_LARGE"
  | "PROVIDER_ABORTED"
  | "PROVIDER_FAILED"
  | "FRAME_TOO_LARGE"
  | "PARSE_ERROR"
  | "INVALID_PARAMS"
  | "METHOD_NOT_FOUND"
  | "INTERNAL_ERROR"
  | "COMMAND_TIMEOUT"
  | "COMMAND_CANCELLED"
  | "COMMAND_SPAWN_FAILED";

/**
 * Structured error carried in events, tool results, and JSON-RPC responses.
 *
 * `retryable` has a narrow meaning: `true` means the SAME commandId may be
 * retried because the operation is idempotent and no side effect occurred.
 * It never authorizes retrying a side effect under a new commandId.
 */
export interface VioletteError {
  code: VioletteErrorCode;
  message: string;
  retryable: boolean;
  details?: JsonObject;
}

export function violetteError(
  code: VioletteErrorCode,
  message: string,
  options: { retryable?: boolean; details?: JsonObject } = {},
): VioletteError {
  const error: VioletteError = {
    code,
    message,
    retryable: options.retryable ?? false,
  };
  if (options.details !== undefined) error.details = options.details;
  return error;
}

export function isVioletteError(value: unknown): value is VioletteError {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<VioletteError>;
  return (
    typeof candidate.code === "string" &&
    typeof candidate.message === "string" &&
    typeof candidate.retryable === "boolean"
  );
}

/**
 * Errors that are safe to retry with the same commandId even though they
 * occur on a mutating command: the handler rejected before any durable side
 * effect or the command was not admitted at all.
 */
export const IDEMPOTENT_RETRY_CODES: ReadonlySet<VioletteErrorCode> = new Set([
  "SCHEMA_VERSION_UNSUPPORTED",
  "ENVELOPE_INVALID",
  "EVENT_TOO_LARGE",
  "INVALID_PARAMS",
  "RUN_NOT_FOUND",
  "TOOL_NOT_FOUND",
  "PROPOSAL_NOT_FOUND",
  "PROPOSAL_HASH_MISMATCH",
  "PROVIDER_CONFIG_REQUIRED",
]);
