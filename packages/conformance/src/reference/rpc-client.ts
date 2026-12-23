/**
 * Spawn-based JSON-RPC client for the conformance harness.
 *
 * This file is the only place in the pack that imports `node:child_process`.
 * It never uses a shell: the executable is `process.execPath`, the arguments
 * are fixed, and `shell` is false. The static guard exempts this file and a
 * dedicated test asserts those properties.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  JsonLineDecoder,
  isVioletteError,
  isRpcResponse,
  violetteError,
  type EventEnvelope,
  type JsonValue,
  type VioletteError,
  type RpcMessage,
} from "@violette/contracts";

const SIDECAR_PATH = fileURLToPath(new URL("./sidecar.ts", import.meta.url));
const DEFAULT_TIMEOUT_MS = 15_000;

export interface SpawnOptions {
  dir: string;
  projectId?: string;
  taskId?: string;
  branchId?: string;
  repairDecision?: string;
  unlockDecision?: string;
  sizeWarningBytes?: number;
}

export interface InitializeResult {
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

export class RpcSubscription implements AsyncIterable<EventEnvelope> {
  readonly subscriptionId: string;
  private readonly events: EventEnvelope[] = [];
  private readonly waiters: Array<(result: IteratorResult<EventEnvelope>) => void> = [];
  private ended = false;
  private failure: VioletteError | null = null;

  constructor(subscriptionId: string) {
    this.subscriptionId = subscriptionId;
  }

  push(event: EventEnvelope): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter({ value: event, done: false });
      return;
    }
    this.events.push(event);
  }

  end(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  fail(error: VioletteError): void {
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) {
      // The iterator surfaces the failure on the next call.
      waiter({ value: undefined, done: true });
    }
  }

  get lastFailure(): VioletteError | null {
    return this.failure;
  }

  next(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<EventEnvelope> {
    const queued = this.events.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.failure !== null) return Promise.reject(this.failure);
    if (this.ended) return Promise.reject(violetteError("EVENT_GAP", "subscription ended"));
    return new Promise<EventEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(violetteError("INTERNAL_ERROR", "timed out waiting for a subscription event"));
      }, timeoutMs);
      this.waiters.push((result) => {
        clearTimeout(timer);
        if (result.done === true) {
          if (this.failure !== null) reject(this.failure);
          else reject(violetteError("EVENT_GAP", "subscription ended"));
          return;
        }
        resolve(result.value);
      });
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<EventEnvelope> {
    return {
      next: async () => ({ value: await this.next(), done: false }),
    };
  }
}

export class StdioRpcClient {
  readonly child: ChildProcess;
  private readonly decoder = new JsonLineDecoder({ maxFrameBytes: 4 * 1024 * 1024 });
  private readonly pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (error: VioletteError) => void; timer: NodeJS.Timeout }
  >();
  private readonly subscriptions = new Map<string, RpcSubscription>();
  private nextId = 1;
  private stderrText = "";
  private exited = false;

  private constructor(child: ChildProcess) {
    this.child = child;
    this.child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrText += chunk.toString("utf8");
    });
    this.child.on("exit", () => {
      this.exited = true;
      for (const subscription of this.subscriptions.values()) subscription.end();
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(violetteError("INTERNAL_ERROR", "sidecar exited"));
      }
    });
  }

  static spawn(options: SpawnOptions): StdioRpcClient {
    const args = [
      SIDECAR_PATH,
      "--dir",
      options.dir,
      "--project",
      options.projectId ?? "violette-project",
      "--task",
      options.taskId ?? "task-1",
    ];
    if (options.branchId !== undefined) args.push("--branch", options.branchId);
    if (options.repairDecision !== undefined) {
      args.push("--repair-decision", options.repairDecision);
    }
    if (options.unlockDecision !== undefined) {
      args.push("--unlock-decision", options.unlockDecision);
    }
    if (options.sizeWarningBytes !== undefined) {
      args.push("--size-warning-bytes", String(options.sizeWarningBytes));
    }
    const child = spawn(process.execPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    return new StdioRpcClient(child);
  }

  /** The exact stderr text produced by the child, for diagnostics. */
  stderr(): string {
    return this.stderrText;
  }

  async request<T = unknown>(
    method: string,
    params?: JsonValue,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<T> {
    if (this.exited) throw violetteError("INTERNAL_ERROR", "sidecar is not running");
    const id = this.nextId;
    this.nextId += 1;
    const message: RpcMessage = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };
    const line = `${JSON.stringify(message)}\n`;
    const result = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(violetteError("INTERNAL_ERROR", `RPC request ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
    });
    this.child.stdin?.write(line);
    return result;
  }

  async initialize(): Promise<InitializeResult> {
    return this.request<InitializeResult>("violette/initialize", {});
  }

  async subscribe(afterSeq: number): Promise<RpcSubscription> {
    const result = await this.request<{ subscriptionId: string; afterSeq: number }>(
      "violette/subscribe",
      { afterSeq },
    );
    const subscription = new RpcSubscription(result.subscriptionId);
    this.subscriptions.set(result.subscriptionId, subscription);
    return subscription;
  }

  async unsubscribe(subscriptionId: string): Promise<void> {
    await this.request("violette/unsubscribe", { subscriptionId });
    this.subscriptions.delete(subscriptionId);
  }

  async close(timeoutMs = 5_000): Promise<void> {
    if (this.exited) return;
    try {
      await this.request("violette/shutdown", {}, 2_000);
    } catch {
      // fall through to a bounded kill
    }
    const exited = await waitForExit(this.child, timeoutMs);
    if (!exited) this.child.kill();
  }

  private onData(chunk: Buffer): void {
    for (const event of this.decoder.push(chunk)) {
      if (event.kind === "error") continue;
      const message = event.value;
      if ("id" in message && message.id !== null && message.id !== undefined) {
        if (!isRpcResponse(message)) continue;
        const entry = this.pending.get(message.id);
        if (entry === undefined) continue;
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if ("error" in message) {
          entry.reject(rpcErrorToVioletteError(message.error));
        } else {
          entry.resolve(message.result);
        }
        continue;
      }
      if (!("method" in message)) continue;
      if (message.method === "violette/event") {
        const params = message.params as
          | { subscriptionId?: unknown; event?: unknown }
          | undefined;
        const subscription =
          typeof params?.subscriptionId === "string"
            ? this.subscriptions.get(params.subscriptionId)
            : undefined;
        if (subscription !== undefined && params?.event !== undefined) {
          subscription.push(params.event as EventEnvelope);
        }
        continue;
      }
      if (message.method === "violette/subscription_failed") {
        const params = message.params as
          | { subscriptionId?: unknown; error?: unknown }
          | undefined;
        const subscription =
          typeof params?.subscriptionId === "string"
            ? this.subscriptions.get(params.subscriptionId)
            : undefined;
        if (subscription !== undefined) {
          subscription.fail(rpcErrorToVioletteError(params?.error));
        }
        continue;
      }
      if (message.method === "violette/subscription_ended") {
        const params = message.params as { subscriptionId?: unknown } | undefined;
        const subscription =
          typeof params?.subscriptionId === "string"
            ? this.subscriptions.get(params.subscriptionId)
            : undefined;
        subscription?.end();
      }
    }
  }
}

function rpcErrorToVioletteError(value: unknown): VioletteError {
  if (isVioletteError(value)) return value;
  if (typeof value === "object" && value !== null) {
    const candidate = value as {
      code?: unknown;
      message?: unknown;
      data?: { code?: unknown; retryable?: unknown; details?: unknown };
    };
    // JSON-RPC wraps the application code in `data`; the human message stays
    // on the transport error object.
    if (candidate.data !== undefined && typeof candidate.data.code === "string") {
      return {
        code: candidate.data.code as VioletteError["code"],
        message:
          typeof candidate.message === "string" && candidate.message.length > 0
            ? candidate.message
            : candidate.data.code,
        retryable: candidate.data.retryable === true,
        ...(typeof candidate.data.details === "object" &&
        candidate.data.details !== null &&
        !Array.isArray(candidate.data.details)
          ? { details: candidate.data.details as Record<string, never> }
          : {}),
      };
    }
  }
  return violetteError("INTERNAL_ERROR", "malformed RPC error object");
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
