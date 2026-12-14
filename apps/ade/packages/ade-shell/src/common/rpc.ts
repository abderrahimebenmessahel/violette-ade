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
  NovaError,
  StreamFrame,
} from "./contracts";
import type { TaskSnapshot } from "./view-model";

export const ADE_BACKEND_PATH = "/services/novaade/ade";

export interface ProjectInfo {
  root: string;
  projectId: string;
  taskId: string;
  branchId: string;
  displayName: string;
}

export interface RuntimeConnectionInfo {
  status: "not-started" | "starting" | "ready" | "restarting" | "failed" | "stopped";
  sidecarPath: string | null;
  pid: number | null;
  restarts: number;
  lastError: string | null;
  lastExit: { code: number | null; signal: string | null; at: string } | null;
  contractVersion: string | null;
  protocolVersion: string | null;
  headSeq: number | null;
  sessionId: string | null;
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
  | { ok: false; commandId: string | null; error: NovaError };

export interface ReviewFile {
  /** Exact content, limited to MAX_REVIEW_BYTES; null when unknown. */
  text: string | null;
  hash: string | null;
  bytes: number | null;
  /** True when the service could not obtain this side. */
  missing: boolean;
  /** True when `text` is a 256 KiB prefix of a larger value. */
  truncated?: boolean;
}

export interface ReviewDocument {
  toolCallId: string;
  runId: string;
  toolName: "read" | "write" | "edit";
  targetPath: string;
  baseContentHash: string | null;
  postContentHash: string | null;
  before: ReviewFile;
  after: ReviewFile;
  source: "runtime-host" | "test-runtime" | "filesystem" | "unavailable";
  note: string;
}

export interface AdeBackendService {
  getState(routeTaskId?: string): Promise<ShellState>;
  openProject(root: string): Promise<ShellState>;
  closeProject(): Promise<ShellState>;
  subscribe(taskId: string, afterSeq: number): Promise<Backlog>;
  startRun(objective: string, message: string): Promise<CommandOutcome>;
  cancelRun(reason: string | null): Promise<CommandOutcome>;
  decideTool(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
    reason: string | null,
  ): Promise<CommandOutcome>;
  reconcileTool(
    toolCallId: string,
    resolution: "applied" | "not_applied",
    decisionId: string,
    note: string | null,
  ): Promise<CommandOutcome>;
  getReview(toolCallId: string): Promise<ReviewDocument>;
  getBackendInfo(): Promise<BackendInfo>;
  restartRuntime(): Promise<ShellState>;
  /** Test-only hooks are absent from the production build path. */
  getTestInfo?(): Promise<Record<string, unknown>>;
}

export interface AdeFrontendClient {
  deliverEvent(event: EventEnvelope): void;
  deliverStream(frame: StreamFrame): void;
  connectionChanged(info: RuntimeConnectionInfo): void;
  stateChanged(): void;
}

export interface CommandRequest {
  type: CommandType;
  taskId: string;
  runId: string | null;
  payload: unknown;
}
