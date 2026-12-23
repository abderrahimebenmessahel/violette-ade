/**
 * Typed host-local errors for task orchestration.
 *
 * These codes are internal to the shell/Automation API 1.1. They never cross
 * the frozen runtime RPC wire; runtime command failures keep their existing
 * VioletteError catalog in `CommandOutcome`.
 */
import type { TaskErrorSummary } from "./types";

export type TaskHostErrorCode =
  | "TASK_NOT_FOUND"
  | "TASK_ARCHIVED"
  | "TASK_NOT_LIVE"
  | "TASK_CONCURRENCY_LIMIT"
  | "TASK_LIMIT_REACHED"
  | "TASK_STATE_CONFLICT"
  | "TASK_WORKTREE_INVALID"
  | "TASK_UNRESOLVED_OUTCOMES"
  | "TASK_MERGE_MANUAL_REQUIRED"
  | "TASK_CANON_LOCKED"
  | "TASK_STARTUP_FAILED"
  | "INVALID_PARAMS"
  | "INTERNAL_ERROR";

export interface TaskHostErrorCause {
  /** Sanitized sidecar/runtime cause code (for example `CANON_LOCKED`). */
  code: string;
  /** Sanitized single-line diagnostic message. */
  message: string;
}

export class TaskHostError extends Error {
  readonly code: TaskHostErrorCode;
  readonly retryable: boolean;
  /** Sanitized cause code for mapped startup failures; null otherwise. */
  readonly causeCode: string | null;
  /** Sanitized cause for mapped startup failures; null otherwise. */
  readonly cause: TaskHostErrorCause | null;

  constructor(
    code: TaskHostErrorCode,
    message: string,
    retryable = false,
    cause: TaskHostErrorCause | null = null,
  ) {
    super(message);
    this.name = "TaskHostError";
    this.code = code;
    this.retryable = retryable;
    this.causeCode = cause === null ? null : cause.code;
    this.cause = cause === null ? null : { code: cause.code, message: cause.message };
  }
}

export function isTaskHostError(value: unknown): value is TaskHostError {
  return (
    value instanceof TaskHostError ||
    (typeof value === "object" &&
      value !== null &&
      typeof (value as { code?: unknown }).code === "string" &&
      typeof (value as { message?: unknown }).message === "string" &&
      (value as { name?: unknown }).name === "TaskHostError")
  );
}

export class TaskStoreCorruptionError extends Error {
  readonly filePath: string;
  readonly corruptPath: string | null;

  constructor(filePath: string, message: string, corruptPath: string | null = null) {
    super(message);
    this.name = "TaskStoreCorruptionError";
    this.filePath = filePath;
    this.corruptPath = corruptPath;
  }
}

export class GitCommandError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(args: readonly string[], exitCode: number | null, stderr: string, message?: string) {
    super(message ?? `git ${args[0] ?? ""} failed (${exitCode ?? "no exit"}): ${stderr.slice(0, 500)}`);
    this.name = "GitCommandError";
    this.args = [...args];
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const DEFAULT_ERROR_MESSAGE_LIMIT = 512;

/**
 * Validate and normalize a sanitized diagnostic/task error code. Returns null
 * for anything that is not a bounded uppercase code token.
 */
export function sanitizeErrorCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!ERROR_CODE_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/**
 * Sanitize a diagnostic/error message for host-local surfaces:
 * strip ANSI/control characters, collapse whitespace, redact common secret
 * shapes and bound the length. The sidecar already writes only a typed code
 * and message, but host surfaces never trust raw stderr blindly.
 */
export function sanitizeErrorMessage(
  value: unknown,
  maxLength: number = DEFAULT_ERROR_MESSAGE_LIMIT,
): string {
  const raw =
    typeof value === "string"
      ? value
      : value === null || value === undefined
        ? ""
        : String(value);
  let text = raw
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  text = text
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, "//[redacted]@")
    .replace(/\b(?:sk|pk|ghp|gho|ghs|github_pat)_?[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]")
    .trim();
  if (text.length > maxLength) {
    text = `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
  }
  return text.length > 0 ? text : "startup failed";
}

/** Extract the raw error code from a TaskHostError/VioletteError/shaped error. */
export function taskErrorCodeOf(error: unknown): string | null {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  if (error instanceof Error) {
    const match = /^([A-Z][A-Z0-9_]+):/.exec(error.message);
    if (match !== null) return match[1] ?? null;
  }
  return null;
}

/** Raw human-readable message without the synthetic `CODE:` prefix. */
export function taskErrorMessageOf(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Normalize any thrown error to a sanitized structured host error summary. */
export function taskErrorSummaryFromUnknown(
  error: unknown,
  fallbackCode = "INTERNAL_ERROR",
): TaskErrorSummary {
  const code = sanitizeErrorCode(taskErrorCodeOf(error)) ?? fallbackCode;
  return { code, message: sanitizeErrorMessage(taskErrorMessageOf(error)) };
}

/**
 * Map a typed sidecar startup diagnostic to a task-level typed error.
 *
 * CANON_LOCKED has a dedicated host-local code (TASK_CANON_LOCKED); every
 * other typed startup refusal maps to TASK_STARTUP_FAILED. In both cases the
 * sanitized cause carries the original code and message. None of these codes
 * are runtime wire codes.
 */
export function taskHostErrorFromStartupFailure(
  diagnostic: { code: string; message: string; retryable?: boolean },
): TaskHostError {
  const code = sanitizeErrorCode(diagnostic.code) ?? "INTERNAL_ERROR";
  const message = sanitizeErrorMessage(diagnostic.message);
  const taskCode: TaskHostErrorCode =
    code === "CANON_LOCKED" ? "TASK_CANON_LOCKED" : "TASK_STARTUP_FAILED";
  return new TaskHostError(
    taskCode,
    `${code}: ${message}`,
    diagnostic.retryable === true,
    { code, message },
  );
}

const STARTUP_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "CANON_LOCKED",
  "CANON_INTEGRITY",
  "CANON_REPAIR_REFUSED",
  "CANON_TRUNCATED_TAIL",
  "CANON_MALFORMED_ROW",
  "CANON_HASH_MISMATCH",
  "CANON_ROW_INDEX_GAP",
  "PROVIDER_CONFIG_REQUIRED",
  "SCHEMA_VERSION_UNSUPPORTED",
  "ENVELOPE_INVALID",
  "EVENT_TOO_LARGE",
  "INVALID_PARAMS",
  "PARSE_ERROR",
]);

/**
 * Extract a sanitized typed startup failure from an error thrown by a runtime
 * host. Returns null for generic/non-typed failures (for example a plain
 * `INTERNAL_ERROR: sidecar process exited` without a typed diagnostic).
 */
export function startupFailureFromError(error: unknown): TaskErrorSummary | null {
  if (isTaskHostError(error)) {
    if (error.cause !== null) {
      const code = sanitizeErrorCode(error.cause.code) ?? "INTERNAL_ERROR";
      return { code, message: sanitizeErrorMessage(error.cause.message) };
    }
    if (error.code === "TASK_CANON_LOCKED") {
      const stripped = error.message
        .replace(/^TASK_CANON_LOCKED:\s*/, "")
        .replace(/^CANON_LOCKED:\s*/, "");
      return { code: "CANON_LOCKED", message: sanitizeErrorMessage(stripped) };
    }
    if (error.code === "TASK_STARTUP_FAILED") {
      const code = sanitizeErrorCode(taskErrorCodeOf(error));
      return {
        code: code ?? "INTERNAL_ERROR",
        message: sanitizeErrorMessage(taskErrorMessageOf(error)),
      };
    }
    return null;
  }
  if (typeof error === "object" && error !== null) {
    const code = sanitizeErrorCode((error as { code?: unknown }).code);
    if (code !== null && STARTUP_REFUSAL_CODES.has(code)) {
      return { code, message: sanitizeErrorMessage(taskErrorMessageOf(error)) };
    }
  }
  return null;
}

export function formatTaskErrorSummary(error: TaskErrorSummary | null): string | null {
  if (error === null) return null;
  return `${error.code}: ${error.message}`;
}

/** Parse a legacy journal `lastError` string into the structured summary. */
export function taskErrorSummaryFromLegacyString(value: string): TaskErrorSummary {
  const match = /^([A-Z][A-Z0-9_]{0,63}):\s*(.*)$/.exec(value.trim());
  if (match !== null && typeof match[1] === "string") {
    return {
      code: match[1],
      message: sanitizeErrorMessage(match[2] ?? value),
    };
  }
  return { code: "INTERNAL_ERROR", message: sanitizeErrorMessage(value) };
}

export function describeHostError(error: unknown): string {
  if (isTaskHostError(error)) return `${error.code}: ${error.message}`;
  if (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string") {
    const candidate = error as { code: string; message?: unknown };
    return `${candidate.code}: ${typeof candidate.message === "string" ? candidate.message : ""}`.trim();
  }
  return error instanceof Error ? error.message : String(error);
}
