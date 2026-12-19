/**
 * Atomic, versioned JSON persistence for the task registry and its auxiliary
 * state files.
 *
 * Write path: temp file in the same directory -> fsync -> backup previous
 * primary -> rename over primary -> best-effort directory fsync. A crash can
 * leave the old primary, the new primary, or the previous backup; it cannot
 * leave a partially written primary.
 *
 * Read path: validate the primary; on corruption preserve the corrupt bytes
 * under a timestamped suffix and recover from `.bak`. If both are unusable,
 * fail closed with TaskStoreCorruptionError instead of silently starting empty.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { TaskStoreCorruptionError } from "./errors";

const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);

async function renameWithRetry(from: string, to: string): Promise<void> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !RENAME_RETRY_CODES.has(code)) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("atomic rename failed");
}

async function writeTempFile(filePath: string, bytes: Buffer): Promise<string> {
  const temp = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const handle = await fsp.open(temp, "w");
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return temp;
}

async function syncDirectoryBestEffort(dir: string): Promise<void> {
  try {
    const handle = await fsp.open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is not supported on every platform/filesystem.
  }
}

export interface AtomicWriteOptions {
  /** Maintain `<file>.bak` with the previous valid primary. Default true. */
  backup?: boolean;
}

export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const bytes = Buffer.from(`${JSON.stringify(value, undefined, 2)}\n`, "utf8");
  const temp = await writeTempFile(filePath, bytes);
  try {
    if (options.backup !== false) {
      try {
        const existing = await fsp.readFile(filePath);
        // Only back up a primary that parses; never overwrite the last good
        // backup with corrupt bytes.
        JSON.parse(existing.toString("utf8"));
        const backupTemp = await writeTempFile(`${filePath}.bak`, existing);
        try {
          await renameWithRetry(backupTemp, `${filePath}.bak`);
        } catch (error) {
          await fsp.rm(backupTemp, { force: true }).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          // Invalid existing primary: leave it for read recovery; do not back
          // it up over a good backup.
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
    }
    await renameWithRetry(temp, filePath);
    await syncDirectoryBestEffort(dir);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface ReadRecoveryResult<T> {
  value: T | null;
  source: "primary" | "backup" | "missing";
  recovered: boolean;
  corruptPath: string | null;
}

export async function readJsonWithRecovery<T>(
  filePath: string,
  validate: (value: unknown) => T,
  onRecover?: (result: ReadRecoveryResult<T>) => Promise<void> | void,
): Promise<ReadRecoveryResult<T>> {
  const backupPath = `${filePath}.bak`;
  let primaryError: string | null = null;
  let primaryCorruptPath: string | null = null;

  if (fs.existsSync(filePath)) {
    try {
      const raw = await fsp.readFile(filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const value = validate(parsed);
      return { value, source: "primary", recovered: false, corruptPath: null };
    } catch (error) {
      primaryError = error instanceof Error ? error.message : String(error);
      primaryCorruptPath = `${filePath}.corrupt-${Date.now()}-${randomBytes(3).toString("hex")}`;
      try {
        await renameWithRetry(filePath, primaryCorruptPath);
      } catch {
        primaryCorruptPath = null;
      }
    }
  }

  let backupError: string | null = null;
  if (fs.existsSync(backupPath)) {
    try {
      const raw = await fsp.readFile(backupPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const value = validate(parsed);
      const result: ReadRecoveryResult<T> = {
        value,
        source: "backup",
        recovered: true,
        corruptPath: primaryCorruptPath,
      };
      // Restore the recovered value as the primary so subsequent writes keep
      // a valid primary even if the process dies before the next save.
      try {
        await writeJsonAtomic(filePath, value, { backup: false });
      } catch {
        // Recovery already produced a valid in-memory value.
      }
      if (onRecover !== undefined) await onRecover(result);
      return result;
    } catch (error) {
      backupError = error instanceof Error ? error.message : String(error);
    }
  }

  if (primaryError === null && backupError === null) {
    return { value: null, source: "missing", recovered: false, corruptPath: null };
  }
  throw new TaskStoreCorruptionError(
    filePath,
    `task state file is unreadable and has no valid backup: primary=${primaryError ?? "missing"} backup=${backupError ?? "missing"}`,
    primaryCorruptPath,
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
