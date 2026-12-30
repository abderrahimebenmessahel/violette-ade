import {
  ProviderAbortError,
  violetteError,
  type VioletteError,
  type ProviderFrame,
  type ToolName,
} from "@violette/contracts";
import { SseDecoder } from "./sse.ts";
import { MAX_PROVIDER_BATCH_TOOL_CALLS } from "./batch.ts";

interface WireToolCall {
  index: number;
  id: string | null;
  name: string | null;
  arguments: string;
}

export interface OpenAIStreamContext {
  signal: AbortSignal;
  maxBytes: number;
  body: AsyncIterable<Uint8Array>;
  /**
   * Optional tool-name gate for direct adapter use. When omitted the parser
   * emits raw provider tool names verbatim; RuntimeCore always validates raw
   * names against the addressed run's allowed tool set before any frame.
   */
  allowedToolNames?: readonly string[];
}

interface StreamState {
  accumulated: string;
  frameCount: number;
  finishReason: string | null;
  done: boolean;
  error: VioletteError | null;
  toolCalls: Map<number, WireToolCall>;
  pending: ProviderFrame[];
  allowedToolNames: ReadonlySet<string> | null;
}

// consumeEvent is implemented below.

function consumeEvent(state: StreamState, data: string): void {
  if (data === "[DONE]") {
    state.done = true;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    state.error = violetteError("PROVIDER_FAILED", "provider sent malformed stream JSON", {
      details: { reason: "malformed_stream" },
    });
    state.done = true;
    return;
  }
  if (typeof parsed !== "object" || parsed === null) {
    state.error = violetteError("PROVIDER_FAILED", "provider stream event is not an object", {
      details: { reason: "malformed_stream" },
    });
    state.done = true;
    return;
  }
  const record = parsed as Record<string, unknown>;
  if (record["error"] !== undefined) {
    state.error = violetteError("PROVIDER_FAILED", "provider reported an error event", {
      details: { reason: "provider_error" },
    });
    state.done = true;
    return;
  }
  const choices = record["choices"];
  if (!Array.isArray(choices) || choices.length === 0) return;
  const choice = choices[0];
  if (typeof choice !== "object" || choice === null) return;
  const choiceRecord = choice as Record<string, unknown>;
  if (typeof choiceRecord["finish_reason"] === "string") {
    state.finishReason = choiceRecord["finish_reason"];
  }
  const delta = choiceRecord["delta"];
  if (typeof delta !== "object" || delta === null) return;
  const deltaRecord = delta as Record<string, unknown>;
  const content = deltaRecord["content"];
  if (typeof content === "string" && content.length > 0) {
    state.accumulated += content;
    state.frameCount += 1;
    state.pending.push({ type: "delta", text: content });
  }
  const wireCalls = deltaRecord["tool_calls"];
  if (!Array.isArray(wireCalls)) return;
  for (const rawCall of wireCalls) {
    if (typeof rawCall !== "object" || rawCall === null) continue;
    const call = rawCall as Record<string, unknown>;
    const index = typeof call["index"] === "number" ? call["index"] : 0;
    const existing = state.toolCalls.get(index) ?? {
      index,
      id: null,
      name: null,
      arguments: "",
    };
    if (typeof call["id"] === "string" && call["id"].length > 0) existing.id = call["id"];
    const fn = call["function"];
    if (typeof fn === "object" && fn !== null) {
      const fnRecord = fn as Record<string, unknown>;
      if (typeof fnRecord["name"] === "string" && fnRecord["name"].length > 0) {
        existing.name = fnRecord["name"];
      }
      if (typeof fnRecord["arguments"] === "string") {
        existing.arguments += fnRecord["arguments"];
      }
    }
    state.toolCalls.set(index, existing);
    if (state.toolCalls.size > MAX_PROVIDER_BATCH_TOOL_CALLS) {
      // Bound the batch as soon as it exceeds the cap; do not keep collecting
      // unbounded provider tool-call fragments.
      state.error = violetteError(
        "PROVIDER_FAILED",
        "provider tool-call batch exceeded the maximum call count",
        {
          details: {
            reason: "batch_too_large",
            maxCalls: MAX_PROVIDER_BATCH_TOOL_CALLS,
            observedCalls: state.toolCalls.size,
          },
        },
      );
      break;
    }
  }
}

function terminalFrames(state: StreamState): ProviderFrame[] {
  const calls = [...state.toolCalls.values()].sort((left, right) => left.index - right.index);
  if (calls.length > MAX_PROVIDER_BATCH_TOOL_CALLS) {
    return [
      {
        type: "error",
        error: violetteError(
          "PROVIDER_FAILED",
          "provider tool-call batch exceeded the maximum call count",
          {
            details: {
              reason: "batch_too_large",
              maxCalls: MAX_PROVIDER_BATCH_TOOL_CALLS,
              observedCalls: calls.length,
            },
          },
        ),
      },
    ];
  }
  if (calls.length === 0) {
    if (state.finishReason === "tool_calls" || state.finishReason === "function_call") {
      return [
        {
          type: "error",
          error: violetteError("PROVIDER_FAILED", "provider finished a tool turn without a tool call", {
            details: { reason: "missing_tool_call" },
          }),
        },
      ];
    }
    return [{ type: "completed", message: state.accumulated, frameCount: state.frameCount }];
  }

  const seenIds = new Set<string>();
  const frames: ProviderFrame[] = [];
  for (const call of calls) {
    if (call.id === null || call.id.length === 0) {
      return [
        {
          type: "error",
          error: violetteError("PROVIDER_FAILED", "provider returned a tool call without an id", {
            details: { reason: "missing_tool_call_id", callIndex: call.index },
          }),
        },
      ];
    }
    if (seenIds.has(call.id)) {
      return [
        {
          type: "error",
          error: violetteError("PROVIDER_FAILED", "provider returned duplicate tool call ids", {
            details: { reason: "duplicate_provider_tool_call_id", callIndex: call.index },
          }),
        },
      ];
    }
    seenIds.add(call.id);
    if (call.name === null || call.name.length === 0) {
      return [
        {
          type: "error",
          error: violetteError("PROVIDER_FAILED", "provider returned a tool call without a name", {
            details: { reason: "missing_tool_name", providerToolCallId: call.id },
          }),
        },
      ];
    }
    if (state.allowedToolNames !== null && !state.allowedToolNames.has(call.name)) {
      return [
        {
          type: "error",
          error: violetteError("TOOL_NOT_ALLOWED", "tool " + call.name + " is not in the tool surface", {
            details: { providerToolCallId: call.id },
          }),
        },
      ];
    }
    let parsedArguments: unknown;
    try {
      parsedArguments = call.arguments.trim().length === 0 ? {} : JSON.parse(call.arguments);
    } catch {
      return [
        {
          type: "error",
          error: violetteError("PROVIDER_FAILED", "provider tool arguments are malformed", {
            details: {
              reason: "malformed_tool_arguments",
              providerToolCallId: call.id,
              toolName: call.name,
            },
          }),
        },
      ];
    }
    frames.push({
      type: "tool_call",
      toolCall: {
        providerToolCallId: call.id,
        // Raw provider name; RuntimeCore validates it against the run's
        // allowed tool set before emitting any stream frame.
        toolName: call.name as ToolName,
        arguments: parsedArguments,
      },
      frameCount: state.frameCount,
    });
  }
  return frames;
}

/**
 * Decodes an OpenAI-compatible SSE stream into contract frames.
 *
 * Deltas are yielded as they arrive; a tool call is yielded only after the
 * complete argument string has parsed, so a truncated call becomes a typed
 * error frame and never an executable request. The abort signal is checked
 * before reading, after every chunk, and around the reader's completion.
 */
export async function* decodeOpenAIStream(
  context: OpenAIStreamContext,
): AsyncIterable<ProviderFrame> {
  const state: StreamState = {
    accumulated: "",
    frameCount: 0,
    finishReason: null,
    done: false,
    error: null,
    toolCalls: new Map<number, WireToolCall>(),
    pending: [],
    allowedToolNames:
      context.allowedToolNames === undefined
        ? null
        : new Set(context.allowedToolNames),
  };
  const decoder = new SseDecoder();

  try {
    for await (const chunk of context.body) {
      if (context.signal.aborted) throw new ProviderAbortError();
      for (const event of decoder.push(chunk)) {
        consumeEvent(state, event.data);
        if (state.done || state.error !== null) break;
      }
      for (const frame of state.pending.splice(0)) yield frame;
      if (state.done || state.error !== null) break;
      const bytes = Buffer.byteLength(state.accumulated, "utf8");
      if (bytes > context.maxBytes) {
        throw violetteError("PROVIDER_OUTPUT_TOO_LARGE", "provider output exceeded the runtime cap", {
          details: { bytes, maxOutputBytes: context.maxBytes },
        });
      }
    }
    if (!state.done && state.error === null && !context.signal.aborted) {
      for (const event of decoder.end()) {
        consumeEvent(state, event.data);
        if (state.done || state.error !== null) break;
      }
      for (const frame of state.pending.splice(0)) yield frame;
    }
  } catch (error) {
    if (error instanceof ProviderAbortError) throw error;
    if (
      (typeof error === "object" &&
        error !== null &&
        ((error as { name?: unknown }).name === "AbortError" ||
          (error as { code?: unknown }).code === "ABORT_ERR")) ||
      context.signal.aborted
    ) {
      throw new ProviderAbortError();
    }
    if (typeof error === "object" && error !== null && "code" in error) throw error;
    throw violetteError("PROVIDER_FAILED", "provider stream disconnected", {
      details: { reason: "stream_disconnected" },
    });
  }

  if (context.signal.aborted) throw new ProviderAbortError();
  if (state.error !== null) {
    yield { type: "error", error: state.error };
    return;
  }
  for (const terminal of terminalFrames(state)) yield terminal;
}
