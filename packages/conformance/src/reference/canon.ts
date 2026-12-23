import { mkdir, open, readFile, stat, truncate, unlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { hostname } from "node:os";
import {
  CANON_VERSION,
  GENESIS_ROW_HASH,
  computeCanonRowHash,
  decodeCanonFrames,
  encodeCanonFrame,
  eventEnvelopeError,
  isRepairableDecode,
  violetteError,
  validateEventEnvelope,
  type CanonFailure,
  type CanonLeaseRecord,
  type CanonLockInspection,
  type CanonPort,
  type CanonRepairRequest,
  type CanonRepairTicket,
  type CanonRow,
  type CanonSizeMetric,
  type CanonVerifyResult,
  type DurableEventDraft,
  type EventEnvelope,
} from "@violette/contracts";
import { FsAudit, SimulatedCrash, fsyncDirectory, fsyncFile, isNotFound, type CrashPoint } from "./fs-audit.ts";

export const DEFAULT_CANON_SIZE_WARNING_BYTES = 64 * 1024 * 1024;

export interface LeaseOverride {
  decisionId: string;
  confirmed: true;
}

export interface JsonlCanonOptions {
  dir: string;
  branchId: string;
  audit: FsAudit;
  clock?: () => string;
  /** Acquire the single-writer lease. Default true. */
  lock?: boolean;
  /** Human-authorized lease break, only for ambiguous/legacy ownership. */
  leaseOverride?: LeaseOverride;
  /** Human-authorized repair of an incomplete final frame. */
  repair?: CanonRepairRequest;
  /** Non-Canon size warning threshold. */
  sizeWarningBytes?: number;
  /** Test-only: model a crash inside the append of a named event. */
  crashAt?: CrashPoint;
}

interface LeaseIdentity {
  ownerId: string;
  pid: number;
  processCreationTime: string | null;
  bootId: string;
  fencingToken: string;
}

/**
 * Reference single-writer, append-only, SHA-256 chained Canon.
 *
 * v2 framing (CANON-9/10): each row is a length-prefixed, digest-protected,
 * commit-marked frame. A crash can leave an incomplete final frame; that frame
 * is the only repairable condition and repair requires a human `decisionId`.
 * Any defect in a complete frame, or anywhere before the final frame, is fatal.
 *
 * This is a conformance fake, not the production persistence layer.
 */
export class JsonlCanon implements CanonPort {
  readonly branchId: string;
  readonly dir: string;
  readonly filePath: string;
  readonly lockPath: string;
  readonly quarantineDir: string;

  private readonly audit: FsAudit;
  private readonly clock: () => string;
  private readonly useLock: boolean;
  private readonly leaseOverride: LeaseOverride | undefined;
  private readonly repairRequest: CanonRepairRequest | undefined;
  private readonly sizeWarningBytes: number;
  private readonly crashAt: CrashPoint | undefined;

  private lockHeld = false;
  private heldLease: CanonLeaseRecord | null = null;
  private pendingLeaseBreak: { decisionId: string; previous: CanonLeaseRecord | null; reason: "ambiguous_ownership" | "legacy_lock" } | null = null;
  private pendingRepair: CanonRepairTicket | null = null;
  private warningReported = false;

  private rows: EventEnvelope[] = [];
  private rowHashes: string[] = [];

  constructor(options: JsonlCanonOptions) {
    this.branchId = options.branchId;
    this.dir = options.dir;
    this.audit = options.audit;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.useLock = options.lock ?? true;
    this.leaseOverride = options.leaseOverride;
    this.repairRequest = options.repair;
    this.sizeWarningBytes = options.sizeWarningBytes ?? DEFAULT_CANON_SIZE_WARNING_BYTES;
    this.crashAt = options.crashAt;
    const fileBase = encodeURIComponent(options.branchId);
    this.filePath = join(this.dir, `${fileBase}.branch`);
    this.lockPath = join(this.dir, `${fileBase}.lock`);
    this.quarantineDir = join(this.dir, "quarantine");
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    if (this.useLock) await this.acquireLock();
    try {
      await this.loadVerified();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** Inspects the lease file without acquiring it. */
  async inspectLock(): Promise<CanonLockInspection> {
    let raw: string | null;
    try {
      raw = await readFile(this.lockPath, "utf8");
    } catch (error) {
      if (isNotFound(error)) return { status: "dead", lease: null, raw: null };
      throw error;
    }
    let parsed: Partial<CanonLeaseRecord>;
    try {
      parsed = JSON.parse(raw) as Partial<CanonLeaseRecord>;
    } catch {
      return { status: "legacy", lease: null, raw };
    }
    if (
      typeof parsed.ownerId !== "string" ||
      typeof parsed.fencingToken !== "string" ||
      typeof parsed.pid !== "number"
    ) {
      return { status: "legacy", lease: parsed, raw };
    }
    const identity = await currentIdentity();
    if (typeof parsed.bootId === "string" && parsed.bootId !== identity.bootId) {
      return { status: "dead", lease: parsed, raw };
    }
    if (
      parsed.processCreationTime !== null &&
      parsed.processCreationTime !== undefined &&
      identity.processCreationTime !== null &&
      parsed.processCreationTime !== identity.processCreationTime
    ) {
      // Same boot, same PID is still possible; a different creation identity
      // proves the PID was recycled.
      return { status: "dead", lease: parsed, raw };
    }
    if (parsed.pid !== process.pid && !isProcessAlive(parsed.pid)) {
      return { status: "dead", lease: parsed, raw };
    }
    if (parsed.pid === process.pid) return { status: "live", lease: parsed, raw };
    // Live PID, but creation identity unknown: cannot prove ownership either way.
    return { status: "ambiguous", lease: parsed, raw };
  }

  private async acquireLock(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const identity = await currentIdentity();
      try {
        const handle = await open(this.lockPath, "wx");
        try {
          const lease: CanonLeaseRecord = {
            ownerId: identity.ownerId,
            pid: identity.pid,
            processCreationTime: identity.processCreationTime,
            bootId: identity.bootId,
            fencingToken: identity.fencingToken,
            acquiredAt: this.clock(),
          };
          await handle.writeFile(JSON.stringify(lease), "utf8");
          await handle.sync();
          this.heldLease = lease;
        } finally {
          await handle.close();
        }
        this.lockHeld = true;
        this.audit.record("lock.acquire", this.lockPath, this.branchId);
        return;
      } catch (error) {
        if ((error as { code?: unknown }).code !== "EEXIST") throw error;
        const inspection = await this.inspectLock();
        if (inspection.status === "dead") {
          await unlink(this.lockPath).catch(() => undefined);
          continue;
        }
        if (inspection.status === "live") {
          throw violetteError("CANON_LOCKED", "another live writer holds the Canon lease", {
            details: {
              branchId: this.branchId,
              lockPath: this.lockPath,
              status: "live",
              requiresHumanOverride: false,
            },
          });
        }
        if (this.leaseOverride === undefined) {
          throw violetteError(
            "CANON_LOCKED",
            "Canon lease ownership is ambiguous; a human override is required",
            {
              details: {
                branchId: this.branchId,
                lockPath: this.lockPath,
                status: inspection.status,
                requiresHumanOverride: true,
                host: hostname(),
              },
            },
          );
        }
        if (this.leaseOverride.confirmed !== true || this.leaseOverride.decisionId.length === 0) {
          throw violetteError(
            "CANON_LOCKED",
            "a lease override requires confirmed=true and a non-empty decisionId",
            { details: { status: inspection.status } },
          );
        }
        await unlink(this.lockPath).catch(() => undefined);
        this.audit.record("lock.break", this.lockPath, this.leaseOverride.decisionId);
        this.pendingLeaseBreak = {
          decisionId: this.leaseOverride.decisionId,
          previous: (inspection.lease as CanonLeaseRecord | null) ?? null,
          reason: inspection.status === "legacy" ? "legacy_lock" : "ambiguous_ownership",
        };
      }
    }
    throw violetteError("CANON_LOCKED", "could not acquire the Canon lease");
  }

  private async loadVerified(): Promise<void> {
    const result = await this.verify();
    if (result.ok) {
      await this.reloadRowsFromDisk();
      return;
    }
    if (!result.repairable) throw canonVerifyError(result);
    if (this.repairRequest === undefined) throw canonVerifyError(result);
    if (this.repairRequest.confirmed !== true || this.repairRequest.decisionId.length === 0) {
      throw violetteError(
        "CANON_REPAIR_REFUSED",
        "Canon repair requires confirmed=true and a non-empty decisionId",
        { details: { validBytes: result.validBytes, tailBytes: result.tailBytes } },
      );
    }
    await this.performRepair(result.validBytes, result.tailBytes);
  }

  private async performRepair(validBytes: number, tailBytes: number): Promise<void> {
    const original = await readFile(this.filePath);
    const originalDigest = sha256(original);
    const discarded = original.subarray(validBytes);
    const discardedDigest = sha256(discarded);
    const prefix = original.subarray(0, validBytes);

    await mkdir(this.quarantineDir, { recursive: true });
    const stamp = this.clock().replace(/[:.]/g, "-");
    const quarantineFile = `${encodeURIComponent(this.branchId)}-${stamp}-${discardedDigest.slice(0, 12)}.frame`;
    const quarantinePath = join(this.quarantineDir, quarantineFile);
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
          discardedSuffixBytes: tailBytes,
          discardedSuffixDigest: discardedDigest,
          repairedFrameCount: prefix.length === 0 ? 0 : undefined,
          repairedAt: this.clock(),
          directorySync: quarantineSync,
        },
        null,
        2,
      ),
      "utf8",
    );

    await truncate(this.filePath, validBytes);
    await fsyncFile(this.filePath);
    const dirSync = await fsyncDirectory(this.dir);
    this.audit.record("canon.truncate", this.filePath, `${validBytes}/${original.length}`);
    this.audit.record("canon.fsync_dir", this.dir, dirSync);

    const decoded = decodeCanonFrames(prefix, this.branchId);
    if (decoded.failures.length > 0) {
      throw violetteError("CANON_REPAIR_REFUSED", "the verified prefix failed to reload", {
        details: { failures: decoded.failures as unknown as Record<string, never> },
      });
    }
    this.rows = decoded.rows.map((row) => row.envelope);
    this.rowHashes = decoded.rows.map((row) => row.rowHash);
    this.pendingRepair = {
      payload: {
        decisionId: this.repairRequest?.decisionId ?? "",
        originalFileDigest: originalDigest,
        lastValidRowIndex: decoded.rows.length - 1,
        discardedSuffixBytes: tailBytes,
        discardedSuffixDigest: discardedDigest,
        quarantineFile,
        repairedFrameCount: decoded.rows.length,
      },
      quarantinePath,
    };
  }

  private async reloadRowsFromDisk(): Promise<void> {
    const bytes = await this.readBytes();
    const decoded = decodeCanonFrames(bytes, this.branchId);
    if (decoded.failures.length > 0) {
      throw violetteError("CANON_INTEGRITY", "Canon changed while opening", {
        details: { failures: decoded.failures as unknown as Record<string, never> },
      });
    }
    this.rows = decoded.rows.map((row) => row.envelope);
    this.rowHashes = decoded.rows.map((row) => row.rowHash);
  }

  private async readBytes(): Promise<Buffer> {
    try {
      return await readFile(this.filePath);
    } catch (error) {
      if (isNotFound(error)) return Buffer.alloc(0);
      throw error;
    }
  }

  async verify(): Promise<CanonVerifyResult> {
    const bytes = await this.readBytes();
    if (bytes.length === 0) {
      return {
        ok: true,
        rows: 0,
        lastRowHash: GENESIS_ROW_HASH,
        lastSeq: -1,
        fileBytes: 0,
      };
    }
    const decoded = decodeCanonFrames(bytes, this.branchId);
    if (decoded.failures.length > 0) {
      return {
        ok: false,
        rowsRead: decoded.rows.length,
        failures: decoded.failures,
        repairable: isRepairableDecode(decoded),
        validBytes: decoded.validBytes,
        tailBytes: decoded.incompleteTailBytes,
        fileBytes: bytes.length,
      };
    }
    const last = decoded.rows.at(-1);
    return {
      ok: true,
      rows: decoded.rows.length,
      lastRowHash: last?.rowHash ?? GENESIS_ROW_HASH,
      lastSeq: decoded.rows.length - 1,
      fileBytes: bytes.length,
    };
  }

  async append(draft: DurableEventDraft): Promise<EventEnvelope> {
    await this.assertFencing();
    const rowIndex = this.rows.length;
    const prevRowHash = this.rowHashes[rowIndex - 1] ?? null;
    const envelope: EventEnvelope = {
      ...draft,
      seq: rowIndex,
      canonRef: { branchId: this.branchId, rowIndex },
    };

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

    const torn =
      (this.crashAt === "canon.torn_tool_started" && draft.type === "tool.started") ||
      (this.crashAt === "canon.torn_tool_finished" && draft.type === "tool.finished");
    if (torn) {
      // Model process death after the header and payload reached the media but
      // before the commit marker: the frame is incomplete, so no row is durable.
      const lines = frame.text.split("\n");
      const partial = `${lines[0] ?? ""}\n${lines[1] ?? ""}\n`;
      const handle = await open(this.filePath, "a");
      try {
        await handle.writeFile(partial, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.audit.record("log.append", this.filePath, `${draft.type}:torn`);
      this.audit.record("log.fsync", this.filePath, `${draft.type}@${rowIndex}:torn`);
      throw new SimulatedCrash(this.crashAt);
    }

    const handle = await open(this.filePath, "a");
    try {
      await handle.writeFile(frame.text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    this.audit.record("log.append", this.filePath, draft.type);
    this.audit.record("log.fsync", this.filePath, `${draft.type}@${rowIndex}`);
    const sync = await fsyncDirectory(this.dir);
    this.audit.record("log.fsync_dir", this.dir, sync);

    this.rows.push(envelope);
    this.rowHashes.push(rowHash);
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

  async fsyncLog(): Promise<void> {
    await fsyncFile(this.filePath);
  }

  async sizeMetric(): Promise<CanonSizeMetric> {
    let bytes = 0;
    try {
      bytes = (await stat(this.filePath)).size;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const warning = bytes >= this.sizeWarningBytes;
    const report = warning && !this.warningReported;
    if (warning) this.warningReported = true;
    return {
      bytes,
      rows: this.rows.length,
      warningThresholdBytes: this.sizeWarningBytes,
      warning: report,
    };
  }

  /** Returns the repair ticket once, for the runtime to append `canon.repaired`. */
  consumeRepairTicket(): CanonRepairTicket | null {
    const ticket = this.pendingRepair;
    this.pendingRepair = null;
    return ticket;
  }

  consumeLeaseBreak(): { decisionId: string; previous: CanonLeaseRecord | null; reason: "ambiguous_ownership" | "legacy_lock" } | null {
    const pending = this.pendingLeaseBreak;
    this.pendingLeaseBreak = null;
    return pending;
  }

  async close(): Promise<void> {
    if (!this.lockHeld) return;
    try {
      const inspection = await this.inspectLock();
      if (
        inspection.lease !== null &&
        this.heldLease !== null &&
        inspection.lease.fencingToken === this.heldLease.fencingToken
      ) {
        await unlink(this.lockPath).catch(() => undefined);
      }
    } finally {
      this.lockHeld = false;
      this.audit.record("lock.release", this.lockPath, this.branchId);
    }
  }

  /**
   * Models OS resource release at process death: the lease file is removed so
   * a restarted process can open the branch. Temp files and Canon rows are
   * intentionally left behind to exercise recovery.
   */
  async releaseForSimulatedCrash(): Promise<void> {
    if (!this.lockHeld) return;
    await unlink(this.lockPath).catch(() => undefined);
    this.lockHeld = false;
    this.audit.record("lock.release", this.lockPath, "simulated_crash");
  }

  private async assertFencing(): Promise<void> {
    if (!this.lockHeld) {
      throw violetteError("CANON_LOCKED", "the writer does not hold the Canon lease");
    }
    const inspection = await this.inspectLock();
    if (
      this.heldLease === null ||
      inspection.lease === null ||
      inspection.lease.fencingToken !== this.heldLease.fencingToken
    ) {
      throw violetteError("CANON_LOCKED", "the Canon lease fencing token changed", {
        details: { branchId: this.branchId },
      });
    }
  }
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function currentIdentity(): Promise<LeaseIdentity> {
  return {
    ownerId: randomUUID(),
    pid: process.pid,
    processCreationTime: readProcessCreationTime(),
    bootId: await readBootId(),
    fencingToken: randomUUID(),
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code !== "ESRCH";
  }
}

/**
 * Best-effort process creation identity. Linux exposes it in /proc; Windows
 * and macOS have no portable Node API, so the field is null and the lease is
 * treated as ambiguous rather than guessed.
 */
function readProcessCreationTime(): string | null {
  try {
    if (process.platform !== "linux") return null;
    const stat = readFileSync("/proc/self/stat", "utf8");
    const close = stat.lastIndexOf(")");
    const fields = stat.slice(close + 2).split(" ");
    // Field 22 of /proc/[pid]/stat is starttime; after comm+state the array is
    // offset by 2, so index 19.
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

/**
 * Best-effort boot identity. Linux has a kernel boot id; elsewhere a value
 * derived from uptime is stable within one boot and differs across boots.
 * This is documented as best-effort, not a security boundary.
 */
async function readBootId(): Promise<string> {
  try {
    if (process.platform === "linux") {
      return (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    }
  } catch {
    // fall through
  }
  const { uptime } = await import("node:os");
  const bootEpochMs = Date.now() - Math.floor(uptime() * 1000);
  return `derived-${Math.round(bootEpochMs / 60_000)}`;
}

function canonVerifyError(result: Extract<CanonVerifyResult, { ok: false }>): import("@violette/contracts").VioletteError {
  const first = result.failures[0];
  const details = {
    failures: result.failures as unknown as Record<string, never>,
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
      return violetteError("CANON_HASH_MISMATCH", "Canon chain or frame digest mismatch", { details });
    case "row_index_gap":
    case "seq_mismatch":
      return violetteError("CANON_ROW_INDEX_GAP", "Canon row indices are not contiguous", { details });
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
