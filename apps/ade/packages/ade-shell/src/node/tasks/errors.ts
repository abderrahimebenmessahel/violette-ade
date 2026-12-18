/**
 * Typed host-local errors for task orchestration.
 *
 * These codes are internal to the shell/Automation API 1.1. They never cross
 * the frozen runtime RPC wire; runtime command failures keep their existing
 * NovaError catalog in `CommandOutcome`.
 */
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
  | "INVALID_PARAMS"
  | "INTERNAL_ERROR";

export class TaskHostError extends Error {
  readonly code: TaskHostErrorCode;
  readonly retryable: boolean;

  constructor(code: TaskHostErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "TaskHostError";
    this.code = code;
    this.retryable = retryable;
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

export function describeHostError(error: unknown): string {
  if (isTaskHostError(error)) return `${error.code}: ${error.message}`;
  if (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string") {
    const candidate = error as { code: string; message?: unknown };
    return `${candidate.code}: ${typeof candidate.message === "string" ? candidate.message : ""}`.trim();
  }
  return error instanceof Error ? error.message : String(error);
}
