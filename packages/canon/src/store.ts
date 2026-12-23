import { mkdir, open, readFile, rename, rm, stat, truncate, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  CANON_VERSION,
  canonicalJson,
  computeCanonRowHash,
  computeSnapshotDigest,
  encodeCanonFrame,
  eventEnvelopeError,
  isSlugId,
  isValidTimestamp,
  violetteError,
  validateEventEnvelope,
  type CanonLeaseBrokenPayload,
  type CanonLeaseRecord,
  type CanonLeaseOverrideRequest,
  type CanonPort,
  type CanonRepairRequest,
  type CanonRepairTicket,
  type CanonRepairedPayload,
  type CanonRow,
  type CanonSizeMetric,
  type CanonSnapshot,
  type CanonVerifyResult,
  type DurableEventDraft,
  type EventEnvelope,
  type JsonValue,
} from "@violette/contracts";
import {
  fsyncDirectory,
  fsyncFile,
  isNotFound,
  noopCanonAudit,
  sha256Hex,
  type CanonAuditSink,
} from "./durability.js";
import { canonVerifyError, scanBranchBytes, type CanonScan } from "./framing.js";
import {
  canonLockedError,
  currentLeaseIdentity,
  heldLeaseFor,
  inspectCanonLease,
  leaseLockPath,
  legacyOrAmbiguousReason,
  normalizeLeaseRecord,
  registerHeldLease,
  releaseHeldLease,
} from "./lease.js";

export const DEFAULT_CANON_SIZE_WARNING_BYTES = 64 * 1024 * 1024;

export interface CanonStoreOptions {
  /**
   * Directory holding the branch, lease, quarantine, and journals. Injected by
   * the composition root; this package never appends a hidden default path.
   */
  dir: string;
  branchId: string;
  /** Acquire the fenced single-writer lease. Default true. */
  lock?: boolean;
  /** Human-authorized break of an ambiguous or legacy lease. */
  leaseOverride?: CanonLeaseOverrideRequest;
  /** Human-authorized repair of an incomplete final frame. */
  repair?: CanonRepairRequest;
  /** Non-Canon size warning threshold. Default 64 MiB. */
  sizeWarningBytes?: number;
  /** Explicit clock, for deterministic tests. */
  clock?: () => string;
  /** Ordered durability audit sink; the conformance FsAudit is compatible. */
  audit?: CanonAuditSink;
}

export interface CanonLeaseBreakTicket {
  decisionId: string;
  previous: CanonLeaseRecord | null;
  reason: "ambiguous_ownership" | "legacy_lock";
  newOwnerId: string;
  newFencingToken: string;
}

export type VerifiedCanonRead =
  | {
      ok: true;
      verification: Extract<CanonVerifyResult, { ok: true }>;
      rows: readonly EventEnvelope[];
      lastRowHash: string;
    }
  | {
      ok: false;
      verification: Extract<CanonVerifyResult, { ok: false }>;
    };

interface LeaseBreakJournal {
  version: 1;
  branchId: string;
  decisionId: string;
  previous: CanonLeaseRecord | null;
  reason: "ambiguous_ownership" | "legacy_lock";
  recordedAt: string;
}

interface RepairJournal {
  version: 1;
  branchId: string;
  decisionId: string;
  originalFileDigest: string;
  lastValidRowIndex: number;
  discardedSuffixBytes: number;
  discardedSuffixDigest: string;
  quarantineFile: string;
  repairedFrameCount: number;
  repairedAt: string;
}

/**
 * Single-writer, append-only, SHA-256 chained Canon storage (format 2.0.0).
 *
 * Contract relationship:
 * - Frames are length-prefixed, payload-digest protected, and commit-marked;
 *   the frozen codec in `@violette/contracts` is the wire definition.
 * - `append` validates the complete envelope, checks the fenced lease, and
 *   fsyncs the frame before returning. Persistence precedes publication; this
 *   store does not publish.
 * - Only an incomplete final frame is repairable, and only with a human
 *   `decisionId` and explicit confirmation. The complete original file is
 *   quarantined; `canon.repaired` must be the next append.
 * - A human lease break is journaled before the stale lock is removed, and
 *   `canon.lease_broken` must be the next append. This narrows the reference
 *   fake's crash window without claiming power-loss atomicity.
 */
export class CanonStore implements CanonPort {
  readonly branchId: string;
  readonly dir: string;
  readonly filePath: string;
  readonly lockPath: string;
  readonly quarantineDir: string;
  readonly leaseBreakJournalPath: string;
  readonly repairJournalPath: string;

  private readonly useLock: boolean;
  private readonly leaseOverride: CanonLeaseOverrideRequest | undefined;
  private readonly repairRequest: CanonRepairRequest | undefined;
  private readonly sizeWarningBytes: number;
  private readonly clock: () => string;
  private readonly audit: CanonAuditSink;

  private lockHeld = false;
  private heldLease: CanonLeaseRecord | null = null;
  private rows: EventEnvelope[] = [];
  private rowHashes: string[] = [];
  private expectedBytes = 0;
  private aboveWarningThreshold = false;
  private pendingLeaseBreak: CanonLeaseBreakTicket | null = null;
  private pendingRepair: CanonRepairTicket | null = null;

  constructor(options: CanonStoreOptions) {
    if (options.dir.length === 0) throw new Error("CanonStore requires an explicit directory");
    if (!isSlugId(options.branchId)) {
      throw new Error(`invalid Canon branch id: ${options.branchId}`);
    }
    this.branchId = options.branchId;
    this.dir = resolve(options.dir);
    this.useLock = options.lock ?? true;
    this.leaseOverride = options.leaseOverride;
    this.repairRequest = options.repair;
    this.sizeWarningBytes = options.sizeWarningBytes ?? DEFAULT_CANON_SIZE_WARNING_BYTES;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.audit = options.audit ?? noopCanonAudit;

    const fileBase = encodeURIComponent(options.branchId);
    this.filePath = join(this.dir, `${fileBase}.branch`);
    this.lockPath = leaseLockPath({ dir: this.dir, branchId: this.branchId });
    this.quarantineDir = join(this.dir, "quarantine");
    this.leaseBreakJournalPath = join(this.dir, `${fileBase}.lease-break.json`);
    this.repairJournalPath = join(this.dir, `${fileBase}.repair.json`);
  }

  async init(): Promise<void> {
    if (
      !this.useLock &&
      (this.repairRequest !== undefined || this.leaseOverride !== undefined)
    ) {
      throw violetteError(
        "CANON_LOCKED",
        "Canon repair and lease-break control operations require the single-writer lease",
        { details: { branchId: this.branchId } },
      );
    }
    await mkdir(this.dir, { recursive: true });
    if (this.useLock) await this.acquireLock();
    try {
      const bytes = await this.readBranchBytes();
      const scan = scanBranchBytes(bytes, this.branchId);
      if (scan.ok) {
        this.applyScan(scan);
      } else if (scan.result.repairable) {
        if (this.repairRequest === undefined) throw canonVerifyError(scan.result);
        if (
          this.repairRequest.confirmed !== true ||
          typeof this.repairRequest.decisionId !== "string" ||
          this.repairRequest.decisionId.length === 0
        ) {
          throw violetteError(
            "CANON_REPAIR_REFUSED",
            "Canon repair requires confirmed=true and a non-empty decisionId",
            {
              details: {
                validBytes: scan.result.validBytes,
                tailBytes: scan.result.tailBytes,
              },
            },
          );
        }
        await this.performRepair(bytes, scan.result);
      } else {
        throw canonVerifyError(scan.result);
      }
      await this.resumeJournals();
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  /** Inspects the lease file without acquiring it. */
  async inspectLease(): Promise<import("@violette/contracts").CanonLockInspection> {
    return inspectCanonLease({
      dir: this.dir,
      branchId: this.branchId,
      heldLease: this.heldLease,
    });
  }

  async verify(): Promise<CanonVerifyResult> {
    const bytes = await this.readBranchBytes();
    const scan = scanBranchBytes(bytes, this.branchId);
    if (!scan.ok) return scan.result;
    return {
      ok: true,
      rows: scan.rows.length,
      lastRowHash: scan.lastRowHash,
      lastSeq: scan.rows.length - 1,
      fileBytes: scan.fileBytes,
    };
  }

  /**
   * Reads and verifies the branch in one pass. The returned rows and the
   * verification result describe the same bytes, so an attestor cannot mix a
   * verified head with stale rows.
   */
  async readVerified(): Promise<VerifiedCanonRead> {
    const bytes = await this.readBranchBytes();
    const scan = scanBranchBytes(bytes, this.branchId);
    if (!scan.ok) return { ok: false, verification: scan.result };
    const rows = scan.rows.map((row) => row.envelope);
    return {
      ok: true,
      verification: {
        ok: true,
        rows: rows.length,
        lastRowHash: scan.lastRowHash,
        lastSeq: rows.length - 1,
        fileBytes: scan.fileBytes,
      },
      rows,
      lastRowHash: scan.lastRowHash,
    };
  }

  /**
   * Runtime attestation component for CMP-7a: verifies the chain, row indices,
   * frame validity, and envelopes, then binds the rows with `snapshotDigest`.
   * The pure compiler trusts `verified: true` and recomputes the digest.
   */
  async attestSnapshot(): Promise<CanonSnapshot> {
    const read = await this.readVerified();
    if (!read.ok) {
      throw violetteError(
        "COMPILE_UNVERIFIED_CANON",
        "Canon failed verification; a snapshot cannot be attested",
        {
          details: {
            failures: read.verification.failures as unknown as JsonValue[],
            repairable: read.verification.repairable,
            validBytes: read.verification.validBytes,
            tailBytes: read.verification.tailBytes,
          },
        },
      );
    }
    const rows = Object.freeze([...read.rows]);
    return {
      branchId: this.branchId,
      rows,
      verified: true,
      lastRowHash: read.lastRowHash,
      rowCount: rows.length,
      snapshotDigest: computeSnapshotDigest(rows),
    };
  }

  async append(draft: DurableEventDraft): Promise<EventEnvelope> {
    await this.assertFencing();
    this.assertPendingAppendOrder(draft);
    this.assertPendingAppendPayload(draft);

    const info = await this.statBranch();
    if (info.bytes !== this.expectedBytes) {
      throw violetteError(
        "CANON_INTEGRITY",
        "the branch changed outside this writer; refusing to append",
        {
          details: {
            expectedBytes: this.expectedBytes,
            observedBytes: info.bytes,
          },
        },
      );
    }

    const rowIndex = this.rows.length;
    const prevRowHash = this.rowHashes[rowIndex - 1] ?? null;
    const envelope = {
      ...draft,
      seq: rowIndex,
      canonRef: { branchId: this.branchId, rowIndex },
    } as EventEnvelope;

    const check = validateEventEnvelope(envelope);
    if (!check.ok) throw eventEnvelopeError(envelope, check.issues);

    const rowHash = computeCanonRowHash(
      CANON_VERSION,
      this.branchId,
      rowIndex,
      prevRowHash,
      envelope,
    );
    const row: CanonRow = {
      canonVersion: CANON_VERSION,
      branchId: this.branchId,
      rowIndex,
      prevRowHash,
      rowHash,
      envelope,
    };
    const frame = encodeCanonFrame(row);

    const handle = await open(this.filePath, "a");
    try {
      await handle.writeFile(frame.text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    this.audit.record("log.append", this.filePath, `${draft.type}@${rowIndex}`);
    this.audit.record("log.fsync", this.filePath, `${draft.type}@${rowIndex}`);
    const directorySync = await fsyncDirectory(this.dir);
    this.audit.record("log.fsync_dir", this.dir, directorySync);

    this.rows.push(envelope);
    this.rowHashes.push(rowHash);
    this.expectedBytes += Buffer.byteLength(frame.text, "utf8");
    await this.clearConsumedJournals(draft);
    return structuredClone(envelope);
  }

  async readAll(): Promise<readonly EventEnvelope[]> {
    return structuredClone(this.rows);
  }

  async readAfter(seq: number): Promise<readonly EventEnvelope[]> {
    return structuredClone(this.rows.slice(Math.max(0, seq + 1)));
  }

  async headSeq(): Promise<number> {
    return this.rows.length - 1;
  }

  /** Non-Canon health metric; crossing reports once per crossing, writes nothing. */
  async sizeMetric(): Promise<CanonSizeMetric> {
    const info = await this.statBranch();
    const above = info.bytes >= this.sizeWarningBytes;
    const warning = above && !this.aboveWarningThreshold;
    this.aboveWarningThreshold = above;
    return {
      bytes: info.bytes,
      rows: this.rows.length,
      warningThresholdBytes: this.sizeWarningBytes,
      warning,
    };
  }

  /** Startup verification cost observation (CANON-12). Not a benchmark promise. */
  async verificationCost(): Promise<{ bytes: number; rows: number; durationMs: number }> {
    const started = Date.now();
    const verified = await this.verify();
    const durationMs = Math.max(0, Date.now() - started);
    return {
      bytes: verified.fileBytes,
      rows: verified.ok ? verified.rows : verified.rowsRead,
      durationMs,
    };
  }

  /**
   * Returns the pending repair record once. The store still requires the next
   * append to be the matching `canon.repaired`.
   */
  takeRepairTicket(): CanonRepairTicket | null {
    if (this.pendingRepair === null) return null;
    return {
      payload: { ...this.pendingRepair.payload },
      quarantinePath: this.pendingRepair.quarantinePath,
    };
  }

  /**
   * Returns the pending human lease break once. The store still requires the
   * next append to be the matching `canon.lease_broken`.
   */
  takeLeaseBreak(): CanonLeaseBreakTicket | null {
    if (this.pendingLeaseBreak === null) return null;
    return { ...this.pendingLeaseBreak };
  }

  async close(): Promise<void> {
    if (!this.lockHeld) return;
    const held = this.heldLease;
    try {
      if (held !== null) {
        const inspection = await inspectCanonLease({ dir: this.dir, branchId: this.branchId });
        if (
          inspection.lease !== null &&
          inspection.lease.fencingToken === held.fencingToken
        ) {
          await unlink(this.lockPath).catch(() => undefined);
          const directorySync = await fsyncDirectory(this.dir);
          this.audit.record("canon.fsync_dir", this.dir, directorySync);
        }
      }
    } finally {
      if (held !== null) releaseHeldLease(this.lockPath, held.fencingToken);
      this.lockHeld = false;
      this.heldLease = null;
      this.audit.record("lock.release", this.lockPath, this.branchId);
    }
  }

  // ------------------------------------------------------------- internals

  private async acquireLock(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const identity = await currentLeaseIdentity(this.clock());
      try {
        const handle = await open(this.lockPath, "wx");
        try {
          await handle.writeFile(JSON.stringify(identity), "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        const directorySync = await fsyncDirectory(this.dir);
        this.audit.record("canon.fsync_dir", this.dir, directorySync);
        this.heldLease = identity;
        this.lockHeld = true;
        registerHeldLease(this.lockPath, identity);
        this.audit.record("lock.acquire", this.lockPath, this.branchId);
        return;
      } catch (error) {
        if ((error as { code?: unknown }).code !== "EEXIST") throw error;
        const inspection = await inspectCanonLease({
          dir: this.dir,
          branchId: this.branchId,
        });
        if (inspection.status === "dead" && inspection.lease === null) {
          await unlink(this.lockPath).catch(() => undefined);
          continue;
        }
        if (inspection.status === "dead") {
          await unlink(this.lockPath).catch(() => undefined);
          this.audit.record("lock.break", this.lockPath, "stale_dead_owner");
          continue;
        }
        if (inspection.status === "live") {
          throw canonLockedError(
            this.lockPath,
            "live",
            false,
            "another live writer holds the Canon lease",
          );
        }
        if (this.leaseOverride === undefined) {
          throw canonLockedError(
            this.lockPath,
            inspection.status,
            true,
            "Canon lease ownership is ambiguous; a human override is required",
          );
        }
        if (
          this.leaseOverride.confirmed !== true ||
          typeof this.leaseOverride.decisionId !== "string" ||
          this.leaseOverride.decisionId.length === 0
        ) {
          throw canonLockedError(
            this.lockPath,
            inspection.status,
            true,
            "a lease override requires confirmed=true and a non-empty decisionId",
          );
        }
        const previous = normalizeLeaseRecord(inspection.lease, inspection.raw ?? "");
        await this.writeLeaseBreakJournal({
          version: 1,
          branchId: this.branchId,
          decisionId: this.leaseOverride.decisionId,
          previous,
          reason: legacyOrAmbiguousReason(inspection.status),
          recordedAt: this.clock(),
        });
        await unlink(this.lockPath).catch(() => undefined);
        this.audit.record("lock.break", this.lockPath, this.leaseOverride.decisionId);
        // Loop: acquire our own lease, then resume the journal before appends.
      }
    }
    throw canonLockedError(
      this.lockPath,
      "ambiguous",
      true,
      "could not acquire the Canon lease",
    );
  }

  private applyScan(scan: Extract<CanonScan, { ok: true }>): void {
    this.rows = scan.rows.map((row) => row.envelope);
    this.rowHashes = scan.rows.map((row) => row.rowHash);
    this.expectedBytes = scan.fileBytes;
  }

  private async resumeJournals(): Promise<void> {
    const leaseJournal = await this.readJsonIfPresent<LeaseBreakJournal>(
      this.leaseBreakJournalPath,
    );
    if (leaseJournal !== null) {
      assertLeaseBreakJournal(leaseJournal);
      if (leaseJournal.branchId !== this.branchId) {
        throw violetteError("CANON_INTEGRITY", "the lease-break journal names another branch", {
          details: { journalBranchId: leaseJournal.branchId, branchId: this.branchId },
        });
      }
      const alreadyRecorded = this.rows.some((envelope) => {
        if (envelope.type !== "canon.lease_broken") return false;
        return (envelope.payload as CanonLeaseBrokenPayload).decisionId === leaseJournal.decisionId;
      });
      if (alreadyRecorded) {
        await rm(this.leaseBreakJournalPath, { force: true }).catch(() => undefined);
      } else if (this.heldLease !== null) {
        this.pendingLeaseBreak = {
          decisionId: leaseJournal.decisionId,
          previous: leaseJournal.previous,
          reason: leaseJournal.reason,
          newOwnerId: this.heldLease.ownerId,
          newFencingToken: this.heldLease.fencingToken,
        };
      }
    }

    const repairJournal = await this.readJsonIfPresent<RepairJournal>(this.repairJournalPath);
    if (repairJournal !== null) {
      assertRepairJournal(repairJournal);
      if (repairJournal.branchId !== this.branchId) {
        throw violetteError("CANON_INTEGRITY", "the repair journal names another branch", {
          details: { journalBranchId: repairJournal.branchId, branchId: this.branchId },
        });
      }
      const alreadyRecorded = this.rows.some((envelope) => {
        if (envelope.type !== "canon.repaired") return false;
        const payload = envelope.payload as CanonRepairedPayload;
        return (
          payload.decisionId === repairJournal.decisionId &&
          payload.originalFileDigest === repairJournal.originalFileDigest
        );
      });
      if (alreadyRecorded) {
        await rm(this.repairJournalPath, { force: true }).catch(() => undefined);
      } else {
        this.pendingRepair = {
          payload: repairPayloadFromJournal(repairJournal),
          quarantinePath: join(this.quarantineDir, repairJournal.quarantineFile),
        };
      }
    }
  }

  private assertPendingAppendOrder(draft: DurableEventDraft): void {
    const appendingLeaseBreak =
      this.pendingLeaseBreak !== null && draft.type === "canon.lease_broken";
    if (this.pendingLeaseBreak !== null && !appendingLeaseBreak) {
      throw canonLockedError(
        this.lockPath,
        "ambiguous",
        true,
        "a human lease break is pending; canon.lease_broken must be appended first",
      );
    }
    if (
      this.pendingRepair !== null &&
      !appendingLeaseBreak &&
      draft.type !== "canon.repaired"
    ) {
      throw violetteError(
        "CANON_REPAIR_REFUSED",
        "a Canon repair is pending; canon.repaired must be appended before normal operation",
        { details: { branchId: this.branchId } },
      );
    }
  }

  private assertPendingAppendPayload(draft: DurableEventDraft): void {
    if (this.pendingLeaseBreak !== null && draft.type === "canon.lease_broken") {
      const payload = (draft.payload ?? {}) as Partial<CanonLeaseBrokenPayload>;
      let previousMatches = false;
      try {
        previousMatches =
          canonicalJson(payload.previous ?? null) ===
          canonicalJson(this.pendingLeaseBreak.previous);
      } catch {
        previousMatches = false;
      }
      const matches =
        payload.decisionId === this.pendingLeaseBreak.decisionId &&
        payload.reason === this.pendingLeaseBreak.reason &&
        payload.newOwnerId === this.pendingLeaseBreak.newOwnerId &&
        payload.newFencingToken === this.pendingLeaseBreak.newFencingToken &&
        previousMatches;
      if (!matches) {
        throw canonLockedError(
          this.lockPath,
          "ambiguous",
          true,
          "canon.lease_broken does not match the pending human lease break",
        );
      }
    }
    if (this.pendingRepair !== null && draft.type === "canon.repaired") {
      const payload = (draft.payload ?? {}) as Partial<CanonRepairedPayload>;
      const pending = this.pendingRepair.payload;
      const matches =
        payload.decisionId === pending.decisionId &&
        payload.originalFileDigest === pending.originalFileDigest &&
        payload.discardedSuffixBytes === pending.discardedSuffixBytes &&
        payload.discardedSuffixDigest === pending.discardedSuffixDigest &&
        payload.quarantineFile === pending.quarantineFile;
      if (!matches) {
        throw violetteError(
          "CANON_REPAIR_REFUSED",
          "canon.repaired does not match the pending human repair",
          { details: { branchId: this.branchId } },
        );
      }
    }
  }

  private async clearConsumedJournals(draft: DurableEventDraft): Promise<void> {
    if (draft.type === "canon.lease_broken") {
      this.pendingLeaseBreak = null;
      await rm(this.leaseBreakJournalPath, { force: true }).catch(() => undefined);
    }
    if (draft.type === "canon.repaired") {
      this.pendingRepair = null;
      await rm(this.repairJournalPath, { force: true }).catch(() => undefined);
    }
  }

  private async performRepair(
    original: Buffer,
    failed: Extract<CanonVerifyResult, { ok: false }>,
  ): Promise<void> {
    if (failed.tailBytes <= 0) {
      throw violetteError("CANON_REPAIR_REFUSED", "there is no incomplete final frame to repair");
    }
    const prefix = original.subarray(0, failed.validBytes);
    const prefixScan = scanBranchBytes(prefix, this.branchId);
    if (!prefixScan.ok) {
      throw violetteError(
        "CANON_REPAIR_REFUSED",
        "the verified prefix failed to reload; repair is refused",
        {
          details: {
            failures: prefixScan.result.failures as unknown as JsonValue[],
          },
        },
      );
    }

    const originalDigest = sha256Hex(original);
    const discarded = original.subarray(failed.validBytes);
    const discardedDigest = sha256Hex(discarded);
    const stamp = this.clock().replace(/[:.]/g, "-");
    const fileBase = encodeURIComponent(this.branchId);
    const quarantineFile = `${fileBase}-${stamp}-${discardedDigest.slice(0, 12)}-${randomUUID().slice(0, 8)}.frame`;
    const quarantinePath = join(this.quarantineDir, quarantineFile);

    await mkdir(this.quarantineDir, { recursive: true });
    await writeFile(quarantinePath, original);
    await fsyncFile(quarantinePath);
    const quarantineSync = await fsyncDirectory(this.quarantineDir);
    this.audit.record("canon.quarantine", quarantinePath, discardedDigest);

    await writeFile(
      `${quarantinePath}.json`,
      JSON.stringify(
        {
          decisionId: this.repairRequest?.decisionId ?? null,
          branchId: this.branchId,
          originalFileDigest: originalDigest,
          originalFileBytes: original.length,
          lastValidRowIndex: prefixScan.rows.length - 1,
          repairedFrameCount: prefixScan.rows.length,
          discardedSuffixBytes: failed.tailBytes,
          discardedSuffixDigest: discardedDigest,
          repairedAt: this.clock(),
          directorySync: quarantineSync,
        },
        null,
        2,
      ),
      "utf8",
    );
    await fsyncFile(`${quarantinePath}.json`);
    const metadataSync = await fsyncDirectory(this.quarantineDir);
    this.audit.record("canon.fsync_dir", this.quarantineDir, metadataSync);

    const journal: RepairJournal = {
      version: 1,
      branchId: this.branchId,
      decisionId: this.repairRequest?.decisionId ?? "",
      originalFileDigest: originalDigest,
      lastValidRowIndex: prefixScan.rows.length - 1,
      discardedSuffixBytes: failed.tailBytes,
      discardedSuffixDigest: discardedDigest,
      quarantineFile,
      repairedFrameCount: prefixScan.rows.length,
      repairedAt: this.clock(),
    };
    await this.writeJsonAtomically(this.repairJournalPath, journal);

    await truncate(this.filePath, failed.validBytes);
    await fsyncFile(this.filePath);
    const directorySync = await fsyncDirectory(this.dir);
    this.audit.record(
      "canon.truncate",
      this.filePath,
      `${failed.validBytes}/${original.length}`,
    );
    this.audit.record("canon.fsync_dir", this.dir, directorySync);

    this.applyScan(prefixScan);
    this.pendingRepair = {
      payload: repairPayloadFromJournal(journal),
      quarantinePath,
    };
  }

  private async statBranch(): Promise<{ bytes: number }> {
    try {
      const info = await stat(this.filePath);
      if (info.isDirectory()) {
        throw violetteError("CANON_INTEGRITY", "the Canon branch path is a directory", {
          details: { path: this.filePath },
        });
      }
      return { bytes: info.size };
    } catch (error) {
      if (isNotFound(error)) return { bytes: 0 };
      throw error;
    }
  }

  private async readBranchBytes(): Promise<Buffer> {
    try {
      return await readFile(this.filePath);
    } catch (error) {
      if (isNotFound(error)) return Buffer.alloc(0);
      throw error;
    }
  }

  private async assertFencing(): Promise<void> {
    if (!this.useLock || !this.lockHeld || this.heldLease === null) {
      throw canonLockedError(
        this.lockPath,
        "live",
        false,
        "the writer does not hold the Canon lease",
      );
    }
    let raw: string;
    try {
      raw = await readFile(this.lockPath, "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        throw canonLockedError(
          this.lockPath,
          "live",
          false,
          "the Canon lease file is missing",
        );
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const token =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { fencingToken?: unknown }).fencingToken
        : undefined;
    if (token !== this.heldLease.fencingToken) {
      throw canonLockedError(
        this.lockPath,
        "live",
        false,
        "the Canon lease fencing token changed; refusing to append",
      );
    }
  }

  private async readJsonIfPresent<T>(path: string): Promise<T | null> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw violetteError("CANON_INTEGRITY", "a Canon metadata journal is not valid JSON", {
        details: { path },
      });
    }
  }

  private async writeLeaseBreakJournal(journal: LeaseBreakJournal): Promise<void> {
    await this.writeJsonAtomically(this.leaseBreakJournalPath, journal);
  }

  private async writeJsonAtomically(path: string, value: unknown): Promise<void> {
    const tempPath = `${path}.tmp`;
    await writeFile(tempPath, JSON.stringify(value, null, 2), "utf8");
    await fsyncFile(tempPath);
    await rename(tempPath, path);
    const directorySync = await fsyncDirectory(this.dir);
    this.audit.record("canon.fsync_dir", this.dir, directorySync);
  }
}

function repairPayloadFromJournal(journal: RepairJournal): CanonRepairedPayload {
  return {
    decisionId: journal.decisionId,
    originalFileDigest: journal.originalFileDigest,
    lastValidRowIndex: journal.lastValidRowIndex,
    discardedSuffixBytes: journal.discardedSuffixBytes,
    discardedSuffixDigest: journal.discardedSuffixDigest,
    quarantineFile: journal.quarantineFile,
    repairedFrameCount: journal.repairedFrameCount,
  };
}

function assertLeaseBreakJournal(value: unknown): asserts value is LeaseBreakJournal {
  if (typeof value !== "object" || value === null) {
    throw violetteError("CANON_INTEGRITY", "the lease-break journal has the wrong shape");
  }
  const journal = value as Record<string, unknown>;
  const reason = journal["reason"];
  const previous = journal["previous"];
  const validReason = reason === "ambiguous_ownership" || reason === "legacy_lock";
  const validPrevious =
    previous === null ||
    (typeof previous === "object" &&
      previous !== null &&
      typeof (previous as Record<string, unknown>)["ownerId"] === "string" &&
      (previous as Record<string, unknown>)["ownerId"] !== "" &&
      typeof (previous as Record<string, unknown>)["fencingToken"] === "string" &&
      (previous as Record<string, unknown>)["fencingToken"] !== "" &&
      typeof (previous as Record<string, unknown>)["pid"] === "number" &&
      Number.isSafeInteger((previous as Record<string, unknown>)["pid"]) &&
      ((previous as Record<string, unknown>)["pid"] as number) >= 1 &&
      ((previous as Record<string, unknown>)["processCreationTime"] === null ||
        typeof (previous as Record<string, unknown>)["processCreationTime"] === "string") &&
      ((previous as Record<string, unknown>)["bootId"] === null ||
        typeof (previous as Record<string, unknown>)["bootId"] === "string") &&
      isValidTimestamp((previous as Record<string, unknown>)["acquiredAt"]));
  if (
    journal["version"] !== 1 ||
    typeof journal["branchId"] !== "string" ||
    journal["branchId"].length === 0 ||
    typeof journal["decisionId"] !== "string" ||
    journal["decisionId"].length === 0 ||
    !validReason ||
    !validPrevious ||
    typeof journal["recordedAt"] !== "string"
  ) {
    throw violetteError("CANON_INTEGRITY", "the lease-break journal is malformed");
  }
}

function assertRepairJournal(value: unknown): asserts value is RepairJournal {
  if (typeof value !== "object" || value === null) {
    throw violetteError("CANON_INTEGRITY", "the repair journal has the wrong shape");
  }
  const journal = value as Record<string, unknown>;
  const hex64 = (candidate: unknown): boolean =>
    typeof candidate === "string" && /^[0-9a-f]{64}$/.test(candidate);
  const quarantineFile = journal["quarantineFile"];
  const safeQuarantineFile =
    typeof quarantineFile === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._%-]*\.frame$/.test(quarantineFile) &&
    !quarantineFile.includes("..");
  if (
    journal["version"] !== 1 ||
    typeof journal["branchId"] !== "string" ||
    journal["branchId"].length === 0 ||
    typeof journal["decisionId"] !== "string" ||
    journal["decisionId"].length === 0 ||
    !hex64(journal["originalFileDigest"]) ||
    !Number.isSafeInteger(journal["lastValidRowIndex"]) ||
    (journal["lastValidRowIndex"] as number) < -1 ||
    !Number.isSafeInteger(journal["discardedSuffixBytes"]) ||
    (journal["discardedSuffixBytes"] as number) < 1 ||
    !hex64(journal["discardedSuffixDigest"]) ||
    !safeQuarantineFile ||
    !Number.isSafeInteger(journal["repairedFrameCount"]) ||
    (journal["repairedFrameCount"] as number) < 0 ||
    typeof journal["repairedAt"] !== "string"
  ) {
    throw violetteError("CANON_INTEGRITY", "the repair journal is malformed");
  }
}
