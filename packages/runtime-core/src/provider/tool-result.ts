import {
  PROVIDER_TOOL_RESULT_MAX_BYTES,
  sha256Hex,
  type CommandResultSummary,
  type EventEnvelope,
  type ToolExecuteResult,
  type ToolFinishedPayload,
} from "@violette/contracts";
import type { BlobStorePort } from "../types.ts";

/**
 * Provider-bound redaction (SEC-8 / SEC-11).
 *
 * Canonical blobs keep exact pre-images and raw command output; this filter
 * applies only to the copy sent to a provider. It is conservative and
 * heuristic: it catches common credential shapes and does not claim arbitrary
 * user content is secret-free (§18.17 of CONTRACTS.md).
 */
const PROJECTION_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  {
    kind: "private-key",
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  },
  { kind: "openai", pattern: /sk-[A-Za-z0-9_-]{16,}/g },
  { kind: "aws", pattern: /AKIA[0-9A-Z]{16}/g },
  { kind: "google", pattern: /AIza[0-9A-Za-z_-]{35}/g },
  { kind: "github", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { kind: "slack", pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "huggingface", pattern: /hf_[A-Za-z0-9]{20,}/g },
  { kind: "bearer", pattern: /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  { kind: "basic", pattern: /Basic\s+[A-Za-z0-9+/=]{12,}/gi },
  {
    kind: "url-credentials",
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g,
  },
  {
    // Common `api_key=...`, `token: ...`, `password = ...` assignments. Values
    // already replaced by an earlier rule are not re-matched.
    kind: "assignment",
    pattern:
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|secret|password|passwd|pwd)\b("?\s*[:=]\s*)("(?!\[REDACTED:)[^"\n]*"|'(?!\[REDACTED:)[^'\n]*'|(?!\[REDACTED:)[^\s"',;]+)/gi,
  },
];

export function redactProjection(text: string): { text: string; redactions: string[] } {
  let result = text;
  const redactions: string[] = [];
  for (const entry of PROJECTION_PATTERNS) {
    const pattern = new RegExp(entry.pattern.source, entry.pattern.flags);
    if (pattern.test(result)) {
      redactions.push(entry.kind);
      const replacement =
        entry.kind === "url-credentials"
          ? `$1[REDACTED:${entry.kind}]@`
          : entry.kind === "assignment"
            ? `$1$2[REDACTED:${entry.kind}]`
            : `[REDACTED:${entry.kind}]`;
      result = result.replace(new RegExp(entry.pattern.source, entry.pattern.flags), replacement);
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

function commandSummaryFor(
  executed: ToolExecuteResult,
  events: readonly EventEnvelope[],
): CommandResultSummary | null {
  if (executed.command !== undefined && executed.command !== null) {
    return executed.command;
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (
      (event.type === "tool.finished" || event.type === "tool.failed") &&
      event.payload.toolCallId === executed.toolCallId
    ) {
      const command = event.payload.command;
      if (command !== undefined && command !== null) return command;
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

const COMMAND_EXCERPT_MAX_BYTES = 1_200;

function capExcerptText(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  return Buffer.from(sliceUtf8Range(bytes, 0, maxBytes).content).toString("utf8");
}

async function readCommandBlobText(
  blobs: BlobStorePort | undefined,
  summary: CommandResultSummary | null,
  stream: "stdout" | "stderr",
): Promise<string> {
  const ref = summary?.[stream].blob ?? null;
  if (ref === null || blobs === undefined) return "";
  try {
    const bytes = await blobs.read(ref.ref);
    if (bytes === null) return "";
    return Buffer.from(bytes).toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Command projection (contract 2.1.0): deterministic metadata that MUST
 * include exitCode/termination/timeout/durationMs/signal plus bounded,
 * redacted stdout/stderr excerpts and blob sizes/truncation indicators. The
 * raw output blobs stay local and unredacted; only this projection leaves
 * toward the provider and it is never written to Canon.
 */
async function buildCommandOriginal(
  input: ProjectionBuildInput,
): Promise<string> {
  const { executed } = input;
  const summary = commandSummaryFor(executed, input.events);
  const [stdoutText, stderrText] = await Promise.all([
    readCommandBlobText(input.blobs, summary, "stdout"),
    readCommandBlobText(input.blobs, summary, "stderr"),
  ]);
  const metadata = {
    toolCallId: executed.toolCallId,
    providerToolCallId: input.providerToolCallId,
    toolName: executed.toolName,
    status: executed.status,
    targetPath: executed.targetPath,
    error:
      executed.error === null
        ? null
        : { code: executed.error.code, message: executed.error.message },
    exitCode: summary?.exitCode ?? null,
    termination: summary?.termination ?? null,
    timeout: summary?.timeout ?? null,
    durationMs: summary?.durationMs ?? null,
    signal: summary?.signal ?? null,
    cwd: summary?.cwd ?? null,
    timeoutMs: summary?.timeoutMs ?? null,
    shell: summary?.shell ?? null,
    stdout: {
      blob: summary?.stdout.blob ?? null,
      totalBytes: summary?.stdout.totalBytes ?? 0,
      truncated: summary?.stdout.truncated ?? false,
    },
    stderr: {
      blob: summary?.stderr.blob ?? null,
      totalBytes: summary?.stderr.totalBytes ?? 0,
      truncated: summary?.stderr.truncated ?? false,
    },
  };
  const stdoutExcerpt = capExcerptText(stdoutText, COMMAND_EXCERPT_MAX_BYTES);
  const stderrExcerpt = capExcerptText(stderrText, COMMAND_EXCERPT_MAX_BYTES);
  return [
    JSON.stringify(metadata),
    "--- stdout ---",
    stdoutExcerpt,
    "--- stderr ---",
    stderrExcerpt,
  ].join("\n");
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
  } else if (executed.toolName === "command") {
    original = await buildCommandOriginal(input);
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
