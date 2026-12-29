/**
 * Verified reads from a task-local content-addressed command blob store.
 *
 * Shared by the backend-only command proposal reader and command output
 * reader. Only a single SHA-256 hex ref is accepted; path traversal, symlink
 * escapes and hash mismatches fail closed. The blob directory is always the
 * selected task's own store; no other task's storage is searched.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export type CommandBlobFailureCode = "PATH_ESCAPE" | "NOT_FOUND" | "HASH_MISMATCH";

export type CommandBlobReadResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; code: CommandBlobFailureCode; message: string };

export function sha256Hex(bytes: Buffer | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function samePath(left: string, right: string): boolean {
  if (process.platform === "win32") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

export async function readVerifiedCommandBlob(
  blobDir: string,
  ref: string,
): Promise<CommandBlobReadResult> {
  if (typeof ref !== "string" || !SHA256_HEX.test(ref)) {
    return {
      ok: false,
      code: "PATH_ESCAPE",
      message: "The blob reference is not a SHA-256 hex digest.",
    };
  }
  if (typeof blobDir !== "string" || blobDir.length === 0) {
    return { ok: false, code: "NOT_FOUND", message: "The task blob store is unavailable." };
  }
  const resolvedDir = path.resolve(blobDir);
  const target = path.resolve(resolvedDir, ref);
  if (!samePath(path.dirname(target), resolvedDir) || path.basename(target) !== ref) {
    return {
      ok: false,
      code: "PATH_ESCAPE",
      message: "The blob reference escapes the task blob store.",
    };
  }
  let realDir: string;
  try {
    realDir = await fs.promises.realpath(resolvedDir);
  } catch {
    return { ok: false, code: "NOT_FOUND", message: "The task blob store was not found." };
  }
  let realTarget: string;
  try {
    realTarget = await fs.promises.realpath(target);
  } catch {
    return { ok: false, code: "NOT_FOUND", message: "The blob was not found in this task's store." };
  }
  if (!samePath(path.dirname(realTarget), realDir) || path.basename(realTarget) !== ref) {
    return {
      ok: false,
      code: "PATH_ESCAPE",
      message: "The blob resolves outside the task blob store.",
    };
  }
  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(realTarget);
  } catch {
    return { ok: false, code: "NOT_FOUND", message: "The blob could not be read." };
  }
  if (sha256Hex(bytes) !== ref) {
    return {
      ok: false,
      code: "HASH_MISMATCH",
      message: "The blob content does not match its content address.",
    };
  }
  return { ok: true, bytes };
}
