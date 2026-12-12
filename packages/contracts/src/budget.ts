import { novaError } from "./errors.ts";
import type { CompileBudget } from "./ports/compile.ts";

/**
 * Token estimation is deliberately simple and stated, not learned:
 *   estimatedTokens = ceil(utf8Bytes / 4)
 *
 * The hard budget is always UTF-8 bytes. Tokens are advisory unless
 * `maxEstimatedTokens` is non-null, in which case the same formula is enforced
 * so tests and hosts agree.
 */
export const TOKEN_ESTIMATE_BYTES_PER_TOKEN = 4;

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function estimateTokensFromBytes(bytes: number): number {
  return Math.ceil(bytes / TOKEN_ESTIMATE_BYTES_PER_TOKEN);
}

export interface PromptMeasurement {
  bytes: number;
  estimatedTokens: number;
}

export function measurePrompt(prompt: string): PromptMeasurement {
  const bytes = utf8ByteLength(prompt);
  return { bytes, estimatedTokens: estimateTokensFromBytes(bytes) };
}

export function assertWithinBudget(measurement: PromptMeasurement, budget: CompileBudget): void {
  if (measurement.bytes > budget.maxPromptBytes) {
    throw novaError(
      "COMPILE_BUDGET_EXCEEDED",
      `prompt is ${measurement.bytes} bytes, budget is ${budget.maxPromptBytes}`,
      {
        details: {
          promptBytes: measurement.bytes,
          maxPromptBytes: budget.maxPromptBytes,
          estimatedTokens: measurement.estimatedTokens,
        },
      },
    );
  }
  if (
    budget.maxEstimatedTokens !== null &&
    measurement.estimatedTokens > budget.maxEstimatedTokens
  ) {
    throw novaError(
      "COMPILE_BUDGET_EXCEEDED",
      `prompt estimates ${measurement.estimatedTokens} tokens, budget is ${budget.maxEstimatedTokens}`,
      {
        details: {
          promptBytes: measurement.bytes,
          estimatedTokens: measurement.estimatedTokens,
          maxEstimatedTokens: budget.maxEstimatedTokens,
        },
      },
    );
  }
}
