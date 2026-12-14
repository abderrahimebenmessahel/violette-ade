/**
 * The one module allowed to speak the frozen runtime RPC 2.0 to the sidecar.
 *
 * Production process model (ADR-0003): the Theia backend spawns an
 * out-of-process Node runtime over stdio. The packaged app reuses Electron's
 * embedded Node by running `process.execPath` with `ELECTRON_RUN_AS_NODE=1`.
 * There is no shell, no `Module._load` patch, no fake native binary, and no
 * in-process runtime.
 *
 * Integration point for A3: `createRuntimeClientSdk` is the only factory the
 * rest of the shell calls. When A3 publishes `@novaade/client-sdk`, replace the
 * body of this factory with that client and keep the interface below. No other
 * file in `apps/ade` opens the sidecar pipe or parses runtime JSON-RPC.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  CONTRACT_VERSION,
  RPC_METHODS,
  RPC_PROTOCOL_VERSION,
  isEventEnvelope,
  isStreamFrame,
  type CommandEnvelope,
  type EventEnvelope,
  type NovaError,
  type StreamFrame,
} from "../../common/contracts";
import { JsonLineFramer, encodeFrame, isRpcResponse, rpcErrorToNovaError } from "./json-lines";

export interface RuntimeInitializeResult {
  contractVersion: string;
  protocolVersion: string;
  sessionId: string;
  projectId: string;
  taskId: string;
  branchId: string;
  headSeq: number;
  runState: string;
  methods: string[];
}

export interface SubscriptionHandlers {
  onEvent(event: EventEnvelope): void;
  onStream(frame: StreamFrame): void;
  onFailure(error: NovaError): void;
  onEnd(): void;
}

export interface RuntimeSubscription {
  subscriptionId: string;
  afterSeq: number;
  unsubscribe(): Promise<void>;
}

export interface RuntimeClientSdk {
  readonly sidecarPath: string;
  readonly pid: number | null;
  readonly exited: boolean;
  initialize(): Promise<RuntimeInitializeResult>;
  command(envelope: CommandEnvelope): Promise<unknown>;
  subscribe(afterSeq: number, handlers: SubscriptionHandlers): Promise<RuntimeSubscription>;
  shutdown(): Promise<void>;
  kill(reason: string): void;
  onExit(listener: (exit: { code: number | null; signal: string | null }) => void): () => void;
  stderrTail(): string[];
}

export interface RuntimeClientSdkOptions {
  sidecarPath: string;
  projectRoot: string;
  projectId: string;
  taskId: string;
  branchId: string;
  /** Explicit additional environment for the child. Never a secret channel. */
  env?: Record<string, string>;
  /** Test seam only; production uses `process.execPath`. */
  executablePath?: string;
  initializeTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface SidecarLaunchSpec {
  executable: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

/**
 * Documented sidecar CLI shape. A3's host may accept additional flags; the
 * frozen contract fixes the JSON-RPC, not the OS-level argv. If A3 changes the
 * shape, this function is the single place to change.
 */
export function createSidecarLaunchSpec(
  options: RuntimeClientSdkOptions,
  baseEnv: NodeJS.ProcessEnv = process.env,
): SidecarLaunchSpec {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string") env[key] = value;
  }
  Object.assign(env, options.env ?? {});
  // A3 must keep the sidecar tied to the backend that owns it. The test
  // runtime watches this pid; a production sidecar host must do the same.
  env.NOVAADE_PARENT_PID = String(process.pid);
  // Packaged: `process.execPath` is electron.exe. ELECTRON_RUN_AS_NODE makes
  // it behave as the embedded Node. In development it is already node.exe and
  // the variable is harmless.
  if (baseEnv.ELECTRON_RUN_AS_NODE === "1" || process.versions.electron !== undefined) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  const executable = options.executablePath ?? process.execPath;
  return {
    executable,
    args: [
      options.sidecarPath,
      "--dir",
      options.projectRoot,
      "--project",
      options.projectId,
      "--task",
      options.taskId,
      "--branch",
      options.branchId,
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
  protected readonly child: ChildProcess;
  protected readonly framer = new JsonLineFramer({ maxFrameBytes: 1024 * 1024 });
  protected readonly pending = new Map<
    string | number,
    {
      resolve(value: unknown): void;
      reject(error: NovaError): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  protected readonly subscriptions = new Map<string, SubscriptionHandlers>();
  /**
   * A fast sidecar can deliver the backlog in the same stdout chunk as the
   * subscribe response. The response promise has not resolved yet, so the
   * subscription id is not registered. Queue those notifications by id until
   * `subscribe()` installs the handlers; never drop a durable event.
   */
  protected readonly earlyNotifications = new Map<
    string,
    Array<
      | { kind: "event"; value: unknown }
      | { kind: "stream"; value: unknown }
      | { kind: "failure"; value: unknown }
      | { kind: "end" }
    >
  >();
  protected readonly exitListeners = new Set<
    (exit: { code: number | null; signal: string | null }) => void
  >();
  protected readonly closedSubscriptions = new Set<string>();
  protected readonly earlyOverflow = new Set<string>();
  protected readonly stderrLines: string[] = [];
  protected stderrResidual = "";
  protected nextId = 1;
  protected exitedInternal = false;
  protected killed = false;
  protected readonly requestTimeoutMs: number;
  protected readonly initializeTimeoutMs: number;

  constructor(protected readonly options: RuntimeClientSdkOptions) {
    if (!path.isAbsolute(options.sidecarPath)) {
      throw new Error(`Runtime sidecar path must be absolute: ${options.sidecarPath}`);
    }
    if (!fs.existsSync(options.sidecarPath)) {
      throw new Error(
        `Runtime sidecar not found at ${options.sidecarPath}. ` +
          "Set NOVAADE_RUNTIME_SIDECAR to the A3/A4 sidecar entry point or package it at resources/runtime/novaade-runtime.js.",
      );
    }
    const launch = createSidecarLaunchSpec(options);
    this.sidecarPath = options.sidecarPath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? 60_000;
    this.child = spawn(launch.executable, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    this.child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => this.onStderr(chunk));
    // A closed pipe can emit an async EPIPE. Without a listener Node throws
    // from the stream and takes the backend down with it.
    this.child.stdin?.on("error", error => {
      this.failAll({
        code: "INTERNAL_ERROR",
        message: `runtime stdin failed: ${error.message}`,
        retryable: true,
      });
    });
    this.child.stdout?.on("error", error => {
      console.warn(`[novaade-runtime] stdout error: ${error.message}`);
    });
    this.child.stderr?.on("error", error => {
      console.warn(`[novaade-runtime] stderr error: ${error.message}`);
    });
    this.child.once("error", error => {
      this.failAll({
        code: "INTERNAL_ERROR",
        message: `Runtime sidecar failed to start: ${error.message}`,
        retryable: false,
      });
    });
    this.child.once("exit", (code, signal) => this.handleProcessExit(code, signal));
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  get exited(): boolean {
    return this.exitedInternal;
  }

  initialize(): Promise<RuntimeInitializeResult> {
    return this.request<RuntimeInitializeResult>(
      RPC_METHODS.initialize,
      {},
      this.initializeTimeoutMs,
    ).then(result => {
      if (result.contractVersion !== CONTRACT_VERSION) {
        throw {
          code: "SCHEMA_VERSION_UNSUPPORTED",
          message: `sidecar contractVersion ${String(result.contractVersion)} is not ${CONTRACT_VERSION}`,
          retryable: false,
        } satisfies NovaError;
      }
      if (result.protocolVersion !== RPC_PROTOCOL_VERSION) {
        throw {
          code: "SCHEMA_VERSION_UNSUPPORTED",
          message: `sidecar protocolVersion ${String(result.protocolVersion)} is not ${RPC_PROTOCOL_VERSION}`,
          retryable: false,
        } satisfies NovaError;
      }
      const methods = Array.isArray(result.methods) ? new Set(result.methods) : null;
      if (
        methods === null ||
        !methods.has(RPC_METHODS.subscribe) ||
        !methods.has(RPC_METHODS.shutdown) ||
        !methods.has(RPC_METHODS.command)
      ) {
        throw {
          code: "INVALID_PARAMS",
          message:
            "sidecar initialize did not advertise command, subscribe and shutdown; refusing a partial runtime",
          retryable: false,
        } satisfies NovaError;
      }
      return result;
    });
  }

  command(envelope: CommandEnvelope): Promise<unknown> {
    return this.request(RPC_METHODS.command, { envelope }, this.requestTimeoutMs);
  }

  async subscribe(
    afterSeq: number,
    handlers: SubscriptionHandlers,
  ): Promise<RuntimeSubscription> {
    const result = await this.request<{ subscriptionId: string; afterSeq: number }>(
      RPC_METHODS.subscribe,
      { afterSeq },
      30_000,
    );
    if (typeof result.subscriptionId !== "string") {
      throw {
        code: "INVALID_PARAMS",
        message: "sidecar subscribe did not return a subscriptionId",
        retryable: false,
      } satisfies NovaError;
    }
    this.subscriptions.set(result.subscriptionId, handlers);
    const overflowed = this.earlyOverflow.delete(result.subscriptionId);
    const early = this.earlyNotifications.get(result.subscriptionId);
    if (early !== undefined) {
      this.earlyNotifications.delete(result.subscriptionId);
      for (const notification of early) {
        if (notification.kind === "event") this.dispatchEvent(handlers, notification.value);
        else if (notification.kind === "stream") this.dispatchStream(handlers, notification.value);
        else if (notification.kind === "failure") handlers.onFailure(rpcErrorToNovaError(notification.value));
        else handlers.onEnd();
      }
    }
    if (overflowed) {
      // Do not pretend the backlog was complete. The host resubscribes from
      // its last applied seq or fails visibly; it never skips a row.
      handlers.onFailure({
        code: "BACKPRESSURE",
        message: "early subscription backlog exceeded the local buffer",
        retryable: true,
      });
    }
    return {
      subscriptionId: result.subscriptionId,
      afterSeq: typeof result.afterSeq === "number" ? result.afterSeq : afterSeq,
      unsubscribe: async () => {
        if (!this.exitedInternal) {
          try {
            await this.request(
              RPC_METHODS.unsubscribe,
              { subscriptionId: result.subscriptionId },
              10_000,
            );
          } catch {
            // Keep the handler and do not queue events forever; the caller
            // can retry or dispose the whole client.
            return;
          }
        }
        this.subscriptions.delete(result.subscriptionId);
        this.closedSubscriptions.add(result.subscriptionId);
      },
    };
  }

  async shutdown(): Promise<void> {
    if (this.exitedInternal) return;
    try {
      await this.request(RPC_METHODS.shutdown, {}, 3000);
    } catch {
      // Fall through to a bounded kill.
    }
    await waitForExit(this.child, 5000);
    if (!this.exitedInternal) this.kill("shutdown-timeout");
  }

  kill(reason: string): void {
    if (this.killed || this.exitedInternal || this.child.pid === undefined) return;
    this.killed = true;
    try {
      if (process.platform === "win32") {
        const result = spawnSync("taskkill", ["/PID", String(this.child.pid), "/T", "/F"], {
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
    void reason;
  }

  onExit(
    listener: (exit: { code: number | null; signal: string | null }) => void,
  ): () => void {
    if (this.exitedInternal) {
      listener({ code: this.child.exitCode, signal: this.child.signalCode });
      return () => undefined;
    }
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  stderrTail(): string[] {
    return [...this.stderrLines];
  }

  protected request<T = unknown>(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<T> {
    if (this.exitedInternal) {
      return Promise.reject({
        code: "INTERNAL_ERROR",
        message: "runtime sidecar is not running",
        retryable: true,
      } satisfies NovaError);
    }
    const id = this.nextId;
    this.nextId += 1;
    const line = encodeFrame({ jsonrpc: "2.0", id, method, params });
    const result = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject({
          code: "INTERNAL_ERROR",
          message: `runtime RPC ${method} timed out after ${timeoutMs} ms`,
          retryable: true,
        } satisfies NovaError);
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
      });
    });
    this.child.stdin?.write(line, error => {
      if (error) {
        this.failAll({
          code: "INTERNAL_ERROR",
          message: `runtime stdin write failed: ${error.message}`,
          retryable: true,
        });
      }
    });
    return result;
  }

  protected onStdout(chunk: Buffer): void {
    for (const decoded of this.framer.push(chunk)) {
      if (decoded.kind === "error") {
        // A dropped durable frame is a protocol failure, not a warning. Failing
        // the connection prevents an unexplained seq gap.
        this.failAll(decoded.error);
        this.kill("transport-frame-error");
        continue;
      }
      this.onMessage(decoded.value);
    }
  }

  protected onMessage(message: import("../../common/contracts").RpcMessage): void {
    if ("id" in message && message.id !== null && message.id !== undefined) {
      if (!isRpcResponse(message)) return;
      const entry = this.pending.get(message.id);
      if (entry === undefined) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if ("error" in message) {
        entry.reject(rpcErrorToNovaError(message.error));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (!("method" in message)) return;
    switch (message.method) {
      case RPC_METHODS.event:
        this.onEventNotification(message.params);
        return;
      case "novaade/subscription_failed":
        this.onSubscriptionFailure(message.params);
        return;
      case "novaade/subscription_ended":
        this.onSubscriptionEnded(message.params);
        return;
      default:
        return;
    }
  }

  protected onEventNotification(params: unknown): void {
    if (typeof params !== "object" || params === null) return;
    const record = params as { subscriptionId?: unknown; event?: unknown };
    if (typeof record.subscriptionId !== "string") return;
    if (this.closedSubscriptions.has(record.subscriptionId)) return;
    const handlers = this.subscriptions.get(record.subscriptionId);
    if (handlers === undefined) {
      this.queueEarly(record.subscriptionId, record.event);
      return;
    }
    this.dispatchEvent(handlers, record.event);
  }

  protected dispatchEvent(handlers: SubscriptionHandlers, value: unknown): void {
    // Durable events and ephemeral stream frames share the notification method
    // in the reference transport. `durable: false` is the contract's marker.
    if (isStreamFrame(value)) {
      handlers.onStream(value);
      return;
    }
    if (isEventEnvelope(value)) {
      handlers.onEvent(value);
      return;
    }
    // An unknown shape is a contract defect, not something the shell repairs.
    console.warn("[novaade-runtime] ignored an unrecognised novaade/event payload");
  }

  protected dispatchStream(handlers: SubscriptionHandlers, value: unknown): void {
    if (isStreamFrame(value)) handlers.onStream(value);
  }

  protected queueEarly(subscriptionId: string, value: unknown): void {
    if (this.earlyOverflow.has(subscriptionId)) return;
    const queue = this.earlyNotifications.get(subscriptionId) ?? [];
    if (queue.length >= 10_000) {
      // Record overflow, but keep what was received so the host can apply it
      // and then resubscribe; never report a complete backlog.
      this.earlyOverflow.add(subscriptionId);
      return;
    }
    queue.push({ kind: isStreamFrame(value) ? "stream" : "event", value });
    this.earlyNotifications.set(subscriptionId, queue);
  }

  protected onSubscriptionFailure(params: unknown): void {
    if (typeof params !== "object" || params === null) return;
    const record = params as { subscriptionId?: unknown; error?: unknown };
    if (typeof record.subscriptionId !== "string") return;
    if (this.closedSubscriptions.has(record.subscriptionId)) return;
    const handlers = this.subscriptions.get(record.subscriptionId);
    if (handlers === undefined) {
      const queue = this.earlyNotifications.get(record.subscriptionId) ?? [];
      queue.push({ kind: "failure", value: record.error });
      this.earlyNotifications.set(record.subscriptionId, queue);
      return;
    }
    handlers.onFailure(rpcErrorToNovaError(record.error));
  }

  protected onSubscriptionEnded(params: unknown): void {
    if (typeof params !== "object" || params === null) return;
    const record = params as { subscriptionId?: unknown };
    if (typeof record.subscriptionId !== "string") return;
    if (this.closedSubscriptions.has(record.subscriptionId)) return;
    const handlers = this.subscriptions.get(record.subscriptionId);
    if (handlers === undefined) {
      const queue = this.earlyNotifications.get(record.subscriptionId) ?? [];
      queue.push({ kind: "end" });
      this.earlyNotifications.set(record.subscriptionId, queue);
      return;
    }
    this.subscriptions.delete(record.subscriptionId);
    handlers.onEnd();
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

  protected handleProcessExit(code: number | null, signal: string | null): void {
    if (this.exitedInternal) return;
    this.exitedInternal = true;
    if (this.stderrResidual.length > 0) {
      this.stderrLines.push(this.stderrResidual);
      this.stderrResidual = "";
    }
    for (const decoded of this.framer.end()) {
      if (decoded.kind === "error") {
        this.stderrLines.push(`transport: ${decoded.error.code}: ${decoded.error.message}`);
      }
    }
    const error: NovaError = {
      code: "INTERNAL_ERROR",
      message: `runtime sidecar exited (code=${String(code)}, signal=${String(signal)})`,
      retryable: true,
    };
    this.failAll(error);
    for (const handlers of this.subscriptions.values()) handlers.onEnd();
    this.subscriptions.clear();
    this.earlyNotifications.clear();
    this.earlyOverflow.clear();
    this.closedSubscriptions.clear();
    for (const listener of this.exitListeners) {
      try {
        listener({ code, signal });
      } catch {
        // Exit notification must not throw into the process exit handler.
      }
    }
    this.exitListeners.clear();
  }

  protected failAll(error: NovaError): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
