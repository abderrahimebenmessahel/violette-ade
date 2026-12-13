import type { DurableEventDraft, EventEnvelope } from "../envelope.ts";
import type { CanonRepairedPayload, CanonLeaseRecord } from "../events.ts";

/**
 * Canon framing/row version. Independent of the envelope schemaVersion.
 * Frozen with the contract; see docs/decisions/CONTRACTS_FREEZE_V2.md.
 */
export const CANON_VERSION = "2.0.0" as const;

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
  // Repairable: the branch ends inside the final frame.
  | "incomplete_final_frame"
  // Fatal framing defects.
  | "malformed_frame"
  | "frame_length_mismatch"
  | "payload_digest_mismatch"
  | "commit_missing"
  | "commit_mismatch"
  // Fatal row/chain defects.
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
  /** 1-based frame number in the branch file when known. */
  line: number | null;
  message: string;
}

export type CanonVerifyResult =
  | {
      ok: true;
      rows: number;
      lastRowHash: string;
      lastSeq: number;
      fileBytes: number;
    }
  | {
      ok: false;
      rowsRead: number;
      failures: CanonFailure[];
      /** True when only the final frame is incomplete. */
      repairable: boolean;
      /** Byte offset of the first invalid byte. */
      validBytes: number;
      /** Bytes belonging to the incomplete final frame. */
      tailBytes: number;
      fileBytes: number;
    };

/**
 * A snapshot offered to Compile. `verified: true` is a caller attestation; the
 * runtime component that creates it must verify the chain (CMP-7a).
 * `snapshotDigest` is recomputed by the pure compiler over `rows`, so a
 * snapshot whose rows were edited after attestation is rejected.
 */
export interface CanonSnapshot {
  branchId: string;
  rows: readonly EventEnvelope[];
  verified: true;
  lastRowHash: string;
  rowCount: number;
  snapshotDigest: string;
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

export interface CanonRepairRequest {
  /** Stable identity of the human decision. Required, non-empty. */
  decisionId: string;
  /** Explicit confirmation; a repair never happens implicitly. */
  confirmed: true;
}

export interface CanonRepairTicket {
  payload: CanonRepairedPayload;
  /** Absolute path of the preserved original bytes. */
  quarantinePath: string;
}

export interface CanonLeaseOverrideRequest {
  decisionId: string;
  confirmed: true;
}

export interface AcquiredLease {
  lease: CanonLeaseRecord;
  /** Non-null when the lease was taken over or broken before open. */
  brokenPrevious: CanonLeaseRecord | null;
  breakReason: "ambiguous_ownership" | "legacy_lock" | null;
}

export type LeaseStatus = "live" | "dead" | "ambiguous" | "legacy";

export interface CanonLockInspection {
  status: LeaseStatus;
  lease: Partial<CanonLeaseRecord> | null;
  raw: string | null;
}

/** Single-writer append surface. One writer per branch is a hard invariant. */
export interface CanonPort extends CanonReader {
  append(draft: DurableEventDraft): Promise<EventEnvelope>;
  close(): Promise<void>;
}

/** Non-Canon Canon health metric. Never written to the branch (CANON-11). */
export interface CanonSizeMetric {
  bytes: number;
  rows: number;
  warningThresholdBytes: number;
  warning: boolean;
}
