import {
  ProviderAbortError,
  violetteError,
  type ProviderConfig,
  type ProviderFrame,
  type ProviderPort,
  type ProviderRequest,
  type ProviderToolCall,
  type ToolName,
} from "@violette/contracts";

export interface ScriptedToolCall {
  providerToolCallId: string;
  toolName: ToolName;
  arguments: unknown;
}

/** One deterministic provider turn. */
export interface ScriptedTurn {
  text?: string;
  /** Code-point chunk size for `text`; default 7. */
  chunkSize?: number;
  /** Yield a provider error frame instead of a terminal frame. */
  failWith?: ReturnType<typeof violetteError>;
  /** Emit one tool-call frame instead of a completed message. */
  toolCall?: ScriptedToolCall;
  /** Emit an ordered batch of tool-call frames instead of a completed message. */
  toolCalls?: readonly ScriptedToolCall[];
  /** Test gate: pause after this many deltas until `releaseGate()`. */
  gateAfterFrame?: number;
}

interface Gate {
  promise: Promise<void>;
  release: () => void;
}

function makeGate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/**
 * Deterministic, offline provider for tests and the walking skeleton.
 *
 * It is NOT the normal production path: the composition chooses a provider
 * explicitly. Every instance owns its scripts, call log, and gate; there is no
 * module-level state and no network access. Abort is checked before and after
 * every yield.
 */
export class ScriptedProvider implements ProviderPort {
  readonly providerId: string;
  readonly model: string;
  readonly config: ProviderConfig;
  readonly calls: ProviderRequest[] = [];

  private readonly turns: ScriptedTurn[];
  private readonly frameWaiters = new Map<number, () => void>();
  private gate: Gate | null = null;
  private callIndex = 0;

  constructor(config: ProviderConfig, turns: ScriptedTurn | ScriptedTurn[]) {
    if (
      typeof config !== "object" ||
      config === null ||
      typeof config.providerId !== "string" ||
      config.providerId.length === 0 ||
      typeof config.model !== "string" ||
      config.model.length === 0
    ) {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "providerId and model are required");
    }
    if (config.transport !== "fake") {
      throw violetteError(
        "PROVIDER_CONFIG_REQUIRED",
        'ScriptedProvider requires an explicit transport: "fake" configuration',
      );
    }
    const list = Array.isArray(turns) ? turns : [turns];
    if (list.length === 0) {
      throw violetteError("INVALID_PARAMS", "ScriptedProvider requires at least one turn");
    }
    this.config = config;
    this.providerId = config.providerId;
    this.model = config.model;
    this.turns = list;
  }

  async *stream(
    request: ProviderRequest,
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrame> {
    this.calls.push(request);
    const script = this.turns[Math.min(this.callIndex, this.turns.length - 1)] ?? {};
    this.callIndex += 1;
    const { signal } = options;

    const text = script.text ?? "";
    const chunkSize = Math.max(1, Math.floor(script.chunkSize ?? 7));
    const codePoints = Array.from(text);
    const chunks: string[] = [];
    for (let index = 0; index < codePoints.length; index += chunkSize) {
      chunks.push(codePoints.slice(index, index + chunkSize).join(""));
    }

    if (script.gateAfterFrame !== undefined) this.gate = makeGate();

    let emitted = 0;
    let accumulated = "";
    for (const chunk of chunks) {
      if (signal.aborted) throw new ProviderAbortError();
      await Promise.resolve();
      if (script.failWith !== undefined) {
        yield { type: "error", error: script.failWith };
        return;
      }
      accumulated += chunk;
      if (Buffer.byteLength(accumulated, "utf8") > request.maxOutputBytes) {
        throw violetteError(
          "PROVIDER_OUTPUT_TOO_LARGE",
          `provider output exceeded ${request.maxOutputBytes} bytes`,
        );
      }
      emitted += 1;
      yield { type: "delta", text: chunk };
      this.notifyFrame(emitted);
      if (script.gateAfterFrame === emitted && this.gate !== null) await this.gate.promise;
      if (signal.aborted) throw new ProviderAbortError();
    }

    if (signal.aborted) throw new ProviderAbortError();
    if (script.failWith !== undefined) {
      yield { type: "error", error: script.failWith };
      return;
    }
    const scriptedCalls =
      script.toolCalls ?? (script.toolCall === undefined ? [] : [script.toolCall]);
    if (scriptedCalls.length > 0) {
      for (const item of scriptedCalls) {
        const toolCall: ProviderToolCall = {
          providerToolCallId: item.providerToolCallId,
          toolName: item.toolName,
          arguments: structuredClone(item.arguments),
        };
        yield { type: "tool_call", toolCall, frameCount: emitted };
      }
      return;
    }
    if (text.length === 0) {
      throw violetteError(
        "INVALID_PARAMS",
        "ScriptedProvider turn produced neither text nor a tool call",
      );
    }
    yield { type: "completed", message: accumulated, frameCount: emitted };
  }

  /** Resolves once the given 1-based delta has been emitted. */
  waitForFrame(frameNumber: number): Promise<void> {
    if (frameNumber <= 0) return Promise.resolve();
    if (this.frameWaiters.has(frameNumber)) return Promise.resolve();
    return new Promise((resolve) => {
      this.frameWaiters.set(frameNumber, resolve);
    });
  }

  releaseGate(): void {
    this.gate?.release();
    this.gate = null;
  }

  private notifyFrame(frameNumber: number): void {
    const waiter = this.frameWaiters.get(frameNumber);
    if (waiter !== undefined) {
      this.frameWaiters.delete(frameNumber);
      waiter();
    }
  }
}

export function createScriptedProvider(
  config: ProviderConfig,
  turns: ScriptedTurn | ScriptedTurn[],
): ScriptedProvider {
  return new ScriptedProvider(config, turns);
}
