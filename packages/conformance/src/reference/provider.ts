import {
  violetteError,
  type VioletteError,
  type ProviderConfig,
  type ProviderFrame,
  type ProviderPort,
  type ProviderRequest,
  type ProviderToolCall,
  type ToolName,
} from "@violette/contracts";
import { ProviderAbortError } from "@violette/contracts";

export interface FakeProviderToolCall {
  providerToolCallId: string;
  toolName: ToolName;
  arguments: unknown;
}

export interface FakeProviderScript {
  /** Deterministic text output. Defaults to empty. */
  text?: string;
  /** Code-point chunk size. Default 7. */
  chunkSize?: number;
  /** Yield a provider error frame instead of completion. */
  failWith?: VioletteError;
  /** Pause after emitting this many deltas until releaseGate() is called. */
  gateAfterFrame?: number;
  /** Emit a tool call instead of a completed message. */
  toolCall?: FakeProviderToolCall;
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
 * Deterministic provider used by conformance tests and the walking skeleton.
 *
 * No network, no environment reads, no module-level state. Each instance owns
 * its scripts, call log, and gate. Abort is checked before and after every
 * yield, so cancellation during streaming terminates promptly. When several
 * scripts are supplied, the Nth call uses the Nth script (the last repeats).
 */
export class FakeProvider implements ProviderPort {
  readonly providerId: string;
  readonly model: string;
  readonly config: ProviderConfig;
  readonly calls: ProviderRequest[] = [];

  private readonly scripts: FakeProviderScript[];
  private readonly frameWaiters = new Map<number, () => void>();
  private gate: Gate | null = null;
  private callIndex = 0;

  constructor(config: ProviderConfig, script: FakeProviderScript | FakeProviderScript[]) {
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
        "FakeProvider requires an explicit transport: \"fake\" configuration",
      );
    }
    const scripts = Array.isArray(script) ? script : [script];
    if (scripts.length === 0) {
      throw violetteError("INVALID_PARAMS", "FakeProvider requires at least one script");
    }
    this.config = config;
    this.providerId = config.providerId;
    this.model = config.model;
    this.scripts = scripts;
  }

  async *stream(
    request: ProviderRequest,
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrame> {
    this.calls.push(request);
    const script = this.scripts[Math.min(this.callIndex, this.scripts.length - 1)] ?? {};
    this.callIndex += 1;
    const { signal } = options;
    const text = script.text ?? "";
    const chunkSize = script.chunkSize ?? 7;
    const chunks = text.length === 0 ? [] : chunkText(text, chunkSize);
    let emitted = 0;
    let accumulated = "";

    if (script.gateAfterFrame !== undefined) {
      this.gate = makeGate();
    }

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

      if (script.gateAfterFrame === emitted && this.gate !== null) {
        await this.gate.promise;
      }
      if (signal.aborted) throw new ProviderAbortError();
    }

    if (script.failWith !== undefined) {
      yield { type: "error", error: script.failWith };
      return;
    }

    if (signal.aborted) throw new ProviderAbortError();
    if (script.toolCall !== undefined) {
      const toolCall: ProviderToolCall = {
        providerToolCallId: script.toolCall.providerToolCallId,
        toolName: script.toolCall.toolName,
        arguments: structuredClone(script.toolCall.arguments),
      };
      yield { type: "tool_call", toolCall, frameCount: emitted };
      return;
    }
    if (text.length === 0) {
      throw violetteError("INVALID_PARAMS", "FakeProviderScript produced neither text nor a tool call");
    }
    yield { type: "completed", message: accumulated, frameCount: emitted };
  }

  waitForFrame(frameNumber: number): Promise<void> {
    if (frameNumber <= 0) return Promise.resolve();
    const existing = this.frameWaiters.get(frameNumber);
    if (existing !== undefined) return Promise.resolve();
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

export function chunkText(text: string, size: number): string[] {
  const safeSize = Math.max(1, Math.floor(size));
  const codePoints = Array.from(text);
  const chunks: string[] = [];
  for (let index = 0; index < codePoints.length; index += safeSize) {
    chunks.push(codePoints.slice(index, index + safeSize).join(""));
  }
  return chunks;
}

export function createFakeProvider(
  config: ProviderConfig,
  script: FakeProviderScript | FakeProviderScript[],
): FakeProvider {
  return new FakeProvider(config, script);
}
