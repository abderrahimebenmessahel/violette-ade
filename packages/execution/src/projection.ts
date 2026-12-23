import {
  PROVIDER_TOOL_RESULT_MAX_BYTES,
  sha256Hex,
  type ToolName,
  type ToolResultProjectedPayload,
} from "@violette/contracts";
import { sliceUtf8Range } from "./read-range.ts";
import type { ToolExecutionOutcome } from "./types.ts";

/**
 * Provider-bound redaction for tool-result projections (SEC-8).
 *
 * Canonical blobs keep exact pre-images and are never redacted; this function
 * applies only to the copy that leaves the runtime toward a provider. It is
 * deliberately heuristic and does not claim that arbitrary content is
 * secret-free (SEC-9).
 */
const PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "openai", pattern: /sk-[A-Za-z0-9_-]{16,}/g },
  { kind: "aws", pattern: /AKIA[0-9A-Z]{16}/g },
  { kind: "github", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { kind: "slack", pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  {
    // Redact the whole PEM block, including its body, through END or to the end
    // of the text for an unclosed (truncated) key.
    kind: "private-key",
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  },
  { kind: "bearer", pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/g },
];

export interface RedactionResult {
  text: string;
  redactions: string[];
}

export function redactProjectionText(text: string): RedactionResult {
  let result = text;
  const redactions: string[] = [];
  for (const entry of PATTERNS) {
    const pattern = new RegExp(entry.pattern.source, entry.pattern.flags);
    if (pattern.test(result)) {
      redactions.push(entry.kind);
      result = result.replace(
        new RegExp(entry.pattern.source, entry.pattern.flags),
        `[REDACTED:${entry.kind}]`,
      );
    }
  }
  return { text: result, redactions };
}

export interface ToolProjectionInput {
  toolCallId: string;
  providerToolCallId: string | null;
  toolName: ToolName;
  status: ToolResultProjectedPayload["status"];
  /**
   * The exact result text that would be shown to the provider. For a read this
   * is the blob slice; for other outcomes it is a bounded structured summary.
   * It is never persisted in Canon in this form.
   */
  original: string;
}

export interface ToolProjection {
  /** Ephemeral content sent to the provider; never written to Canon. */
  content: string;
  /** Durable metadata only: hashes, sizes, truncation, redaction kinds. */
  payload: ToolResultProjectedPayload;
}

/**
 * Builds a bounded, redacted provider projection.
 *
 * The projection is capped at `PROVIDER_TOOL_RESULT_MAX_BYTES` of UTF-8 without
 * splitting a code point (AGENT-5). The durable payload records the original
 * and projection hashes, byte counts, truncation, redaction kinds, and a summary
 * that contains no file content.
 */
export function buildToolResultProjection(input: ToolProjectionInput): ToolProjection {
  const originalBytes = Buffer.from(input.original, "utf8");
  const redacted = redactProjectionText(input.original);
  const redactedBytes = Buffer.from(redacted.text, "utf8");
  const sliced = sliceUtf8Range(redactedBytes, 0, PROVIDER_TOOL_RESULT_MAX_BYTES);
  const content = sliced.content.toString("utf8");
  const truncated = sliced.summary.truncated;
  const projectionBytes = Buffer.byteLength(content, "utf8");

  const payload: ToolResultProjectedPayload = {
    toolCallId: input.toolCallId,
    providerToolCallId: input.providerToolCallId,
    toolName: input.toolName,
    status: input.status,
    originalHash: sha256Hex(originalBytes),
    projectionHash: sha256Hex(Buffer.from(content, "utf8")),
    originalBytes: originalBytes.length,
    projectionBytes,
    truncated,
    redactions: redacted.redactions,
    summary: `${input.toolName} ${input.status}: ${originalBytes.length} -> ${projectionBytes} bytes${
      truncated ? " (truncated)" : ""
    }`,
  };
  return { content, payload };
}

/**
 * A bounded, content-free description of an execution outcome. Suitable as the
 * `original` input for `buildToolResultProjection` when there is no file slice
 * to show (failed, unknown, cancelled).
 */
export function describeExecutionOutcome(outcome: ToolExecutionOutcome): string {
  return JSON.stringify({
    toolCallId: outcome.toolCallId,
    toolName: outcome.toolName,
    targetPath: outcome.targetPath,
    status: outcome.status,
    postContentHash: outcome.postContentHash,
    error:
      outcome.error === null
        ? null
        : { code: outcome.error.code, message: outcome.error.message },
  });
}
