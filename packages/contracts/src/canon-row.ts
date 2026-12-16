import { canonicalJson, sha256Hex } from "./canonical-json.ts";
import type { EventEnvelope } from "./envelope.ts";
import type { CanonRow } from "./ports/canon.ts";

/** Sentinel returned by verify/head for an empty branch. Never a real hash. */
export const GENESIS_ROW_HASH = "0000000000000000000000000000000000000000000000000000000000000000";

export interface CanonRowHashInput {
  canonVersion: string;
  branchId: string;
  rowIndex: number;
  prevRowHash: string | null;
  envelope: EventEnvelope;
}

/**
 * The exact bytes covered by a row hash. `rowHash` is intentionally not part
 * of the input, which removes the self-reference problem.
 */
export function canonRowHashInput(
  canonVersion: string,
  branchId: string,
  rowIndex: number,
  prevRowHash: string | null,
  envelope: EventEnvelope,
): string {
  return canonicalJson({
    canonVersion,
    branchId,
    rowIndex,
    prevRowHash,
    envelope,
  });
}

export function computeCanonRowHash(
  canonVersion: string,
  branchId: string,
  rowIndex: number,
  prevRowHash: string | null,
  envelope: EventEnvelope,
): string {
  return sha256Hex(canonRowHashInput(canonVersion, branchId, rowIndex, prevRowHash, envelope));
}

export function rowHashOf(row: CanonRow): string {
  return computeCanonRowHash(
    row.canonVersion,
    row.branchId,
    row.rowIndex,
    row.prevRowHash,
    row.envelope,
  );
}
