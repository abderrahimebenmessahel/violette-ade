/**
 * Minimal Server-Sent Events decoder for the OpenAI-compatible streaming
 * provider.
 *
 * It is intentionally small: LF/CRLF line handling, multi-line `data:`
 * fields, comments, and one JSON value per event. It never returns partial
 * JSON as valid data; the provider maps malformed payloads to a typed error
 * frame.
 */
export interface SseEvent {
  data: string;
}

export class SseDecoder {
  private buffer = "";
  private dataLines: string[] = [];
  private readonly decoder = new TextDecoder("utf-8", { fatal: false });

  /** Accepts a chunk of bytes and returns every complete event. */
  push(chunk: Uint8Array): SseEvent[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drain(false);
  }

  /** Flushes the decoder at end of stream; returns any trailing event. */
  end(): SseEvent[] {
    this.buffer += this.decoder.decode();
    return this.drain(true);
  }

  private drain(final: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline === -1) break;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      this.consumeLine(line, events);
    }
    if (final) {
      const trailing = this.buffer.replace(/\r$/, "");
      this.buffer = "";
      if (trailing.length > 0) this.consumeLine(trailing, events);
      this.dispatch(events);
    }
    return events;
  }

  private consumeLine(line: string, events: SseEvent[]): void {
    if (line.length === 0) {
      this.dispatch(events);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
  }

  private dispatch(events: SseEvent[]): void {
    if (this.dataLines.length === 0) return;
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    if (data.trim().length === 0) return;
    events.push({ data });
  }
}
