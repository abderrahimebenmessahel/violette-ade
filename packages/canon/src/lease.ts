import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  isValidTimestamp,
  violetteError,
  type CanonLeaseRecord,
  type CanonLockInspection,
  type LeaseStatus,
} from "@violette/contracts";
import { isNotFound, sha256Hex } from "./durability.js";

/**
 * Lease identity and classification.
 *
 * CANON-1a: a PID match alone is never proof of ownership. "Demonstrably dead"
 * requires a boot-identity or process-creation-identity difference (or an
 * absent PID). Everything else is `ambiguous` and needs a human override.
 *
 * Two deliberate improvements over the reference fake:
 *
 * 1. A module-level registry records leases held by *this* process. Without it,
 *    a second store in the same live process would classify a same-PID lease as
 *    ambiguous (creation identity is unavailable on Windows) and a human
 *    override could steal a demonstrably live lease. The registry makes that
 *    case `live`.
 * 2. Non-Linux boot identity is derived from the boot epoch with a tolerance.
 *    The reference stores a minute bucket that drifts across a long boot, which
 *    could classify a live lease as dead. The tolerance keeps a same-boot lease
 *    at least ambiguous instead of dead; an old boot whose uptime exceeded the
 *    tolerance is still demonstrably different.
 */

const DERIVED_BOOT_TOLERANCE_MINUTES = 5;

export interface CanonLeasePaths {
  dir: string;
  branchId: string;
}

export interface LeaseInspectionOptions extends CanonLeasePaths {
  /** A lease this process holds; used to classify the current file. */
  heldLease?: CanonLeaseRecord | null;
}

export interface BootIdentity {
  id: string;
  kind: "kernel" | "derived";
}

const heldLeases = new Map<string, CanonLeaseRecord>();

export function leaseLockPath(options: CanonLeasePaths): string {
  return join(resolve(options.dir), `${encodeURIComponent(options.branchId)}.lock`);
}

export function registerHeldLease(lockPath: string, lease: CanonLeaseRecord): void {
  heldLeases.set(resolve(lockPath), lease);
}

export function releaseHeldLease(lockPath: string, fencingToken: string): void {
  const key = resolve(lockPath);
  const current = heldLeases.get(key);
  if (current !== undefined && current.fencingToken === fencingToken) {
    heldLeases.delete(key);
  }
}

export function heldLeaseFor(lockPath: string): CanonLeaseRecord | null {
  return heldLeases.get(resolve(lockPath)) ?? null;
}

export async function currentLeaseIdentity(acquiredAt: string): Promise<CanonLeaseRecord> {
  const boot = await readBootIdentity();
  return {
    ownerId: randomUUID(),
    pid: process.pid,
    processCreationTime: readProcessCreationTime(),
    bootId: boot.id,
    fencingToken: randomUUID(),
    acquiredAt,
  };
}

/**
 * Inspects the lease file without acquiring it. An absent file is `dead` with
 * a null lease, matching the frozen `LeaseStatus` vocabulary.
 */
export async function inspectCanonLease(
  options: LeaseInspectionOptions,
): Promise<CanonLockInspection> {
  const lockPath = leaseLockPath(options);
  const registered = options.heldLease ?? heldLeaseFor(lockPath);

  let raw: string | null;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      // A live writer whose lease file was deleted is still alive. Refusing is
      // fail-closed; a human resolves the damaged state after the process ends.
      if (registered !== null) {
        return { status: "live", lease: registered, raw: null };
      }
      return { status: "dead", lease: null, raw: null };
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }

  if (registered !== null) {
    return { status: "live", lease: normalizeLeaseRecord(parsed, raw) ?? registered, raw };
  }

  if (!isFullLeaseShape(parsed)) {
    return { status: "legacy", lease: parsed as Partial<CanonLeaseRecord>, raw };
  }
  const lease = parsed as Partial<CanonLeaseRecord> & {
    pid: number;
    processCreationTime?: string | null;
    bootId?: string | null;
  };

  const identity = {
    processCreationTime: readProcessCreationTime(),
    boot: await readBootIdentity(),
  };

  if (typeof lease.bootId === "string" && lease.bootId.length > 0) {
    if (!sameBootIdentity(lease.bootId, identity.boot.id)) {
      // Only a difference between two kernel boot ids proves a different boot.
      // A derived (uptime-based) id can move across a clock jump or VM
      // suspend/resume, so on non-Linux platforms a difference makes ownership
      // ambiguous rather than dead unless the PID is also gone.
      if (bothKernelBootIds(lease.bootId, identity.boot.id)) {
        return { status: "dead", lease, raw };
      }
    }
  }
  // A null/absent or non-comparable boot id cannot prove staleness.

  if (
    typeof lease.processCreationTime === "string" &&
    identity.processCreationTime !== null &&
    lease.processCreationTime !== identity.processCreationTime
  ) {
    return { status: "dead", lease, raw };
  }

  if (lease.pid === process.pid) {
    if (
      typeof lease.processCreationTime === "string" &&
      identity.processCreationTime !== null &&
      lease.processCreationTime === identity.processCreationTime
    ) {
      // Same PID and same creation identity can only be this process.
      return { status: "live", lease, raw };
    }
    return { status: "ambiguous", lease, raw };
  }

  if (!isProcessAlive(lease.pid)) {
    return { status: "dead", lease, raw };
  }

  return { status: "ambiguous", lease, raw };
}

/**
 * Normalizes a parsed lease into the frozen `CanonLeaseRecord` shape so a
 * `canon.lease_broken.previous` payload always validates. Legacy locks do not
 * carry owner/fencing fields; the synthesized values are derived from the raw
 * bytes and are documented as a reconstruction, not literal file content.
 */
export function normalizeLeaseRecord(
  parsed: unknown,
  raw: string,
): CanonLeaseRecord | null {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const pid = record["pid"];
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return null;

  const rawDigest = sha256Hex(raw).slice(0, 16);
  const ownerId =
    typeof record["ownerId"] === "string" && record["ownerId"].length > 0
      ? record["ownerId"]
      : `legacy-owner-${rawDigest}`;
  const fencingToken =
    typeof record["fencingToken"] === "string" && record["fencingToken"].length > 0
      ? record["fencingToken"]
      : `legacy-fence-${rawDigest}`;
  const acquiredAt = isValidTimestamp(record["acquiredAt"])
    ? record["acquiredAt"]
    : isValidTimestamp(record["startedAt"])
      ? record["startedAt"]
      : "1970-01-01T00:00:00.000Z";

  return {
    ownerId,
    pid,
    processCreationTime:
      typeof record["processCreationTime"] === "string" ? record["processCreationTime"] : null,
    bootId: typeof record["bootId"] === "string" ? record["bootId"] : null,
    fencingToken,
    acquiredAt,
  };
}

export function legacyOrAmbiguousReason(
  status: LeaseStatus,
): "ambiguous_ownership" | "legacy_lock" {
  return status === "legacy" ? "legacy_lock" : "ambiguous_ownership";
}

export function canonLockedError(
  lockPath: string,
  status: LeaseStatus,
  requiresHumanOverride: boolean,
  message: string,
): import("@violette/contracts").VioletteError {
  return violetteError("CANON_LOCKED", message, {
    details: {
      lockPath,
      status,
      requiresHumanOverride,
      host: hostname(),
    },
  });
}

function isFullLeaseShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["ownerId"] === "string" &&
    record["ownerId"].length > 0 &&
    typeof record["fencingToken"] === "string" &&
    record["fencingToken"].length > 0 &&
    typeof record["pid"] === "number" &&
    Number.isSafeInteger(record["pid"]) &&
    record["pid"] >= 1
  );
}

async function readBootIdentity(): Promise<BootIdentity> {
  if (process.platform === "linux") {
    try {
      const id = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
      if (id.length > 0) return { id, kind: "kernel" };
    } catch {
      // fall through to the derived identity
    }
  }
  const bootEpochMs = Date.now() - Math.floor(uptime() * 1000);
  return {
    id: `derived-${Math.round(bootEpochMs / 60_000)}`,
    kind: "derived",
  };
}

function sameBootIdentity(a: string, b: string): boolean {
  if (a === b) return true;
  const derivedA = /^derived-(-?\d+)$/.exec(a);
  const derivedB = /^derived-(-?\d+)$/.exec(b);
  if (derivedA === null || derivedB === null) return false;
  const minutesA = Number(derivedA[1]);
  const minutesB = Number(derivedB[1]);
  if (!Number.isFinite(minutesA) || !Number.isFinite(minutesB)) return false;
  return Math.abs(minutesA - minutesB) <= DERIVED_BOOT_TOLERANCE_MINUTES;
}

/** A derived id is a heuristic, not a kernel boot id. */
function bothKernelBootIds(a: string, b: string): boolean {
  return !a.startsWith("derived-") && !b.startsWith("derived-");
}

function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ESRCH") return false;
    // EPERM means the process exists but is not signalable by us.
    return true;
  }
}

/**
 * Best-effort process creation identity. Linux exposes it in /proc; Windows and
 * macOS have no portable Node API, so the field is null rather than guessed.
 */
function readProcessCreationTime(): string | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync("/proc/self/stat", "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const fields = stat.slice(close + 2).split(" ");
    return fields[19] ?? null;
  } catch {
    return null;
  }
}
