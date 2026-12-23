import type { RpcMessage } from "@violette/contracts";
import { encodeRpcMessage, violetteError } from "@violette/contracts";

/** Structural view of the output side, so tests can use an in-memory stream. */
export interface WritableLike {
  write(chunk: string, callback: (error?: Error | null) => void): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  end?(): void;
}

export interface FrameWriterOptions {
  maxFrameBytes: number;
}

/**
 * Serialized, backpressure-aware frame writer.
 *
 * Each frame's write callback fires only when the underlying stream flushed
 * the bytes (or failed). Awaiting that callback is the host's backpressure
 * mechanism: a subscription pump cannot consume durable events faster than the
 * pipe accepts them, so pressure propagates to the bounded transport queue
 * instead of accumulating in memory. There is no hidden unbounded write queue.
 */
export class FrameWriter {
  private readonly output: WritableLike;
  private readonly maxFrameBytes: number;
  private readonly pending = new Set<(error: Error) => void>();
  private closed = false;

  constructor(output: WritableLike, options: FrameWriterOptions) {
    this.output = output;
    this.maxFrameBytes = options.maxFrameBytes;
    this.output.on("error", this.onClose);
    this.output.on("close", this.onClose);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async write(message: RpcMessage): Promise<void> {
    if (this.closed) {
      throw violetteError("INTERNAL_ERROR", "sidecar output is closed");
    }
    const frame = encodeRpcMessage(message, this.maxFrameBytes);
    await new Promise<void>((resolve, reject) => {
      const fail = (error: Error): void => {
        this.pending.delete(fail);
        reject(violetteError("INTERNAL_ERROR", `sidecar output failed: ${error.message}`));
      };
      this.pending.add(fail);
      try {
        this.output.write(frame, (error?: Error | null) => {
          this.pending.delete(fail);
          if (error !== undefined && error !== null) {
            this.closed = true;
            reject(
              violetteError("INTERNAL_ERROR", `sidecar output failed: ${error.message}`),
            );
            return;
          }
          resolve();
        });
      } catch (error) {
        this.pending.delete(fail);
        this.closed = true;
        reject(
          violetteError(
            "INTERNAL_ERROR",
            `sidecar output write threw: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    });
  }

  /** Reject any write that can no longer flush and stop accepting frames. */
  close(): void {
    this.onClose();
  }

  private readonly onClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    const pending = [...this.pending];
    this.pending.clear();
    for (const fail of pending) fail(new Error("stream closed"));
  };
}
