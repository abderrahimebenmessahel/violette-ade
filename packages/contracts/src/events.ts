import type { VioletteError } from "./errors.ts";
import type { ToolName } from "./tool-types.ts";

/**
 * Payload for a durable, Canon-backed event.
 *
 * Payloads contain hashes and metadata, not file contents or credentials.
 * The only free text allowed is user/model conversation text; see
 * CONTRACTS.md §15 for the secret-handling rule. Provider-bound tool-result
 * projections are ephemeral and are never written to Canon.
 */
export interface RunPolicy {
  /**
   * v2: `mutations_only` is the only mode. `read` is approved by policy;
   * `write`/`edit` require a durable user approval bound to the proposal.
   */
  approvalMode: "mutations_only";
  /** Provider output cap applied by the runtime, independent of provider. */
  maxOutputBytes: number;
  /** Hard bound on provider turns in one agent loop. Default 8. */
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
  /** Number of tool definitions carried by the request. */
  toolsProvided: number;
  /** 1-based provider turn within the current agent loop. */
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
  /** Runtime authority. Never equal to `providerToolCallId`. */
  toolCallId: string;
  /** The provider's identifier, or null for a host-originated proposal. */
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
  /** v2: always null. Approval expiry is deferred. */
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
  /**
   * `crashed_before_start`: no side effect.
   * `crashed_during_read`: a read has no external side effect, so it is
   * aborted rather than becoming an unresolved outcome.
   */
  reason: "crashed_before_start" | "crashed_during_read";
}

/**
 * The doctrine string recorded in every mutation start. It states what hashing
 * does and does not guarantee. Tests assert it is present; documentation must
 * not contradict it.
 */
export const RACE_DOCTRINE =
  "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas" as const;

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
  /** "." for worktree root or normalized project-relative cwd. */
  cwd: string;
  /** Includes spawn -> tree reaped incl. kill grace. */
  timeoutMs: number;
  shell: "cmd.exe" | "sh";
  /** Integer only when termination === "exited". */
  exitCode: number | null;
  /** OS signal name if any. */
  signal: string | null;
  /** Spawn -> reopen/reap duration. */
  durationMs: number;
  /** true iff termination === "timed_out". */
  timeout: boolean;
  termination: "exited" | "timed_out" | "cancelled" | "spawn_failed";
  stdout: CommandStreamSummary;
  stderr: CommandStreamSummary;
}

/** Ephemeral redacted `tool.progress` payload for command streaming (2.1.0). */
export interface CommandProgressPayload {
  /** Redacted text chunk, <=2 KiB UTF-8. */
  message: string;
  toolCallId: string;
  channel: "stdout" | "stderr";
  chunkSeq: number;
}

/** Byte range returned by a `read`. Applies to the stored blob, not the file. */
export interface ReadResultSummary {
  offset: number;
  totalBytes: number;
  returnedBytes: number;
  truncated: boolean;
  /** Byte offset to request next, or null at end of file. */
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
  /** Present for `read` only. */
  read: ReadResultSummary | null;
  patch: PatchSummary | null;
  directorySync: "fsynced" | "unsupported_platform" | "not_applicable";
  verification: "content_hash" | "read_completed" | "process_exit_observed";
  /**
   * 2.1.0 command summary. Required non-null and verification
   * "process_exit_observed" for toolName "command"; for other tools the value,
   * if present, must be null.
   */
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
  /** 2.1.0 command summary; non-command tools may only send null if present. */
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

/**
 * Durable metadata for the bounded, redacted tool-result projection that was
 * sent back to the provider. The projection content itself is ephemeral and
 * never written to Canon.
 */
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
  /** Bounded summary only; never raw file content. */
  summary: string;
}

export interface SessionSummaryAppendedPayload {
  /** Explicitly written by a command handler, never by Compile. */
  summary: string;
  summaryHash: string;
  bytes: number;
}

export interface CommandReceivedPayload {
  commandId: string;
  commandType: string;
  /**
   * The tool call this receipt governs, so restart reconciliation can tell
   * whether a durable receipt ever reached `tool.started`. Null for commands
   * that are not about a tool call.
   */
  toolCallId: string | null;
}

export interface CommandCompletedPayload {
  commandId: string;
  commandType: string;
  outcome: "succeeded" | "failed" | "unknown";
}

/** Durable record of a human-approved repair of an incomplete final frame. */
export interface CanonRepairedPayload {
  decisionId: string;
  /** SHA-256 of the branch file bytes before repair. */
  originalFileDigest: string;
  /** Last valid row index before repair; -1 for an empty prefix. */
  lastValidRowIndex: number;
  discardedSuffixBytes: number;
  discardedSuffixDigest: string;
  /** File name in the Canon quarantine directory. */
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

/** Durable record of a human-authorized lease break. */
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

/** Events that are runtime-scoped (no task/run). */
export const RUNTIME_SCOPED_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "runtime.started",
  "runtime.restarted",
  "canon.repaired",
  "canon.lease_broken",
]);

export function isEventType(value: unknown): value is EventType {
  return typeof value === "string" && (EVENT_TYPES as readonly string[]).includes(value);
}

/** Event types that a Compile packet can render as conversation content. */
export const RENDERABLE_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "user.message",
  "provider.message_completed",
  "session.summary_appended",
  "run.started",
  "run.blocked",
  "run.unblocked",
  "run.cancelled",
  "run.completed",
  "run.failed",
  "tool.proposed",
  "tool.approved",
  "tool.denied",
  "tool.cancelled",
  "tool.aborted",
  "tool.finished",
  "tool.failed",
  "tool.outcome_unknown",
  "tool.reconciled",
  "tool.result_projected",
]);

/**
 * Ephemeral stream frames are ordered but not durable and are never replayed.
 * They deliberately do not carry a durable `seq` or `eventId`.
 */
export type StreamFramePayload =
  | { text: string }
  | {
      message: string;
      /** Optional 2.1.0 command progress extensions. */
      toolCallId?: string;
      channel?: "stdout" | "stderr";
      chunkSeq?: number;
    }
  | {
      providerToolCallId: string;
      toolName: ToolName;
      /** Argument bytes only; arguments may contain file content. */
      argumentsBytes: number;
    };

export interface StreamFrame {
  schemaVersion: string;
  frameId: string;
  streamId: string;
  frameSeq: number;
  projectId: string;
  taskId: string;
  runId: string;
  timestamp: string;
  type: "provider.delta" | "tool.progress" | "provider.tool_call";
  durable: false;
  payload: StreamFramePayload;
}
