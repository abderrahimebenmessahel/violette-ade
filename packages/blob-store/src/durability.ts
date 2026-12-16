import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";

/**
 * Durability primitives for content-addressed storage.
 *
 * `fsyncFile` is a real file-data flush. `fsyncDirectory` reports honestly:
 * Node exposes no directory fsync on Windows, so the result is
 * `unsupported_platform` rather than inventing a durability claim.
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

/** Ordered protocol operations, aligned with the conformance audit vocabulary. */
export type BlobAuditOperation =
  | "blob.write_temp"
  | "blob.fsync_temp"
  | "blob.rename"
  | "blob.fsync_dir";

export interface BlobAuditEntry {
  op: BlobAuditOperation;
  path: string;
  detail: string | null;
}

/**
 * Optional ordered audit sink. The conformance kit's `FsAudit` is
 * structurally compatible, so a target adapter can pass it directly.
 */
export interface BlobAuditSink {
  record(op: BlobAuditOperation, path: string, detail?: string | null): void;
}

export const noopBlobAudit: BlobAuditSink = {
  record(): void {
    // intentionally empty
  },
};
