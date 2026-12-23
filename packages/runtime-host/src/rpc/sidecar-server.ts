import { randomUUID } from "node:crypto";
import type {
  CommandEnvelope,
  EventEnvelope,
  EventType,
  JsonObject,
  JsonValue,
  VioletteError,
  RpcMessage,
  RpcRequest,
  RunState,
  StreamFrame,
} from "@violette/contracts";
import {
  CONTRACT_VERSION,
  JsonLineDecoder,
  RPC_METHODS,
  RPC_PROTOCOL_VERSION,
  eventEnvelopeError,
  isVioletteError,
  isRpcRequest,
  isSha256Hex,
  isSlugId,
  isToolName,
  violetteError,
  rpcErrorResponse,
  validateCommandEnvelope,
} from "@violette/contracts";
import type { HostedRuntime, ProviderSummary, RuntimeScope } from "../composition/types.ts";
import { FrameWriter, type WritableLike } from "../transport/frame-writer.ts";

const SUBSCRIPTION_FAILED = "violette/subscription_failed";
const SUBSCRIPTION_ENDED = "violette/subscription_ended";

const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 1024;
/** Bounded ephemeral frame queue. Durable delivery has its own bound. */
const MAX_STREAM_QUEUE = 256;

export interface SidecarServerOptions {
  maxFrameBytes?: number;
  maxConcurrentRequests?: number;
  /** Bound on how long shutdown waits for in-flight work to flush. */
  drainTimeoutMs?: number;
}

interface Subscription {
  id: string;
  afterSeq: number;
  iterator: AsyncIterator<EventEnvelope> | null;
  running: boolean;
  cancel: Promise<void>;
  cancelResolve: () => void;
}

interface InitializeResult {
  contractVersion: string;
  protocolVersion: string;
  sessionId: string;
  projectId: string;
  taskId: string;
  branchId: string;
  headSeq: number;
  runState: RunState;
  runId: string | null;
  provider: ProviderSummary;
  methods: string[];
  runtime: {
    pid: number;
    nodeVersion: string;
    electron: string | null;
    platform: string;
  };
}

/**
 * JSON-RPC 2.0 over newline-delimited UTF-8 on the sidecar's stdio.
 *
 * This is the real command boundary (RPC-1..RPC-8):
 * - `violette/command` validates the command envelope with the frozen validator
 *   at receipt; a rejected envelope writes no Canon row.
 * - Subscriptions replay from `afterSeq`, then deliver live events. Seq
 *   continuity and duplicate suppression are enforced before a frame reaches
 *   the pipe.
 * - Subscriber pressure flows to the durable transport's bounded queue; on
 *   overflow the subscription fails with `BACKPRESSURE` and the last delivered
 *   seq.
 * - `violette/shutdown` responds, drains in-flight work, ends subscriptions,
 *   and lets the host dispose the runtime (releasing the Canon lease).
 *
 * Multiple logical clients may share one pipe (`initialize` returns a session
 * id). Physical multi-connection stdio is out of scope (RPC-8, L4).
 */
export class SidecarServer {
  private readonly runtime: HostedRuntime;
  private readonly input: NodeJS.ReadableStream;
  private readonly writer: FrameWriter;
  private readonly decoder: JsonLineDecoder;
  private readonly maxConcurrentRequests: number;
  private readonly drainTimeoutMs: number;
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly pumps = new Set<Promise<void>>();
  private readonly streamQueue: StreamFrame[] = [];
  private readonly maxStreamQueue = MAX_STREAM_QUEUE;
  private streamPump: Promise<void> = Promise.resolve();
  private droppedStreamFrames = 0;
  private running = false;
  private stopping = false;
  private stopResolve!: () => void;
  /** Resolves once `stop()` has drained in-flight requests. */
  readonly stopped: Promise<void> = new Promise<void>((resolve) => {
    this.stopResolve = resolve;
  });

  constructor(
    runtime: HostedRuntime,
    input: NodeJS.ReadableStream,
    output: WritableLike,
    options: SidecarServerOptions = {},
  ) {
    this.runtime = runtime;
    this.input = input;
    this.writer = new FrameWriter(output, {
      maxFrameBytes: options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
    });
    this.decoder = new JsonLineDecoder({
      maxFrameBytes: options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
    });
    this.maxConcurrentRequests = options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS;
    this.drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.input.on("data", (chunk: string | Uint8Array) => {
      if (!this.running) return;
      for (const event of this.decoder.push(chunk)) {
        if (event.kind === "error") {
          void this.sendError(null, event.error);
          continue;
        }
        this.accept(event.value);
      }
    });
    this.input.on("end", () => {
      // The parent closed the command channel. Report a residual partial
      // frame (RPC-2), then drain and release the lease instead of lingering
      // as an orphan.
      void (async () => {
        for (const event of this.decoder.end()) {
          if (event.kind === "error") {
            await this.sendError(null, event.error).catch(() => undefined);
          }
        }
        await this.stop();
      })();
    });
    this.input.on("error", () => {
      void this.stop();
    });
  }

  /**
   * Queue one ephemeral StreamFrame on the existing `violette/event`
   * notification. Frames carry `durable: false`, have no durable seq, and are
   * never replayed. The queue is bounded: overflow drops frames rather than
   * growing memory, and the durable provider.message_completed event remains
   * the completion fallback. This never awaits the pipe and never pauses it.
   */
  publishStreamFrame(frame: StreamFrame): void {
    if (!this.running || this.stopping) return;
    if (this.streamQueue.length >= this.maxStreamQueue) {
      this.droppedStreamFrames += 1;
      return;
    }
    this.streamQueue.push(frame);
    this.streamPump = this.streamPump
      .then(() => this.flushStreamFrames())
      .catch(() => undefined);
  }

  private async flushStreamFrames(): Promise<void> {
    while (this.streamQueue.length > 0) {
      const frame = this.streamQueue.shift();
      if (frame === undefined) return;
      await this.writer
        .write({
          jsonrpc: "2.0",
          method: "violette/event",
          params: { subscriptionId: null, event: frame },
        } as unknown as RpcMessage)
        .catch(() => undefined);
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopped;
    this.stopping = true;
    this.running = false;

    for (const subscription of [...this.subscriptions.values()]) {
      this.endSubscription(subscription);
    }
    this.subscriptions.clear();
    this.streamQueue.length = 0;

    // Subscriptions were ended above; their pumps unblock on the next frame
    // boundary or writer failure. Wait for them and for in-flight handlers
    // before closing the writer so no pump can outlive the runtime. A bounded
    // drain keeps a wedged parent pipe from turning shutdown into a hang;
    // forced close rejects pending writes and lets disposal proceed.
    const drain = Promise.allSettled([...this.inFlight, ...this.pumps]);
    const flushed = await settleWithin(drain, this.drainTimeoutMs);
    this.writer.close();
    if (!flushed) await Promise.allSettled([...this.inFlight, ...this.pumps]);
    this.stopResolve();
    return this.stopped;
  }

  private accept(message: RpcMessage): void {
    if (!isRpcRequest(message)) return; // responses from a client are ignored
    if (!this.running && message.method !== RPC_METHODS.shutdown) {
      void this.sendError(message.id, violetteError("INTERNAL_ERROR", "sidecar is shutting down"));
      return;
    }
    if (this.inFlight.size >= this.maxConcurrentRequests) {
      void this.sendError(
        message.id,
        violetteError("BACKPRESSURE", "too many concurrent requests", {
          details: { maxConcurrentRequests: this.maxConcurrentRequests },
        }),
      );
      return;
    }
    const work = this.handle(message)
      .catch((error: unknown) => this.sendError(message.id, toVioletteError(error)))
      .catch(() => undefined) // output already closed; nothing left to report
      .finally(() => {
        this.inFlight.delete(work);
      });
    this.inFlight.add(work);
  }

  private async handle(message: RpcRequest): Promise<void> {
    switch (message.method) {
      case RPC_METHODS.initialize: {
        this.assertInitializeVersions(message.params);
        const headSeq = await this.runtime.transport.headSeq();
        const result: InitializeResult = {
          contractVersion: CONTRACT_VERSION,
          protocolVersion: RPC_PROTOCOL_VERSION,
          sessionId: randomUUID(),
          projectId: this.runtime.scope.projectId,
          taskId: this.runtime.scope.taskId,
          branchId: this.runtime.scope.branchId,
          headSeq,
          runState: this.runtime.core.runState(),
          runId: this.runtime.core.runId(),
          provider: this.runtime.provider ?? {
            configured: false,
            providerId: null,
            model: null,
            transport: null,
          },
          methods: Object.values(RPC_METHODS),
          runtime: {
            pid: process.pid,
            nodeVersion: process.version,
            electron: process.versions.electron ?? null,
            platform: process.platform,
          },
        };
        await this.sendSuccess(message.id, result);
        return;
      }
      case RPC_METHODS.ping:
        await this.sendSuccess(message.id, {
          ok: true,
          contractVersion: CONTRACT_VERSION,
        });
        return;
      case RPC_METHODS.shutdown:
        await this.sendSuccess(message.id, { ok: true });
        // Defer the drain until this request leaves the in-flight set;
        // awaiting stop() here would wait on itself.
        setImmediate(() => {
          void this.stop();
        });
        return;
      case RPC_METHODS.command: {
        const envelope = extractEnvelope(message.params);
        const validation = validateCommandEnvelope(envelope);
        if (!validation.ok) {
          // The frozen mapping names the specific code (F12/RPC-6).
          throw eventEnvelopeError(envelope, validation.issues);
        }
        this.assertScope(envelope as CommandEnvelope);
        const result = await this.dispatch(envelope as CommandEnvelope);
        await this.sendSuccess(message.id, result ?? { ok: true });
        return;
      }
      case RPC_METHODS.subscribe: {
        const afterSeq = extractAfterSeq(message.params);
        const subscriptionId = randomUUID();
        let cancelResolve!: () => void;
        const cancel = new Promise<void>((resolve) => {
          cancelResolve = resolve;
        });
        const subscription: Subscription = {
          id: subscriptionId,
          afterSeq,
          iterator: null,
          running: true,
          cancel,
          cancelResolve,
        };
        this.subscriptions.set(subscriptionId, subscription);
        await this.sendSuccess(message.id, { subscriptionId, afterSeq });
        const pump = this.pump(subscription).finally(() => {
          this.pumps.delete(pump);
        });
        this.pumps.add(pump);
        return;
      }
      case RPC_METHODS.unsubscribe: {
        const subscriptionId = extractSubscriptionId(message.params);
        const subscription = this.subscriptions.get(subscriptionId);
        if (subscription === undefined) {
          throw violetteError("INVALID_PARAMS", "unknown subscriptionId", {
            details: { subscriptionId },
          });
        }
        this.endSubscription(subscription);
        this.subscriptions.delete(subscriptionId);
        await this.sendSuccess(message.id, { unsubscribed: true, subscriptionId });
        return;
      }
      default:
        throw violetteError("METHOD_NOT_FOUND", `unknown method ${message.method}`);
    }
  }

  private async dispatch(envelope: CommandEnvelope): Promise<unknown> {
    const commandId = envelope.commandId;
    switch (envelope.type) {
      case "command.task.start": {
        const payload: unknown = envelope.payload;
        return this.runtime.core.startTask({
          objective: requireString(payload, "objective"),
          message: requireString(payload, "message"),
          commandId,
        });
      }
      case "command.run.cancel": {
        const payload: unknown = envelope.payload;
        return this.runtime.core.cancel({
          reason: optionalNullableString(payload, "reason"),
          commandId,
        });
      }
      case "command.tool.propose": {
        const payload: unknown = envelope.payload;
        const toolName = field(payload, "toolName");
        if (!isToolName(toolName)) {
          // TOOL-1: only read/write/edit exist; bash and friends never reach
          // the runtime.
          throw violetteError("TOOL_NOT_ALLOWED", "the only tools are read, write, and edit", {
            details: { toolName: String(toolName) },
          });
        }
        return this.runtime.core.propose({
          toolName,
          args: field(payload, "arguments"),
          commandId,
        });
      }
      case "command.tool.decide": {
        const payload: unknown = envelope.payload;
        const decision = field(payload, "decision");
        if (decision !== "approve" && decision !== "deny") {
          throw invalidParams("decision must be approve or deny");
        }
        return this.runtime.core.decide({
          toolCallId: requireString(payload, "toolCallId"),
          proposalHash: requireSha(payload, "proposalHash"),
          decision,
          approvalId: optionalNullableString(payload, "approvalId"),
          reason: optionalNullableString(payload, "reason"),
          commandId,
        });
      }
      case "command.tool.execute": {
        const payload: unknown = envelope.payload;
        return this.runtime.core.execute({
          toolCallId: requireString(payload, "toolCallId"),
          proposalHash: requireSha(payload, "proposalHash"),
          commandId,
        });
      }
      case "command.tool.reconcile": {
        const payload: unknown = envelope.payload;
        const resolution = field(payload, "resolution");
        if (resolution !== "applied" && resolution !== "not_applied") {
          throw invalidParams("resolution must be applied or not_applied");
        }
        return this.runtime.core.reconcile({
          toolCallId: requireString(payload, "toolCallId"),
          resolution,
          decisionId: requireString(payload, "decisionId"),
          note: optionalNullableString(payload, "note"),
          commandId,
        });
      }
      case "command.session.note": {
        const payload: unknown = envelope.payload;
        if (field(payload, "noteType") !== "session_summary") {
          throw invalidParams("noteType must be session_summary");
        }
        return this.runtime.core.appendSessionSummary({
          summary: requireString(payload, "summary"),
          commandId,
        });
      }
      default:
        // The envelope validator already rejected unknown types; this is a
        // type-narrowing guard, not a wire path.
        throw violetteError("METHOD_NOT_FOUND", "unsupported command type");
    }
  }

  private async pump(subscription: Subscription): Promise<void> {
    let last = subscription.afterSeq;
    try {
      subscription.iterator = this.runtime.transport.subscribe(subscription.afterSeq)[
        Symbol.asyncIterator
      ]();
      for (;;) {
        if (!subscription.running) return;
        const iterator = subscription.iterator;
        if (iterator === null) return;
        const next = await Promise.race([
          iterator.next(),
          subscription.cancel.then(() => ({ done: true as const, value: undefined })),
        ]);
        if (next.done === true || next.value === undefined) {
          if (subscription.running) {
            await this.notify(SUBSCRIPTION_ENDED, { subscriptionId: subscription.id });
          }
          return;
        }
        const event = next.value;
        if (event.seq <= last) continue; // duplicate suppression
        if (event.seq !== last + 1) {
          throw violetteError("EVENT_GAP", "live event arrived out of order", {
            details: { expectedSeq: last + 1, receivedSeq: event.seq },
          });
        }
        last = event.seq;
        if (!subscription.running) return;
        await this.writer.write({
          jsonrpc: "2.0",
          method: RPC_METHODS.event,
          params: {
            subscriptionId: subscription.id,
            event: event as unknown as JsonValue,
          } as JsonValue,
        });
      }
    } catch (error) {
      const normalized = toVioletteError(error);
      if (!subscription.running) return;
      // Enrich BACKPRESSURE with this pump's last delivered seq even if the
      // transport reported its own (they agree by construction).
      const payload: JsonObject = {
        subscriptionId: subscription.id,
        error: {
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
          details: {
            ...(normalized.details ?? {}),
            lastDeliveredSeq: last,
          },
        } as unknown as JsonValue,
      };
      await this.notify(SUBSCRIPTION_FAILED, payload).catch(() => undefined);
    } finally {
      this.subscriptions.delete(subscription.id);
    }
  }

  private endSubscription(subscription: Subscription): void {
    subscription.running = false;
    subscription.cancelResolve();
    if (subscription.iterator !== null) {
      // Best effort: an async generator suspended on its internal queue
      // resolves return() only when that queue yields.
      void subscription.iterator.return?.().catch(() => undefined);
    }
  }

  private async notify(method: string, params: JsonValue): Promise<void> {
    await this.writer.write({ jsonrpc: "2.0", method, params });
  }

  private async sendSuccess(id: string | number, result: unknown): Promise<void> {
    try {
      await this.writer.write({
        jsonrpc: "2.0",
        id,
        result: result as JsonValue,
      });
    } catch (error) {
      // A result too large for one frame becomes a typed failure rather than
      // a silently missing response.
      await this.sendError(id, toVioletteError(error)).catch(() => undefined);
    }
  }

  private async sendError(id: string | number | null, error: VioletteError): Promise<void> {
    await this.writer.write(rpcErrorResponse(id, error));
  }

  private assertInitializeVersions(params: JsonValue | undefined): void {
    if (params === undefined) return;
    if (typeof params !== "object" || params === null || Array.isArray(params)) {
      throw invalidParams("initialize params must be an object");
    }
    const record = params as Record<string, unknown>;
    const contractVersion = record["contractVersion"];
    if (contractVersion !== undefined && contractVersion !== CONTRACT_VERSION) {
      throw violetteError("SCHEMA_VERSION_UNSUPPORTED", "unsupported contract version", {
        details: { expected: CONTRACT_VERSION, received: String(contractVersion) },
      });
    }
    const protocolVersion = record["protocolVersion"];
    if (protocolVersion !== undefined && protocolVersion !== RPC_PROTOCOL_VERSION) {
      throw violetteError("SCHEMA_VERSION_UNSUPPORTED", "unsupported RPC protocol version", {
        details: { expected: RPC_PROTOCOL_VERSION, received: String(protocolVersion) },
      });
    }
  }

  private assertScope(envelope: CommandEnvelope): void {
    const scope: RuntimeScope = this.runtime.scope;
    if (!isSlugId(envelope.projectId) || envelope.projectId !== scope.projectId) {
      throw invalidParams("command projectId is not this host's project");
    }
    if (!isSlugId(envelope.taskId) || envelope.taskId !== scope.taskId) {
      throw invalidParams("command taskId is not this host's task");
    }
  }
}

function extractEnvelope(params: JsonValue | undefined): unknown {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw invalidParams("violette/command requires { envelope }");
  }
  const envelope = (params as Record<string, unknown>)["envelope"];
  if (typeof envelope !== "object" || envelope === null) {
    throw invalidParams("violette/command requires { envelope }");
  }
  return envelope;
}

function extractAfterSeq(params: JsonValue | undefined): number {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw invalidParams("violette/subscribe requires { afterSeq }");
  }
  const afterSeq = (params as Record<string, unknown>)["afterSeq"];
  if (typeof afterSeq !== "number" || !Number.isSafeInteger(afterSeq) || afterSeq < -1) {
    throw invalidParams("afterSeq must be an integer >= -1");
  }
  return afterSeq;
}

function extractSubscriptionId(params: JsonValue | undefined): string {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw invalidParams("violette/unsubscribe requires { subscriptionId }");
  }
  const subscriptionId = (params as Record<string, unknown>)["subscriptionId"];
  if (typeof subscriptionId !== "string" || subscriptionId.length === 0) {
    throw invalidParams("subscriptionId must be a non-empty string");
  }
  return subscriptionId;
}

function invalidParams(message: string, details?: JsonObject): VioletteError {
  return violetteError("INVALID_PARAMS", message, details === undefined ? {} : { details });
}

function field(payload: unknown, name: string): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw invalidParams("payload must be an object");
  }
  return (payload as Record<string, unknown>)[name];
}

function requireString(payload: unknown, name: string): string {
  const value = field(payload, name);
  if (typeof value !== "string") {
    throw invalidParams(`${name} must be a string`, { field: name });
  }
  return value;
}

function requireNullableString(payload: unknown, name: string): string | null {
  const value = field(payload, name);
  if (value !== null && typeof value !== "string") {
    throw invalidParams(`${name} must be a string or null`, { field: name });
  }
  return value;
}

/** A frozen optional field: absent means null, never an invalid value. */
function optionalNullableString(payload: unknown, name: string): string | null {
  if (field(payload, name) === undefined) return null;
  return requireNullableString(payload, name);
}

function requireSha(payload: unknown, name: string): string {
  const value = field(payload, name);
  if (!isSha256Hex(value)) {
    throw invalidParams(`${name} must be sha256 hex`, { field: name });
  }
  return value;
}

function toVioletteError(error: unknown): VioletteError {
  if (isVioletteError(error)) return error;
  return violetteError(
    "INTERNAL_ERROR",
    error instanceof Error ? error.message : String(error),
  );
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Event types that end a run. Kept here so the SDK and tests agree. */
export const TERMINAL_RUN_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "run.completed",
  "run.cancelled",
  "run.failed",
]);
