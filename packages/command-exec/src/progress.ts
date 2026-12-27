import { StringDecoder } from "node:string_decoder";
import {
  COMMAND_PROGRESS_FRAME_MAX_BYTES,
  COMMAND_STREAM_MAX_BYTES,
} from "@violette/contracts";
import {
  PRIVATE_KEY_BEGIN,
  PRIVATE_KEY_END,
  redactCommandText,
} from "./redaction.ts";
import type { CommandProgressChunk } from "./types.ts";

export type CommandChannel = "stdout" | "stderr";

/**
 * Split `text` at the longest UTF-8 boundary whose encoded prefix is at most
 * `maxBytes`. Returns `[prefix, rest]`; an empty prefix means the first code
 * point does not fit in `maxBytes`.
 */
export function splitUtf8Prefix(
  text: string,
  maxBytes: number,
): [string, string] {
  if (maxBytes <= 0) return ["", text];
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return [text, ""];
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  if (end === 0) return ["", text];
  return [bytes.subarray(0, end).toString("utf8"), bytes.subarray(end).toString("utf8")];
}

interface ChannelState {
  decoder: StringDecoder;
  buffer: string;
  chunkSeq: number;
  inPrivateKeyBlock: boolean;
  ended: boolean;
}

export interface CommandProgressEmitterOptions {
  onProgress?: (chunk: CommandProgressChunk) => void;
  maxFrameBytes?: number;
  maxTotalBytes?: number;
}

/**
 * Streaming redacted progress chunker for command stdout/stderr.
 *
 * - Decodes UTF-8 incrementally with replacement characters; CRLF is preserved.
 * - Buffers complete lines where possible; splits long lines at UTF-8
 *   boundaries into frames of at most 2 KiB of redacted UTF-8.
 * - `chunkSeq` is per channel starting at 0.
 * - Aggregate emitted bytes across both channels is capped at 64 KiB; once
 *   reached, progress stops while raw capture continues.
 * - `onProgress` is best-effort: a throwing callback never breaks capture.
 * - Emits CommandProgressChunk values only; never constructs StreamFrames.
 */
export class CommandProgressEmitter {
  private readonly onProgress: ((chunk: CommandProgressChunk) => void) | undefined;
  private readonly maxFrameBytes: number;
  private readonly maxTotalBytes: number;
  private readonly states = new Map<CommandChannel, ChannelState>();
  private emittedBytes = 0;
  private disabled = false;

  constructor(options: CommandProgressEmitterOptions = {}) {
    this.onProgress = options.onProgress;
    this.maxFrameBytes =
      options.maxFrameBytes ?? COMMAND_PROGRESS_FRAME_MAX_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? COMMAND_STREAM_MAX_BYTES;
  }

  get totalEmittedBytes(): number {
    return this.emittedBytes;
  }

  push(channel: CommandChannel, bytes: Uint8Array): void {
    if (this.disabled) return;
    const state = this.stateFor(channel);
    if (state.ended) return;
    state.buffer += state.decoder.write(Buffer.from(bytes));
    this.drain(channel, state, false);
  }

  end(channel: CommandChannel): void {
    const state = this.stateFor(channel);
    if (state.ended) return;
    state.ended = true;
    if (this.disabled) {
      state.buffer = "";
      return;
    }
    state.buffer += state.decoder.end();
    this.drain(channel, state, true);
  }

  dispose(): void {
    this.disabled = true;
    for (const state of this.states.values()) {
      state.buffer = "";
      state.ended = true;
    }
  }

  private stateFor(channel: CommandChannel): ChannelState {
    let state = this.states.get(channel);
    if (state === undefined) {
      state = {
        decoder: new StringDecoder("utf8"),
        buffer: "",
        chunkSeq: 0,
        inPrivateKeyBlock: false,
        ended: false,
      };
      this.states.set(channel, state);
    }
    return state;
  }

  private drain(channel: CommandChannel, state: ChannelState, final: boolean): void {
    while (!this.disabled) {
      const newline = state.buffer.indexOf("\n");
      if (newline !== -1) {
        const line = state.buffer.slice(0, newline + 1);
        state.buffer = state.buffer.slice(newline + 1);
        this.emitText(channel, state, line);
        continue;
      }
      if (final) {
        if (state.buffer.length > 0) {
          const rest = state.buffer;
          state.buffer = "";
          this.emitText(channel, state, rest);
        }
        return;
      }
      if (Buffer.byteLength(state.buffer, "utf8") > this.maxFrameBytes) {
        const [piece, rest] = splitUtf8Prefix(state.buffer, this.maxFrameBytes);
        if (piece.length === 0) return;
        state.buffer = rest;
        this.emitText(channel, state, piece);
        continue;
      }
      return;
    }
  }

  private emitText(channel: CommandChannel, state: ChannelState, text: string): void {
    let redacted: string;
    if (state.inPrivateKeyBlock) {
      if (PRIVATE_KEY_END.test(text)) {
        state.inPrivateKeyBlock = false;
        redacted = "";
      } else {
        return;
      }
    } else if (PRIVATE_KEY_BEGIN.test(text)) {
      redacted = redactCommandText(text).text;
      if (!PRIVATE_KEY_END.test(text)) state.inPrivateKeyBlock = true;
    } else {
      redacted = redactCommandText(text).text;
    }

    if (redacted.length === 0) return;
    let remaining = redacted;
    while (remaining.length > 0) {
      if (this.disabled) return;
      const budget = this.maxTotalBytes - this.emittedBytes;
      if (budget <= 0) {
        this.disabled = true;
        return;
      }
      const cap = Math.min(this.maxFrameBytes, budget);
      let piece: string;
      if (Buffer.byteLength(remaining, "utf8") <= cap) {
        piece = remaining;
        remaining = "";
      } else {
        const [prefix, rest] = splitUtf8Prefix(remaining, cap);
        if (prefix.length === 0) {
          this.disabled = true;
          return;
        }
        piece = prefix;
        remaining = rest;
      }
      const pieceBytes = Buffer.byteLength(piece, "utf8");
      if (pieceBytes === 0) continue;
      const chunk: CommandProgressChunk = {
        channel,
        chunkSeq: state.chunkSeq,
        message: piece,
      };
      state.chunkSeq += 1;
      this.emittedBytes += pieceBytes;
      try {
        this.onProgress?.(chunk);
      } catch {
        // Progress is best-effort; capture and outcome must not be affected.
      }
    }
  }
}
