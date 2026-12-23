import { violetteError } from "./errors.ts";
import type { CompileBudget } from "./ports/compile.ts";

/**
 * Token estimation is deliberately simple and stated, not learned:
 *   estimatedTokens = ceil(utf8Bytes / 4)
 *
 * The hard budget is always UTF-8 bytes. Tokens are advisory provenance in
 * v2 (CMP-13): they are reported, never enforced.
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

/**
 * Enforces the byte budget only. `maxEstimatedTokens` is advisory and is
 * never a rejection condition.
 */
export function assertWithinBudget(measurement: PromptMeasurement, budget: CompileBudget): void {
  if (measurement.bytes > budget.maxPromptBytes) {
    throw violetteError(
      "COMPILE_BUDGET_EXCEEDED",
      `prompt is ${measurement.bytes} bytes, budget is ${budget.maxPromptBytes}`,
      {
        details: {
          promptBytes: measurement.bytes,
          maxPromptBytes: budget.maxPromptBytes,
          estimatedTokens: measurement.estimatedTokens,
          advisoryTokenCap: budget.maxEstimatedTokens,
        },
      },
    );
  }
}
