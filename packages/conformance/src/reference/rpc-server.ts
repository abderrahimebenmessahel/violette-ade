import { randomUUID } from "node:crypto";
import {
  CONTRACT_VERSION,
  JsonLineDecoder,
  RPC_METHODS,
  RPC_PROTOCOL_VERSION,
  encodeRpcMessage,
  eventEnvelopeError,
  isVioletteError,
  isRpcRequest,
  violetteError,
  rpcErrorResponse,
  validateCommandEnvelope,
  type CommandEnvelope,
  type EventEnvelope,
  type JsonValue,
  type VioletteError,
  type RpcMessage,
  type RpcRequest,
  type RunCancelPayload,
  type SessionNotePayload,
  type TaskStartPayload,
  type ToolDecidePayload,
  type ToolExecutePayload,
  type ToolProposePayload,
  type ToolReconcilePayload,
} from "@violette/contracts";
import type { ReferenceSystem } from "./system.ts";

const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;

export interface VioletteRpcServerOptions {
  maxFrameBytes?: number;
}

interface Subscription {
  id: string;
  iterator: AsyncIterator<EventEnvelope>;
  running: boolean;
  /** Resolves when the server stops waiting for this iterator. */
  cancel: Promise<void>;
  cancelResolve: () => void;
}

/**
 * JSON-RPC 2.0 over newline-delimited UTF-8 on stdio.
 *
 * This is the real command boundary: `violette/command` validates the command
 * envelope with `validateCommandEnvelope` at receipt, dispatches to the
 * runtime, and returns the result. Duplicate `commandId` delivery is absorbed
 * by the runtime ledger, not by the transport.
 *
 * A single stdio pipe can carry several logical clients (`initialize` returns
 * a sessionId). Physical multi-connection transports are out of scope for this
 * harness; the process boundary is real, the socket is not.
 */
export class VioletteRpcServer {
  private readonly system: ReferenceSystem;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly decoder: JsonLineDecoder;
  private readonly maxFrameBytes: number;
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly inFlight = new Set<Promise<void>>();
  private running = false;
  private stopResolve!: () => void;
  /** Resolves once `stop()` has drained in-flight requests. */
  readonly stopped: Promise<void> = new Promise<void>((resolve) => {
    this.stopResolve = resolve;
  });

  constructor(
    system: ReferenceSystem,
    input: NodeJS.ReadableStream,
    output: NodeJS.WritableStream,
    options: VioletteRpcServerOptions = {},
  ) {
    this.system = system;
    this.input = input;
    this.output = output;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.decoder = new JsonLineDecoder({ maxFrameBytes: this.maxFrameBytes });
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.input.on("data", (chunk: Buffer | string) => {
      const events = this.decoder.push(chunk);
      for (const event of events) {
        if (event.kind === "error") {
          this.send(
            rpcErrorResponse(null, event.error),
          );
          continue;
        }
        this.accept(event.value);
      }
    });
    this.input.on("end", () => {
      for (const event of this.decoder.end()) {
        if (event.kind === "error") this.send(rpcErrorResponse(null, event.error));
      }
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const subscription of [...this.subscriptions.values()]) {
      subscription.running = false;
      subscription.cancelResolve();
      // Do not await return(): an async generator suspended on its internal
      // queue resolves the return only when that queue yields. The pump races
      // the cancel promise, so this is best-effort cleanup.
      void subscription.iterator.return?.().catch(() => undefined);
    }
    this.subscriptions.clear();
    await Promise.allSettled([...this.inFlight]);
    this.stopResolve();
  }

  private accept(message: RpcMessage): void {
    if (!isRpcRequest(message)) return; // responses from a client are ignored
    if (!this.running && message.method !== RPC_METHODS.shutdown) return;
    const work = this.handle(message)
      .catch((error: unknown) => {
        const normalized = toVioletteError(error);
        this.send(rpcErrorResponse(message.id, normalized));
      })
      .finally(() => {
        this.inFlight.delete(work);
      });
    this.inFlight.add(work);
  }

  private async handle(message: RpcRequest): Promise<void> {
    switch (message.method) {
      case RPC_METHODS.initialize: {
        const headSeq = await this.system.headSeq();
        this.sendSuccess(message.id, {
          contractVersion: CONTRACT_VERSION,
          protocolVersion: RPC_PROTOCOL_VERSION,
          sessionId: randomUUID(),
          projectId: this.system.projectId,
          taskId: this.system.taskId,
          branchId: this.system.branchId,
          headSeq,
          runState: this.system.runState(),
          methods: Object.values(RPC_METHODS),
        });
        return;
      }
      case RPC_METHODS.ping:
        this.sendSuccess(message.id, { ok: true, contractVersion: CONTRACT_VERSION });
        return;
      case RPC_METHODS.shutdown:
        this.sendSuccess(message.id, { ok: true });
        // Defer the drain until this request has left the in-flight set;
        // awaiting stop() here would wait on itself.
        setImmediate(() => {
          void this.stop();
        });
        return;
      case RPC_METHODS.command: {
        const envelope = extractEnvelope(message.params);
        const validation = validateCommandEnvelope(envelope);
        if (!validation.ok) {
          this.send(rpcErrorResponse(message.id, eventEnvelopeError(envelope, validation.issues)));
          return;
        }
        const result = await this.dispatch(envelope as CommandEnvelope);
        this.sendSuccess(message.id, result);
        return;
      }
      case RPC_METHODS.subscribe: {
        const afterSeq = extractAfterSeq(message.params);
        const subscriptionId = randomUUID();
        const iterator = this.system.subscribe(afterSeq)[Symbol.asyncIterator]();
        let cancelResolve!: () => void;
        const cancel = new Promise<void>((resolve) => {
          cancelResolve = resolve;
        });
        const subscription: Subscription = {
          id: subscriptionId,
          iterator,
          running: true,
          cancel,
          cancelResolve,
        };
        this.subscriptions.set(subscriptionId, subscription);
        this.sendSuccess(message.id, { subscriptionId, afterSeq });
        void this.pump(subscription);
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
        subscription.running = false;
        subscription.cancelResolve();
        void subscription.iterator.return?.().catch(() => undefined);
        this.subscriptions.delete(subscriptionId);
        this.sendSuccess(message.id, { unsubscribed: true, subscriptionId });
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
        const payload = envelope.payload as TaskStartPayload;
        return this.system.startTask({
          objective: payload.objective,
          message: payload.message,
          commandId,
        });
      }
      case "command.run.cancel": {
        const payload = envelope.payload as RunCancelPayload;
        return this.system.cancel({ reason: payload.reason, commandId });
      }
      case "command.tool.propose": {
        const payload = envelope.payload as ToolProposePayload;
        return this.system.propose({
          toolName: payload.toolName,
          args: payload.arguments,
          commandId,
        });
      }
      case "command.tool.decide": {
        const payload = envelope.payload as ToolDecidePayload;
        return this.system.decide({
          toolCallId: payload.toolCallId,
          proposalHash: payload.proposalHash,
          decision: payload.decision,
          approvalId: payload.approvalId,
          reason: payload.reason,
          commandId,
        });
      }
      case "command.tool.execute": {
        const payload = envelope.payload as ToolExecutePayload;
        return this.system.execute({
          toolCallId: payload.toolCallId,
          proposalHash: payload.proposalHash,
          commandId,
        });
      }
      case "command.tool.reconcile": {
        const payload = envelope.payload as ToolReconcilePayload;
        return this.system.reconcile({
          toolCallId: payload.toolCallId,
          resolution: payload.resolution,
          decisionId: payload.decisionId,
          note: payload.note,
          commandId,
        });
      }
      case "command.session.note": {
        const payload = envelope.payload as SessionNotePayload;
        return this.system.appendSessionSummary({
          summary: payload.summary,
          commandId,
        });
      }
      default:
        throw violetteError("METHOD_NOT_FOUND", "unsupported command type");
    }
  }

  private async pump(subscription: Subscription): Promise<void> {
    try {
      while (subscription.running) {
        const next = await Promise.race([
          subscription.iterator.next(),
          subscription.cancel.then(() => ({ done: true as const, value: undefined })),
        ]);
        if (next.done === true) {
          this.notify("violette/subscription_ended", {
            subscriptionId: subscription.id,
          });
          return;
        }
        if (!subscription.running) return;
        this.notify(RPC_METHODS.event, {
          subscriptionId: subscription.id,
          event: next.value as unknown as JsonValue,
        });
      }
    } catch (error) {
      const normalized = toVioletteError(error);
      this.notify("violette/subscription_failed", {
        subscriptionId: subscription.id,
        error: {
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
          ...(normalized.details === undefined ? {} : { details: normalized.details }),
        },
      });
    } finally {
      this.subscriptions.delete(subscription.id);
    }
  }

  private notify(method: string, params: JsonValue): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private sendSuccess(id: string | number, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result: result as JsonValue });
  }

  private send(message: RpcMessage): void {
    try {
      this.output.write(encodeRpcMessage(message, this.maxFrameBytes));
    } catch (error) {
      const normalized = toVioletteError(error);
      this.output.write(
        encodeRpcMessage(rpcErrorResponse(null, normalized), this.maxFrameBytes),
      );
    }
  }
}

function extractEnvelope(params: JsonValue | undefined): unknown {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw violetteError("INVALID_PARAMS", "violette/command requires { envelope }");
  }
  const envelope = (params as Record<string, unknown>)["envelope"];
  if (typeof envelope !== "object" || envelope === null) {
    throw violetteError("INVALID_PARAMS", "violette/command requires { envelope }");
  }
  return envelope;
}

function extractAfterSeq(params: JsonValue | undefined): number {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw violetteError("INVALID_PARAMS", "violette/subscribe requires { afterSeq }");
  }
  const afterSeq = (params as Record<string, unknown>)["afterSeq"];
  if (typeof afterSeq !== "number" || !Number.isSafeInteger(afterSeq) || afterSeq < -1) {
    throw violetteError("INVALID_PARAMS", "afterSeq must be an integer >= -1");
  }
  return afterSeq;
}

function extractSubscriptionId(params: JsonValue | undefined): string {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw violetteError("INVALID_PARAMS", "violette/unsubscribe requires { subscriptionId }");
  }
  const subscriptionId = (params as Record<string, unknown>)["subscriptionId"];
  if (typeof subscriptionId !== "string" || subscriptionId.length === 0) {
    throw violetteError("INVALID_PARAMS", "subscriptionId must be a non-empty string");
  }
  return subscriptionId;
}

function toVioletteError(error: unknown): VioletteError {
  if (isVioletteError(error)) return error;
  return violetteError(
    "INTERNAL_ERROR",
    error instanceof Error ? error.message : String(error),
  );
}
