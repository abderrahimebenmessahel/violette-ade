import {
  isVioletteError,
  violetteError,
  type JsonObject,
  type VioletteError,
  type VioletteErrorCode,
} from "@violette/contracts";

/**
 * Where a protocol rejection happened relative to the durable `tool.started`
 * record and the atomic rename.
 *
 * - `preflight`: before the pre-image/start records. No side effect is possible.
 * - `pre_start`: after `tool.started`, before the rename. The original file is
 *   unchanged and no external side effect exists.
 * - `post_start`: after the rename. A side effect is possible and the outcome
 *   must be reconciled from evidence, never retried blindly.
 */
export type FailureStage = "preflight" | "pre_start" | "post_start";

/**
 * A contract-typed execution failure.
 *
 * `stage` and `sideEffectPossible` are protocol facts, not guesses: they decide
 * whether the runtime records `tool.failed` or `tool.outcome_unknown`.
 */
export class ToolProtocolFailure extends Error {
  readonly error: VioletteError;
  readonly stage: FailureStage;
  readonly sideEffectPossible: boolean;

  constructor(error: VioletteError, stage: FailureStage, sideEffectPossible: boolean) {
    super(`${error.code}: ${error.message}`);
    this.name = "ToolProtocolFailure";
    this.error = error;
    this.stage = stage;
    this.sideEffectPossible = sideEffectPossible;
  }
}

export type ProtocolFailureCode =
  | "PATH_ESCAPE"
  | "PATH_CHANGED"
  | "PATH_HARD_LINK"
  | "STALE_BASE"
  | "TARGET_NOT_FILE"
  | "POST_HASH_MISMATCH"
  | "INVALID_PARAMS"
  | "PROPOSAL_HASH_MISMATCH"
  | "APPROVAL_MISMATCH"
  | "TOOL_NOT_ALLOWED"
  | "TOOL_NOT_APPROVED"
  | "SCHEMA_VERSION_UNSUPPORTED"
  | "INTERNAL_ERROR";

export function protocolFailure(
  code: ProtocolFailureCode,
  message: string,
  stage: FailureStage,
  sideEffectPossible: boolean,
  details?: JsonObject,
): ToolProtocolFailure {
  return new ToolProtocolFailure(
    violetteError(code, message, {
      retryable: false,
      ...(details === undefined ? {} : { details }),
    }),
    stage,
    sideEffectPossible,
  );
}

export function isToolProtocolFailure(value: unknown): value is ToolProtocolFailure {
  return value instanceof ToolProtocolFailure;
}

/**
 * Normalizes a frozen-port `VioletteError` (for example from `normalizeProjectPath`)
 * into the package's typed protocol failure. Anything else is rethrown
 * unchanged so process-death injection is never swallowed.
 */
export function rethrowAsProtocolFailure(error: unknown): never {
  if (error instanceof ToolProtocolFailure) throw error;
  if (isVioletteError(error)) {
    throw new ToolProtocolFailure(error, "preflight", false);
  }
  throw error;
}

/** Deterministic, non-secret message for an unexpected error. */
export function unexpectedToolError(value: unknown): VioletteError {
  return violetteError(
    "INTERNAL_ERROR",
    value instanceof Error ? value.message : String(value),
  );
}

/**
 * Blob-store integrity failure. This is deliberately not a `VioletteErrorCode`:
 * a corrupted local blob is an implementation fault, and the frozen wire catalog
 * has no blob-specific code. Callers map it to `INTERNAL_ERROR` on the wire.
 */
export class BlobIntegrityError extends Error {
  readonly ref: string;
  readonly reason: string;

  constructor(ref: string, reason: string) {
    super(`blob ${ref} failed integrity verification: ${reason}`);
    this.name = "BlobIntegrityError";
    this.ref = ref;
    this.reason = reason;
  }
}

export type { VioletteError, VioletteErrorCode };
