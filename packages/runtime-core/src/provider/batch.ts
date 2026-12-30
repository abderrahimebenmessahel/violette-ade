import {
  normalizeProjectPath,
  sha256Hex,
  type ProviderMessage,
  type ToolName,
} from "@violette/contracts";
import type { RuntimePlatform } from "../types.ts";

/**
 * Conservative bound on the number of tool calls in one assistant provider
 * turn. The runtime serializes a batch one call at a time; this bound prevents
 * a malformed or adversarial provider turn from creating unbounded work before
 * any side effect can be reviewed.
 */
export const MAX_PROVIDER_BATCH_TOOL_CALLS = 8;

/** Bounded in-memory diagnostic history for automation and test harnesses. */
export const MAX_PROVIDER_BATCH_DIAGNOSTICS = 64;

/** One provider tool call in original provider order. */
export interface ProviderBatchToolCall {
  /** 0-based position in the assistant tool-call batch. */
  order: number;
  providerToolCallId: string;
  toolName: ToolName;
  /** Untrusted model-provided arguments; never written to Canon or diagnostics. */
  arguments: unknown;
  /** SHA-256 of the serialized arguments (JSON string). */
  argumentsHash: string;
  argumentsBytes: number;
}

/**
 * Runtime-internal extension of the frozen provider message. The OpenAI HTTP
 * adapter uses `toolCalls` to emit the standard assistant `tool_calls` array
 * before its tool-result messages. It is never serialized to Canon, durable
 * events, RPC, logs, or diagnostics.
 */
export interface RuntimeProviderMessage extends ProviderMessage {
  toolCalls?: readonly ProviderAssistantToolCall[];
}

export interface ProviderAssistantToolCall {
  providerToolCallId: string;
  toolName: ToolName;
  arguments: unknown;
}

export type ProviderBatchCallStatus =
  | "pending"
  | "awaiting_approval"
  | "approved"
  | "executing"
  | "succeeded"
  | "failed"
  | "outcome_unknown"
  | "denied"
  | "cancelled"
  | "not_executed";

export type ProviderBatchCallResultStatus =
  | "succeeded"
  | "failed"
  | "outcome_unknown"
  | "cancelled";

export interface ProviderBatchCallDiagnostic {
  order: number;
  providerToolCallId: string;
  toolName: ToolName;
  argumentsHash: string;
  argumentsBytes: number;
  runtimeToolCallId: string | null;
  status: ProviderBatchCallStatus;
  resultStatus: ProviderBatchCallResultStatus | null;
  errorCode: string | null;
  errorReason: string | null;
}

export type ProviderBatchStatus =
  | "in_progress"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "denied"
  | "cancelled"
  | "blocked";

/**
 * Sanitized, bounded metadata for one provider tool-call batch. It contains no
 * raw arguments, raw provider response text, credentials, or target paths.
 */
export interface ProviderBatchDiagnostic {
  batchId: string;
  runId: string;
  providerId: string;
  model: string;
  iteration: number;
  requestHash: string | null;
  callCount: number;
  calls: ProviderBatchCallDiagnostic[];
  status: ProviderBatchStatus;
  failureCode: string | null;
  failureReason: string | null;
}

export function serializeProviderArguments(args: unknown): string {
  try {
    return JSON.stringify(args ?? null);
  } catch {
    return "null";
  }
}

export function prepareProviderBatchToolCall(
  call: {
    providerToolCallId: string;
    toolName: ToolName;
    arguments: unknown;
  },
  order: number,
): ProviderBatchToolCall {
  const serialized = serializeProviderArguments(call.arguments);
  return {
    order,
    providerToolCallId: call.providerToolCallId,
    toolName: call.toolName,
    arguments: call.arguments,
    argumentsHash: sha256Hex(Buffer.from(serialized, "utf8")),
    argumentsBytes: Buffer.byteLength(serialized, "utf8"),
  };
}

function mutationTargetKey(
  toolName: ToolName,
  args: unknown,
  platform: RuntimePlatform,
): string | null {
  // Same-path conflict detection is strictly write/edit-only (contract 2.1.0:
  // `command` has no single target file and is never part of this check).
  if (toolName !== "write" && toolName !== "edit") return null;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return null;
  const rawPath = (args as Record<string, unknown>)["path"];
  if (typeof rawPath !== "string") return null;
  try {
    const normalized = normalizeProjectPath(rawPath).normalize("NFC");
    return platform === "win32" ? normalized.toLowerCase() : normalized;
  } catch {
    // An invalid path will be rejected by proposal validation. It cannot
    // cause a same-batch mutation conflict because it cannot mutate.
    return null;
  }
}

/**
 * Rejects a batch containing multiple mutating calls for one normalized path
 * before any call in the batch is proposed or executed. Windows comparison is
 * case-insensitive; other platforms compare the normalized path exactly.
 */
export function findConflictingBatchMutations(
  calls: readonly ProviderBatchToolCall[],
  platform: RuntimePlatform,
): { firstOrder: number; secondOrder: number } | null {
  const seen = new Map<string, number>();
  for (const call of calls) {
    const key = mutationTargetKey(call.toolName, call.arguments, platform);
    if (key === null) continue;
    const previous = seen.get(key);
    if (previous !== undefined) {
      return { firstOrder: previous, secondOrder: call.order };
    }
    seen.set(key, call.order);
  }
  return null;
}

export function providerBatchDiagnosticFromCalls(
  input: {
    batchId: string;
    runId: string;
    providerId: string;
    model: string;
    iteration: number;
    requestHash: string | null;
    calls: readonly ProviderBatchToolCall[];
  },
): ProviderBatchDiagnostic {
  const calls = input.calls.map((call) => ({
    order: call.order,
    providerToolCallId: call.providerToolCallId,
    toolName: call.toolName,
    argumentsHash: call.argumentsHash,
    argumentsBytes: call.argumentsBytes,
    runtimeToolCallId: null,
    status: "pending" as const,
    resultStatus: null,
    errorCode: null,
    errorReason: null,
  }));
  return {
    batchId: input.batchId,
    runId: input.runId,
    providerId: input.providerId,
    model: input.model,
    iteration: input.iteration,
    requestHash: input.requestHash,
    callCount: calls.length,
    calls,
    status: "in_progress",
    failureCode: null,
    failureReason: null,
  };
}
