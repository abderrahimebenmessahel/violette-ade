import type { Readable } from "node:stream";
import type { RpcMessage } from "@violette/contracts";

export interface ChildLineReader {
  next(timeoutMs?: number): Promise<RpcMessage>;
  pending(): number;
  close(): void;
}

/** Line-framed JSON-RPC reader for a raw child stdout. */
export function createLineReader(stream: Readable): ChildLineReader {
  const queued: RpcMessage[] = [];
  const waiters: Array<{
    resolve: (message: RpcMessage) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  let buffer = "";
  let closed = false;

  const onData = (chunk: Buffer | string): void => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim().length === 0) continue;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        continue;
      }
      const waiter = waiters.shift();
      if (waiter !== undefined) {
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        queued.push(message);
      }
    }
  };
  const onEnd = (): void => {
    closed = true;
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("stream ended before a complete frame"));
    }
  };
  stream.on("data", onData);
  stream.on("end", onEnd);
  stream.on("close", onEnd);

  return {
    next: (timeoutMs = 5_000) => {
      const message = queued.shift();
      if (message !== undefined) return Promise.resolve(message);
      if (closed) return Promise.reject(new Error("stream ended before a complete frame"));
      return new Promise<RpcMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("timed out waiting for an RPC frame"));
        }, timeoutMs);
        waiters.push({ resolve, reject, timer });
      });
    },
    pending: () => queued.length,
    close: () => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("close", onEnd);
    },
  };
}
