import { constants } from "node:fs";
import { open, rm, type FileHandle } from "node:fs/promises";

/** True when an fs error is ENOENT. */
export function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

/** The target is not a regular file (directory, device, socket, ...). */
export class NotRegularFileError extends Error {
  constructor() {
    super("target is not a regular file");
    this.name = "NotRegularFileError";
  }
}

/**
 * The platform refused to open through a symlink because O_NOFOLLOW was
 * requested. A caller that resolved a canonical path and then sees this knows
 * the path was swapped underneath it.
 */
export class SymlinkRefusedError extends Error {
  constructor() {
    super("target changed to a symlink between resolution and open");
    this.name = "SymlinkRefusedError";
  }
}

export interface StableFileRead {
  bytes: Buffer;
  size: number;
  /** The platform's link count, or null when it is not a number. */
  nlink: number | null;
}

export interface OpenRegularFile {
  handle: FileHandle;
  size: number;
  /** The platform's link count, or null when it is not a number. */
  nlink: number | null;
}

/**
 * Open a regular file for reading without following a final-component symlink
 * where the platform supports `O_NOFOLLOW` (POSIX). The caller owns the handle.
 *
 * Windows has no portable equivalent; this is a hardening measure, not a TOCTOU
 * elimination (§18.2).
 */
export async function openRegularFile(path: string): Promise<OpenRegularFile> {
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | noFollow);
  } catch (error) {
    if (isErrno(error, "ELOOP")) throw new SymlinkRefusedError();
    // Windows reports EISDIR/EPERM when opening a directory for read.
    if (isErrno(error, "EISDIR")) throw new NotRegularFileError();
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new NotRegularFileError();
    return {
      handle,
      size: info.size,
      nlink: typeof info.nlink === "number" ? info.nlink : null,
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Open and read a regular file without following a final-component symlink
 * where the platform supports `O_NOFOLLOW` (POSIX). Windows has no portable
 * equivalent; this is a hardening measure, not a TOCTOU elimination.
 *
 * The link count is read from the open handle (`fstat`), so the nlink check and
 * the bytes read refer to the same inode.
 */
export async function readRegularFile(
  path: string,
  options: { allowMissing: boolean },
): Promise<StableFileRead | null> {
  let opened: OpenRegularFile;
  try {
    opened = await openRegularFile(path);
  } catch (error) {
    if (isNotFound(error) && options.allowMissing) return null;
    throw error;
  }
  try {
    const bytes = await opened.handle.readFile();
    return { bytes, size: opened.size, nlink: opened.nlink };
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

/** fsync a file by path. Throws when the flush fails. */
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
 * Windows: Node exposes no directory fsync; report `unsupported_platform`
 * instead of claiming durability the platform API does not provide (FS-6).
 */
export async function fsyncDirectory(
  path: string,
): Promise<"fsynced" | "unsupported_platform"> {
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

/** Best-effort removal; cleanup must not mask the original failure. */
export async function removeIfExists(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // best effort
  }
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    const { access } = await import("node:fs/promises");
    await access(path);
    return true;
  } catch {
    return false;
  }
}
