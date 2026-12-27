import type {
  BlobResultRef,
  CommandResultSummary,
  NormalizedCommandToolArguments,
  VioletteError,
} from "@violette/contracts";

/** Redacted command progress chunk emitted by the executor (interface §4). */
export interface CommandProgressChunk {
  channel: "stdout" | "stderr";
  chunkSeq: number;
  /** Redacted UTF-8 text, <= 2 KiB. */
  message: string;
}

/** Task/prompt scope carried through the executor outcome (interface §4). */
export interface CommandEventScope {
  projectId: string;
  taskId: string;
  runId: string;
  commandId: string;
  toolCallId: string;
}

/** Task-local content-addressed store for raw stdout/stderr prefixes. */
export interface CommandBlobWriter {
  /** Must fsync before resolving. Returns content-addressed ref/hash/bytes. */
  put(bytes: Uint8Array): Promise<BlobResultRef>;
}

/** Test-only boundary hooks; production leaves undefined. */
export interface CommandExecutorHooks {
  afterStarted?: () => void | Promise<void>;
  afterExitBeforeTerminal?: () => void | Promise<void>;
  beforeKill?: () => void | Promise<void>;
  failKill?: boolean;
}

export interface CommandExecutionRequest {
  scope: CommandEventScope;
  /** Host-owned real path of this task's worktree; never from model args. */
  worktreeRoot: string;
  /** Normalized, validated single-line arguments from the approved proposal. */
  arguments: NormalizedCommandToolArguments;
  /** Aborted by cancel/timeout; the executor kills the whole tree and reaps. */
  signal: AbortSignal;
  /** Task-local content-addressed store for raw stdout/stderr prefixes. */
  blobs: CommandBlobWriter;
  /**
   * Wired by the gateway to the runtime-supplied CommandProgressSink
   * (`run(signal, progressSink)`); best-effort, bounded/redacted by the
   * executor. The executor never constructs StreamFrames.
   */
  onProgress?: (chunk: CommandProgressChunk) => void;
  /** Test-only boundary hooks; production leaves undefined. */
  hooks?: CommandExecutorHooks;
}

export interface CommandExecutionOutcome {
  scope: CommandEventScope;
  status: "finished" | "failed" | "outcome_unknown";
  /** Normalized cwd from the approved arguments ("." for worktree root). */
  targetPath: string;
  command: CommandResultSummary | null;
  error: VioletteError | null;
  sideEffectPossible: boolean;
  stage: "preflight" | "pre_start" | "post_start" | null;
  outcomeUnknownReason: "kill_failed" | null;
}

export type CommandExecutionStatus = CommandExecutionOutcome["status"];

export interface CommandExecutorPort {
  execute(request: CommandExecutionRequest): Promise<CommandExecutionOutcome>;
}

/**
 * Internal diagnostic event. Diagnostics never carry command text or output
 * bytes; the Windows kill fallback is recorded here only (ADR-0006 §4.3).
 */
export interface CommandDiagnostic {
  kind:
    | "windows_kill_mechanism"
    | "windows_job_object_failed"
    | "windows_taskkill_failed"
    | "posix_sigkill_escalation"
    | "posix_kill_failed"
    | "output_blob_persistence_failed"
    | "kill_grace_exceeded";
  /** Windows kill mechanism actually used, when applicable. */
  mechanism?: "job_object" | "taskkill_fallback";
  /** Non-secret detail such as an exit code or error code. */
  detail?: string;
}

export type CommandDiagnosticSink = (diagnostic: CommandDiagnostic) => void;

/**
 * Optional host-provided Windows Job Object adapter. A host that can bind
 * CreateJobObject/AssignProcessToJobObject/SetInformationJobObject (with
 * JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and no breakaway) may install one; this
 * package has no native dependency and otherwise uses the ADR §4.3
 * `taskkill /PID <pid> /T /F` fallback. `closeAndKill` closes the job handle
 * and resolves true only when close/termination succeeded.
 */
export interface WindowsJobObjectHandle {
  closeAndKill(): Promise<boolean>;
  dispose?(): Promise<void>;
}

export type WindowsJobObjectFactory = (
  pid: number,
) => WindowsJobObjectHandle | null | Promise<WindowsJobObjectHandle | null>;

export interface CommandExecutorOptions {
  /** Defaults to `process.platform`; hosts leave this undefined. */
  platform?: NodeJS.Platform;
  /**
   * Host environment used as the source for the child allowlist and
   * `%SystemRoot%`. Defaults to `process.env`. Never spread into the child.
   */
  hostEnv?: NodeJS.ProcessEnv;
  /** Optional diagnostics sink; never receives command text or output. */
  diagnostics?: CommandDiagnosticSink;
  /** Optional host Job Object adapter for Windows tree kill. */
  windowsJobObjectFactory?: WindowsJobObjectFactory;
}
