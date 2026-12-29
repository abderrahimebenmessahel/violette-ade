import {
  ProviderAbortError,
  TOOL_NAMES,
  violetteError,
  type VioletteError,
  type ProviderConfig,
  type ProviderFrame,
  type ProviderMessage,
  type ProviderPort,
  type ProviderRequest,
  type SecretRef,
  type ToolDefinition,
} from "@violette/contracts";
import { decodeOpenAIStream } from "./openai-stream.ts";
import { serializeProviderArguments, type RuntimeProviderMessage } from "./batch.ts";
import { validateProviderEndpoint } from "./endpoint-policy.ts";

export interface HttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly redirected?: boolean;
  readonly body: AsyncIterable<Uint8Array> | null;
}

export interface FetchInitLike {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  redirect: "manual";
}

export type FetchLike = (url: string, init: FetchInitLike) => Promise<HttpResponseLike>;

export interface SecretLookup {
  resolve(ref: SecretRef): Promise<string>;
}

export interface OpenAICompatibleOptions {
  providerId: string;
  model: string;
  baseUrl: string;
  credential: SecretRef;
  networkEnabled: boolean;
  maxOutputBytes: number;
  temperature?: number;
  requestPath?: string;
  /** Explicit exception for an HTTP loopback development provider. */
  allowLoopbackHttp?: boolean;
  /** Explicit exception for private/local-network provider endpoints. */
  allowPrivateNetwork?: boolean;
  /** Bounds headers and stream lifetime; defaults to 30 seconds. */
  timeoutMs?: number;
}

export interface OpenAICompatibleDeps {
  secrets: SecretLookup;
  fetch?: FetchLike;
}

const DEFAULT_REQUEST_PATH = "/chat/completions";
export const DEFAULT_PROVIDER_TIMEOUT_MS = 30_000;
const MAX_PROVIDER_TIMEOUT_MS = 10 * 60_000;

function validateOptions(options: OpenAICompatibleOptions): URL {
  if (typeof options.providerId !== "string" || options.providerId.length === 0) {
    throw violetteError("PROVIDER_CONFIG_REQUIRED", "providerId is required");
  }
  if (typeof options.model !== "string" || options.model.length === 0) {
    throw violetteError("PROVIDER_CONFIG_REQUIRED", "model is required");
  }
  const endpoint = validateProviderEndpoint({
    baseUrl: options.baseUrl,
    networkEnabled: options.networkEnabled,
    allowLoopbackHttp: options.allowLoopbackHttp === true,
    allowPrivateNetwork: options.allowPrivateNetwork === true,
  });
  if (!endpoint.ok) {
    throw violetteError("PROVIDER_CONFIG_REQUIRED", endpoint.message, {
      details: { reason: endpoint.reason },
    });
  }
  const base = endpoint.url;
  const credential = options.credential;
  if (
    typeof credential !== "object" ||
    credential === null ||
    credential.kind !== "secret-ref" ||
    typeof credential.handle !== "string" ||
    credential.handle.length === 0
  ) {
    throw violetteError("PROVIDER_CONFIG_REQUIRED", "credential must be an explicit SecretRef");
  }
  if (
    typeof options.maxOutputBytes !== "number" ||
    !Number.isSafeInteger(options.maxOutputBytes) ||
    options.maxOutputBytes < 1
  ) {
    throw violetteError("PROVIDER_CONFIG_REQUIRED", "maxOutputBytes must be a positive integer");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_PROVIDER_TIMEOUT_MS
  ) {
    throw violetteError(
      "PROVIDER_CONFIG_REQUIRED",
      `timeoutMs must be an integer in [1, ${MAX_PROVIDER_TIMEOUT_MS}]`,
    );
  }
  return base;
}

function statusFailure(status: number): VioletteError {
  if (status >= 300 && status < 400) {
    return violetteError("PROVIDER_FAILED", "provider redirects are not allowed", {
      details: { reason: "redirect_blocked", status },
    });
  }
  if (status === 401 || status === 403) {
    return violetteError("PROVIDER_FAILED", "provider authentication failed", {
      details: { reason: "authentication_failed", status },
    });
  }
  if (status === 429) {
    return violetteError("PROVIDER_FAILED", "provider rate limit exceeded", {
      details: { reason: "rate_limited", status },
    });
  }
  if (status === 408 || status === 504) {
    return violetteError("PROVIDER_FAILED", "provider request timed out", {
      details: { reason: "timeout", status },
    });
  }
  if (status >= 500) {
    return violetteError("PROVIDER_FAILED", "provider returned a server error", {
      details: { reason: "provider_unavailable", status },
    });
  }
  return violetteError("PROVIDER_FAILED", "provider rejected the request", {
    details: { reason: "request_rejected", status },
  });
}

function toWireMessages(messages: readonly ProviderMessage[]): unknown[] {
  return messages.map((message) => {
    const wire: Record<string, unknown> = {
      role: message.role,
      content: message.content,
    };
    // Runtime-internal assistant tool-call batch extension: preserve the
    // complete assistant tool_calls array before its tool results. The HTTP
    // body is the standard OpenAI-compatible shape; the extension is never
    // serialized into Violette ADE Canon/RPC/events.
    const toolCalls = (message as RuntimeProviderMessage).toolCalls;
    if (message.role === "assistant" && Array.isArray(toolCalls) && toolCalls.length > 0) {
      wire["tool_calls"] = toolCalls.map((call) => ({
        id: call.providerToolCallId,
        type: "function",
        function: {
          name: call.toolName,
          arguments: serializeProviderArguments(call.arguments),
        },
      }));
    }
    if (message.role === "tool") {
      wire["tool_call_id"] = message.providerToolCallId ?? message.toolCallId;
    }
    return wire;
  });
}

function toWireTools(tools: readonly ToolDefinition[]): unknown[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function isAbort(error: unknown): boolean {
  return (
    error instanceof ProviderAbortError ||
    (typeof error === "object" &&
      error !== null &&
      ((error as { name?: unknown }).name === "AbortError" ||
        (error as { code?: unknown }).code === "ABORT_ERR"))
  );
}

function defaultFetch(): FetchLike | null {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate !== "function") return null;
  return (url, init) =>
    (candidate as (input: string, init: FetchInitLike) => Promise<HttpResponseLike>)(url, init);
}

/**
 * OpenAI-compatible chat-completions streaming adapter.
 *
 * Explicit configuration only: endpoint, model, credential reference, and
 * network enablement are supplied by the host. The key is resolved at the
 * last responsible moment through the injected boundary and is never stored,
 * logged, or placed in an event. AbortSignal is propagated to fetch and
 * checked around every read, so an aborted turn cannot become a completion.
 */
export class OpenAICompatibleProvider implements ProviderPort {
  readonly providerId: string;
  readonly model: string;
  readonly config: ProviderConfig;

  private readonly options: OpenAICompatibleOptions;
  private readonly deps: OpenAICompatibleDeps;
  private readonly endpoint: URL;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: OpenAICompatibleOptions, deps: OpenAICompatibleDeps) {
    const base = validateOptions(options);
    const fetchImpl = deps.fetch ?? defaultFetch();
    if (fetchImpl === null || typeof fetchImpl !== "function") {
      throw violetteError(
        "PROVIDER_CONFIG_REQUIRED",
        "no fetch implementation is available; inject one explicitly",
      );
    }
    this.options = options;
    this.deps = deps;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
    this.providerId = options.providerId;
    this.model = options.model;
    this.config = {
      providerId: options.providerId,
      model: options.model,
      transport: "http",
      baseUrl: options.baseUrl,
      credential: options.credential,
      maxOutputBytes: options.maxOutputBytes,
    };
    const path = options.requestPath ?? DEFAULT_REQUEST_PATH;
    const relativePath = path.startsWith("/") ? path.slice(1) : path;
    this.endpoint = new URL(
      relativePath,
      base.toString().endsWith("/") ? base.toString() : base.toString() + "/",
    );
    this.fetchImpl = fetchImpl;
  }

  // stream is implemented below.
  async *streamPlaceholder(): AsyncIterable<ProviderFrame> {
    yield { type: "completed", message: "", frameCount: 0 };
  }

  async *stream(
    request: ProviderRequest,
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrame> {
    if (options.signal.aborted) throw new ProviderAbortError();
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = (): void => controller.abort();
    options.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      const response = await this.openResponse(request, controller.signal);
      if (response.redirected === true) {
        throw violetteError("PROVIDER_FAILED", "provider redirects are not allowed", {
          details: { reason: "redirect_blocked", status: response.status },
        });
      }
      const body = response.body;
      if (body === null) {
        throw violetteError("PROVIDER_FAILED", "provider returned no response body", {
          details: { reason: "empty_body" },
        });
      }
      const maxBytes = Math.min(request.maxOutputBytes, this.options.maxOutputBytes);
      // The runtime sends the run's tool definitions in `request.tools`; use
      // them as the adapter-level name gate. Empty tools keeps the legacy
      // 2.0.0 three-tool surface for standalone adapter callers.
      const allowedToolNames =
        request.tools.length > 0
          ? request.tools.map((tool) => tool.name)
          : TOOL_NAMES;
      yield* decodeOpenAIStream({
        signal: controller.signal,
        maxBytes,
        body,
        allowedToolNames,
      });
    } catch (error) {
      if (timedOut) {
        throw violetteError("PROVIDER_FAILED", "provider request timed out", {
          details: { reason: "timeout" },
        });
      }
      if (options.signal.aborted || isAbort(error)) throw new ProviderAbortError();
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
    }
  }

  private async openResponse(
    request: ProviderRequest,
    signal: AbortSignal,
  ): Promise<HttpResponseLike> {
    if (signal.aborted) throw new ProviderAbortError();
    let secret: string;
    try {
      secret = await this.deps.secrets.resolve(this.options.credential);
    } catch {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "provider credential could not be resolved", {
        details: { reason: "credential_unavailable" },
      });
    }
    if (typeof secret !== "string" || secret.length === 0) {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "provider credential could not be resolved", {
        details: { reason: "credential_unavailable" },
      });
    }
    if (signal.aborted) throw new ProviderAbortError();

    const body = {
      model: request.model,
      messages: toWireMessages(request.messages),
      ...(request.tools.length === 0 ? {} : { tools: toWireTools(request.tools) }),
      ...(request.tools.length === 0 ? {} : { tool_choice: "auto" }),
      temperature: request.temperature,
      stream: true,
    };

    let response: HttpResponseLike;
    try {
      // `redirect: "manual"` guarantees that credentials are never forwarded
      // to a redirect target or another origin.
      response = await this.fetchImpl(this.endpoint.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: "Bearer " + secret,
        },
        body: JSON.stringify(body),
        signal,
        redirect: "manual",
      });
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw new ProviderAbortError();
      throw violetteError("PROVIDER_FAILED", "provider request failed", {
        details: { reason: "network_error" },
      });
    }
    if (response.redirected === true) {
      throw violetteError("PROVIDER_FAILED", "provider redirects are not allowed", {
        details: { reason: "redirect_blocked", status: response.status },
      });
    }
    if (!response.ok) {
      // Never read or surface the response body: it can echo credentials.
      throw statusFailure(response.status);
    }
    if (response.body === null) {
      throw violetteError("PROVIDER_FAILED", "provider returned no response body", {
        details: { reason: "empty_body" },
      });
    }
    return response;
  }
}

export function createOpenAICompatibleProvider(
  options: OpenAICompatibleOptions,
  deps: OpenAICompatibleDeps,
): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider(options, deps);
}

