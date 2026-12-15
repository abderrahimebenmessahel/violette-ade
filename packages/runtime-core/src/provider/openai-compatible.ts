import {
  ProviderAbortError,
  isToolName,
  novaError,
  type NovaError,
  type ProviderConfig,
  type ProviderFrame,
  type ProviderMessage,
  type ProviderPort,
  type ProviderRequest,
  type SecretRef,
  type ToolDefinition,
} from "@novaade/contracts";
import { decodeOpenAIStream } from "./openai-stream.ts";

export interface HttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly body: AsyncIterable<Uint8Array> | null;
}

export interface FetchInitLike {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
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
}

export interface OpenAICompatibleDeps {
  secrets: SecretLookup;
  fetch?: FetchLike;
}

const DEFAULT_REQUEST_PATH = "/chat/completions";

function validateOptions(options: OpenAICompatibleOptions): URL {
  if (typeof options.providerId !== "string" || options.providerId.length === 0) {
    throw novaError("PROVIDER_CONFIG_REQUIRED", "providerId is required");
  }
  if (typeof options.model !== "string" || options.model.length === 0) {
    throw novaError("PROVIDER_CONFIG_REQUIRED", "model is required");
  }
  if (options.networkEnabled !== true) {
    throw novaError(
      "PROVIDER_CONFIG_REQUIRED",
      "the OpenAI-compatible provider requires explicit network enablement",
    );
  }
  let base: URL;
  try {
    base = new URL(options.baseUrl);
  } catch {
    throw novaError("PROVIDER_CONFIG_REQUIRED", "baseUrl must be an absolute URL");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw novaError("PROVIDER_CONFIG_REQUIRED", "baseUrl must use http or https");
  }
  const credential = options.credential;
  if (
    typeof credential !== "object" ||
    credential === null ||
    credential.kind !== "secret-ref" ||
    typeof credential.handle !== "string" ||
    credential.handle.length === 0
  ) {
    throw novaError("PROVIDER_CONFIG_REQUIRED", "credential must be an explicit SecretRef");
  }
  if (
    typeof options.maxOutputBytes !== "number" ||
    !Number.isSafeInteger(options.maxOutputBytes) ||
    options.maxOutputBytes < 1
  ) {
    throw novaError("PROVIDER_CONFIG_REQUIRED", "maxOutputBytes must be a positive integer");
  }
  return base;
}

function toWireMessages(messages: readonly ProviderMessage[]): unknown[] {
  return messages.map((message) => {
    const wire: Record<string, unknown> = {
      role: message.role,
      content: message.content,
    };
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

  constructor(options: OpenAICompatibleOptions, deps: OpenAICompatibleDeps) {
    const base = validateOptions(options);
    const fetchImpl = deps.fetch ?? defaultFetch();
    if (fetchImpl === null || typeof fetchImpl !== "function") {
      throw novaError(
        "PROVIDER_CONFIG_REQUIRED",
        "no fetch implementation is available; inject one explicitly",
      );
    }
    this.options = options;
    this.deps = deps;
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
    const response = await this.openResponse(request, options.signal);
    const body = response.body;
    if (body === null) {
      throw novaError("PROVIDER_FAILED", "provider returned no response body", {
        details: { reason: "empty_body" },
      });
    }
    const maxBytes = Math.min(request.maxOutputBytes, this.options.maxOutputBytes);
    yield* decodeOpenAIStream({ signal: options.signal, maxBytes, body });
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
      throw novaError("PROVIDER_CONFIG_REQUIRED", "provider credential could not be resolved");
    }
    if (typeof secret !== "string" || secret.length === 0) {
      throw novaError("PROVIDER_CONFIG_REQUIRED", "provider credential could not be resolved");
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
      response = await this.fetchImpl(this.endpoint.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: "Bearer " + secret,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw new ProviderAbortError();
      throw novaError("PROVIDER_FAILED", "provider request failed", {
        details: { reason: "transport_error" },
      });
    }
    if (!response.ok) {
      // Never read or surface the response body: it can echo credentials.
      throw novaError("PROVIDER_FAILED", "provider returned a non-success status", {
        details: { status: response.status },
      });
    }
    if (response.body === null) {
      throw novaError("PROVIDER_FAILED", "provider returned no response body", {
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

