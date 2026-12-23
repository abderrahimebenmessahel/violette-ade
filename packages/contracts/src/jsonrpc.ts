import type { JsonValue } from "./canonical-json.ts";
import { violetteError, type VioletteError } from "./errors.ts";

/**
 * JSON-RPC 2.0 over newline-delimited UTF-8 JSON on the sidecar's stdio.
 *
 * Framing rules:
 * - One JSON value per line, terminated by LF. A trailing CR is tolerated.
 * - Blank lines are ignored.
 * - A frame larger than `maxFrameBytes` is rejected as FRAME_TOO_LARGE and
 *   discarded; the decoder stays usable.
 * - A malformed line produces PARSE_ERROR for that line; it does not kill the
 *   connection.
 * - A partial frame at end of stream is an error, never silently ignored.
 */
export const RPC_METHODS = {
  initialize: "violette/initialize",
  command: "violette/command",
  subscribe: "violette/subscribe",
  unsubscribe: "violette/unsubscribe",
  ping: "violette/ping",
  shutdown: "violette/shutdown",
  event: "violette/event",
} as const;

export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;

export interface RpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: JsonValue;
}

export interface RpcSuccessResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result: JsonValue;
}

export interface RpcErrorObject {
  code: number;
  message: string;
  data?: JsonValue;
}

export interface RpcErrorResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  error: RpcErrorObject;
}

export interface RpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: JsonValue;
}

export type RpcMessage = RpcRequest | RpcSuccessResponse | RpcErrorResponse | RpcNotification;

export const RPC_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  applicationError: -32000,
} as const;

export function encodeRpcMessage(message: RpcMessage, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES): string {
  const line = JSON.stringify(message);
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes > maxFrameBytes) {
    throw violetteError("FRAME_TOO_LARGE", `RPC frame is ${bytes} bytes; limit is ${maxFrameBytes}`, {
      retryable: false,
      details: { bytes, maxFrameBytes },
    });
  }
  return `${line}\n`;
}

export function rpcErrorResponse(id: string | number | null, error: VioletteError): RpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: RPC_ERROR_CODES.applicationError,
      message: error.message,
      data: {
        code: error.code,
        retryable: error.retryable,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    },
  };
}

export type DecodeEvent =
  | { kind: "message"; value: RpcMessage }
  | { kind: "error"; error: VioletteError; fatal: false };

export class JsonLineDecoder {
  private buffer = "";
  private discarding = false;
  private readonly decoder = new TextDecoder("utf-8", { fatal: false });
  private readonly maxFrameBytes: number;

  constructor(options: { maxFrameBytes?: number } = {}) {
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  }

  push(chunk: string | Uint8Array): DecodeEvent[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    this.buffer += text;
    const events: DecodeEvent[] = [];

    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);

      if (this.discarding) {
        this.discarding = false;
        continue;
      }
      if (line.length === 0) continue;

      const frameBytes = Buffer.byteLength(line, "utf8");
      if (frameBytes > this.maxFrameBytes) {
        events.push({
          kind: "error",
          fatal: false,
          error: violetteError("FRAME_TOO_LARGE", `RPC frame is ${frameBytes} bytes; limit is ${this.maxFrameBytes}`),
        });
        continue;
      }

      try {
        const parsed: unknown = JSON.parse(line);
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          (parsed as { jsonrpc?: unknown }).jsonrpc !== "2.0"
        ) {
          events.push({
            kind: "error",
            fatal: false,
            error: violetteError("PARSE_ERROR", "frame is not a JSON-RPC 2.0 message"),
          });
          continue;
        }
        events.push({ kind: "message", value: parsed as RpcMessage });
      } catch {
        events.push({
          kind: "error",
          fatal: false,
          error: violetteError("PARSE_ERROR", "frame is not valid JSON"),
        });
      }
    }

    if (!this.discarding && Buffer.byteLength(this.buffer, "utf8") > this.maxFrameBytes) {
      this.buffer = "";
      this.discarding = true;
      events.push({
        kind: "error",
        fatal: false,
        error: violetteError(
          "FRAME_TOO_LARGE",
          `unterminated RPC frame exceeded ${this.maxFrameBytes} bytes and was discarded`,
        ),
      });
    }

    return events;
  }

  /** Call at end of stream. A non-empty partial frame is an error. */
  end(): DecodeEvent[] {
    const residual = this.discarding ? "" : this.buffer;
    this.buffer = "";
    this.discarding = false;
    if (residual.trim().length === 0) return [];
    return [
      {
        kind: "error",
        fatal: false,
        error: violetteError("PARSE_ERROR", "stream ended inside an RPC frame"),
      },
    ];
  }
}

export function isRpcRequest(message: RpcMessage): message is RpcRequest {
  const candidate = message as Partial<RpcRequest>;
  return (
    typeof candidate.method === "string" &&
    (typeof candidate.id === "string" || typeof candidate.id === "number") &&
    !("result" in message) &&
    !("error" in message)
  );
}

export function isRpcResponse(message: RpcMessage): message is RpcSuccessResponse | RpcErrorResponse {
  return "result" in message || "error" in message;
}
