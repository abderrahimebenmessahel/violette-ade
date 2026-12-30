/**
 * Theia backend <-> frontend RPC surface.
 *
 * This is not the runtime wire protocol. It carries the frozen 2.0.0 event
 * envelopes and command outcomes between the shell's own processes. The only
 * module allowed to speak to the runtime sidecar is
 * `src/node/runtime/client-sdk-adapter.ts`; no other file opens a socket,
 * parses runtime JSON-RPC, or allocates a durable seq.
 */
import type {
  CommandType,
  EventEnvelope,
  ToolName,
  VioletteError,
  StreamFrame,
} from "./contracts";
import type {
  CommandOutputReadResult,
  CommandOutputRequest,
  CommandProposalReadResult,
  CommandProposalRequest,
  ProposeCommandInput,
} from "./command-view-model";
import type { TaskSnapshot } from "./view-model";

export const ADE_BACKEND_PATH = "/services/violette/ade";

export interface ProjectInfo {
  root: string;
  projectId: string;
  taskId: string;
  branchId: string;
  displayName: string;
}

export interface RuntimeProviderInfo {
  configured: boolean;
  providerId: string | null;
  model: string | null;
  transport: "fake" | "http" | null;
}

export interface ProviderSettingsMetadata {
  label: string;
  providerId: "openai-compatible";
  baseUrl: string;
  model: string;
  networkEnabled: boolean;
  allowLoopbackHttp: boolean;
  allowPrivateNetwork: boolean;
}

export type ProviderCredentialStatus =
  | "configured"
  | "not-configured"
  | "keychain-unavailable";

/** Non-secret provider view. It never includes a credential value or handle. */
export interface ProviderSettingsView {
  configured: boolean;
  saved: boolean;
  credentialStatus: ProviderCredentialStatus;
  keychainAvailable: boolean;
  provider: ProviderSettingsMetadata | null;
}

export interface ProviderSettingsInput {
  label: string;
  baseUrl: string;
  model: string;
  /** Secret entered once by the renderer; never echoed back or persisted here. */
  apiKey: string | null;
  networkEnabled: boolean;
  allowLoopbackHttp: boolean;
  allowPrivateNetwork: boolean;
}

export type ProviderSettingsResult =
  | { ok: true; settings: ProviderSettingsView }
  | { ok: false; settings: ProviderSettingsView; error: VioletteError };

export interface ProviderTestResult {
  ok: boolean;
  status: number | null;
  latencyMs: number | null;
  error: VioletteError | null;
}

export interface RuntimeConnectionInfo {
  status: "not-started" | "starting" | "ready" | "restarting" | "failed" | "stopped";
  /** Packaged A3 sidecar resource (`<resources>/runtime/runtime-host/...`). */
  sidecarPath: string | null;
  /** Packaged real composition module, passed as `--composition`. */
  compositionPath: string | null;
  /** Canon branch file under Electron userData (outside the project root). */
  canonPath: string | null;
  pid: number | null;
  restarts: number;
  lastError: string | null;
  lastExit: { code: number | null; signal: string | null; at: string } | null;
  contractVersion: string | null;
  protocolVersion: string | null;
  /** Additive runtime platform from initialize (`win32` / `linux` / `darwin`). */
  platform?: string | null;
  headSeq: number | null;
  sessionId: string | null;
  /** Additive provider status reported by the sidecar at initialize. */
  provider: RuntimeProviderInfo;
  stderrTail: string[];
}

export interface BackendInfo {
  backendPid: number;
  backendBootId: string;
  startedAt: number;
  port: number | null;
  appVersion: string;
  electronVersion: string | null;
  nodeVersion: string;
  userDataPath: string;
}

export interface ShellState {
  project: ProjectInfo | null;
  task: TaskSnapshot | null;
  connection: RuntimeConnectionInfo;
  backend: BackendInfo;
  /** True when the window's route was scoped to a task other than the open one. */
  routeTaskMismatch: boolean;
}

export interface Backlog {
  taskId: string;
  fromSeq: number;
  events: EventEnvelope[];
  task: TaskSnapshot;
}

export type CommandOutcome =
  | { ok: true; commandId: string; result: unknown; replayed: boolean }
  | { ok: false; commandId: string | null; error: VioletteError };

export interface ReviewFile {
  /** Exact content, limited to MAX_REVIEW_BYTES; null when unknown. */
  text: string | null;
  hash: string | null;
  bytes: number | null;
  /** True when the service could not obtain this side.
   *  False when the bytes exist but are not displayable text. */
  missing: boolean;
  /** True when `text` is a 256 KiB prefix of a larger value. */
  truncated?: boolean;
  /** True when the recorded bytes are not valid UTF-8 text. */
  binary?: boolean;
}

export interface ReviewDiff {
  source: "recorded_patch" | "recomputed" | "filesystem";
  text: string;
  addedLines: number;
  removedLines: number;
  binary: boolean;
}

export interface ReviewDocument {
  toolCallId: string;
  runId: string;
  toolName: ToolName;
  targetPath: string;
  baseContentHash: string | null;
  postContentHash: string | null;
  before: ReviewFile;
  after: ReviewFile;
  source: "runtime-host" | "filesystem" | "unavailable";
  note: string;
  /** A4 review metadata (present for real durable mutation records). */
  preImageRef?: string | null;
  proposalHash?: string | null;
  directorySync?: "fsynced" | "unsupported_platform" | "not_applicable" | null;
  verification?: "content_hash" | "read_completed" | null;
  /** The current file no longer equals the recorded post-image. */
  drift?: boolean;
  diff?: ReviewDiff | null;
}

export interface AdeBackendService {
  getState(routeTaskId?: string): Promise<ShellState>;
  openProject(root: string): Promise<ShellState>;
  closeProject(): Promise<ShellState>;
  subscribe(taskId: string, afterSeq: number): Promise<Backlog>;
  startRun(objective: string, message: string): Promise<CommandOutcome>;
  cancelRun(reason: string | null): Promise<CommandOutcome>;
  /**
   * Normal UI approval path: records the durable decision and, for an approval,
   * issues exactly one `command.tool.execute` for the same proposal hash.
   */
  decideTool(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
    reason: string | null,
  ): Promise<CommandOutcome>;
  /**
   * E2E-only: records the durable decision and nothing else, so the packaged
   * driver can exercise the separate execute command (A6 E2E-05).
   */
  decideToolOnly(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
    reason: string | null,
  ): Promise<CommandOutcome>;
  /** E2E-only: one explicit `command.tool.execute` for an approved proposal. */
  executeTool(toolCallId: string, proposalHash: string): Promise<CommandOutcome>;
  /** E2E-only: propose a write with the current base hash computed host-side. */
  proposeWrite(path: string, content: string): Promise<CommandOutcome>;
  reconcileTool(
    toolCallId: string,
    resolution: "applied" | "not_applied",
    decisionId: string,
    note: string | null,
  ): Promise<CommandOutcome>;
  getReview(toolCallId: string): Promise<ReviewDocument>;
  /**
   * 2.1.0 trusted command proposal presentation port. The selected-task
   * session supplies the task; no caller taskId is accepted.
   */
  getCommandProposal?(input: CommandProposalRequest): Promise<CommandProposalReadResult>;
  /** 2.1.0 trusted command output excerpt reader (bounded, redacted). */
  getCommandOutput?(input: CommandOutputRequest): Promise<CommandOutputReadResult>;
  /** E2E-only: propose a command through the fixed command tool surface. */
  proposeCommand?(input: ProposeCommandInput): Promise<CommandOutcome>;
  getBackendInfo(): Promise<BackendInfo>;
  restartRuntime(): Promise<ShellState>;
  /** Non-secret provider configuration state; no network request is made. */
  getProviderSettings(): Promise<ProviderSettingsView>;
  /** Persist non-secret provider metadata and store the API key in the keychain. */
  saveProviderSettings(input: ProviderSettingsInput): Promise<ProviderSettingsResult>;
  /** Delete the stored provider credential and metadata. */
  deleteProviderSettings(): Promise<ProviderSettingsResult>;
  /** Explicit user-triggered minimal provider request; never returns a body. */
  testProviderConnection(): Promise<ProviderTestResult>;
  /** E2E-only: whether the test control surface may be installed. */
  getE2eInfo(): Promise<E2eInfo>;
  /** E2E-only: composed-runtime projection (pids, Canon path, events). */
  getRuntimeInfo(): Promise<E2eRuntimeInfo>;
  /** E2E-only: byte identity of the Canon branch file. */
  canonHead(): Promise<{ seq: number; sha256: string; path: string }>;
  /** Test-only hooks are absent from the production build path. */
  getTestInfo?(): Promise<Record<string, unknown>>;
}

export interface E2eInfo {
  /** The backend is an explicitly designated E2E build AND E2E mode is on. */
  enabled: boolean;
  /** The compiled build constant. False in every normal build. */
  build: boolean;
  /** E2E project root, or null when not in E2E mode. */
  root: string | null;
}

export interface E2eRuntimeEvent {
  seq: number;
  eventId: string;
  type: string;
  runId: string | null;
  /** Test-only delivery metadata; never persisted, never on the wire. */
  writerPid: number | null;
  payload: Record<string, unknown> | null;
}

export interface E2eRuntimeInfo {
  kind: "composed";
  contractVersion: string | null;
  sidecarPid: number | null;
  backendPid: number;
  canonPath: string | null;
  canonDir: string | null;
  blobDir: string | null;
  storageRoot: string | null;
  sidecarPath: string | null;
  compositionPath: string | null;
  provider: RuntimeProviderInfo;
  tools: string[];
  events: E2eRuntimeEvent[];
}

export interface E2eModelLoopResult {
  /** Product sidecar path driven through the actual UI composer. */
  mode: "composer-sidecar";
  runId: string;
  status: "completed" | "awaiting_approval" | "failed" | "cancelled" | "iteration_limit";
  completedRun: boolean;
  readToolCallId: string;
  writeToolCallId: string;
  proposalHash: string;
  mutationApplied: boolean;
  targetPath: string;
  beforeText: string;
  afterText: string;
  diffText: string;
  diffSource: string;
  baseContentHash: string;
  postContentHash: string;
  directorySync: string;
  verification: string;
  preImageRef: string | null;
  reviewOpened: boolean;
  events: Array<{
    seq: number;
    eventId: string;
    type: string;
    runId: string | null;
    writerPid?: number | null;
    payload?: Record<string, unknown> | null;
  }>;
  canonPath: string;
  canonSha256: string;
  /** Explicit provider configuration used by the sidecar; no credential. */
  provider: { providerId: string; model: string; transport: "fake" | "http" };
  streaming: { observed: boolean; texts: string[] };
  writerPids: {
    sidecarPid: number | null;
    backendPid: number;
    modelRowsBySidecar: boolean;
    backendWroteAnyModelRow: boolean;
  };
  notes: string[];
}

export interface AdeFrontendClient {
  deliverEvent(event: EventEnvelope): void;
  deliverStream(frame: StreamFrame): void;
  /** Optional multi-task push: sanitized task notification. */
  deliverTaskNotification?(notification: import("./tasks").TaskNotification): void;
  connectionChanged(info: RuntimeConnectionInfo): void;
  stateChanged(): void;
}

export interface CommandRequest {
  type: CommandType;
  taskId: string;
  runId: string | null;
  payload: unknown;
}
