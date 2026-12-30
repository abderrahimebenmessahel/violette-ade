import { randomUUID } from "node:crypto";
import type {
  CommandEnvelope,
  CommandPayloads,
  CommandToolArguments,
  CommandType,
  EventEnvelope,
  EventType,
  JsonValue,
  VioletteError,
  RpcErrorResponse,
  RpcMessage,
  RunState,
  StreamFrame,
  ToolArguments,
  ToolName,
} from "@violette/contracts";
import {
  LATEST_CONTRACT_VERSION,
  JsonLineDecoder,
  RPC_METHODS,
  RPC_PROTOCOL_VERSION,
  buildCommandEnvelope,
  encodeRpcMessage,
  eventEnvelopeError,
  isEventType,
  isSupportedContractVersion,
  isVioletteError,
  isRpcResponse,
  violetteError,
  validateCommandEnvelope,
} from "@violette/contracts";
import { SidecarSubscription } from "./subscription.ts";
import type { SidecarIo } from "./transport.ts";

const SUBSCRIPTION_FAILED = "violette/subscription_failed";
const SUBSCRIPTION_ENDED = "violette/subscription_ended";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_QUEUED_EVENTS = 2_048;
const DEFAULT_STDERR_LIMIT = 16 * 1024;

const TERMINAL_RUN_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "run.completed",
  "run.cancelled",
  "run.failed",
]);

export interface InitializeResult {
  contractVersion: string;
  protocolVersion: string;
  sessionId: string;
  projectId: string;
  taskId: string;
  branchId: string;
  headSeq: number;
  runState: RunState;
  /**
   * Additive field reported by the A3 sidecar (absent on the reference
   * server). It lets a reconnecting backend resume the run without replaying
   * rows it did not retain.
   */
  runId?: string | null;
  methods: string[];
  /**
   * Additive provider status reported by the A3 sidecar. Absent on the
   * reference server; never a frozen wire schema.
   */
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

export interface TaskStartResult {
  runId: string;
  replayed?: boolean;
  seq?: number;
  [key: string]: unknown;
}

export type CommandResult = Record<string, unknown>;

export interface CommandMeta {
  commandId?: string;
  causationId?: string | null;
  correlationId?: string | null;
}

export interface ReconnectResult {
  initialize: InitializeResult;
  /** New subscriptions keyed by the previous subscription id. */
  resubscribed: ReadonlyMap<string, SidecarSubscription>;
}

export type SidecarState = "attached" | "disconnected" | "closed";

export interface SidecarClientOptions {
  requestTimeoutMs?: number;
  maxQueuedEvents?: number;
  maxFrameBytes?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => string;
}

interface PendingEntry {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: VioletteError) => void;
  timer: NodeJS.Timeout;
}

interface TerminalWaiter {
  runId: string;
  resolve: (event: EventEnvelope) => void;
  reject: (error: VioletteError) => void;
  timer: NodeJS.Timeout;
}

/**
 * Typed client for the Violette ADE sidecar boundary.
 *
 * It maps exactly to the frozen JSON-RPC methods and event schemas. It never
 * allocates durable `seq` values, never invents a second wire protocol, and
 * never uses `$/cancelRequest`: cancellation is the durable
 * `command.run.cancel` command (RPC-3/RPC-4).
 */
export class SidecarClient {
  private io: SidecarIo | null = null;
  private decoder: JsonLineDecoder;
  private readonly pending = new Map<string | number, PendingEntry>();
  private readonly active = new Map<string, SidecarSubscription>();
  private readonly orphanEvents = new Map<string, EventEnvelope[]>();
  private readonly terminals = new Map<string, EventEnvelope>();
  private readonly terminalWaiters: TerminalWaiter[] = [];
  private readonly protocolErrors: VioletteError[] = [];
  private readonly streamListeners = new Set<(frame: StreamFrame) => void>();
  private initialized: InitializeResult | null = null;
  private requestedContractVersion: string | undefined;
  private activeRunId: string | null = null;
  private nextId = 1;
  private stateValue: SidecarState = "attached";
  private stderrBuffer = "";
  private reconnecting = false;
  private readonly requestTimeoutMs: number;
  private readonly defaultMaxQueuedEvents: number;
  private readonly maxFrameBytes: number;
  private readonly now: () => string;

  private readonly onStdout = (chunk: string | Uint8Array): void => {
    for (const event of this.decoder.push(chunk)) {
      if (event.kind === "error") {
        this.protocolErrors.push(event.error);
        if (this.protocolErrors.length > 32) this.protocolErrors.shift();
        continue;
      }
      this.accept(event.value);
    }
  };

  private readonly onStderr = (chunk: string | Uint8Array): void => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    this.stderrBuffer = (this.stderrBuffer + text).slice(-DEFAULT_STDERR_LIMIT);
  };

  private readonly onProcessGone = (): void => {
    this.disconnect("sidecar process exited");
  };

  private readonly onProcessError = (...args: unknown[]): void => {
    const error = args[0];
    this.disconnect(
      error instanceof Error ? `sidecar process error: ${error.message}` : "sidecar process error",
    );
  };

  private readonly onStreamError = (...args: unknown[]): void => {
    const error = args[0];
    this.disconnect(error instanceof Error ? `sidecar stream error: ${error.message}` : "sidecar stream error");
  };

  private constructor(io: SidecarIo, options: SidecarClientOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.defaultMaxQueuedEvents = options.maxQueuedEvents ?? DEFAULT_MAX_QUEUED_EVENTS;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.now = options.now ?? (() => new Date().toISOString());
    this.decoder = new JsonLineDecoder({ maxFrameBytes: this.maxFrameBytes });
    this.attachIo(io);
  }

  static attach(io: SidecarIo, options: SidecarClientOptions = {}): SidecarClient {
    return new SidecarClient(io, options);
  }

  get state(): SidecarState {
    return this.stateValue;
  }

  get pid(): number | undefined {
    return this.io?.pid;
  }

  get session(): InitializeResult | null {
    return this.initialized;
  }

  get runId(): string | null {
    return this.activeRunId;
  }

  /** Diagnostics only; never logs file or credential content. */
  stderrText(): string {
    return this.stderrBuffer;
  }

  protocolErrorLog(): readonly VioletteError[] {
    return this.protocolErrors;
  }

  activeSubscriptions(): readonly SidecarSubscription[] {
    return [...this.active.values()];
  }

  /**
   * Version negotiation + session establishment. Multiple logical sessions on
   * one pipe are permitted (RPC-8).
   */
  async initialize(
    params: { contractVersion?: string; protocolVersion?: string } = {},
  ): Promise<InitializeResult> {
    const requestedContractVersion =
      params.contractVersion ?? this.requestedContractVersion ?? LATEST_CONTRACT_VERSION;
    this.requestedContractVersion = requestedContractVersion;
    const raw = await this.requestInternal<unknown>(RPC_METHODS.initialize, {
      contractVersion: requestedContractVersion,
      protocolVersion: params.protocolVersion ?? RPC_PROTOCOL_VERSION,
      client: { name: "@violette/client-sdk", version: "0.1.0" },
    });
    const result = parseInitializeResult(raw);
    if (!isSupportedContractVersion(result.contractVersion)) {
      throw violetteError("SCHEMA_VERSION_UNSUPPORTED", "sidecar reported an unsupported contract version", {
        details: {
          requested: requestedContractVersion,
          received: result.contractVersion,
        },
      });
    }
    this.initialized = result;
    this.activeRunId = typeof result.runId === "string" ? result.runId : null;
    return result;
  }

  ping(): Promise<{ ok: boolean; contractVersion: string }> {
    return this.request(RPC_METHODS.ping, {});
  }

  /**
   * Send one frozen command envelope. The envelope is validated locally with
   * the same validator the sidecar uses at receipt; a rejected envelope is
   * never put on the wire.
   */
  async command<T = CommandResult>(envelope: CommandEnvelope): Promise<T> {
    const validation = validateCommandEnvelope(envelope);
    if (!validation.ok) {
      throw eventEnvelopeError(envelope, validation.issues);
    }
    return this.requestInternal<T>(RPC_METHODS.command, {
      envelope: envelope as unknown as JsonValue,
    });
  }

  /** Raw JSON-RPC request for diagnostics. Prefer the typed helpers. */
  request<T = JsonValue>(
    method: string,
    params?: JsonValue,
    timeoutMs?: number,
  ): Promise<T> {
    return this.requestInternal<T>(
      method,
      params,
      timeoutMs === undefined ? {} : { timeoutMs },
    );
  }

  // ------------------------------------------------------------- commands

  async startTask(
    input: { objective: string; message: string } & CommandMeta,
  ): Promise<TaskStartResult> {
    const envelope = this.build("command.task.start", {
      objective: input.objective,
      message: input.message,
    }, null, input);
    const result = await this.command<TaskStartResult>(envelope);
    if (result !== null && typeof result === "object" && typeof result.runId === "string") {
      this.activeRunId = result.runId;
    }
    return result;
  }

  async cancelRun(
    input: ({ runId?: string; reason?: string | null } & CommandMeta) = {},
  ): Promise<CommandResult> {
    const envelope = this.build(
      "command.run.cancel",
      { reason: input.reason ?? null },
      this.requireRunId(input.runId),
      input,
    );
    return this.command<CommandResult>(envelope);
  }

  async proposeTool(
    input: {
      toolName: ToolName;
      arguments: ToolArguments | CommandToolArguments;
      runId?: string;
    } & CommandMeta,
  ): Promise<CommandResult> {
    const envelope = this.build(
      "command.tool.propose",
      {
        toolName: input.toolName,
        arguments: input.arguments as ToolArguments,
      },
      this.requireRunId(input.runId),
      input,
    );
    return this.command<CommandResult>(envelope);
  }

  async decideTool(
    input: {
      toolCallId: string;
      proposalHash: string;
      decision: "approve" | "deny";
      approvalId?: string | null;
      reason?: string | null;
      runId?: string;
    } & CommandMeta,
  ): Promise<CommandResult> {
    const envelope = this.build(
      "command.tool.decide",
      {
        toolCallId: input.toolCallId,
        proposalHash: input.proposalHash,
        decision: input.decision,
        approvalId: input.approvalId ?? null,
        reason: input.reason ?? null,
      },
      this.requireRunId(input.runId),
      input,
    );
    return this.command<CommandResult>(envelope);
  }

  async executeTool(
    input: { toolCallId: string; proposalHash: string; runId?: string } & CommandMeta,
  ): Promise<CommandResult> {
    const envelope = this.build(
      "command.tool.execute",
      { toolCallId: input.toolCallId, proposalHash: input.proposalHash },
      this.requireRunId(input.runId),
      input,
    );
    return this.command<CommandResult>(envelope);
  }

  async reconcileTool(
    input: {
      toolCallId: string;
      resolution: "applied" | "not_applied";
      decisionId: string;
      note?: string | null;
      runId?: string;
    } & CommandMeta,
  ): Promise<CommandResult> {
    const envelope = this.build(
      "command.tool.reconcile",
      {
        toolCallId: input.toolCallId,
        resolution: input.resolution,
        decisionId: input.decisionId,
        note: input.note ?? null,
      },
      this.requireRunId(input.runId),
      input,
    );
    return this.command<CommandResult>(envelope);
  }

  async appendSessionNote(
    input: { summary: string; runId?: string } & CommandMeta,
  ): Promise<CommandResult> {
    const envelope = this.build(
      "command.session.note",
      { noteType: "session_summary", summary: input.summary },
      this.requireRunId(input.runId),
      input,
    );
    return this.command<CommandResult>(envelope);
  }

  // --------------------------------------------------------- subscriptions

  /** Subscribe to ephemeral StreamFrames. Durable events never arrive here. */
  onStream(listener: (frame: StreamFrame) => void): () => void {
    this.streamListeners.add(listener);
    return () => {
      this.streamListeners.delete(listener);
    };
  }

  async subscribe(
    afterSeq = -1,
    options: { maxQueuedEvents?: number } = {},
  ): Promise<SidecarSubscription> {
    return this.openSubscription(afterSeq, options.maxQueuedEvents ?? this.defaultMaxQueuedEvents);
  }

  async unsubscribe(subscription: SidecarSubscription | string): Promise<void> {
    const resolved =
      typeof subscription === "string" ? this.active.get(subscription) : subscription;
    if (resolved === undefined) {
      throw violetteError("INVALID_PARAMS", "unknown subscription", {
        details: { subscriptionId: typeof subscription === "string" ? subscription : "ended" },
      });
    }
    this.active.delete(resolved.id);
    resolved.end();
    if (this.stateValue !== "attached") return;
    try {
      await this.requestInternal(RPC_METHODS.unsubscribe, {
        subscriptionId: resolved.id,
      }, { timeoutMs: 5_000 });
    } catch (error) {
      // An already-removed server subscription is not an error for the caller.
      if (isVioletteError(error) && error.code === "INVALID_PARAMS") return;
      throw error;
    }
  }

  /**
   * Resynchronize a failed or lagging subscription from its last consumed seq.
   * Used after `BACKPRESSURE` or a client-side overflow.
   */
  async resync(subscription: SidecarSubscription): Promise<SidecarSubscription> {
    const replacement = await this.openSubscription(
      subscription.lastSeq,
      subscription.maxQueuedEvents,
    );
    this.active.delete(subscription.id);
    subscription.end();
    if (this.stateValue === "attached") {
      void this.requestInternal(
        RPC_METHODS.unsubscribe,
        { subscriptionId: subscription.id },
        { timeoutMs: 2_000 },
      ).catch(() => undefined);
    }
    return replacement;
  }

  /**
   * Reattach the client to a fresh sidecar process. Pending commands are
   * rejected as `COMMAND_OUTCOME_UNKNOWN` (never re-executed), subscriptions
   * are re-established from their last consumed seq, and the terminal-event
   * history is retained.
   */
  async reconnect(io: SidecarIo): Promise<ReconnectResult> {
    if (this.stateValue === "attached") {
      throw violetteError("INVALID_PARAMS", "client is already attached");
    }
    if (this.reconnecting) {
      throw violetteError("INVALID_PARAMS", "reconnect is already in progress");
    }
    this.reconnecting = true;
    const created: SidecarSubscription[] = [];
    try {
      this.detachIo();
      this.decoder = new JsonLineDecoder({ maxFrameBytes: this.maxFrameBytes });
      this.attachIo(io);
      this.stateValue = "attached";
      const initialize = await this.initialize();

      const previousSubscriptions = [...this.active.values()];
      const resubscribed = new Map<string, SidecarSubscription>();
      for (const previous of previousSubscriptions) {
        const next = await this.openSubscription(previous.lastSeq, previous.maxQueuedEvents);
        created.push(next);
        resubscribed.set(previous.id, next);
      }
      for (const previous of previousSubscriptions) {
        this.active.delete(previous.id);
        previous.end();
      }
      return { initialize, resubscribed };
    } catch (error) {
      for (const subscription of created) {
        this.active.delete(subscription.id);
        subscription.end();
      }
      this.disconnect("sidecar reconnect failed");
      throw error;
    } finally {
      this.reconnecting = false;
    }
  }

  // -------------------------------------------------------------- terminal

  /**
   * Resolve when a run reaches a terminal state. Without `runId`, uses the
   * client's current run. A run terminal is observed from a subscription; this
   * method does not fabricate state.
   */
  waitForRunTerminal(
    runId?: string,
    options: { timeoutMs?: number } = {},
  ): Promise<EventEnvelope> {
    let resolvedRunId: string;
    try {
      resolvedRunId = this.requireRunId(runId);
    } catch (error) {
      return Promise.reject(error);
    }
    const existing = this.terminals.get(resolvedRunId);
    if (existing !== undefined) return Promise.resolve(existing);
    if (this.stateValue !== "attached") {
      return Promise.reject(violetteError("INTERNAL_ERROR", "sidecar is not attached"));
    }
    return new Promise<EventEnvelope>((resolve, reject) => {
      let waiter: TerminalWaiter | null = null;
      const timer = setTimeout(() => {
        if (waiter !== null) {
          const index = this.terminalWaiters.indexOf(waiter);
          if (index >= 0) this.terminalWaiters.splice(index, 1);
        }
        reject(
          violetteError("INTERNAL_ERROR", "timed out waiting for the run terminal state", {
            details: { runId: resolvedRunId },
          }),
        );
      }, options.timeoutMs ?? this.requestTimeoutMs);
      waiter = { runId: resolvedRunId, resolve, reject, timer };
      this.terminalWaiters.push(waiter);
    });
  }

  /** Shut the sidecar down cleanly, then detach. */
  async shutdown(): Promise<void> {
    if (this.stateValue !== "attached") {
      await this.close();
      return;
    }
    try {
      await this.request(RPC_METHODS.shutdown, {}, 5_000);
    } catch {
      // The process may already be gone; `close` still detaches.
    }
    await this.close();
  }

  /** Detach without a shutdown request. Ends subscriptions and local state. */
  async close(): Promise<void> {
    if (this.stateValue === "closed") return;
    this.stateValue = "closed";
    const io = this.io;
    this.detachIo();
    const cause = violetteError("INTERNAL_ERROR", "client is closed");
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(
        entry.method === RPC_METHODS.command
          ? violetteError(
              "COMMAND_OUTCOME_UNKNOWN",
              "the client closed before the command outcome was reported",
              { details: { method: entry.method } },
            )
          : cause,
      );
    }
    for (const subscription of this.active.values()) {
      if (!subscription.isEnded) subscription.end();
    }
    this.active.clear();
    for (const waiter of this.terminalWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(cause);
    }
    io?.stdin.end?.();
  }

  // -------------------------------------------------------------- internals

  private build<TType extends CommandType>(
    type: TType,
    payload: CommandPayloads[TType],
    runId: string | null,
    meta: CommandMeta,
  ): CommandEnvelope<TType> {
    if (this.initialized === null) {
      throw violetteError("INVALID_PARAMS", "initialize() must complete before building a command");
    }
    return buildCommandEnvelope({
      type,
      payload,
      commandId: meta.commandId ?? randomUUID(),
      projectId: this.initialized.projectId,
      taskId: this.initialized.taskId,
      runId,
      timestamp: this.now(),
      causationId: meta.causationId ?? null,
      correlationId: meta.correlationId ?? null,
      schemaVersion: this.initialized.contractVersion,
    });
  }

  private requireRunId(runId?: string): string {
    const resolved = runId ?? this.activeRunId;
    if (typeof resolved !== "string" || resolved.length === 0) {
      throw violetteError(
        "INVALID_PARAMS",
        "runId is required: start a task first or pass runId explicitly",
      );
    }
    return resolved;
  }

  private openSubscription(
    afterSeq: number,
    maxQueuedEvents: number,
  ): Promise<SidecarSubscription> {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < -1) {
      return Promise.reject(violetteError("INVALID_PARAMS", "afterSeq must be an integer >= -1"));
    }
    return this.requestInternal<SidecarSubscription>(
      RPC_METHODS.subscribe,
      { afterSeq },
      {
        transform: (value) => {
          const result = asRecord(value);
          const subscriptionId = result?.["subscriptionId"];
          if (typeof subscriptionId !== "string" || subscriptionId.length === 0) {
            throw violetteError("INTERNAL_ERROR", "sidecar returned an invalid subscribe result");
          }
          let subscription!: SidecarSubscription;
          subscription = new SidecarSubscription({
            id: subscriptionId,
            afterSeq,
            maxQueuedEvents,
            onOverflow: (overflowed) => {
              // Stop the server pump so a slow consumer cannot keep buffering.
              void this.requestInternal(
                RPC_METHODS.unsubscribe,
                { subscriptionId: overflowed.id },
                { timeoutMs: 2_000 },
              ).catch(() => undefined);
            },
          });
          const orphans = this.orphanEvents.get(subscriptionId);
          if (orphans !== undefined) {
            this.orphanEvents.delete(subscriptionId);
            for (const event of orphans) subscription.push(event);
          }
          this.active.set(subscriptionId, subscription);
          return subscription;
        },
      },
    );
  }

  private requestInternal<T>(
    method: string,
    params: JsonValue | undefined,
    config: {
      timeoutMs?: number;
      transform?: (value: unknown) => T;
    } = {},
  ): Promise<T> {
    if (this.stateValue !== "attached" || this.io === null) {
      return Promise.reject(
        violetteError("INTERNAL_ERROR", "client is not attached to a sidecar", {
          details: { method },
        }),
      );
    }
    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = config.timeoutMs ?? this.requestTimeoutMs;
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.timeoutError(method));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        timer,
        resolve: (value) => {
          try {
            resolve(config.transform === undefined ? (value as T) : config.transform(value));
          } catch (error) {
            reject(
              isVioletteError(error)
                ? error
                : violetteError(
                    "INTERNAL_ERROR",
                    error instanceof Error ? error.message : String(error),
                  ),
            );
          }
        },
        reject,
      });
    });

    const message: RpcMessage = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };
    void this.writeFrame(message).catch((error: unknown) => {
      const entry = this.pending.get(id);
      if (entry === undefined) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(toVioletteError(error));
    });
    return promise;
  }

  private async writeFrame(message: RpcMessage): Promise<void> {
    const io = this.io;
    if (io === null || this.stateValue !== "attached") {
      throw violetteError("INTERNAL_ERROR", "client is not attached to a sidecar");
    }
    const line = encodeRpcMessage(message, this.maxFrameBytes);
    const accepted = io.stdin.write(line);
    if (!accepted && typeof io.stdin.once === "function") {
      await new Promise<void>((resolve) => {
        io.stdin.once?.("drain", resolve);
      });
    }
  }

  private accept(message: RpcMessage): void {
    const id = (message as { id?: unknown }).id;
    const isResponse =
      (typeof id === "string" || typeof id === "number") && isRpcResponse(message);
    if (isResponse && "id" in message) {
      const responseId = message.id;
      if (responseId === null) return;
      const entry = this.pending.get(responseId);
      if (entry === undefined) return;
      this.pending.delete(responseId);
      clearTimeout(entry.timer);
      if ("error" in message) {
        entry.reject(rpcErrorToVioletteError(message.error));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (!("method" in message) || typeof message.method !== "string") return;
    const params = message.params;
    switch (message.method) {
      case RPC_METHODS.event: {
        const record = asRecord(params);
        const subscriptionId = record?.["subscriptionId"];
        const event = record?.["event"];
        // Ephemeral frames share the notification but never the durable path:
        // no seq, no subscription, no replay.
        if (isStreamFrame(event)) {
          for (const listener of this.streamListeners) {
            try {
              listener(event);
            } catch {
              // A listener cannot break the protocol reader.
            }
          }
          return;
        }
        if (typeof subscriptionId !== "string" || !isEventEnvelopeShape(event)) return;
        this.observeEvent(event);
        const subscription = this.active.get(subscriptionId);
        if (subscription === undefined) {
          this.bufferOrphan(subscriptionId, event);
          return;
        }
        subscription.push(event);
        return;
      }
      case SUBSCRIPTION_FAILED: {
        const record = asRecord(params);
        const subscriptionId = record?.["subscriptionId"];
        if (typeof subscriptionId !== "string") return;
        const subscription = this.active.get(subscriptionId);
        if (subscription === undefined) return;
        subscription.fail(rpcErrorToVioletteError(record?.["error"]));
        return;
      }
      case SUBSCRIPTION_ENDED: {
        const record = asRecord(params);
        const subscriptionId = record?.["subscriptionId"];
        if (typeof subscriptionId !== "string") return;
        this.active.get(subscriptionId)?.end();
        return;
      }
      default:
        return; // forward-compatible: unknown notifications are ignored
    }
  }

  private observeEvent(event: EventEnvelope): void {
    if (event.type === "run.started" && typeof event.runId === "string") {
      this.activeRunId = event.runId;
      return;
    }
    if (!TERMINAL_RUN_EVENT_TYPES.has(event.type) || typeof event.runId !== "string") return;
    this.terminals.set(event.runId, event);
    if (this.activeRunId === event.runId) this.activeRunId = null;
    for (const waiter of [...this.terminalWaiters]) {
      if (waiter.runId !== event.runId) continue;
      this.terminalWaiters.splice(this.terminalWaiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    }
  }

  private bufferOrphan(subscriptionId: string, event: EventEnvelope): void {
    const buffered = this.orphanEvents.get(subscriptionId) ?? [];
    if (buffered.length >= 64) return;
    buffered.push(event);
    this.orphanEvents.set(subscriptionId, buffered);
    if (this.orphanEvents.size > 256) {
      const oldest = this.orphanEvents.keys().next().value;
      if (oldest !== undefined) this.orphanEvents.delete(oldest);
    }
  }

  private attachIo(io: SidecarIo): void {
    this.io = io;
    io.stdout.on("data", this.onStdout);
    io.stdout.on("error", this.onStreamError);
    if (io.stderr !== undefined) io.stderr.on("data", this.onStderr);
    io.on("exit", this.onProcessGone);
    io.on("close", this.onProcessGone);
    io.on("error", this.onProcessError);
    this.stateValue = "attached";
  }

  private detachIo(): void {
    const io = this.io;
    if (io === null) return;
    io.stdout.removeListener?.("data", this.onStdout as unknown as (...args: unknown[]) => void);
    io.stdout.removeListener?.("error", this.onStreamError);
    io.stderr?.removeListener?.("data", this.onStderr as unknown as (...args: unknown[]) => void);
    io.removeListener?.("exit", this.onProcessGone);
    io.removeListener?.("close", this.onProcessGone);
    io.removeListener?.("error", this.onProcessError);
    this.io = null;
  }

  private disconnect(message: string): void {
    if (this.stateValue !== "attached") return;
    this.stateValue = "disconnected";
    this.detachIo();
    const lost = violetteError("INTERNAL_ERROR", message);
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(
        entry.method === RPC_METHODS.command
          ? violetteError(
              "COMMAND_OUTCOME_UNKNOWN",
              "the sidecar exited before the command outcome was reported",
              { details: { method: entry.method } },
            )
          : lost,
      );
    }
    for (const subscription of this.active.values()) {
      if (subscription.isEnded) continue;
      subscription.fail(
        violetteError("INTERNAL_ERROR", "sidecar connection lost; reconnect and resync", {
          details: { lastDeliveredSeq: subscription.lastSeq },
        }),
      );
    }
    for (const waiter of this.terminalWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(
        violetteError("INTERNAL_ERROR", "sidecar connection lost before the run terminal state"),
      );
    }
  }

  private timeoutError(method: string): VioletteError {
    if (method === RPC_METHODS.command) {
      return violetteError(
        "COMMAND_OUTCOME_UNKNOWN",
        "the command did not report an outcome before the timeout",
        { details: { method } },
      );
    }
    return violetteError("INTERNAL_ERROR", `RPC request ${method} timed out`, {
      details: { method },
    });
  }
}

function parseInitializeResult(value: unknown): InitializeResult {
  const record = asRecord(value);
  if (
    record === null ||
    typeof record["contractVersion"] !== "string" ||
    typeof record["protocolVersion"] !== "string" ||
    typeof record["sessionId"] !== "string" ||
    typeof record["projectId"] !== "string" ||
    typeof record["taskId"] !== "string" ||
    typeof record["branchId"] !== "string" ||
    typeof record["headSeq"] !== "number" ||
    typeof record["runState"] !== "string" ||
    !Array.isArray(record["methods"])
  ) {
    throw violetteError("INTERNAL_ERROR", "sidecar returned an invalid initialize result");
  }
  const runId = record["runId"];
  if (runId !== undefined && runId !== null && typeof runId !== "string") {
    throw violetteError("INTERNAL_ERROR", "sidecar returned an invalid initialize runId");
  }
  return record as unknown as InitializeResult;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isEventEnvelopeShape(value: unknown): value is EventEnvelope {
  const record = asRecord(value);
  return (
    record !== null &&
    typeof record["eventId"] === "string" &&
    typeof record["seq"] === "number" &&
    Number.isSafeInteger(record["seq"]) &&
    isEventType(record["type"]) &&
    (record["runId"] === null || typeof record["runId"] === "string") &&
    (record["taskId"] === null || typeof record["taskId"] === "string")
  );
}

function rpcErrorToVioletteError(value: unknown): VioletteError {
  if (isVioletteError(value)) return value;
  const candidate = asRecord(value) as
    | (RpcErrorResponse["error"] & {
        data?: { code?: unknown; retryable?: unknown; details?: unknown };
      })
    | null;
  if (candidate !== null && typeof candidate.data?.code === "string") {
    return {
      code: candidate.data.code as VioletteError["code"],
      message:
        typeof candidate.message === "string" && candidate.message.length > 0
          ? candidate.message
          : candidate.data.code,
      retryable: candidate.data.retryable === true,
      ...(asRecord(candidate.data.details) === null
        ? {}
        : { details: asRecord(candidate.data.details) as Record<string, never> }),
    };
  }
  return violetteError("INTERNAL_ERROR", "malformed RPC error object");
}

function toVioletteError(error: unknown): VioletteError {
  if (isVioletteError(error)) return error;
  return violetteError(
    "INTERNAL_ERROR",
    error instanceof Error ? error.message : String(error),
  );
}

const STREAM_FRAME_TYPES = new Set(["provider.delta", "provider.tool_call", "tool.progress"]);

/** Shape guard for an ephemeral StreamFrame (no durable seq). */
export function isStreamFrame(value: unknown): value is StreamFrame {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record["durable"] === false &&
    typeof record["schemaVersion"] === "string" &&
    typeof record["frameId"] === "string" &&
    typeof record["streamId"] === "string" &&
    Number.isSafeInteger(record["frameSeq"]) &&
    typeof record["type"] === "string" &&
    STREAM_FRAME_TYPES.has(record["type"] as string)
  );
}
