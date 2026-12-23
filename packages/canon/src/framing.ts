import {
  GENESIS_ROW_HASH,
  decodeCanonFrames,
  violetteError,
  validateEventEnvelope,
  type CanonFailure,
  type CanonRow,
  type CanonVerifyResult,
  type JsonValue,
  type VioletteError,
} from "@violette/contracts";

/** A branch scan succeeded: every frame and every envelope is valid. */
export interface CanonScanOk {
  ok: true;
  rows: readonly CanonRow[];
  lastRowHash: string;
  fileBytes: number;
}

/** A branch scan failed. `result` is the frozen `CanonVerifyResult` failure. */
export interface CanonScanFail {
  ok: false;
  result: Extract<CanonVerifyResult, { ok: false }>;
}

export type CanonScan = CanonScanOk | CanonScanFail;

/**
 * Scans branch bytes with the frozen frame decoder, then validates every
 * envelope with the frozen hand validator and checks branch identity.
 *
 * CANON-2 requires verification of frame digests, row hashes, chain links,
 * row indices, envelope validity, and seq/canonRef equality. The decoder covers
 * the first four and seq equality; this pass adds full envelope validity and
 * the `canonRef.branchId` binding.
 */
export function scanBranchBytes(bytes: Buffer, branchId: string): CanonScan {
  const decoded = decodeCanonFrames(bytes, branchId);
  if (decoded.failures.length > 0) {
    return {
      ok: false,
      result: {
        ok: false,
        rowsRead: decoded.rows.length,
        failures: decoded.failures,
        repairable: isOnlyIncompleteTail(decoded.failures),
        validBytes: decoded.validBytes,
        tailBytes: decoded.incompleteTailBytes,
        fileBytes: decoded.fileBytes,
      },
    };
  }

  for (const [index, frame] of decoded.frames.entries()) {
    const envelope = frame.row.envelope;
    const validation = validateEventEnvelope(envelope);
    let message: string | null = null;
    if (!validation.ok) {
      message = validation.issues.map((entry) => `${entry.path}: ${entry.message}`).join("; ");
    } else if (envelope.canonRef.branchId !== branchId) {
      message = `envelope canonRef.branchId ${envelope.canonRef.branchId} does not match branch ${branchId}`;
    } else if (envelope.seq !== frame.row.rowIndex) {
      message = `envelope seq ${envelope.seq} does not match row index ${frame.row.rowIndex}`;
    }
    if (message !== null) {
      const failure: CanonFailure = {
        kind: "envelope_invalid",
        rowIndex: index,
        line: index + 1,
        message,
      };
      return {
        ok: false,
        result: {
          ok: false,
          rowsRead: index,
          failures: [failure],
          repairable: false,
          validBytes: frame.startOffset,
          tailBytes: 0,
          fileBytes: bytes.length,
        },
      };
    }
  }

  const last = decoded.rows.at(-1);
  return {
    ok: true,
    rows: decoded.rows,
    lastRowHash: last?.rowHash ?? GENESIS_ROW_HASH,
    fileBytes: bytes.length,
  };
}

/**
 * Mirrors `isRepairableDecode` without importing the private helper: a single
 * `incomplete_final_frame` failure is the only repairable condition.
 */
function isOnlyIncompleteTail(failures: readonly CanonFailure[]): boolean {
  return failures.length === 1 && failures[0]?.kind === "incomplete_final_frame";
}

/**
 * Maps a failed scan to the typed code the contract names (CANON-3):
 * - incomplete final frame -> CANON_TRUNCATED_TAIL
 * - digest/chain mismatch  -> CANON_HASH_MISMATCH
 * - index/seq gap          -> CANON_ROW_INDEX_GAP
 * - malformed frame/row    -> CANON_MALFORMED_ROW
 */
export function canonVerifyError(
  result: Extract<CanonVerifyResult, { ok: false }>,
): VioletteError {
  const first = result.failures[0];
  const details = {
    failures: result.failures as unknown as JsonValue[],
    validBytes: result.validBytes,
    tailBytes: result.tailBytes,
    repairable: result.repairable,
  };
  if (first === undefined) {
    return violetteError("CANON_INTEGRITY", "Canon failed verification", { details });
  }
  if (result.repairable) {
    return violetteError(
      "CANON_TRUNCATED_TAIL",
      "Canon ends inside an incomplete final frame; a human-approved repair is required",
      { details },
    );
  }
  switch (first.kind) {
    case "hash_mismatch":
    case "chain_break":
    case "payload_digest_mismatch":
    case "commit_mismatch":
      return violetteError("CANON_HASH_MISMATCH", "Canon chain or frame digest mismatch", {
        details,
      });
    case "row_index_gap":
    case "seq_mismatch":
      return violetteError("CANON_ROW_INDEX_GAP", "Canon row indices are not contiguous", {
        details,
      });
    case "envelope_invalid":
    case "malformed_row":
    case "malformed_frame":
    case "frame_length_mismatch":
    case "commit_missing":
    default:
      return violetteError("CANON_MALFORMED_ROW", "Canon contains a malformed frame or row", {
        details,
      });
  }
}
