/**
 * Generic JSON-RPC-over-stdio client for the composed sidecar.
 *
 * The frozen `StdioRpcClient` is hard-wired to the reference sidecar. A6 tests
 * the real composed sidecar, so this client accepts an explicit spawn spec. It
 * is verification tooling: it is never imported by a production runtime.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  JsonLineDecoder,
  buildCommandEnvelope,
  type CommandPayloads,
  type CommandType,
  type EventEnvelope,
  type JsonValue,
  type RpcMessage,
} from "@novaade/contracts";
import type { SidecarSpawnSpec } from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;

export interface PipeInitializeResult {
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

export class PipeRpcError extends Error {
  readonly code: string;
  readonly retryable: boolean | null;
  readonly details: unknown;
  constructor(code: string, message: string, retryable: boolean | null, details: unknown) {
    super(message);
    this.name = "PipeRpcError";
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export class PipeSubscription {
  readonly subscriptionId: string;
  private readonly events: EventEnvelope[] = [];
  private waiters: Array<(value: EventEnvelope) => void> = [];
  private ended = false;
  private failure: PipeRpcError | null = null;
  private received = 0;

  constructor(subscriptionId: string) {
    this.subscriptionId = subscriptionId;
  }

  get lastFailure(): PipeRpcError | null {
    return this.failure;
  }

  get receivedCount(): number {
    return this.received;
  }

  push(event: EventEnvelope): void {
    this.received += 1;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(event);
      return;
    }
    this.events.push(event);
  }

  end(): void {
    this.ended = true;
  }

  fail(error: PipeRpcError): void {
    this.failure = error;
  }

  async next(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<EventEnvelope> {
    const queued = this.events.shift();
    if (queued !== undefined) return queued;
    if (this.failure !== null) throw this.failure;
    if (this.ended) throw new PipeRpcError("EVENT_GAP", "subscription ended", false, null);
    return new Promise<EventEnvelope>((resolve, reject) => {
      const entry = (event: EventEnvelope): void => {
        clearTimeout(timer);
        resolve(event);
      };
      const timer = setTimeout(() => {
        // Remove the settled waiter so the next event is not delivered to a
        // promise that can no longer be observed.
        this.waiters = this.waiters.filter((waiter) => waiter !== entry);
        reject(new PipeRpcError("INTERNAL_ERROR", "timed out waiting for an event", false, null));
      }, timeoutMs);
      this.waiters.push(entry);
    });
  }
}

export class PipeRpcClient {
  readonly child: ChildProcess;
  private readonly decoder = new JsonLineDecoder({ maxFrameBytes: 8 * 1024 * 1024 });
  private readonly pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly subscriptions = new Map<string, PipeSubscription>();
  private nextId = 1;
  private stderrText = "";
  private exited = false;
  private paused = false;

  private constructor(child: ChildProcess) {
    this.child = child;
    this.child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrText += chunk.toString("utf8");
    });
    const terminate = (message: string): void => {
      if (this.exited) return;
      this.exited = true;
      for (const subscription of this.subscriptions.values()) {
        subscription.fail(new PipeRpcError("INTERNAL_ERROR", message, false, null));
        subscription.end();
      }
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new PipeRpcError("INTERNAL_ERROR", message, false, null));
      }
    };
    this.child.on("exit", () => terminate("sidecar exited"));
    this.child.on("error", (error) => terminate(`sidecar error: ${error.message}`));
    this.child.stdin?.on("error", (error) =>
      terminate(`sidecar stdin error: ${error.message}`),
    );
  }

  static spawn(spec: SidecarSpawnSpec): PipeRpcClient {
    const child = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
      ...(spec.env === undefined ? {} : { env: { ...process.env, ...spec.env } }),
    });
    return new PipeRpcClient(child);
  }

  stderr(): string {
    return this.stderrText;
  }

  pauseOutput(): void {
    this.paused = true;
    this.child.stdout?.pause();
  }

  resumeOutput(): void {
    this.paused = false;
    this.child.stdout?.resume();
  }

  get outputPaused(): boolean {
    return this.paused;
  }

  async request<T = unknown>(
    method: string,
    params?: JsonValue,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    const message: RpcMessage = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };
    const result = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new PipeRpcError("INTERNAL_ERROR", `RPC request ${method} timed out`, false, null),
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
    });
    try {
      this.write(message);
    } catch (error) {
      const entry = this.pending.get(id);
      if (entry !== undefined) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(
          error instanceof Error
            ? error
            : new PipeRpcError("INTERNAL_ERROR", String(error), false, null),
        );
      }
    }
    return result;
  }

  /** Writes a request without waiting for a response (used by the pipe stress probe). */
  fire(method: string, params?: JsonValue): number {
    const id = this.nextId;
    this.nextId += 1;
    this.write({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    return id;
  }

  async initialize(): Promise<PipeInitializeResult> {
    return this.request<PipeInitializeResult>("novaade/initialize", {});
  }

  async subscribe(afterSeq: number): Promise<PipeSubscription> {
    const result = await this.request<{ subscriptionId: string }>("novaade/subscribe", {
      afterSeq,
    });
    const subscription = new PipeSubscription(result.subscriptionId);
    this.subscriptions.set(result.subscriptionId, subscription);
    return subscription;
  }

  async unsubscribe(subscriptionId: string): Promise<void> {
    await this.request("novaade/unsubscribe", { subscriptionId });
    this.subscriptions.delete(subscriptionId);
  }

  async close(timeoutMs = 5_000): Promise<void> {
    if (this.exited) return;
    try {
      await this.request("novaade/shutdown", {}, 2_000);
    } catch {
      // fall through to a bounded kill
    }
    const exited = await waitForExit(this.child, timeoutMs);
    if (!exited) this.child.kill();
  }

  private write(message: RpcMessage): void {
    if (this.exited) {
      throw new PipeRpcError("INTERNAL_ERROR", "sidecar is not running", false, null);
    }
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private onData(chunk: Buffer): void {
    for (const event of this.decoder.push(chunk)) {
      if (event.kind === "error") continue;
      const message = event.value;
      if (typeof message !== "object" || message === null) continue;
      const record = message as unknown as Record<string, unknown>;
      const id = record["id"];
      if (typeof id === "string" || typeof id === "number") {
        const entry = this.pending.get(id);
        if (entry === undefined) continue; // fire-and-forget response
        this.pending.delete(id);
        clearTimeout(entry.timer);
        const error = record["error"];
        if (typeof error === "object" && error !== null) {
          const rpcError = error as Record<string, unknown>;
          const data =
            typeof rpcError["data"] === "object" && rpcError["data"] !== null
              ? (rpcError["data"] as Record<string, unknown>)
              : {};
          entry.reject(
            new PipeRpcError(
              typeof data["code"] === "string" ? data["code"] : "INTERNAL_ERROR",
              typeof rpcError["message"] === "string" ? rpcError["message"] : "rpc error",
              typeof data["retryable"] === "boolean" ? data["retryable"] : null,
              data["details"] ?? null,
            ),
          );
        } else {
          entry.resolve(record["result"]);
        }
        continue;
      }
      const method = record["method"];
      const params =
        typeof record["params"] === "object" && record["params"] !== null
          ? (record["params"] as Record<string, unknown>)
          : undefined;
      if (method === "novaade/event") {
        const subscriptionId = params?.["subscriptionId"];
        if (typeof subscriptionId !== "string" || params?.["event"] === undefined) continue;
        this.subscriptions.get(subscriptionId)?.push(params["event"] as EventEnvelope);
      } else if (method === "novaade/subscription_failed") {
        const subscriptionId = params?.["subscriptionId"];
        if (typeof subscriptionId !== "string") continue;
        const error = params?.["error"];
        const record2 =
          typeof error === "object" && error !== null
            ? (error as Record<string, unknown>)
            : {};
        this.subscriptions
          .get(subscriptionId)
          ?.fail(
            new PipeRpcError(
              typeof record2["code"] === "string" ? record2["code"] : "INTERNAL_ERROR",
              typeof record2["message"] === "string" ? record2["message"] : "subscription failed",
              typeof record2["retryable"] === "boolean" ? record2["retryable"] : null,
              record2["details"] ?? null,
            ),
          );
      } else if (method === "novaade/subscription_ended") {
        const subscriptionId = params?.["subscriptionId"];
        if (typeof subscriptionId === "string") {
          this.subscriptions.get(subscriptionId)?.end();
        }
      }
    }
  }
}

export function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", () => finish(true));
  });
}

export interface BackpressureProbeResult {
  failureCode: string;
  failureMessage: string;
  lastDeliveredSeq: number | null;
  resyncFirstSeq: number;
  commandsSent: number;
  eventsReceivedBeforeFailure: number;
}

/**
 * Prove TRANS-10/RPC-7 across the child-process pipe.
 *
 * The subscriber is paused at the OS level while the runtime appends events.
 * A compliant sidecar honors stdout backpressure, stops draining its bounded
 * transport queue, fails the subscription with BACKPRESSURE, and allows a
 * resync with subscribe(lastDeliveredSeq). The probe then resumes output,
 * reads the queued notifications, and validates contiguity.
 */
export async function probePipeBackpressure(input: {
  spec: SidecarSpawnSpec;
  projectId: string;
  taskId: string;
  eventCount?: number;
  timeoutMs?: number;
}): Promise<BackpressureProbeResult> {
  const client = PipeRpcClient.spawn(input.spec);
  const timeoutMs = input.timeoutMs ?? 90_000;
  try {
    const init = await client.initialize();
    const start = await client.request<{ runId: string }>("novaade/command", {
      envelope: envelope({
        type: "command.task.start",
        payload: { objective: "pipe backpressure probe", message: "generate events" },
        commandId: randomUUID(),
        projectId: init.projectId,
        taskId: init.taskId,
        runId: null,
      }),
    });
    const subscription = await client.subscribe(-1);
    // Consume exactly the replay head, then prove the subscription was healthy
    // before the pause. An immediate BACKPRESSURE would otherwise pass.
    const firstEvent = await subscription.next(30_000);
    assertProbe(firstEvent.seq === 0, "first replay event is not seq 0");
    assertProbe(subscription.lastFailure === null, "subscription failed before the pause");
    // Pausing output prevents the server from draining its pump.
    client.pauseOutput();
    const count = input.eventCount ?? 600;
    for (let index = 0; index < count; index += 1) {
      client.fire("novaade/command", {
        envelope: envelope({
          type: "command.session.note",
          payload: { noteType: "session_summary", summary: `pipe-probe-${index}` },
          commandId: randomUUID(),
          projectId: init.projectId,
          taskId: init.taskId,
          runId: start.runId,
        }),
      });
    }
    // Let the child process and append while its notifications are stalled.
    // The queue bound is supplied by the case (maxQueuedEvents), so this is a
    // settle interval, not the proof; the failure below is the proof.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    client.resumeOutput();

    const deadline = Date.now() + timeoutMs;
    while (subscription.lastFailure === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const failure = subscription.lastFailure;
    if (failure === null) {
      throw new Error(
        "no novaade/subscription_failed notification arrived; BACKPRESSURE was not observed over the pipe",
      );
    }
    if (failure.code !== "BACKPRESSURE") {
      throw new Error(
        `subscription failed with ${failure.code} (${failure.message}); expected BACKPRESSURE`,
      );
    }
    const details =
      typeof failure.details === "object" && failure.details !== null
        ? (failure.details as Record<string, unknown>)
        : {};
    const lastDeliveredSeq =
      typeof details["lastDeliveredSeq"] === "number" ? details["lastDeliveredSeq"] : null;
    if (lastDeliveredSeq === null) {
      throw new Error(
        `subscription failed with ${failure.code} but no numeric lastDeliveredSeq was reported`,
      );
    }
    if (lastDeliveredSeq >= count) {
      throw new Error(
        `lastDeliveredSeq ${lastDeliveredSeq} is not below the ${count} generated notes; the failure is not evidence of a bounded queue`,
      );
    }
    const resync = await client.subscribe(lastDeliveredSeq);
    const first = await resync.next(30_000);
    if (first.seq !== lastDeliveredSeq + 1) {
      throw new Error(
        `resync after ${lastDeliveredSeq} delivered seq ${first.seq}; expected ${lastDeliveredSeq + 1}`,
      );
    }
    await client.unsubscribe(resync.subscriptionId).catch(() => undefined);
    return {
      failureCode: failure.code,
      failureMessage: failure.message,
      lastDeliveredSeq,
      resyncFirstSeq: first.seq,
      commandsSent: count,
      eventsReceivedBeforeFailure: subscription.receivedCount,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

function assertProbe(condition: boolean, message: string): void {
  if (!condition) throw new Error(`backpressure probe assumption failed: ${message}`);
}

function envelope<TType extends CommandType>(input: {
  type: TType;
  payload: CommandPayloads[TType];
  commandId: string;
  projectId: string;
  taskId: string;
  runId: string | null;
}): JsonValue {
  return buildCommandEnvelope({
    type: input.type,
    payload: input.payload,
    commandId: input.commandId,
    projectId: input.projectId,
    taskId: input.taskId,
    runId: input.runId,
    timestamp: new Date().toISOString(),
  }) as unknown as JsonValue;
}
