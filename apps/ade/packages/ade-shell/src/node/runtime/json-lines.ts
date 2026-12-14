/**
 * Newline-delimited JSON-RPC framing for the runtime sidecar stdio pipe.
 *
 * Mirrors the frozen contract's RPC-1/RPC-2 rules without depending on Node's
 * TypeScript type stripping: one JSON value per LF, trailing CR tolerated,
 * blank lines ignored, a malformed or oversized frame is a typed transport
 * error and does not corrupt the decoder, and EOF inside a frame is an error.
 */
import type { NovaError, RpcMessage } from "../../common/contracts";

export const DEFAULT_MAX_FRAME_BYTES_LOCAL = 1024 * 1024;

export interface FrameLimits {
  maxFrameBytes?: number;
}

export type DecodeResult =
  | { kind: "message"; value: RpcMessage }
  | { kind: "error"; error: NovaError; fatal: false };

export class JsonLineFramer {
  protected buffer = "";
  protected discarding = false;
  protected readonly decoder = new TextDecoder("utf-8", { fatal: false });
  protected readonly maxFrameBytes: number;

  constructor(limits: FrameLimits = {}) {
    this.maxFrameBytes = limits.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES_LOCAL;
  }

  push(chunk: string | Uint8Array): DecodeResult[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    this.buffer += text;
    const results: DecodeResult[] = [];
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
      const bytes = Buffer.byteLength(line, "utf8");
      if (bytes > this.maxFrameBytes) {
        results.push({
          kind: "error",
          fatal: false,
          error: transportError(
            "FRAME_TOO_LARGE",
            `RPC frame is ${bytes} bytes; limit is ${this.maxFrameBytes}`,
            false,
          ),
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
          results.push({
            kind: "error",
            fatal: false,
            error: transportError("PARSE_ERROR", "frame is not a JSON-RPC 2.0 message", false),
          });
          continue;
        }
        results.push({ kind: "message", value: parsed as RpcMessage });
      } catch {
        results.push({
          kind: "error",
          fatal: false,
          error: transportError("PARSE_ERROR", "frame is not valid JSON", false),
        });
      }
    }
    if (!this.discarding && Buffer.byteLength(this.buffer, "utf8") > this.maxFrameBytes) {
      this.buffer = "";
      this.discarding = true;
      results.push({
        kind: "error",
        fatal: false,
        error: transportError(
          "FRAME_TOO_LARGE",
          `unterminated RPC frame exceeded ${this.maxFrameBytes} bytes and was discarded`,
          false,
        ),
      });
    }
    return results;
  }

  end(): DecodeResult[] {
    const residual = this.discarding ? "" : this.buffer;
    this.buffer = "";
    this.discarding = false;
    if (residual.trim().length === 0) return [];
    return [
      {
        kind: "error",
        fatal: false,
        error: transportError("PARSE_ERROR", "stream ended inside an RPC frame", false),
      },
    ];
  }
}

export function encodeFrame(
  message: RpcMessage,
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES_LOCAL,
): string {
  const line = JSON.stringify(message);
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes > maxFrameBytes) {
    throw transportError(
      "FRAME_TOO_LARGE",
      `RPC frame is ${bytes} bytes; limit is ${maxFrameBytes}`,
      false,
    );
  }
  return `${line}\n`;
}

export function isRpcResponse(
  message: RpcMessage,
): message is { jsonrpc: "2.0"; id: string | number | null; result: unknown } | {
  jsonrpc: "2.0";
  id: string | number | null;
  error: { code: number; message: string; data?: unknown };
} {
  return "result" in message || "error" in message;
}

export function isRpcNotification(
  message: RpcMessage,
): message is { jsonrpc: "2.0"; method: string; params?: unknown } {
  return "method" in message && !("id" in message);
}

export function rpcErrorToNovaError(value: unknown): NovaError {
  if (typeof value === "object" && value !== null) {
    const candidate = value as {
      code?: unknown;
      message?: unknown;
      retryable?: unknown;
      details?: unknown;
      data?: { code?: unknown; retryable?: unknown; details?: unknown };
    };
    const details =
      typeof candidate.details === "object" && candidate.details !== null
        ? (candidate.details as Record<string, unknown>)
        : typeof candidate.data?.details === "object" && candidate.data.details !== null
          ? (candidate.data.details as Record<string, unknown>)
          : undefined;
    if (typeof candidate.data?.code === "string") {
      return {
        code: candidate.data.code as NovaError["code"],
        message: typeof candidate.message === "string" ? candidate.message : candidate.data.code,
        retryable: candidate.data.retryable === true,
        ...(details === undefined ? {} : { details }),
      };
    }
    if (typeof candidate.code === "string") {
      return {
        code: candidate.code as NovaError["code"],
        message:
          typeof candidate.message === "string" && candidate.message.length > 0
            ? candidate.message
            : candidate.code,
        retryable: candidate.retryable === true,
        ...(details === undefined ? {} : { details }),
      };
    }
  }
  return transportError("INTERNAL_ERROR", "malformed RPC error object", false);
}

function transportError(
  code: NovaError["code"],
  message: string,
  retryable: boolean,
): NovaError {
  return { code, message, retryable };
}
