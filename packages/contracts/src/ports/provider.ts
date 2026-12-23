import type { VioletteError } from "../errors.ts";
import type { ToolDefinition, ToolName } from "../tool-types.ts";

/**
 * A reference to a credential. The secret itself is resolved by the host at
 * the last responsible moment and is never serialized into events, Canon,
 * logs, or test fixtures.
 */
export interface SecretRef {
  readonly kind: "secret-ref";
  readonly handle: string;
}

export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Present for `role: "tool"`. */
  toolCallId?: string;
  providerToolCallId?: string;
}

export interface ProviderRequest {
  requestId: string;
  model: string;
  messages: readonly ProviderMessage[];
  /** Tool definitions available to the model. Empty means "text only". */
  tools: readonly ToolDefinition[];
  /** Hard cap; a provider must fail rather than silently truncate. */
  maxOutputBytes: number;
  temperature: number;
  /** 1-based provider turn in the current agent loop. */
  iteration: number;
}

/** A tool request emitted by the model. It is not a runtime authority. */
export interface ProviderToolCall {
  providerToolCallId: string;
  toolName: ToolName;
  /** Untrusted model-provided arguments; validated by the runtime. */
  arguments: unknown;
}

export type ProviderFrame =
  | { type: "delta"; text: string }
  | { type: "completed"; message: string; frameCount: number }
  | { type: "tool_call"; toolCall: ProviderToolCall; frameCount: number }
  | { type: "error"; error: VioletteError };

/**
 * Streaming provider boundary.
 *
 * Contract obligations:
 * - Accept and honor an AbortSignal. On abort, stop yielding and throw an
 *   AbortError promptly (the runtime maps it to `provider.aborted`).
 * - Yield at least one delta for non-empty scripted output; frame boundaries
 *   must be deterministic for a fixed request/script.
 * - A `tool_call` frame is a *request*, not an execution. The runtime creates
 *   its own `toolCallId`; the provider id is never used as runtime authority.
 * - Never share a hidden module-level client. Two instances must be fully
 *   independent and safe to run concurrently.
 * - Never fall back to a hosted proxy, environment key, or default endpoint.
 */
export interface ProviderPort {
  readonly providerId: string;
  readonly model: string;
  stream(
    request: ProviderRequest,
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrame>;
}

/**
 * Bounded, redacted tool result prepared for provider egress. The `content`
 * is ephemeral and identical to what the provider receives; the runtime
 * records only its hash and metadata in Canon.
 */
export interface ToolResultProjection {
  toolCallId: string;
  providerToolCallId: string | null;
  toolName: ToolName;
  status: "succeeded" | "failed" | "outcome_unknown" | "cancelled";
  targetPath: string;
  content: string;
  originalHash: string;
  projectionHash: string;
  originalBytes: number;
  projectionBytes: number;
  truncated: boolean;
  redactions: string[];
}

/** Default bound for the projection sent back to a provider. */
export const PROVIDER_TOOL_RESULT_MAX_BYTES = 4 * 1024;

/**
 * Explicit configuration. Every field needed to reach a provider is supplied
 * by the host; nothing is inferred from the environment.
 */
export interface ProviderConfig {
  providerId: string;
  model: string;
  /** `fake` for the deterministic provider; `http` requires an explicit baseUrl. */
  transport: "fake" | "http";
  /** Required for `http`; there is no default. */
  baseUrl?: string;
  credential?: SecretRef;
  maxOutputBytes: number;
}

export interface ProviderFactory {
  readonly transport: "fake" | "http";
  create(config: ProviderConfig): ProviderPort;
}

export class ProviderAbortError extends Error {
  readonly code = "PROVIDER_ABORTED" as const;

  constructor(message = "provider stream aborted") {
    super(message);
    this.name = "ProviderAbortError";
  }
}

export function isProviderAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "PROVIDER_ABORTED")
  );
}
