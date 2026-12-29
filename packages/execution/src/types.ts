import type {
  ContractVersion,
  NormalizedCommandToolArguments,
  PatchSummary,
  ReadResultSummary,
  ReconciliationEvidence,
  StoredProposal,
  ToolArguments,
  ToolFinishedPayload,
  ToolName,
  ToolStartedPayload,
} from "@violette/contracts";
import type { FailureStage } from "./errors.ts";

/** The ordered filesystem operations a conformance target can audit. */
export type ExecutionAuditOperation =
  | "blob.write_temp"
  | "blob.fsync_temp"
  | "blob.rename"
  | "blob.fsync_dir"
  | "target.read"
  | "target.revalidate"
  | "target.rename"
  | "target.fsync_dir"
  | "target.read_back"
  | "temp.write"
  | "temp.fsync"
  | "temp.remove"
  | "patch.persist_failed"
  | "tool.started.requested"
  | "tool.started.persisted"
  | "tool.finished.requested"
  | "tool.finished.persisted";

export interface ExecutionAuditSink {
  record(op: ExecutionAuditOperation, path: string, detail?: string | null): void;
}

/** In-memory sink useful for tests and for adapting to the conformance audit. */
export class ExecutionAudit implements ExecutionAuditSink {
  readonly entries: {
    seq: number;
    op: ExecutionAuditOperation;
    path: string;
    detail: string | null;
  }[] = [];

  private counter = 0;

  record(op: ExecutionAuditOperation, path: string, detail: string | null = null): void {
    this.counter += 1;
    this.entries.push({ seq: this.counter, op, path, detail });
  }

  ops(): ExecutionAuditOperation[] {
    return this.entries.map((entry) => entry.op);
  }

  indexOf(op: ExecutionAuditOperation, detail: string | null = null): number {
    return this.entries.findIndex(
      (entry) => entry.op === op && (detail === null || entry.detail === detail),
    );
  }
}

/**
 * Named protocol boundaries.
 *
 * The hook exists so tests can inject a real filesystem race at an exact point,
 * or throw to model process death with the on-disk state left untouched. It is
 * a diagnostic seam, not a production composition point: leaving it undefined
 * is the production path.
 */
export type ProtocolBoundary =
  | "after_preimage_persist"
  | "before_started_persist"
  | "after_started_persist"
  | "after_temp_written"
  | "after_temp_fsynced"
  | "before_revalidate"
  | "before_rename"
  | "after_rename"
  | "before_post_verify"
  | "after_post_verify";

export interface ProtocolHooks {
  atBoundary?: (boundary: ProtocolBoundary) => void | Promise<void>;
}

export interface BlobPutResult {
  ref: string;
  bytes: number;
  /** Optional content hash; the A2 ref is the SHA-256, so callers fall back to ref. */
  hash?: string;
}

/**
 * Durable content-addressed blob boundary.
 *
 * Contract obligation: `put` returns only after the bytes are fsynced (and the
 * blob directory is made durable where the platform supports it). The pre-image
 * must be durable *before* `tool.started` can be recorded.
 */
export interface BlobStorePort {
  put(bytes: Uint8Array): Promise<BlobPutResult>;
  get(ref: string): Promise<Buffer>;
  has(ref: string): Promise<boolean>;
}

/** Read-only view used by review/diff surfaces. */
export interface BlobReaderPort {
  get(ref: string): Promise<Buffer>;
  has(ref: string): Promise<boolean>;
}

/** The event scope the runtime must stamp on tool events (RUN-4). */
export interface ToolEventScope {
  commandId: string;
  projectId: string;
  taskId: string;
  runId: string;
  /** Additive host-only run contract version (2.1.0 command surface). */
  contractVersion?: ContractVersion;
}

/**
 * Approval evidence supplied by the runtime after its own state-machine check.
 *
 * The gateway does not decide whether a proposal is approvable; the runtime
 * owns `proposed → awaiting_approval → approved`. The gateway re-checks that the
 * approval it is given is bound to the exact `(toolCallId, proposalHash)` pair
 * and that the frozen `mutations_only` policy is respected.
 */
export interface ApprovalBinding {
  toolCallId: string;
  proposalHash: string;
  approvalId: string;
  approvedBy: "user" | "policy";
}

export interface AuthorizedToolExecution {
  scope: ToolEventScope;
  toolCallId: string;
  proposalHash: string;
  /** The stored proposal loaded and verified by the runtime. */
  proposal: StoredProposal<ToolArguments | NormalizedCommandToolArguments>;
  approval: ApprovalBinding;
  /** Additive host-level cancellation signal; not a wire field. */
  signal?: AbortSignal;
}

/**
 * Durable host callbacks.
 *
 * Both must return only after the event is appended to Canon and fsynced. The
 * runtime owns event construction, sequencing, and the state machine.
 */
export interface ToolExecutionHost {
  persistStarted(payload: ToolStartedPayload, scope: ToolEventScope): Promise<void>;
  persistFinished(payload: ToolFinishedPayload, scope: ToolEventScope): Promise<void>;
}

export type ToolExecutionStatus = "succeeded" | "failed" | "outcome_unknown";

export interface UnknownOutcomeDetails {
  reason: "post_verify_mismatch";
  evidence: ReconciliationEvidence;
}

/**
 * Structured outcome of one authorized execution.
 *
 * `seq` and `replayed` are deliberately absent: the runtime's command ledger
 * owns them. The runtime maps this to the frozen `ToolExecuteResult`.
 */
export interface ToolExecutionOutcome {
  toolCallId: string;
  commandId: string;
  toolName: ToolName;
  targetPath: string;
  status: ToolExecutionStatus;
  postContentHash: string | null;
  error: import("@violette/contracts").VioletteError | null;
  sideEffectPossible: boolean;
  stage: FailureStage | null;
  read: ReadResultSummary | null;
  patch: PatchSummary | null;
  directorySync: "fsynced" | "unsupported_platform" | "not_applicable" | null;
  outcomeUnknown: UnknownOutcomeDetails | null;
}
