import { open, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";

/**
 * Protocol-level filesystem operation log used by conformance checks to prove
 * ordering (fsync before mutation, revalidate before rename, etc.).
 */
export type FsOperation =
  | "lock.acquire"
  | "lock.release"
  | "lock.break"
  | "canon.quarantine"
  | "canon.truncate"
  | "canon.fsync_dir"
  | "blob.write_temp"
  | "blob.fsync_temp"
  | "blob.rename"
  | "blob.fsync_dir"
  | "log.append"
  | "log.fsync"
  | "log.fsync_dir"
  | "target.read"
  | "target.read_back"
  | "temp.write"
  | "temp.fsync"
  | "temp.remove"
  | "target.revalidate"
  | "target.rename"
  | "target.fsync_dir";

export interface FsAuditEntry {
  seq: number;
  op: FsOperation;
  path: string;
  detail: string | null;
}

export class FsAudit {
  readonly entries: FsAuditEntry[] = [];
  private counter = 0;

  record(op: FsOperation, path: string, detail: string | null = null): void {
    this.counter += 1;
    this.entries.push({ seq: this.counter, op, path, detail });
  }

  indexOf(op: FsOperation, detail: string | null = null): number {
    return this.entries.findIndex(
      (entry) => entry.op === op && (detail === null || entry.detail === detail),
    );
  }

  ops(): FsOperation[] {
    return this.entries.map((entry) => entry.op);
  }

  lastIndexOf(op: FsOperation): number {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      if (this.entries[i]?.op === op) return i;
    }
    return -1;
  }
}

/**
 * Crash points are named boundaries in the mutation protocol. A fake may throw
 * SimulatedCrash here to model process death with state left exactly as-is.
 */
export type CrashPoint =
  | "tool.after_receipt"
  | "tool.read_after_started"
  | "canon.torn_tool_started"
  | "canon.torn_tool_finished"
  | "tool.after_preimage_persist"
  | "tool.before_started_persist"
  | "tool.after_started_persist"
  | "tool.after_temp_written"
  | "tool.after_temp_fsynced"
  | "tool.before_rename"
  | "tool.after_rename"
  | "tool.before_post_verify"
  | "tool.before_finished_persist"
  | "tool.after_finished_persist";

export class SimulatedCrash extends Error {
  readonly point: CrashPoint;

  constructor(point: CrashPoint) {
    super(`simulated process death at ${point}`);
    this.name = "SimulatedCrash";
    this.point = point;
  }
}

export function maybeCrash(configured: CrashPoint | undefined, current: CrashPoint): void {
  if (configured === current) throw new SimulatedCrash(current);
}

export async function fsyncFile(path: string): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Platform-appropriate directory durability.
 *
 * POSIX: open the directory and fsync it.
 * Windows: Node exposes no directory fsync. Opening a directory for fsync
 * fails, so this honestly reports `unsupported_platform` instead of claiming
 * durability the platform API does not provide.
 */
export async function fsyncDirectory(path: string): Promise<"fsynced" | "unsupported_platform"> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY);
    await handle.sync();
    return "fsynced";
  } catch (error) {
    if (process.platform === "win32") return "unsupported_platform";
    throw error;
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
  }
}

export async function sha256File(path: string): Promise<string | null> {
  try {
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(path);
    return createHash("sha256").update(bytes).digest("hex");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export async function removeIfExists(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // best effort for cleanup
  }
}

/** True when the directory contains the given entry (used for temp-state evidence). */
export async function pathExists(path: string): Promise<boolean> {
  try {
    const { access } = await import("node:fs/promises");
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function parentDir(path: string): string {
  return dirname(path);
}
