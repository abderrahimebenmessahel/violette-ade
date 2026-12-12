import {
  novaError,
  type NovaError,
  type ProviderConfig,
  type ProviderFrame,
  type ProviderPort,
  type ProviderRequest,
} from "@novaade/contracts";
import { ProviderAbortError } from "@novaade/contracts";

export interface FakeProviderScript {
  /** Deterministic full output. Must be non-empty. */
  text: string;
  /** Code-point chunk size. Default 7. */
  chunkSize?: number;
  /** Yield a provider error frame instead of completion. */
  failWith?: NovaError;
  /** Pause after emitting this many deltas until releaseGate() is called. */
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
 * Deterministic provider used by conformance tests and the walking skeleton.
 *
 * No network, no environment reads, no module-level state. Each instance owns
 * its script, call log, and gate. Abort is checked before and after every
 * yield, so cancellation during streaming terminates promptly.
 */
export class FakeProvider implements ProviderPort {
  readonly providerId: string;
  readonly model: string;
  readonly config: ProviderConfig;
  readonly calls: ProviderRequest[] = [];

  private readonly script: Required<Pick<FakeProviderScript, "chunkSize">> & FakeProviderScript;
  private readonly frameWaiters = new Map<number, () => void>();
  private gate: Gate | null = null;

  constructor(config: ProviderConfig, script: FakeProviderScript) {
    if (
      typeof config !== "object" ||
      config === null ||
      typeof config.providerId !== "string" ||
      config.providerId.length === 0 ||
      typeof config.model !== "string" ||
      config.model.length === 0
    ) {
      throw novaError("PROVIDER_CONFIG_REQUIRED", "providerId and model are required");
    }
    if (config.transport !== "fake") {
      throw novaError(
        "PROVIDER_CONFIG_REQUIRED",
        "FakeProvider requires an explicit transport: \"fake\" configuration",
      );
    }
    if (typeof script.text !== "string" || script.text.length === 0) {
      throw novaError("INVALID_PARAMS", "FakeProviderScript.text must be non-empty");
    }
    this.config = config;
    this.providerId = config.providerId;
    this.model = config.model;
    this.script = { chunkSize: 7, ...script };
  }

  async *stream(
    request: ProviderRequest,
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrame> {
    this.calls.push(request);
    const { signal } = options;
    const chunks = chunkText(this.script.text, this.script.chunkSize);
    let emitted = 0;
    let accumulated = "";

    if (this.script.gateAfterFrame !== undefined) {
      this.gate = makeGate();
    }

    for (const chunk of chunks) {
      if (signal.aborted) throw new ProviderAbortError();
      await Promise.resolve();

      if (this.script.failWith !== undefined) {
        yield { type: "error", error: this.script.failWith };
        return;
      }

      accumulated += chunk;
      if (Buffer.byteLength(accumulated, "utf8") > request.maxOutputBytes) {
        throw novaError(
          "PROVIDER_OUTPUT_TOO_LARGE",
          `provider output exceeded ${request.maxOutputBytes} bytes`,
        );
      }

      emitted += 1;
      yield { type: "delta", text: chunk };
      this.notifyFrame(emitted);

      if (this.script.gateAfterFrame === emitted && this.gate !== null) {
        await this.gate.promise;
      }
      if (signal.aborted) throw new ProviderAbortError();
    }

    if (this.script.failWith !== undefined) {
      // Empty script path: still surface the configured failure once.
      yield { type: "error", error: this.script.failWith };
      return;
    }

    if (signal.aborted) throw new ProviderAbortError();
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

export function createFakeProvider(config: ProviderConfig, script: FakeProviderScript): FakeProvider {
  return new FakeProvider(config, script);
}
