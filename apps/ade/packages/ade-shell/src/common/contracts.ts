/**
 * Frozen wire-contract projection for the desktop shell.
 *
 * Source of truth: `packages/contracts` at contract 2.0.0 (tag
 * `contracts-v2.0.0`) plus the additive contract 2.1.0 command-tool surface
 * (frozen at `contracts-v2.1.0`). These types are copied so the Theia
 * backend/frontend bundle compiles to JavaScript without depending on Node 24
 * TypeScript type stripping at runtime. They are not a second contract: every
 * field, enum and constant mirrors `packages/contracts/src/{events,commands,
 * envelope,errors,tool-types,jsonrpc,version}.ts`. The legacy 2.0.0 exports
 * stay unchanged; 2.1.0 additions are explicit. `test/contract-parity.test.ts`
 * fails if the frozen version or the event/command catalogs drift.
 *
 * Nothing in this file may add an event type, a command type, a field, or a
 * JSON-RPC method beyond the frozen contract. A wire change belongs in the
 * contract package and a new contract version.
 */

export const CONTRACT_VERSION = "2.0.0" as const;
export const CONTRACT_VERSION_2_1_0 = "2.1.0" as const;
export const LATEST_CONTRACT_VERSION = CONTRACT_VERSION_2_1_0;
export const SUPPORTED_CONTRACT_VERSIONS = ["2.0.0", "2.1.0"] as const;
export type ContractVersion = (typeof SUPPORTED_CONTRACT_VERSIONS)[number];

export function isSupportedContractVersion(value: unknown): value is ContractVersion {
  return value === "2.0.0" || value === "2.1.0";
}

export const RPC_PROTOCOL_VERSION = "2.0" as const;
export const MAX_EVENT_BYTES = 256 * 1024;
export const RACE_DOCTRINE =
  "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas" as const;

export const RPC_METHODS = {
  initialize: "violette/initialize",
  command: "violette/command",
  subscribe: "violette/subscribe",
  unsubscribe: "violette/unsubscribe",
  ping: "violette/ping",
  shutdown: "violette/shutdown",
  event: "violette/event",
} as const;

export type ToolName = "read" | "write" | "edit" | "command";

export interface ReadToolArguments {
  path: string;
  offset?: number;
  limit?: number;
}

export interface WriteToolArguments {
  path: string;
  content: string;
  baseContentHash: string;
}

export interface EditToolArguments {
  path: string;
  oldText: string;
  newText: string;
  baseContentHash: string;
}

export type ToolArguments = ReadToolArguments | WriteToolArguments | EditToolArguments;

/** Provider/model-facing command arguments (2.1.0). Unknown properties rejected. */
export interface CommandToolArguments {
  /** Exact single-line command passed to the fixed shell; never trimmed/rewritten. */
  command: string;
  /** Project-relative directory inside the task worktree. Omit or "." for root. */
  cwd?: string;
  /** Wall-clock timeout (spawn -> tree reaped incl. kill grace); default 120_000. */
  timeoutMs?: number;
}

/** Effective arguments stored in the proposal blob and hashed in ProposalCore. */
export interface NormalizedCommandToolArguments {
  command: string;
  /** "." or normalized project-relative POSIX path. */
  cwd: string;
  /** Integer 1_000..600_000. */
  timeoutMs: number;
}

/** Argument union accepted for 2.1.0 proposals/commands. */
export type ToolArguments2_1_0 = ToolArguments | NormalizedCommandToolArguments;

export const COMMAND_DEFAULT_TIMEOUT_MS = 120_000;
export const COMMAND_MIN_TIMEOUT_MS = 1_000;
export const COMMAND_MAX_TIMEOUT_MS = 600_000;
export const COMMAND_MAX_COMMAND_BYTES = 8 * 1024;
export const COMMAND_MAX_CWD_CHARS = 1024;
export const COMMAND_OUTPUT_STORE_MAX_BYTES = 1024 * 1024;
export const COMMAND_STREAM_MAX_BYTES = 64 * 1024;
export const COMMAND_PROGRESS_FRAME_MAX_BYTES = 2 * 1024;
export const COMMAND_KILL_GRACE_MAX_MS = 5_000;
export const COMMAND_UI_EXCERPT_MAX_BYTES = 8 * 1024;

/** State union mirrored from `packages/contracts/src/state-machines.ts`. */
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

export interface VioletteError {
  code: VioletteErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface RunPolicy {
  approvalMode: "mutations_only";
  maxOutputBytes: number;
  maxToolIterations: number;
}

export interface RunStartedPayload {
  objective: string;
  policy: RunPolicy;
}

export interface RunBlockedPayload {
  reason: "unresolved_side_effect";
  toolCallIds: string[];
}

export interface RunUnblockedPayload {
  reconciledToolCallIds: string[];
}

export interface RunCancelRequestedPayload {
  requestedBy: "user";
  reason: string | null;
}

export interface RunCancelledPayload {
  reason: string | null;
  stage: "provider" | "approval" | "idle" | "tool";
  framesEmitted: number;
}

export interface RunCompletedPayload {
  turnsCompleted: number;
}

export interface RunFailedPayload {
  error: VioletteError;
}

export interface UserMessagePayload {
  text: string;
  textHash: string;
  bytes: number;
}

export interface RuntimeStartedPayload {
  runtimeId: string;
  contractVersion: string;
  platform: "win32" | "linux" | "darwin" | "other";
  nodeVersion: string;
  pid: number;
}

export interface RuntimeRestartedPayload {
  runtimeId: string;
  previousRuntimeId: string | null;
  recoveredTools: number;
  unresolvedOutcomes: number;
}

export interface ProviderStartedPayload {
  providerId: string;
  model: string;
  requestHash: string;
  promptBytes: number;
  estimatedTokens: number;
  messageCount: number;
  toolsProvided: number;
  iteration: number;
}

export interface ProviderMessageCompletedPayload {
  providerId: string;
  model: string;
  requestHash: string;
  messageHash: string;
  text: string;
  textBytes: number;
  frameCount: number;
  finishReason: "stop" | "tool_call";
}

export interface ProviderAbortedPayload {
  requestHash: string;
  reason: "run_cancelled";
  framesEmitted: number;
}

export interface ProviderFailedPayload {
  requestHash: string | null;
  error: VioletteError;
}

export interface ToolProposedPayload {
  toolCallId: string;
  providerToolCallId: string | null;
  origin: "provider" | "host";
  toolName: ToolName;
  proposalHash: string;
  proposalRef: string;
  targetPath: string;
  baseContentHash: string | null;
  argumentsBytes: number;
}

export interface ToolApprovalRequestedPayload {
  toolCallId: string;
  proposalHash: string;
  summary: string;
  expiresAt: null;
}

export interface ToolApprovedPayload {
  toolCallId: string;
  proposalHash: string;
  approvalId: string;
  approvedBy: "user" | "policy";
}

export interface ToolDeniedPayload {
  toolCallId: string;
  proposalHash: string;
  deniedBy: "user";
  reason: string | null;
}

export interface ToolCancelledPayload {
  toolCallId: string;
  stage: "proposed" | "approved";
}

export interface ToolAbortedPayload {
  toolCallId: string;
  reason: "crashed_before_start" | "crashed_during_read";
}

export interface ToolStartedPayload {
  toolCallId: string;
  commandId: string;
  toolName: ToolName;
  proposalHash: string;
  targetPath: string;
  baseContentHash: string | null;
  plannedPostContentHash: string | null;
  preImageRef: string | null;
  tempFileName: string | null;
  raceDoctrine: typeof RACE_DOCTRINE;
}

export interface BlobResultRef {
  ref: string;
  bytes: number;
  hash: string;
}

/** Stored stdout/stderr prefix summary for a 2.1.0 command result. */
export interface CommandStreamSummary {
  /** Exact stored prefix (<=1 MiB); null only when persistence failed. */
  blob: BlobResultRef | null;
  /** Total bytes observed on this stream, including bytes beyond stored cap. */
  totalBytes: number;
  /** true iff output was truncated or blob persistence failed. */
  truncated: boolean;
}

/** Metadata-only command result summary; never contains output text. */
export interface CommandResultSummary {
  /** "." for worktree root or a normalized project-relative cwd. */
  cwd: string;
  /** Includes spawn -> tree reaped incl. kill grace. */
  timeoutMs: number;
  shell: "cmd.exe" | "sh";
  /** Integer only when termination === "exited". */
  exitCode: number | null;
  /** OS signal name if any. */
  signal: string | null;
  durationMs: number;
  timeout: boolean;
  termination: "exited" | "timed_out" | "cancelled" | "spawn_failed";
  stdout: CommandStreamSummary;
  stderr: CommandStreamSummary;
}

/** Ephemeral redacted `tool.progress` payload for command streaming (2.1.0). */
export interface CommandProgressPayload {
  message: string;
  toolCallId: string;
  channel: "stdout" | "stderr";
  chunkSeq: number;
}

export interface ReadResultSummary {
  offset: number;
  totalBytes: number;
  returnedBytes: number;
  truncated: boolean;
  nextOffset: number | null;
}

export interface PatchSummary {
  hash: string;
  bytes: number;
  addedLines: number;
  removedLines: number;
}

export interface ToolFinishedPayload {
  toolCallId: string;
  commandId: string;
  toolName: ToolName;
  proposalHash: string;
  targetPath: string;
  postContentHash: string | null;
  result: BlobResultRef | null;
  read: ReadResultSummary | null;
  patch: PatchSummary | null;
  directorySync: "fsynced" | "unsupported_platform" | "not_applicable";
  verification: "content_hash" | "read_completed" | "process_exit_observed";
  /** 2.1.0 command summary; non-command payloads may only carry null. */
  command?: CommandResultSummary | null;
}

export interface ToolFailedPayload {
  toolCallId: string;
  commandId: string | null;
  toolName: ToolName;
  proposalHash: string;
  error: VioletteError;
  sideEffectPossible: boolean;
  stage: "preflight" | "pre_start" | "post_start";
  /** 2.1.0 command summary; non-command payloads may only carry null. */
  command?: CommandResultSummary | null;
}

export interface ReconciliationEvidence {
  targetPath: string;
  baseContentHash: string | null;
  plannedPostContentHash: string | null;
  observedContentHash: string | null;
  tempPresent: boolean;
  preImageRef: string | null;
}

export interface ToolOutcomeUnknownPayload {
  toolCallId: string;
  commandId: string;
  proposalHash: string;
  reason: "crash_after_started" | "post_verify_mismatch" | "external_race" | "kill_failed";
  evidence: ReconciliationEvidence;
}

export interface ToolReconciledPayload {
  toolCallId: string;
  mode: "hash_evidence" | "user_decision";
  resolution: "applied" | "not_applied";
  evidence: ReconciliationEvidence;
  decidedBy: "runtime" | "user";
  decisionId: string | null;
}

export interface ToolResultProjectedPayload {
  toolCallId: string;
  providerToolCallId: string | null;
  toolName: ToolName;
  status: "succeeded" | "failed" | "outcome_unknown" | "cancelled";
  originalHash: string;
  projectionHash: string;
  originalBytes: number;
  projectionBytes: number;
  truncated: boolean;
  redactions: string[];
  summary: string;
}

export interface SessionSummaryAppendedPayload {
  summary: string;
  summaryHash: string;
  bytes: number;
}

export interface CommandReceivedPayload {
  commandId: string;
  commandType: string;
  toolCallId: string | null;
}

export interface CommandCompletedPayload {
  commandId: string;
  commandType: string;
  outcome: "succeeded" | "failed" | "unknown";
}

export interface CanonRepairedPayload {
  decisionId: string;
  originalFileDigest: string;
  lastValidRowIndex: number;
  discardedSuffixBytes: number;
  discardedSuffixDigest: string;
  quarantineFile: string;
  repairedFrameCount: number;
}

export interface CanonLeaseRecord {
  ownerId: string;
  pid: number;
  processCreationTime: string | null;
  bootId: string | null;
  fencingToken: string;
  acquiredAt: string;
}

export interface CanonLeaseBrokenPayload {
  decisionId: string;
  previous: CanonLeaseRecord | null;
  newOwnerId: string;
  newFencingToken: string;
  reason: "ambiguous_ownership" | "legacy_lock";
}

export interface EventPayloads {
  "runtime.started": RuntimeStartedPayload;
  "runtime.restarted": RuntimeRestartedPayload;
  "user.message": UserMessagePayload;
  "run.started": RunStartedPayload;
  "run.blocked": RunBlockedPayload;
  "run.unblocked": RunUnblockedPayload;
  "run.cancel_requested": RunCancelRequestedPayload;
  "run.cancelled": RunCancelledPayload;
  "run.completed": RunCompletedPayload;
  "run.failed": RunFailedPayload;
  "provider.started": ProviderStartedPayload;
  "provider.message_completed": ProviderMessageCompletedPayload;
  "provider.aborted": ProviderAbortedPayload;
  "provider.failed": ProviderFailedPayload;
  "session.summary_appended": SessionSummaryAppendedPayload;
  "tool.proposed": ToolProposedPayload;
  "tool.approval_requested": ToolApprovalRequestedPayload;
  "tool.approved": ToolApprovedPayload;
  "tool.denied": ToolDeniedPayload;
  "tool.cancelled": ToolCancelledPayload;
  "tool.aborted": ToolAbortedPayload;
  "tool.started": ToolStartedPayload;
  "tool.finished": ToolFinishedPayload;
  "tool.failed": ToolFailedPayload;
  "tool.outcome_unknown": ToolOutcomeUnknownPayload;
  "tool.reconciled": ToolReconciledPayload;
  "tool.result_projected": ToolResultProjectedPayload;
  "command.received": CommandReceivedPayload;
  "command.completed": CommandCompletedPayload;
  "canon.repaired": CanonRepairedPayload;
  "canon.lease_broken": CanonLeaseBrokenPayload;
}

export type EventType = keyof EventPayloads;

export const EVENT_TYPES: readonly EventType[] = [
  "runtime.started",
  "runtime.restarted",
  "user.message",
  "run.started",
  "run.blocked",
  "run.unblocked",
  "run.cancel_requested",
  "run.cancelled",
  "run.completed",
  "run.failed",
  "provider.started",
  "provider.message_completed",
  "provider.aborted",
  "provider.failed",
  "session.summary_appended",
  "tool.proposed",
  "tool.approval_requested",
  "tool.approved",
  "tool.denied",
  "tool.cancelled",
  "tool.aborted",
  "tool.started",
  "tool.finished",
  "tool.failed",
  "tool.outcome_unknown",
  "tool.reconciled",
  "tool.result_projected",
  "command.received",
  "command.completed",
  "canon.repaired",
  "canon.lease_broken",
];

export const RUNTIME_SCOPED_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "runtime.started",
  "runtime.restarted",
  "canon.repaired",
  "canon.lease_broken",
]);

export interface CommandPayloads {
  "command.task.start": { objective: string; message: string };
  "command.run.cancel": { reason: string | null };
  "command.tool.propose": { toolName: ToolName; arguments: ToolArguments2_1_0 };
  "command.tool.decide": {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId: string | null;
    reason: string | null;
  };
  "command.tool.execute": { toolCallId: string; proposalHash: string };
  "command.tool.reconcile": {
    toolCallId: string;
    resolution: "applied" | "not_applied";
    decisionId: string;
    note: string | null;
  };
  "command.session.note": { noteType: "session_summary"; summary: string };
}

export type CommandType = keyof CommandPayloads;

export const COMMAND_TYPES: readonly CommandType[] = [
  "command.task.start",
  "command.run.cancel",
  "command.tool.propose",
  "command.tool.decide",
  "command.tool.execute",
  "command.tool.reconcile",
  "command.session.note",
];

export interface CanonRef {
  branchId: string;
  rowIndex: number;
}

export interface EventEnvelopeFields {
  schemaVersion: string;
  eventId: string;
  commandId: string | null;
  seq: number;
  projectId: string;
  taskId: string | null;
  runId: string | null;
  causationId: string | null;
  correlationId: string | null;
  timestamp: string;
  canonRef: CanonRef;
}

/** A discriminated union: narrowing on `type` narrows `payload`. */
export type EventEnvelope<TType extends EventType = EventType> = {
  [K in TType]: EventEnvelopeFields & {
    type: K;
    payload: EventPayloads[K];
  };
}[TType];

export interface CommandEnvelope<TType extends CommandType = CommandType> {
  schemaVersion: string;
  commandId: string;
  eventId: null;
  seq: null;
  projectId: string;
  taskId: string;
  runId: string | null;
  causationId: string | null;
  correlationId: string | null;
  timestamp: string;
  canonRef: null;
  type: TType;
  payload: CommandPayloads[TType];
}

export type StreamFrame =
  | {
      schemaVersion: string;
      frameId: string;
      streamId: string;
      frameSeq: number;
      projectId: string;
      taskId: string;
      runId: string;
      timestamp: string;
      type: "provider.delta";
      durable: false;
      payload: { text: string };
    }
  | {
      schemaVersion: string;
      frameId: string;
      streamId: string;
      frameSeq: number;
      projectId: string;
      taskId: string;
      runId: string;
      timestamp: string;
      type: "tool.progress";
      durable: false;
      payload: {
        message: string;
        /** Optional 2.1.0 command progress extensions. */
        toolCallId?: string;
        channel?: "stdout" | "stderr";
        chunkSeq?: number;
      };
    }
  | {
      schemaVersion: string;
      frameId: string;
      streamId: string;
      frameSeq: number;
      projectId: string;
      taskId: string;
      runId: string;
      timestamp: string;
      type: "provider.tool_call";
      durable: false;
      payload: {
        providerToolCallId: string;
        toolName: ToolName;
        argumentsBytes: number;
      };
    }
  | {
      schemaVersion: string;
      frameId: string;
      streamId: string;
      frameSeq: number;
      projectId: string;
      taskId: string;
      runId: string;
      timestamp: string;
      type: "tool.progress";
      durable: false;
      payload: { message: string };
    };

export interface RpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: unknown;
}

export interface RpcSuccessResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export interface RpcErrorResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface RpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export type RpcMessage = RpcRequest | RpcSuccessResponse | RpcErrorResponse | RpcNotification;

export function isEventEnvelope(value: unknown): value is EventEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<EventEnvelope>;
  return (
    typeof candidate.schemaVersion === "string" &&
    typeof candidate.eventId === "string" &&
    typeof candidate.seq === "number" &&
    typeof candidate.type === "string" &&
    (EVENT_TYPES as readonly string[]).includes(candidate.type) &&
    typeof candidate.payload === "object" &&
    candidate.payload !== null &&
    typeof candidate.canonRef === "object" &&
    candidate.canonRef !== null
  );
}

export function isStreamFrame(value: unknown): value is StreamFrame {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<StreamFrame> & { durable?: unknown };
  return (
    candidate.durable === false &&
    typeof candidate.type === "string" &&
    (candidate.type === "provider.delta" ||
      candidate.type === "provider.tool_call" ||
      candidate.type === "tool.progress") &&
    typeof candidate.frameSeq === "number" &&
    typeof candidate.payload === "object" &&
    candidate.payload !== null
  );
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

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
