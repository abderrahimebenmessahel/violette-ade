import type { FileHandle } from "node:fs/promises";
import {
  READ_DEFAULT_LIMIT_BYTES,
  READ_MAX_LIMIT_BYTES,
  type ReadResultSummary,
} from "@violette/contracts";
import { protocolFailure } from "./errors.ts";

function isContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function validateRange(offset: number, limit: number, totalBytes: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw protocolFailure(
      "INVALID_PARAMS",
      "read offset must be a non-negative integer",
      "preflight",
      false,
    );
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw protocolFailure(
      "INVALID_PARAMS",
      "read limit must be a positive integer",
      "preflight",
      false,
    );
  }
  if (offset > totalBytes) {
    throw protocolFailure(
      "INVALID_PARAMS",
      `read offset ${offset} is past the end of the file (${totalBytes} bytes)`,
      "preflight",
      false,
    );
  }
}

function effectiveLimit(requestedLimit: number): number {
  return Math.min(requestedLimit, READ_MAX_LIMIT_BYTES);
}

/**
 * Pure byte-range slice over an in-memory buffer.
 *
 * A range never splits a UTF-8 code point: an offset inside a sequence advances
 * to the next boundary; an end inside a sequence retreats to the previous
 * boundary. CRLF is preserved byte-for-byte. A limit above the hard maximum is
 * clamped, not rejected (READ-2).
 */
export function sliceUtf8Range(
  bytes: Buffer,
  requestedOffset: number = 0,
  requestedLimit: number = READ_DEFAULT_LIMIT_BYTES,
  totalOverride?: number,
): { content: Buffer; summary: ReadResultSummary } {
  const totalBytes = totalOverride ?? bytes.length;
  validateRange(requestedOffset, requestedLimit, totalBytes);

  const limit = effectiveLimit(requestedLimit);
  let start = requestedOffset;
  while (start < totalBytes && isContinuationByte(bytes[start] ?? 0)) start += 1;
  let end = Math.min(totalBytes, start + limit);
  while (end > start && end < totalBytes && isContinuationByte(bytes[end] ?? 0)) end -= 1;

  const content = bytes.subarray(start, end);
  const truncated = end < totalBytes;
  return {
    content,
    summary: {
      offset: start,
      totalBytes,
      returnedBytes: content.length,
      truncated,
      nextOffset: truncated ? end : null,
    },
  };
}

/** Reads one byte at an absolute position; -1 at EOF. */
async function readByteAt(handle: FileHandle, position: number): Promise<number> {
  const buffer = Buffer.allocUnsafe(1);
  const { bytesRead } = await handle.read(buffer, 0, 1, position);
  return bytesRead === 0 ? -1 : (buffer[0] ?? -1);
}

/**
 * Byte-ranged read from an open file handle without loading the whole file.
 *
 * `size` must be the size observed from the same handle. The returned slice has
 * the contract's `totalBytes`, `returnedBytes`, `truncated`, and `nextOffset`
 * semantics; `nextOffset` is null exactly at EOF.
 */
export async function readUtf8Range(
  handle: FileHandle,
  size: number,
  requestedOffset: number = 0,
  requestedLimit: number = READ_DEFAULT_LIMIT_BYTES,
): Promise<{ content: Buffer; summary: ReadResultSummary }> {
  validateRange(requestedOffset, requestedLimit, size);
  const limit = effectiveLimit(requestedLimit);

  let start = requestedOffset;
  while (start < size) {
    const byte = await readByteAt(handle, start);
    if (byte < 0 || !isContinuationByte(byte)) break;
    start += 1;
  }

  let end = Math.min(size, start + limit);
  if (end < size) {
    // Retreat while the byte at `end` is a continuation byte. At most three
    // retreats occur for valid UTF-8; the loop also handles longer malformed
    // runs without splitting at an arbitrary point.
    for (;;) {
      const byte = await readByteAt(handle, end);
      if (byte < 0 || !isContinuationByte(byte)) break;
      if (end <= start) break;
      end -= 1;
    }
  }

  const length = end - start;
  const content = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(content, filled, length - filled, start + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  const slice = filled === length ? content : content.subarray(0, filled);
  const truncated = end < size;
  return {
    content: slice,
    summary: {
      offset: start,
      totalBytes: size,
      returnedBytes: slice.length,
      truncated,
      nextOffset: truncated ? end : null,
    },
  };
}
