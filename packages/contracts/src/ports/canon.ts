import type { DurableEventDraft, EventEnvelope } from "../envelope.ts";

export const CANON_VERSION = "1.0.0" as const;

/**
 * One durable Canon row. `rowHash` is SHA-256 over canonical JSON of
 * `{canonVersion, branchId, rowIndex, prevRowHash, envelope}`.
 *
 * `canonRef` inside the envelope carries `{branchId, rowIndex}` only. It does
 * not contain `rowHash`, which removes the self-reference problem: the row can
 * be hashed exactly as stored.
 */
export interface CanonRow {
  canonVersion: string;
  branchId: string;
  rowIndex: number;
  prevRowHash: string | null;
  rowHash: string;
  envelope: EventEnvelope;
}

export type CanonFailureKind =
  | "truncated_tail"
  | "malformed_row"
  | "hash_mismatch"
  | "row_index_gap"
  | "seq_mismatch"
  | "chain_break"
  | "envelope_invalid";

export interface CanonFailure {
  kind: CanonFailureKind;
  /** 0-based row index when known. */
  rowIndex: number | null;
  /** 1-based line number in the branch file when known. */
  line: number | null;
  message: string;
}

export type CanonVerifyResult =
  | {
      ok: true;
      rows: number;
      lastRowHash: string;
      lastSeq: number;
    }
  | {
      ok: false;
      rowsRead: number;
      failures: CanonFailure[];
    };

export interface CanonSnapshot {
  branchId: string;
  rows: readonly EventEnvelope[];
  verified: true;
  lastRowHash: string;
  rowCount: number;
}

/**
 * Read-only Canon surface. Deliberately independent of UI and transport.
 * Implementations must never silently skip malformed or truncated rows.
 */
export interface CanonReader {
  readonly branchId: string;
  readAll(): Promise<readonly EventEnvelope[]>;
  readAfter(seq: number): Promise<readonly EventEnvelope[]>;
  headSeq(): Promise<number>;
  verify(): Promise<CanonVerifyResult>;
}

/** Single-writer append surface. One writer per branch is a hard invariant. */
export interface CanonPort extends CanonReader {
  append(draft: DurableEventDraft): Promise<EventEnvelope>;
  close(): Promise<void>;
}
