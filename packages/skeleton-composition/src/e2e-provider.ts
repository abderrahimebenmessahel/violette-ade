/**
 * Deterministic local provider for the explicitly designated E2E runtime build.
 *
 * This module is bundled only into the E2E composition (`dist-e2e/index.js`)
 * with `__VIOLETTE_E2E_PROVIDER__ === true`. The normal production composition
 * compiles the same branch with the constant false and does not enable a
 * deterministic provider: a `fake` provider configuration is refused with
 * PROVIDER_CONFIG_REQUIRED.
 *
 * No network, no credential, no module-level mutable state. Every instance is
 * independent and scripts three turns through the real sidecar-hosted
 * RuntimeCore:
 *
 *   turn 1  read `review-target.txt`
 *   turn 2  write `review-target.txt` using the exact base hash seen in the
 *           bounded read projection returned by the runtime
 *   turn 3  final assistant message; the runtime driver completes the run
 *
 * A prompt containing `E2E_CANCEL_MARKER` blocks after one delta so the host
 * can cancel while the provider turn is in flight. A 2.1.0 prompt containing
 * `E2E_COMMAND_MARKER` instead emits one `command` tool call (using
 * `E2E_COMMAND_TEXT`) and completes after the approved execution result is
 * projected back.
 */
import {
  ProviderAbortError,
  violetteError,
  sha256Hex,
  type ProviderConfig,
  type ProviderFrame,
  type ProviderPort,
  type ProviderRequest,
} from "@violette/contracts";

export const E2E_PROVIDER_ID = "violette-e2e-local";
export const E2E_PROVIDER_MODEL = "deterministic-local";
export const E2E_CANCEL_MARKER = "[cancel-provider-turn]";
/** Prompt marker selecting the deterministic `command` tool turn (2.1.0 runs). */
export const E2E_COMMAND_MARKER = "[command-tool]";
export const E2E_COMMAND_TEXT = "node -e \"process.stdout.write('command-ok')\"";
/**
 * Prompt marker selecting the deterministic progress/redaction command turn
 * (E2E-only). The command emits ephemeral progress, then a secret-shaped line
 * and a large output so truncation and redaction are observable.
 */
export const E2E_COMMAND_PROGRESS_MARKER = "[command-progress]";
export const E2E_COMMAND_PROGRESS_TEXT =
  "node -e \"var nl=String.fromCharCode(10);process.stdout.write('live-tick'+nl);setTimeout(function(){var s='sk'+'-'+'A'.repeat(24);process.stdout.write(s+nl+'y'.repeat(9000));},2500);\"";
export const E2E_TARGET_PATH = "review-target.txt";
export const E2E_AFTER_TEXT = "alpha\nBETA\ngamma\n";

const DELTA_DELAY_MS = 20;
const CANCEL_WAIT_MS = 30_000;

const READ_DELTAS = ["Reading ", E2E_TARGET_PATH];
const WRITE_DELTAS = ["Updating ", E2E_TARGET_PATH];
const FINAL_DELTAS = ["Updated ", "the review ", "target."];
const COMMAND_DELTAS = ["Running ", "the command."];
const COMMAND_FINAL_DELTAS = ["Command ", "finished."];

export function isE2eProviderConfig(config: ProviderConfig): boolean {
  return (
    config.transport === "fake" &&
    config.providerId === E2E_PROVIDER_ID &&
    config.model === E2E_PROVIDER_MODEL
  );
}

export function createE2eProviderFactory(): (configuration: {
  config: ProviderConfig;
  networkEnabled: boolean;
}) => ProviderPort {
  return configuration => {
    if (!isE2eProviderConfig(configuration.config)) {
      throw violetteError(
        "PROVIDER_CONFIG_REQUIRED",
        "unsupported deterministic provider configuration",
      );
    }
    return new DeterministicLocalProvider(configuration.config);
  };
}

class DeterministicLocalProvider implements ProviderPort {
  readonly providerId: string;
  readonly model: string;
  private turnIndex = 0;
  private commandMode = false;

  constructor(config: ProviderConfig) {
    this.providerId = config.providerId;
    this.model = config.model;
  }

  async *stream(
    request: ProviderRequest,
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrame> {
    const { signal } = options;
    cannotBeAborted(signal);
    const turn = this.turnIndex;
    this.turnIndex += 1;
    const userText = lastUserMessage(request);
    if (turn === 0 && userText.includes(E2E_CANCEL_MARKER)) {
      yield { type: "delta", text: "partial provider output " };
      await waitForAbort(signal, CANCEL_WAIT_MS);
      cannotBeAborted(signal);
      yield { type: "delta", text: "continued" };
      cannotBeAborted(signal);
      yield {
        type: "completed",
        message: "partial provider output continued",
        frameCount: 2,
      };
      return;
    }
    if (turn === 0 && userText.includes(E2E_COMMAND_PROGRESS_MARKER)) {
      this.commandMode = true;
      yield* emitDeltas(COMMAND_DELTAS, signal);
      yield {
        type: "tool_call",
        toolCall: {
          providerToolCallId: "e2e-command-progress-1",
          toolName: "command",
          arguments: {
            command: E2E_COMMAND_PROGRESS_TEXT,
            cwd: ".",
            timeoutMs: 30_000,
          },
        },
        frameCount: COMMAND_DELTAS.length,
      };
      return;
    }
    if (turn === 0 && userText.includes(E2E_COMMAND_MARKER)) {
      this.commandMode = true;
      yield* emitDeltas(COMMAND_DELTAS, signal);
      yield {
        type: "tool_call",
        toolCall: {
          providerToolCallId: "e2e-command-1",
          toolName: "command",
          arguments: {
            command: E2E_COMMAND_TEXT,
            cwd: ".",
            timeoutMs: 60_000,
          },
        },
        frameCount: COMMAND_DELTAS.length,
      };
      return;
    }
    if (turn === 1 && this.commandMode) {
      yield* emitDeltas(COMMAND_FINAL_DELTAS, signal);
      yield {
        type: "completed",
        message: COMMAND_FINAL_DELTAS.join(""),
        frameCount: COMMAND_FINAL_DELTAS.length,
      };
      return;
    }
    if (turn === 0) {
      yield* emitDeltas(READ_DELTAS, signal);
      yield {
        type: "tool_call",
        toolCall: {
          providerToolCallId: "e2e-read-1",
          toolName: "read",
          arguments: { path: E2E_TARGET_PATH },
        },
        frameCount: READ_DELTAS.length,
      };
      return;
    }
    if (turn === 1) {
      const last = request.messages[request.messages.length - 1];
      if (last !== undefined && last.role === "tool") {
        const baseContentHash = sha256Hex(Buffer.from(last.content, "utf8"));
        yield* emitDeltas(WRITE_DELTAS, signal);
        yield {
          type: "tool_call",
          toolCall: {
            providerToolCallId: "e2e-write-1",
            toolName: "write",
            arguments: {
              path: E2E_TARGET_PATH,
              content: E2E_AFTER_TEXT,
              baseContentHash,
            },
          },
          frameCount: WRITE_DELTAS.length,
        };
        return;
      }
      const message = "No tool result was available for the deterministic write.";
      yield* emitDeltas([message], signal);
      yield { type: "completed", message, frameCount: 1 };
      return;
    }
    yield* emitDeltas(FINAL_DELTAS, signal);
    yield {
      type: "completed",
      message: FINAL_DELTAS.join(""),
      frameCount: FINAL_DELTAS.length,
    };
  }
}

async function* emitDeltas(
  deltas: readonly string[],
  signal: AbortSignal,
): AsyncIterable<ProviderFrame> {
  for (const text of deltas) {
    cannotBeAborted(signal);
    yield { type: "delta", text };
    await pause(DELTA_DELAY_MS, signal);
  }
}

function cannotBeAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new ProviderAbortError();
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new ProviderAbortError();
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ProviderAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForAbort(signal: AbortSignal, timeoutMs: number): Promise<void> {
  if (signal.aborted) throw new ProviderAbortError();
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ProviderAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function lastUserMessage(request: ProviderRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message !== undefined && message.role === "user") return message.content;
  }
  return "";
}
