import { canonicalJson, sha256Hex } from "./canonical-json.ts";
import type { EventEnvelope } from "./envelope.ts";
import type { CanonFailure, CanonRow } from "./ports/canon.ts";
import { computeCanonRowHash } from "./canon-row.ts";

/**
 * Crash-detectable Canon framing (CANON-9/10).
 *
 * One frame is three LF-terminated lines:
 *
 *   NOVAADE-CANON-FRAME 2 <payloadBytes> <payloadDigest>
 *   <canonical JSON row, exactly payloadBytes bytes>
 *   COMMIT <frameDigest>
 *
 * `frameDigest = SHA-256(header + "\n" + payload + "\n")`.
 *
 * The length prefix and the commit marker make a torn append detectable: a
 * reader never guesses that a shorter prefix is a complete row. Detectable is
 * not the same as recoverable; only an incomplete *final* frame is repairable,
 * and repair requires a human decision (see CONTRACTS.md §11).
 */
export const CANON_FRAME_MAGIC = "NOVAADE-CANON-FRAME";
export const CANON_FRAME_VERSION = "2";

const HEADER_PATTERN = /^NOVAADE-CANON-FRAME 2 (\d+) ([0-9a-f]{64})$/;
const COMMIT_PATTERN = /^COMMIT ([0-9a-f]{64})$/;
const LF = 0x0a;

export interface EncodedCanonFrame {
  text: string;
  payloadBytes: number;
  payloadDigest: string;
  frameDigest: string;
}

export function encodeCanonFrame(row: CanonRow): EncodedCanonFrame {
  const payload = canonicalJson(row as unknown as Parameters<typeof canonicalJson>[0]);
  const payloadBytes = Buffer.byteLength(payload, "utf8");
  const payloadDigest = sha256Hex(Buffer.from(payload, "utf8"));
  const header = `${CANON_FRAME_MAGIC} ${CANON_FRAME_VERSION} ${payloadBytes} ${payloadDigest}`;
  const frameDigest = sha256Hex(Buffer.from(`${header}\n${payload}\n`, "utf8"));
  return {
    text: `${header}\n${payload}\nCOMMIT ${frameDigest}\n`,
    payloadBytes,
    payloadDigest,
    frameDigest,
  };
}

export interface DecodedFrame {
  row: CanonRow;
  startOffset: number;
  endOffset: number;
}

export interface CanonDecodeResult {
  rows: CanonRow[];
  frames: DecodedFrame[];
  failures: CanonFailure[];
  /** Offset of the first byte after the last complete frame. */
  validBytes: number;
  /** Bytes that belong to an incomplete final frame, if any. */
  incompleteTailBytes: number;
  fileBytes: number;
}

function indexOfLF(bytes: Buffer, from: number): number {
  const index = bytes.indexOf(LF, from);
  return index;
}

function failure(
  kind: CanonFailure["kind"],
  rowIndex: number | null,
  line: number | null,
  message: string,
): CanonFailure {
  return { kind, rowIndex, line, message };
}

/**
 * Decodes a branch file. Verification is fail-closed and ordered: the first
 * defect stops the scan. An incomplete final frame is reported separately and
 * is the only repairable condition.
 */
export function decodeCanonFrames(bytes: Buffer, branchId: string): CanonDecodeResult {
  const rows: CanonRow[] = [];
  const frames: DecodedFrame[] = [];
  const failures: CanonFailure[] = [];
  let offset = 0;
  let expectedPrevHash: string | null = null;

  const finish = (): CanonDecodeResult => {
    const incomplete =
      offset < bytes.length &&
      (failures.length === 0 ||
        (failures.length === 1 && failures[0]?.kind === "incomplete_final_frame"));
    return {
      rows,
      frames,
      failures,
      validBytes: frames.length === 0 ? 0 : (frames[frames.length - 1]?.endOffset ?? 0),
      incompleteTailBytes: incomplete ? bytes.length - offset : 0,
      fileBytes: bytes.length,
    };
  };

  while (offset < bytes.length) {
    const headerEnd = indexOfLF(bytes, offset);
    if (headerEnd < 0) {
      failures.push(
        failure(
          "incomplete_final_frame",
          null,
          rows.length + 1,
          "branch ends inside a frame header",
        ),
      );
      return finish();
    }
    const header = bytes.toString("utf8", offset, headerEnd);
    const headerMatch = HEADER_PATTERN.exec(header);
    if (headerMatch === null) {
      failures.push(
        failure("malformed_frame", rows.length, rows.length + 1, "frame header is malformed"),
      );
      return finish();
    }
    const declaredBytes = Number(headerMatch[1]);
    const declaredPayloadDigest = headerMatch[2] ?? "";
    const payloadStart = headerEnd + 1;
    if (payloadStart + declaredBytes + 1 > bytes.length) {
      failures.push(
        failure(
          "incomplete_final_frame",
          null,
          rows.length + 1,
          "branch ends inside a frame payload",
        ),
      );
      return finish();
    }
    const payloadEnd = payloadStart + declaredBytes;
    if (bytes[payloadEnd] !== LF) {
      failures.push(
        failure(
          "frame_length_mismatch",
          rows.length,
          rows.length + 1,
          "payload is not followed by a newline at the declared length",
        ),
      );
      return finish();
    }
    const payload = bytes.toString("utf8", payloadStart, payloadEnd);
    const payloadDigest = sha256Hex(Buffer.from(payload, "utf8"));
    if (payloadDigest !== declaredPayloadDigest) {
      failures.push(
        failure(
          "payload_digest_mismatch",
          rows.length,
          rows.length + 1,
          "payload digest does not match the header",
        ),
      );
      return finish();
    }

    const commitStart = payloadEnd + 1;
    const commitEnd = indexOfLF(bytes, commitStart);
    if (commitEnd < 0) {
      failures.push(
        failure(
          "incomplete_final_frame",
          null,
          rows.length + 1,
          "branch ends inside a frame commit marker",
        ),
      );
      return finish();
    }
    const commitLine = bytes.toString("utf8", commitStart, commitEnd);
    const commitMatch = COMMIT_PATTERN.exec(commitLine);
    if (commitMatch === null) {
      failures.push(
        failure("commit_missing", rows.length, rows.length + 1, "commit marker is missing"),
      );
      return finish();
    }
    const expectedFrameDigest = sha256Hex(
      Buffer.from(`${header}\n${payload}\n`, "utf8"),
    );
    if (commitMatch[1] !== expectedFrameDigest) {
      failures.push(
        failure("commit_mismatch", rows.length, rows.length + 1, "commit digest does not match"),
      );
      return finish();
    }

    let row: CanonRow;
    try {
      row = JSON.parse(payload) as CanonRow;
    } catch {
      failures.push(failure("malformed_row", rows.length, rows.length + 1, "row is not JSON"));
      return finish();
    }
    if (
      typeof row !== "object" ||
      row === null ||
      row.canonVersion !== "2.0.0-draft" ||
      row.branchId !== branchId ||
      typeof row.rowIndex !== "number" ||
      typeof row.rowHash !== "string" ||
      typeof row.envelope !== "object" ||
      row.envelope === null
    ) {
      failures.push(
        failure("malformed_row", rows.length, rows.length + 1, "row header has the wrong shape"),
      );
      return finish();
    }
    if (row.rowIndex !== rows.length) {
      failures.push(
        failure(
          "row_index_gap",
          rows.length,
          rows.length + 1,
          `expected rowIndex ${rows.length}, found ${row.rowIndex}`,
        ),
      );
      return finish();
    }
    if (row.prevRowHash !== expectedPrevHash) {
      failures.push(
        failure("chain_break", rows.length, rows.length + 1, "prevRowHash does not match"),
      );
      return finish();
    }
    if (row.envelope.seq !== row.rowIndex) {
      failures.push(
        failure(
          "seq_mismatch",
          rows.length,
          rows.length + 1,
          `envelope seq ${row.envelope.seq} does not equal row index ${row.rowIndex}`,
        ),
      );
      return finish();
    }
    const recomputed = computeCanonRowHash(
      row.canonVersion,
      row.branchId,
      row.rowIndex,
      row.prevRowHash,
      row.envelope as EventEnvelope,
    );
    if (row.rowHash !== recomputed) {
      failures.push(failure("hash_mismatch", rows.length, rows.length + 1, "row hash mismatch"));
      return finish();
    }

    rows.push(row);
    expectedPrevHash = row.rowHash;
    const endOffset = commitEnd + 1;
    frames.push({ row, startOffset: offset, endOffset });
    offset = endOffset;
  }

  return finish();
}

/** True only when the single failure is an incomplete final frame. */
export function isRepairableDecode(result: CanonDecodeResult): boolean {
  return result.failures.length === 1 && result.failures[0]?.kind === "incomplete_final_frame";
}

/** Pure digest over the rows, used to attest a Compile snapshot (CMP-7a/CMP-12). */
export function computeSnapshotDigest(rows: readonly EventEnvelope[]): string {
  return sha256Hex(Buffer.from(canonicalJson(rows as unknown as Parameters<typeof canonicalJson>[0]), "utf8"));
}
