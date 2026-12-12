import type { NovaError } from "../errors.ts";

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
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ProviderRequest {
  requestId: string;
  model: string;
  messages: readonly ProviderMessage[];
  /** Hard cap; a provider must fail rather than silently truncate. */
  maxOutputBytes: number;
  temperature: number;
}

export type ProviderFrame =
  | { type: "delta"; text: string }
  | { type: "completed"; message: string; frameCount: number }
  | { type: "error"; error: NovaError };

/**
 * Streaming provider boundary.
 *
 * Contract obligations:
 * - Accept and honor an AbortSignal. On abort, stop yielding and throw an
 *   AbortError promptly (the runtime maps it to `provider.aborted`).
 * - Yield at least one delta for non-empty scripted output; frame boundaries
 *   must be deterministic for a fixed request/script.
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
