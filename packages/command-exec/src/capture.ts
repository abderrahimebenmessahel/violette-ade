import {
  COMMAND_OUTPUT_STORE_MAX_BYTES,
  type BlobResultRef,
  type CommandStreamSummary,
} from "@violette/contracts";
import type { CommandBlobWriter } from "./types.ts";

/**
 * Per-stream raw capture: retains the exact prefix up to the 1 MiB stored cap
 * while continuing to count all observed bytes beyond the cap.
 */
export class CommandStreamCapture {
  readonly capBytes: number;
  private readonly chunks: Buffer[] = [];
  private storedBytes = 0;
  totalBytes = 0;

  constructor(capBytes: number = COMMAND_OUTPUT_STORE_MAX_BYTES) {
    this.capBytes = capBytes;
  }

  append(chunk: Uint8Array): void {
    this.totalBytes += chunk.byteLength;
    if (this.storedBytes >= this.capBytes) return;
    const remaining = this.capBytes - this.storedBytes;
    const part =
      chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
    if (part.byteLength > 0) {
      this.chunks.push(Buffer.from(part));
      this.storedBytes += part.byteLength;
    }
  }

  /** Exact stored prefix (<= capBytes). */
  prefixBytes(): Uint8Array {
    return Buffer.concat(this.chunks, this.storedBytes);
  }

  /** True when observed bytes exceeded the stored prefix. */
  get outputTruncated(): boolean {
    return this.totalBytes > this.storedBytes;
  }
}

export interface StreamFinalization {
  summary: CommandStreamSummary;
  persistenceFailed: boolean;
}

/**
 * Persist the stored raw prefix through the host-provided task-local blob
 * writer. `blob` is null and `truncated` true only when persistence failed;
 * otherwise the exact prefix (including an empty prefix) is stored and
 * `truncated` reflects whether observed bytes exceeded the cap.
 */
export async function persistStreamSummary(
  capture: CommandStreamCapture,
  blobs: CommandBlobWriter,
): Promise<StreamFinalization> {
  try {
    const ref: BlobResultRef = await blobs.put(capture.prefixBytes());
    return {
      persistenceFailed: false,
      summary: {
        blob: ref,
        totalBytes: capture.totalBytes,
        truncated: capture.outputTruncated,
      },
    };
  } catch {
    return {
      persistenceFailed: true,
      summary: {
        blob: null,
        totalBytes: capture.totalBytes,
        truncated: true,
      },
    };
  }
}
