import {
  PROVIDER_TOOL_RESULT_MAX_BYTES,
  sha256Hex,
  type EventEnvelope,
  type ToolExecuteResult,
  type ToolFinishedPayload,
} from "@violette/contracts";
import type { BlobStorePort } from "../types.ts";

/**
 * Provider-bound redaction (SEC-8 / AGENT-5).
 *
 * Canonical blobs keep exact pre-images; this filter applies only to the copy
 * sent to a provider. It is conservative and heuristic: it catches common
 * credential shapes and does not claim arbitrary user content is secret-free
 * (§18.17 of CONTRACTS.md).
 */
const PROJECTION_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "openai", pattern: /sk-[A-Za-z0-9_-]{16,}/g },
  { kind: "aws", pattern: /AKIA[0-9A-Z]{16}/g },
  { kind: "github", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { kind: "slack", pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { kind: "bearer", pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/g },
];

export function redactProjection(text: string): { text: string; redactions: string[] } {
  let result = text;
  const redactions: string[] = [];
  for (const entry of PROJECTION_PATTERNS) {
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

/**
 * Slices a byte range without splitting a UTF-8 code point. An end inside a
 * sequence retreats to the previous boundary (READ-4 semantics reused for the
 * provider projection).
 */
export function sliceUtf8Range(
  bytes: Uint8Array,
  start: number,
  end: number,
): { content: Uint8Array; start: number; end: number } {
  let safeStart = Math.max(0, Math.min(start, bytes.length));
  while (safeStart < bytes.length && (bytes[safeStart]! & 0xc0) === 0x80) safeStart += 1;

  let safeEnd = Math.max(safeStart, Math.min(end, bytes.length));
  while (safeEnd > safeStart && safeEnd < bytes.length && (bytes[safeEnd]! & 0xc0) === 0x80) {
    safeEnd -= 1;
  }
  return { content: bytes.subarray(safeStart, safeEnd), start: safeStart, end: safeEnd };
}

export interface ProjectionBuildInput {
  executed: ToolExecuteResult;
  providerToolCallId: string | null;
  events: readonly EventEnvelope[];
  blobs: BlobStorePort | undefined;
}

export interface BuiltProjection {
  toolCallId: string;
  providerToolCallId: string | null;
  toolName: ToolExecuteResult["toolName"];
  status: "succeeded" | "failed" | "outcome_unknown" | "cancelled";
  targetPath: string;
  content: string;
  originalHash: string;
  projectionHash: string;
  originalBytes: number;
  projectionBytes: number;
  truncated: boolean;
  redactions: string[];
  summary: string;
}

function lastFinished(
  events: readonly EventEnvelope[],
  toolCallId: string,
): ToolFinishedPayload | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event !== undefined && event.type === "tool.finished" && event.payload.toolCallId === toolCallId) {
      return event.payload;
    }
  }
  return null;
}

function metadataJson(executed: ToolExecuteResult): string {
  return JSON.stringify({
    toolCallId: executed.toolCallId,
    toolName: executed.toolName,
    targetPath: executed.targetPath,
    status: executed.status,
    postContentHash: executed.postContentHash,
    error:
      executed.error === null
        ? null
        : { code: executed.error.code, message: executed.error.message },
  });
}

/**
 * Builds the bounded, redacted tool-result projection that is fed back to the
 * provider. The content stays ephemeral; only hashes, byte counts, redaction
 * kinds, and a content-free summary are durable.
 */
export async function buildToolResultProjection(
  input: ProjectionBuildInput,
): Promise<BuiltProjection> {
  const { executed, providerToolCallId } = input;
  let original: string;

  if (executed.status === "succeeded" && executed.toolName === "read") {
    const finished = lastFinished(input.events, executed.toolCallId);
    if (finished !== null && finished.result !== null) {
      if (input.blobs === undefined) {
        throw new Error(
          "cannot build a read projection: no blob store was injected for the result ref",
        );
      }
      const bytes = await input.blobs.read(finished.result.ref);
      if (bytes === null) {
        throw new Error(
          `cannot build a read projection: blob ${finished.result.ref} is absent`,
        );
      }
      original = Buffer.from(bytes).toString("utf8");
    } else {
      original = "";
    }
  } else {
    original = metadataJson(executed);
  }

  const originalBytes = Buffer.byteLength(original, "utf8");
  const redacted = redactProjection(original);
  let content = redacted.text;
  let truncated = false;
  if (Buffer.byteLength(content, "utf8") > PROVIDER_TOOL_RESULT_MAX_BYTES) {
    const sliced = sliceUtf8Range(
      Buffer.from(content, "utf8"),
      0,
      PROVIDER_TOOL_RESULT_MAX_BYTES,
    );
    content = Buffer.from(sliced.content).toString("utf8");
    truncated = true;
  }

  const status: BuiltProjection["status"] = executed.status;
  const projectionBytes = Buffer.byteLength(content, "utf8");
  return {
    toolCallId: executed.toolCallId,
    providerToolCallId,
    toolName: executed.toolName,
    status,
    targetPath: executed.targetPath,
    content,
    originalHash: sha256Hex(Buffer.from(original, "utf8")),
    projectionHash: sha256Hex(Buffer.from(content, "utf8")),
    originalBytes,
    projectionBytes,
    truncated,
    redactions: redacted.redactions,
    summary: `${executed.toolName} ${status}: ${originalBytes} -> ${projectionBytes} bytes${truncated ? " (truncated)" : ""}`,
  };
}
