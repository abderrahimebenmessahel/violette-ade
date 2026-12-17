/**
 * NOVAADE Automation API protocol 1.0.
 *
 * This module is the single canonical definition of the automation wire
 * contract, the stable error shape, and the sanitized response schemas. The
 * local IPC server, the TypeScript client, the CLI, and the Theia backend
 * adapter all speak this shape. A future MCP server must be a thin adapter over
 * this API, never a second control path.
 *
 * Nothing here imports RuntimeCore or any runtime package: automation results
 * are observations of the real product backend and its real A3 sidecar.
 */

export const AUTOMATION_API_VERSION = "1.0" as const;
export const AUTOMATION_PROTOCOL_NAME = "novaade-automation" as const;
export const AUTOMATION_TRANSPORT_KIND = "named-pipe" as const;

/** Hard cap for one newline-delimited JSON frame on the local IPC pipe. */
export const AUTOMATION_MAX_FRAME_BYTES = 1024 * 1024;
/** Maximum bytes of review content returned when content is explicitly authorized. */
export const AUTOMATION_MAX_REVIEW_CONTENT_BYTES = 64 * 1024;
export const AUTOMATION_DEFAULT_EVENT_LIMIT = 200;
export const AUTOMATION_MAX_EVENT_LIMIT = 1_000;
export const AUTOMATION_DEFAULT_ERROR_LIMIT = 50;
export const AUTOMATION_MAX_ERROR_LIMIT = 200;
export const AUTOMATION_DEFAULT_REVIEW_EVENT_LIMIT = 500;
export const AUTOMATION_MAX_SUBSCRIPTION_FILTERS = 64;
export const AUTOMATION_MAX_SUBSCRIBER_BACKLOG_BYTES = 8 * 1024 * 1024;

/** High-entropy capability token format: 32 random bytes, base64url (43 chars). */
export const AUTOMATION_TOKEN_BYTES = 32;
export const AUTOMATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const AUTOMATION_DIRECTORY = "automation";
export const AUTOMATION_TOKEN_FILENAME = "capability-token";
export const AUTOMATION_ENDPOINT_FILENAME = "endpoint.json";

export const AUTOMATION_PROFILES = ["read-only", "e2e"] as const;
export type AutomationProfile = (typeof AUTOMATION_PROFILES)[number];

/**
 * Read-only diagnostics methods. These exist in every build and every
 * automation profile. The profile only decides whether control methods are
 * additionally addressable.
 */
export const READ_ONLY_METHODS = [
  "getStatus",
  "getProviderStatus",
  "getTask",
  "getRun",
  "listEvents",
  "subscribe",
  "unsubscribe",
  "getReview",
  "getRuntimeProcesses",
  "getRecentErrors",
] as const;
export type ReadOnlyMethod = (typeof READ_ONLY_METHODS)[number];

/** Client-side helper over `subscribe`; predicates are never serialized. */
export const CLIENT_ONLY_METHODS = ["waitForEvent"] as const;

export const AUTHENTICATE_METHOD = "authenticate" as const;

// ---------------------------------------------------------------- errors

export type AutomationErrorCode =
  | "AUTOMATION_DISABLED"
  | "AUTOMATION_UNAVAILABLE"
  | "API_VERSION_UNSUPPORTED"
  | "AUTH_REQUIRED"
  | "AUTH_FAILED"
  | "MESSAGE_INVALID"
  | "MESSAGE_TOO_LARGE"
  | "METHOD_NOT_FOUND"
  | "METHOD_FORBIDDEN"
  | "INVALID_PARAMS"
  | "SUBSCRIPTION_BACKPRESSURE"
  | "TIMEOUT"
  | "ABORTED"
  | "CONNECTION_FAILED"
  | "FAULT_UNKNOWN"
  | "FAULT_UNAVAILABLE"
  | "INTERNAL_ERROR"
  | "RUN_NOT_FOUND"
  | "TOOL_NOT_FOUND"
  | "TOOL_NOT_APPROVED"
  | "APPROVAL_MISMATCH"
  | "TOOL_ALREADY_FINISHED"
  | "RUN_ALREADY_ACTIVE"
  | "RUN_TERMINAL";

/** Stable error shape. Messages are always sanitized before crossing the pipe. */
export interface AutomationError {
  code: string;
  message: string;
  retryable: boolean;
}

// ---------------------------------------------------------------- transport

export interface AutomationRequest {
  v: typeof AUTOMATION_API_VERSION;
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface AutomationSuccessResponse {
  v: typeof AUTOMATION_API_VERSION;
  id: string;
  ok: true;
  result: unknown;
}

export interface AutomationErrorResponse {
  v: typeof AUTOMATION_API_VERSION;
  id: string | null;
  ok: false;
  error: AutomationError;
}

export type AutomationResponse = AutomationSuccessResponse | AutomationErrorResponse;

export interface AutomationEventNotification {
  v: typeof AUTOMATION_API_VERSION;
  type: "event";
  subscriptionId: string;
  event: AutomationEvent;
}

export interface AutomationSubscriptionErrorNotification {
  v: typeof AUTOMATION_API_VERSION;
  type: "subscription.error";
  subscriptionId: string;
  error: AutomationError;
}

export type AutomationServerMessage =
  | AutomationResponse
  | AutomationEventNotification
  | AutomationSubscriptionErrorNotification;

export interface AutomationHello {
  apiVersion: typeof AUTOMATION_API_VERSION;
  transport: typeof AUTOMATION_TRANSPORT_KIND;
  /** Stable build-surface marker used by artifact inspection. */
  adapter: string;
  profile: AutomationProfile;
  build: { e2e: boolean };
  methods: string[];
  server: {
    pid: number;
    bootId: string | null;
    startedAt: string;
  };
}

export interface AutomationEndpointRecord {
  apiVersion: typeof AUTOMATION_API_VERSION;
  transport: typeof AUTOMATION_TRANSPORT_KIND;
  endpoint: string;
  stateDir: string;
  profile: AutomationProfile;
  build: { e2e: boolean };
  adapter: string;
  pid: number;
  startedAt: string;
}

// ---------------------------------------------------------- sanitized views

export interface AutomationProject {
  root: string;
  projectId: string;
  taskId: string;
  branchId: string;
  displayName: string;
}

export interface AutomationBatchRef {
  batchId: string | null;
  batchIndex: number | null;
  batchCount: number | null;
  order: number | null;
  toolCallCount: number | null;
}

export interface AutomationBatchCall {
  order: number;
  providerToolCallId: string;
  toolName: string;
  argumentsHash: string;
  argumentsBytes: number;
  runtimeToolCallId: string | null;
  status: string;
  resultStatus: string | null;
  errorCode: string | null;
  errorReason: string | null;
}

/** Sanitized batch metadata: hashes and tool names only, never arguments. */
export interface AutomationBatchDiagnostic {
  batchId: string;
  runId: string;
  providerId: string;
  model: string;
  iteration: number;
  requestHash: string | null;
  callCount: number;
  calls: AutomationBatchCall[];
  status: string;
  failureCode: string | null;
  failureReason: string | null;
}

export interface AutomationEvent {
  seq: number;
  eventId: string;
  type: string;
  schemaVersion: string;
  projectId: string;
  taskId: string | null;
  runId: string | null;
  commandId: string | null;
  causationId: string | null;
  correlationId: string | null;
  timestamp: string;
  canonRef: { branchId: string; rowIndex: number };
  /** Sanitized payload: text, arguments, raw bodies, and secrets are omitted. */
  payload: Record<string, unknown>;
}

export interface AutomationProviderInfo {
  configured: boolean;
  providerId: string | null;
  model: string | null;
  transport: "fake" | "http" | null;
}

export interface AutomationRuntimeInfo {
  /** Runtime state reported by the real backend/runtime host. */
  state: string;
  /** Sidecar process id when the runtime is live. */
  sidecarPid: number | null;
  backendPid: number;
  contractVersion: string | null;
  protocolVersion: string | null;
  headSeq: number | null;
  sessionId: string | null;
  lastError: string | null;
  lastExit: { code: number | null; signal: string | null; at: string } | null;
  provider: AutomationProviderInfo;
}

export interface AutomationServerInfo {
  pid: number;
  bootId: string | null;
  startedAt: string;
  appVersion: string | null;
  electronVersion: string | null;
  nodeVersion: string;
}

export interface AutomationStatusResult {
  apiVersion: typeof AUTOMATION_API_VERSION;
  transport: typeof AUTOMATION_TRANSPORT_KIND;
  adapter: string;
  profile: AutomationProfile;
  build: { e2e: boolean };
  methods: string[];
  server: AutomationServerInfo;
  project: AutomationProject | null;
  runtime: AutomationRuntimeInfo;
  task: {
    projectId: string;
    taskId: string;
    lastSeq: number;
    currentRunId: string | null;
    runCount: number;
    toolCount: number;
    pendingApprovalCount: number;
    unresolvedOutcomeCount: number;
  } | null;
}

export interface AutomationProviderStatusResult {
  apiVersion: typeof AUTOMATION_API_VERSION;
  configured: boolean;
  saved: boolean;
  credentialStatus: string;
  keychainAvailable: boolean;
  provider: {
    label: string;
    providerId: string;
    baseUrl: string;
    model: string;
    networkEnabled: boolean;
    allowLoopbackHttp: boolean;
    allowPrivateNetwork: boolean;
  } | null;
  runtime: AutomationProviderInfo;
}

export interface AutomationRuntimeProcessesResult {
  apiVersion: typeof AUTOMATION_API_VERSION;
  backend: {
    pid: number;
    bootId: string | null;
    startedAt: string;
    nodeVersion: string;
    electronVersion: string | null;
  };
  sidecar: {
    pid: number | null;
    running: boolean;
    state: string;
    lastExit: { code: number | null; signal: string | null; at: string } | null;
  };
  processes: Array<{ role: "backend" | "sidecar"; pid: number; alive: boolean }>;
}

export interface AutomationTool {
  toolCallId: string;
  providerToolCallId: string | null;
  runId: string;
  toolName: string;
  targetPath: string;
  phase: string;
  proposalHash: string;
  baseContentHash: string | null;
  approvedBy: string | null;
  approvalId: string | null;
  postContentHash: string | null;
  preImageRef: string | null;
  directorySync: string | null;
  verification: string | null;
  sideEffectPossible: boolean | null;
  stage: string | null;
  summary: string | null;
  error: AutomationError | null;
  outcomeUnknownReason: string | null;
  reconciliation: {
    mode: string;
    resolution: string;
    decidedBy: string;
    decisionId: string | null;
  } | null;
  projection: {
    status: string;
    originalHash: string;
    projectionHash: string;
    originalBytes: number;
    projectionBytes: number;
    truncated: boolean;
    redactions: string[];
  } | null;
  batch: AutomationBatchRef | null;
}

export interface AutomationRun {
  runId: string;
  objective: string;
  startedAt: string;
  phase: string;
  turnsCompleted: number | null;
  cancelStage: string | null;
  error: AutomationError | null;
  lastSeq: number;
}

export interface AutomationApproval {
  toolCallId: string;
  runId: string;
  proposalHash: string;
  summary: string;
  targetPath: string;
  toolName: string;
  baseContentHash: string | null;
  expiresAt: null;
  requestedSeq: number;
}

export interface AutomationUnresolvedOutcome {
  toolCallId: string;
  runId: string;
  proposalHash: string;
  reason: string;
  unknownSeq: number;
  targetPath: string | null;
  baseContentHash: string | null;
  plannedPostContentHash: string | null;
  observedContentHash: string | null;
  tempPresent: boolean | null;
  preImageRef: string | null;
}

export interface AutomationTaskResult {
  apiVersion: typeof AUTOMATION_API_VERSION;
  project: AutomationProject | null;
  task: {
    contractVersion: string;
    projectId: string;
    taskId: string;
    lastSeq: number;
    currentRunId: string | null;
    runs: AutomationRun[];
    tools: AutomationTool[];
    pendingApprovals: AutomationApproval[];
    unresolvedOutcomes: AutomationUnresolvedOutcome[];
    runtime: {
      runtimeId: string | null;
      previousRuntimeId: string | null;
      restarted: boolean;
      recoveredTools: number;
      unresolvedOutcomes: number;
      platform: string | null;
      nodeVersion: string | null;
      pid: number | null;
    };
    duplicatesIgnored: number;
    outOfOrderBuffered: number;
    providerBatches: AutomationBatchDiagnostic[];
  } | null;
}

export interface AutomationProviderTurn {
  iteration: number;
  providerId: string | null;
  model: string | null;
  requestHash: string | null;
  status: "started" | "completed" | "failed" | "aborted";
  messageHash: string | null;
  textBytes: number | null;
  frameCount: number | null;
  finishReason: string | null;
  error: AutomationError | null;
  providerErrorReason: string | null;
  batch: AutomationBatchRef | null;
}

export interface AutomationErrorEntry {
  source: "event";
  seq: number;
  eventId: string;
  type: string;
  timestamp: string;
  runId: string | null;
  taskId: string | null;
  error: AutomationError;
  provider: {
    providerId: string | null;
    model: string | null;
    requestHash: string | null;
    iteration: number | null;
  } | null;
  providerError: {
    code: string;
    reason: string | null;
    status: number | null;
  } | null;
  tool: {
    toolCallId: string;
    providerToolCallId: string | null;
    toolName: string | null;
  } | null;
  batch: AutomationBatchRef | null;
}

export interface AutomationRunResult {
  apiVersion: typeof AUTOMATION_API_VERSION;
  project: AutomationProject | null;
  taskId: string | null;
  lastSeq: number;
  run: AutomationRun;
  providerTurns: AutomationProviderTurn[];
  tools: AutomationTool[];
  pendingApprovals: AutomationApproval[];
  unresolvedOutcomes: AutomationUnresolvedOutcome[];
  providerBatches: AutomationBatchDiagnostic[];
  errors: AutomationErrorEntry[];
  events: AutomationEvent[];
  eventsTruncated: boolean;
}

export interface AutomationListEventsResult {
  apiVersion: typeof AUTOMATION_API_VERSION;
  projectId: string | null;
  taskId: string | null;
  fromSeq: number;
  latestSeq: number | null;
  events: AutomationEvent[];
  count: number;
  hasMore: boolean;
  nextAfterSeq: number;
}

export interface AutomationSubscribeResult {
  subscriptionId: string;
  afterSeq: number;
  latestSeq: number | null;
  projectId: string | null;
  taskId: string | null;
}

export interface AutomationUnsubscribeResult {
  unsubscribed: boolean;
}

export interface AutomationRecentErrorsResult {
  apiVersion: typeof AUTOMATION_API_VERSION;
  projectId: string | null;
  taskId: string | null;
  lastSeq: number | null;
  errors: AutomationErrorEntry[];
  runtime: {
    state: string;
    lastError: string | null;
    lastExit: { code: number | null; signal: string | null; at: string } | null;
  };
}

export interface AutomationReviewFileMetadata {
  present: boolean;
  missing: boolean;
  binary: boolean;
  bytes: number | null;
  hash: string | null;
  truncated: boolean;
  contentIncluded: boolean;
  contentTruncated: boolean;
  text: string | null;
}

export interface AutomationReviewDiffMetadata {
  source: string;
  addedLines: number;
  removedLines: number;
  binary: boolean;
  contentIncluded: boolean;
  contentTruncated: boolean;
  text: string | null;
}

export interface AutomationReviewResult {
  apiVersion: typeof AUTOMATION_API_VERSION;
  toolCallId: string;
  runId: string;
  toolName: string;
  targetPath: string;
  baseContentHash: string | null;
  postContentHash: string | null;
  preImageRef: string | null;
  proposalHash: string | null;
  source: string;
  note: string;
  directorySync: string | null;
  verification: string | null;
  drift: boolean | null;
  contentAuthorized: boolean;
  contentLimitBytes: number;
  before: AutomationReviewFileMetadata;
  after: AutomationReviewFileMetadata;
  diff: AutomationReviewDiffMetadata | null;
}

export interface AutomationControlOutcome {
  ok: boolean;
  commandId: string | null;
  replayed: boolean;
  result: Record<string, unknown> | null;
  error: AutomationError | null;
  runId: string | null;
}

// ------------------------------------------------------------ method params

export interface GetRunParams {
  runId: string;
  eventLimit?: number;
}

export interface ListEventsParams {
  afterSeq?: number;
  limit?: number;
  runId?: string;
  types?: string[];
}

export interface SubscribeParams {
  afterSeq?: number;
  runId?: string;
  types?: string[];
}

export interface UnsubscribeParams {
  subscriptionId: string;
}

export interface GetReviewParams {
  toolCallId: string;
  includeContent?: boolean;
}

export interface GetRecentErrorsParams {
  limit?: number;
}

export interface StartTaskParams {
  objective?: string;
  message: string;
}

export interface CancelRunParams {
  reason?: string | null;
}

export interface DecideToolParams {
  toolCallId: string;
  proposalHash: string;
  decision: "approve" | "deny";
  reason?: string | null;
}

export interface ExecuteToolParams {
  toolCallId: string;
  proposalHash: string;
}

export interface ReconcileToolParams {
  toolCallId: string;
  resolution: "applied" | "not_applied";
  decisionId: string;
  note?: string | null;
}

export interface ArmNamedFaultParams {
  name: string;
  trigger?: "after-response" | "next-command";
}

export interface WaitForEventOptions {
  afterSeq?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  runId?: string;
  types?: string[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function automationError(
  code: AutomationErrorCode | string,
  message: string,
  retryable = false,
): AutomationError {
  return { code, message, retryable };
}

export function isAutomationError(value: unknown): value is AutomationError {
  if (!isRecord(value)) return false;
  return (
    typeof value["code"] === "string" &&
    typeof value["message"] === "string" &&
    typeof value["retryable"] === "boolean"
  );
}

export function isAutomationEvent(value: unknown): value is AutomationEvent {
  if (!isRecord(value)) return false;
  return (
    typeof value["seq"] === "number" &&
    typeof value["eventId"] === "string" &&
    typeof value["type"] === "string" &&
    typeof value["payload"] === "object" &&
    value["payload"] !== null
  );
}
