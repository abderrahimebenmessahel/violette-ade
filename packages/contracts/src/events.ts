import type { NovaError } from "./errors.ts";
import type { ToolName } from "./tool-types.ts";

/**
 * Payload for a durable, Canon-backed event.
 *
 * Payloads contain hashes and metadata, not file contents or credentials.
 * The only free text allowed is user/model conversation text; see
 * CONTRACTS.md §15 for the secret-handling rule.
 */
export interface RunPolicy {
  /**
   * v1 walking skeleton: every tool proposal requires an explicit decision.
   * A future policy may auto-approve reads; that is a contract MINOR bump.
   */
  approvalMode: "all" | "mutations_only";
  /** Provider output cap applied by the runtime, independent of provider. */
  maxOutputBytes: number;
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
  error: NovaError;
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
}

export interface ProviderMessageCompletedPayload {
  providerId: string;
  model: string;
  requestHash: string;
  messageHash: string;
  text: string;
  textBytes: number;
  frameCount: number;
  finishReason: "stop";
}

export interface ProviderAbortedPayload {
  requestHash: string;
  reason: "run_cancelled";
  framesEmitted: number;
}

export interface ProviderFailedPayload {
  requestHash: string | null;
  error: NovaError;
}

export interface ToolProposedPayload {
  toolCallId: string;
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
  expiresAt: string | null;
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
  reason: "crashed_before_start";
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
  patch: PatchSummary | null;
  directorySync: "fsynced" | "unsupported_platform" | "not_applicable";
  verification: "content_hash" | "read_completed";
}

export interface ToolFailedPayload {
  toolCallId: string;
  commandId: string | null;
  toolName: ToolName;
  proposalHash: string;
  error: NovaError;
  sideEffectPossible: boolean;
  stage: "preflight" | "pre_start" | "post_start";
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
  reason: "crash_after_started" | "post_verify_mismatch" | "external_race";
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
  "command.received": CommandReceivedPayload;
  "command.completed": CommandCompletedPayload;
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
  "command.received",
  "command.completed",
];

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
]);

/**
 * Ephemeral stream frames are ordered but not durable and are never replayed.
 * They deliberately do not carry a durable `seq` or `eventId`.
 */
export interface StreamFrame {
  schemaVersion: string;
  frameId: string;
  streamId: string;
  frameSeq: number;
  projectId: string;
  taskId: string;
  runId: string;
  timestamp: string;
  type: "provider.delta" | "tool.progress";
  durable: false;
  payload: { text: string } | { message: string };
}
