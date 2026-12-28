/**
 * The one module allowed to speak the frozen runtime RPC 2.0 to the sidecar.
 *
 * Production process model (ADR-0003): the Theia backend spawns the real A3
 * sidecar as an out-of-process writer over stdio. The packaged app reuses
 * Electron's embedded Node by running `process.execPath` with
 * `ELECTRON_RUN_AS_NODE=1`. There is no shell, no `Module._load` patch, no fake
 * native binary, and no in-process runtime on the product path.
 *
 * Integration (A5): the body below is the real `@violette/client-sdk`
 * (`SidecarClient`). The UX-facing port (`RuntimeClientSdk`) is preserved from
 * the walking skeleton; call sites in `host.ts` are unchanged apart from the
 * additional options and lifecycle helpers.
 *
 * Lifetime rules implemented here (RUNTIME_COMPOSITION §2.2):
 *  - one permanent stdout reader is attached before `initialize`; the pipe is
 *    never paused as flow control;
 *  - stdio EOF is the parent-lifetime signal: shutdown closes stdin and the
 *    sidecar exits 0 after draining; a backend crash closes the pipe;
 *  - a replacement may only be spawned after the previous child has exited
 *    (`waitForExit`), so a project never has two writers.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import {
  SidecarClient,
  type InitializeResult,
  type SidecarIo,
  type SidecarSubscription,
} from "@violette/client-sdk";
import {
  CONTRACT_VERSION,
  LATEST_CONTRACT_VERSION,
  RPC_METHODS,
  RPC_PROTOCOL_VERSION,
  isSupportedContractVersion,
  isVioletteError,
  type CommandEnvelope,
  type EventEnvelope,
  type VioletteError,
  type StreamFrame,
} from "../../common/contracts";

/** Minimal initializer shape used by version negotiation (tests included). */
export interface RuntimeInitializer {
  initialize(params?: {
    contractVersion?: string;
    protocolVersion?: string;
  }): Promise<InitializeResult>;
}

/**
 * Contract negotiation (CONTRACTS_2_1_0 §2 / COMMAND_TOOL_INTERFACE §7):
 * the app always requests LATEST_CONTRACT_VERSION (2.1.0) first and accepts
 * the sidecar's negotiated version. A legacy 2.0.0-only sidecar answers
 * SCHEMA_VERSION_UNSUPPORTED; the app retries once with 2.0.0 so frozen 2.0.0
 * runs stay command-free instead of failing to start.
 */
export async function negotiateRuntimeInitialize(
  client: RuntimeInitializer,
  requestedVersion: string = LATEST_CONTRACT_VERSION,
  legacyVersion: string = CONTRACT_VERSION,
): Promise<InitializeResult> {
  try {
    return await client.initialize({ contractVersion: requestedVersion });
  } catch (error) {
    const unsupported =
      (isVioletteError(error) && error.code === "SCHEMA_VERSION_UNSUPPORTED") ||
      (typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "SCHEMA_VERSION_UNSUPPORTED");
    if (requestedVersion !== legacyVersion && unsupported) {
      return await client.initialize({ contractVersion: legacyVersion });
    }
    throw error;
  }
}

export interface RuntimeProviderConfig {
  providerId: string;
  model: string;
  transport: "fake" | "http";
  baseUrl?: string;
  credential?: { kind: "secret-ref"; handle: string };
  maxOutputBytes?: number;
  networkEnabled?: boolean;
  allowLoopbackHttp?: boolean;
  allowPrivateNetwork?: boolean;
  timeoutMs?: number;
}

export interface RuntimeInitializeResult {
  contractVersion: string;
  protocolVersion: string;
  sessionId: string;
  projectId: string;
  taskId: string;
  branchId: string;
  headSeq: number;
  runState: string;
  runId?: string | null;
  methods: string[];
  provider?: {
    configured: boolean;
    providerId?: string | null;
    model?: string | null;
    transport?: string | null;
  };
  runtime?: {
    pid: number;
    nodeVersion: string;
    electron: string | null;
    platform: string;
  };
}

export interface SubscriptionHandlers {
  onEvent(event: EventEnvelope): void;
  onStream(frame: StreamFrame): void;
  onFailure(error: VioletteError): void;
  onEnd(): void;
  /** The client transparently resynchronized after backpressure. */
  onResync?(lastSeq: number): void;
}

export interface RuntimeSubscription {
  subscriptionId: string;
  afterSeq: number;
  unsubscribe(): Promise<void>;
}

export interface RuntimeClientSdk {
  readonly sidecarPath: string;
  readonly compositionPath: string;
  readonly pid: number | null;
  readonly exited: boolean;
  initialize(): Promise<RuntimeInitializeResult>;
  command(envelope: CommandEnvelope): Promise<unknown>;
  subscribe(afterSeq: number, handlers: SubscriptionHandlers): Promise<RuntimeSubscription>;
  /** Ephemeral StreamFrames (`event.durable === false`); never durable rows. */
  onStream(listener: (frame: StreamFrame) => void): () => void;
  shutdown(): Promise<void>;
  kill(reason: string): void;
  onExit(listener: (exit: { code: number | null; signal: string | null }) => void): () => void;
  /** Resolves true when the child has exited (or had already exited). */
  waitForExit(timeoutMs: number): Promise<boolean>;
  stderrTail(): string[];
}

export interface RuntimeClientSdkOptions {
  /** `<resources>/runtime/runtime-host/dist/bin/sidecar.js`. */
  sidecarPath: string;
  /** `<resources>/runtime/skeleton-composition/dist/index.js`. */
  compositionPath: string;
  /** Absolute external storage root; outside `projectRoot`. */
  storageRoot: string;
  canonDir: string;
  blobDir: string;
  projectRoot: string;
  projectId: string;
  taskId: string;
  branchId: string;
  /** Per-subscriber durable queue bound passed to the sidecar. */
  subscriptionQueue?: number;
  maxFrameBytes?: number;
  /** Explicit provider configuration. Absent in every normal build path. */
  provider?: RuntimeProviderConfig | null;
  /** Explicit additional environment for the child. Never a secret channel. */
  env?: Record<string, string>;
  /** Test seam only; production uses `process.execPath`. */
  executablePath?: string;
  initializeTimeoutMs?: number;
}

export interface SidecarLaunchSpec {
  executable: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

/**
 * Normative sidecar argv (RUNTIME_COMPOSITION §2.1). Every path is absolute.
 * There is no `--dir` and no second launch contract.
 */
export function createSidecarLaunchSpec(
  options: RuntimeClientSdkOptions,
  baseEnv: NodeJS.ProcessEnv = process.env,
): SidecarLaunchSpec {
  for (const [label, value] of [
    ["sidecar", options.sidecarPath],
    ["composition", options.compositionPath],
    ["storageRoot", options.storageRoot],
    ["canonDir", options.canonDir],
    ["blobDir", options.blobDir],
    ["projectRoot", options.projectRoot],
  ] as const) {
    if (!path.isAbsolute(value)) {
      throw new Error(`runtime ${label} path must be absolute: ${value}`);
    }
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string") env[key] = value;
  }
  Object.assign(env, options.env ?? {});
  // Packaged: `process.execPath` is electron.exe. ELECTRON_RUN_AS_NODE makes it
  // behave as the embedded Node. In a plain Node backend the flag is inert.
  if (baseEnv.ELECTRON_RUN_AS_NODE === "1" || process.versions.electron !== undefined) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  return {
    executable: options.executablePath ?? process.execPath,
    args: [
      options.sidecarPath,
      "--storage-root",
      options.storageRoot,
      "--canon-dir",
      options.canonDir,
      "--blob-dir",
      options.blobDir,
      "--project-root",
      options.projectRoot,
      "--project",
      options.projectId,
      "--task",
      options.taskId,
      "--branch",
      options.branchId,
      "--composition",
      options.compositionPath,
      "--subscription-queue",
      String(options.subscriptionQueue ?? 512),
      "--max-frame-bytes",
      String(options.maxFrameBytes ?? 1024 * 1024),
      ...(options.provider === undefined || options.provider === null
        ? []
        : ["--provider", JSON.stringify(options.provider)]),
    ],
    env,
    cwd: options.projectRoot,
  };
}

export function createRuntimeClientSdk(options: RuntimeClientSdkOptions): RuntimeClientSdk {
  return new StdioRuntimeClient(options);
}

class StdioRuntimeClient implements RuntimeClientSdk {
  readonly sidecarPath: string;
  readonly compositionPath: string;
  protected readonly child: ChildProcess;
  protected readonly client: SidecarClient;
  protected readonly exitListeners = new Set<
    (exit: { code: number | null; signal: string | null }) => void
  >();
  protected readonly stderrLines: string[] = [];
  protected readonly stderrClosed: Promise<void>;
  protected stderrResidual = "";
  protected exitedInternal = false;
  protected killed = false;
  protected generation = 0;
  protected exitCode: number | null = null;
  protected exitSignal: string | null = null;

  constructor(protected readonly options: RuntimeClientSdkOptions) {
    const launch = createSidecarLaunchSpec(options);
    this.sidecarPath = options.sidecarPath;
    this.compositionPath = options.compositionPath;
    this.child = spawn(launch.executable, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    if (this.child.stdin === null || this.child.stdout === null) {
      throw new Error("runtime sidecar was not spawned with stdio pipes");
    }
    this.client = SidecarClient.attach(this.createIo());
    // Resolve after the stderr pipe has drained so a startup diagnostic written
    // immediately before exit is captured even if 'exit' fires first.
    this.stderrClosed = new Promise<void>(resolve => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this.child.stderr?.once("end", done);
      this.child.stderr?.once("close", done);
      this.child.stderr?.once("error", done);
    });
    // The SDK installs the permanent stdout reader in its constructor. Nothing
    // in this file, and nothing in the host, pauses that stream.
    this.child.stderr?.on("data", (chunk: Buffer) => this.onStderr(chunk));
    this.child.stderr?.on("error", error => {
      console.warn(`[violette-runtime] stderr error: ${error.message}`);
    });
    this.child.once("error", error => {
      this.stderrLines.push(`spawn: ${error.message}`);
      this.handleExit(null, null);
    });
    this.child.once("exit", (code, signal) => this.handleExit(code, signal));
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  get exited(): boolean {
    return this.exitedInternal;
  }

  async initialize(): Promise<RuntimeInitializeResult> {
    const result = await negotiateRuntimeInitialize(this.client);
    this.validate(result);
    return {
      contractVersion: result.contractVersion,
      protocolVersion: result.protocolVersion,
      sessionId: result.sessionId,
      projectId: result.projectId,
      taskId: result.taskId,
      branchId: result.branchId,
      headSeq: result.headSeq,
      runState: result.runState,
      ...(result.runId === undefined ? {} : { runId: result.runId }),
      methods: result.methods,
      ...(result.provider === undefined ? {} : { provider: result.provider }),
      ...(result.runtime === undefined ? {} : { runtime: result.runtime }),
    };
  }

  command(envelope: CommandEnvelope): Promise<unknown> {
    return this.client.command(envelope);
  }

  async subscribe(
    afterSeq: number,
    handlers: SubscriptionHandlers,
  ): Promise<RuntimeSubscription> {
    const subscription = await this.client.subscribe(afterSeq);
    this.startPump(subscription, handlers, this.generation);
    return {
      subscriptionId: subscription.id,
      afterSeq,
      unsubscribe: async () => {
        try {
          await this.client.unsubscribe(subscription);
        } catch {
          // The subscription may already have failed or the sidecar may be
          // gone; either way the caller is done with it.
        }
      },
    };
  }

  onStream(listener: (frame: StreamFrame) => void): () => void {
    return this.client.onStream(listener as (frame: StreamFrame) => void);
  }

  async shutdown(): Promise<void> {
    if (this.exitedInternal) return;
    // `shutdown` sends `violette/shutdown`, then `close()` ends stdin. EOF is the
    // parent-lifetime signal: the sidecar drains in-flight work, ends the
    // subscriptions, and releases the Canon lease last.
    await this.client.shutdown().catch(() => undefined);
    if (!(await this.waitForExit(5_000))) this.kill("shutdown-timeout");
  }

  kill(reason: string): void {
    if (this.killed || this.exitedInternal) return;
    this.killed = true;
    // Close the client first so stdin EOF is attempted even on a hard stop.
    void this.client.close().catch(() => undefined);
    const pid = this.child.pid;
    if (pid === undefined) return;
    void reason;
    try {
      if (process.platform === "win32") {
        const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        if (result.status !== 0) {
          try {
            this.child.kill();
          } catch {
            // Already gone.
          }
        }
      } else {
        this.child.kill("SIGKILL");
      }
    } catch {
      // The process may have exited between the check and the kill.
    }
  }

  onExit(
    listener: (exit: { code: number | null; signal: string | null }) => void,
  ): () => void {
    if (this.exitedInternal) {
      listener({ code: this.exitCode, signal: this.exitSignal });
      return () => undefined;
    }
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  async waitForExit(timeoutMs: number): Promise<boolean> {
    const exited = await (this.exitedInternal
      ? Promise.resolve(true)
      : new Promise<boolean>(resolve => {
          const timer = setTimeout(() => {
            this.exitListeners.delete(onExit);
            resolve(false);
          }, Math.max(0, timeoutMs));
          timer.unref?.();
          const onExit = (): void => {
            clearTimeout(timer);
            resolve(true);
          };
          this.exitListeners.add(onExit);
        }));
    if (!exited) return false;
    // The process is gone; give the stderr pipe a bounded window to deliver
    // the final diagnostic line before callers inspect `stderrTail()`.
    await Promise.race([
      this.stderrClosed,
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 500);
        timer.unref?.();
      }),
    ]);
    return true;
  }

  stderrTail(): string[] {
    return [...this.stderrLines];
  }

  protected validate(result: InitializeResult): void {
    if (!isSupportedContractVersion(result.contractVersion)) {
      throw {
        code: "SCHEMA_VERSION_UNSUPPORTED",
        message: `sidecar contractVersion ${result.contractVersion} is not a supported contract version`,
        retryable: false,
      } satisfies VioletteError;
    }
    if (result.protocolVersion !== RPC_PROTOCOL_VERSION) {
      throw {
        code: "SCHEMA_VERSION_UNSUPPORTED",
        message: `sidecar protocolVersion ${result.protocolVersion} is not ${RPC_PROTOCOL_VERSION}`,
        retryable: false,
      } satisfies VioletteError;
    }
    const methods = new Set(result.methods);
    if (
      !methods.has(RPC_METHODS.command) ||
      !methods.has(RPC_METHODS.subscribe) ||
      !methods.has(RPC_METHODS.shutdown)
    ) {
      throw {
        code: "INVALID_PARAMS",
        message:
          "sidecar initialize did not advertise command, subscribe and shutdown; refusing a partial runtime",
        retryable: false,
      } satisfies VioletteError;
    }
    if (result.runtime !== undefined && this.child.pid !== undefined) {
      if (result.runtime.pid !== this.child.pid) {
        throw {
          code: "INTERNAL_ERROR",
          message: `sidecar reported runtime pid ${result.runtime.pid} but is process ${this.child.pid}`,
          retryable: false,
        } satisfies VioletteError;
      }
    }
  }

  /**
   * One durable consumer per subscription. Backpressure is absorbed by
   * `resync(lastDeliveredSeq)` so the host's store keeps its strict seq
   * continuity; a real gap or a disconnect is surfaced to the host.
   */
  protected startPump(
    initial: SidecarSubscription,
    handlers: SubscriptionHandlers,
    generation: number,
  ): void {
    void (async () => {
      let current = initial;
      for (;;) {
        try {
          for await (const event of current) {
            if (generation !== this.generation || this.exitedInternal) return;
            handlers.onEvent(event);
          }
          if (generation === this.generation && !this.exitedInternal) handlers.onEnd();
          return;
        } catch (error) {
          if (generation !== this.generation || this.exitedInternal) return;
          const normalized = toVioletteError(error);
          if (normalized.code === "BACKPRESSURE") {
            try {
              // Never skip a durable row: resubscribe from the last seq handed
              // to the consumer and keep draining.
              const lastSeq = current.lastSeq;
              current = await this.client.resync(current);
              handlers.onResync?.(lastSeq);
              continue;
            } catch (failure) {
              handlers.onFailure(toVioletteError(failure));
              return;
            }
          }
          handlers.onFailure(normalized);
          return;
        }
      }
    })();
  }

  protected createIo(): SidecarIo {
    const child = this.child;
    return {
      stdin: {
        write: (chunk: string): boolean => child.stdin!.write(chunk),
        once: (event, listener) => child.stdin!.once(event, listener),
        removeListener: (event, listener) => {
          child.stdin!.removeListener(event as "drain", listener as () => void);
          return child.stdin;
        },
        end: () => {
          child.stdin!.end();
        },
      },
      stdout: {
        on: (event, listener) => child.stdout!.on(event as "data", listener as never) as never,
        removeListener: (event, listener) => {
          child.stdout!.removeListener(event as "data", listener as never);
          return child.stdout;
        },
      },
      stderr: {
        on: (event, listener) => child.stderr!.on(event as "data", listener as never) as never,
        removeListener: (event, listener) => {
          child.stderr!.removeListener(event as "data", listener as never);
          return child.stderr;
        },
      },
      on: (event, listener) => {
        child.on(event as "exit", listener as never);
        return child;
      },
      removeListener: (event, listener) => {
        child.removeListener(event as "exit", listener as never);
        return child;
      },
      kill: signal => child.kill(signal as NodeJS.Signals),
      pid: child.pid,
    };
  }

  protected onStderr(chunk: Buffer): void {
    const text = this.stderrResidual + chunk.toString("utf8");
    const lines = text.split(/\r?\n/);
    this.stderrResidual = lines.pop() ?? "";
    for (const line of lines) {
      if (line.length === 0) continue;
      this.stderrLines.push(line);
      if (this.stderrLines.length > 200) this.stderrLines.shift();
    }
  }

  protected handleExit(code: number | null, signal: string | null): void {
    if (this.exitedInternal) return;
    this.exitedInternal = true;
    this.generation += 1;
    this.exitCode = code;
    this.exitSignal = signal;
    if (this.stderrResidual.length > 0) {
      this.stderrLines.push(this.stderrResidual);
      this.stderrResidual = "";
    }
    const exit = { code, signal };
    for (const listener of [...this.exitListeners]) {
      try {
        listener(exit);
      } catch {
        // An exit notification must never throw into the process exit handler.
      }
    }
    this.exitListeners.clear();
  }
}

function toVioletteError(error: unknown): VioletteError {
  if (isVioletteError(error)) return error;
  return {
    code: "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}
