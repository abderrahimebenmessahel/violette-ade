import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";

/**
 * Durability primitives for Canon storage.
 *
 * `fsyncFile` flushes file data. `fsyncDirectory` reports honestly: Node has
 * no directory fsync on Windows, so the result is `unsupported_platform` and
 * no power-loss claim follows from it (FS-6).
 */
export type DirectorySyncResult = "fsynced" | "unsupported_platform";

export async function fsyncFile(path: string): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function fsyncDirectory(path: string): Promise<DirectorySyncResult> {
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

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Ordered protocol operations. The names match the conformance kit's
 * `FsOperation` vocabulary so a target adapter can pass its `FsAudit` as the
 * sink without translation.
 */
export type CanonAuditOperation =
  | "lock.acquire"
  | "lock.release"
  | "lock.break"
  | "canon.quarantine"
  | "canon.truncate"
  | "canon.fsync_dir"
  | "log.append"
  | "log.fsync"
  | "log.fsync_dir";

export interface CanonAuditEntry {
  op: CanonAuditOperation;
  path: string;
  detail: string | null;
}

export interface CanonAuditSink {
  record(op: CanonAuditOperation, path: string, detail?: string | null): void;
}

export const noopCanonAudit: CanonAuditSink = {
  record(): void {
    // intentionally empty
  },
};
