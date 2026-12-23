import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { violetteError, type VioletteError } from "@violette/contracts";
import {
  fsyncDirectory,
  fsyncFile,
  isNotFound,
  noopBlobAudit,
  sha256Hex,
  type BlobAuditSink,
} from "./durability.js";

export interface BlobStoreOptions {
  /**
   * Exact directory that holds blobs. It is injected by the composition root;
   * this package never appends a hidden `.violette` path.
   */
  dir: string;
  audit?: BlobAuditSink;
}

export interface BlobPutResult {
  ref: string;
  bytes: number;
}

const REF_PATTERN = /^[0-9a-f]{64}$/;
let tempCounter = 0;

function integrityError(message: string, details: Record<string, unknown>): VioletteError {
  return violetteError("INTERNAL_ERROR", message, {
    retryable: false,
    details: details as import("@violette/contracts").JsonObject,
  });
}

/**
 * Exact content-addressed blob store.
 *
 * Contract relationship:
 * - Canonical pre-images and post-images are stored byte-for-byte (SEC-8).
 * - There is deliberately **no redaction or truncation API**. Provider-bound
 *   projections are a separate, ephemeral representation produced elsewhere;
 *   mutating a canonical blob for redaction would break recovery and content
 *   addressing.
 * - `put` is durable before it returns: temp write -> fsync temp -> rename ->
 *   fsync directory where the platform supports it.
 *
 * Errors on corrupt local storage use `INTERNAL_ERROR`: the closed `VioletteError`
 * catalog has no blob-specific code, and inventing one is a contract change.
 */
export class BlobStore {
  readonly dir: string;
  private readonly audit: BlobAuditSink;

  constructor(options: BlobStoreOptions) {
    if (options.dir.length === 0) throw new Error("BlobStore requires an explicit directory");
    this.dir = resolve(options.dir);
    this.audit = options.audit ?? noopBlobAudit;
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  pathFor(ref: string): string {
    if (!REF_PATTERN.test(ref)) {
      throw new Error(`invalid blob ref ${ref}`);
    }
    return join(this.dir, ref);
  }

  /**
   * Stores exact bytes and returns their content address. Idempotent for the
   * same content: an existing blob is re-verified, never overwritten.
   */
  async put(bytes: Uint8Array): Promise<BlobPutResult> {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("BlobStore.put requires a Uint8Array");
    }
    const content = Buffer.from(bytes);
    const ref = sha256Hex(content);
    const finalPath = this.pathFor(ref);

    const existing = await this.readIfPresent(finalPath);
    if (existing !== null) {
      if (sha256Hex(existing) !== ref) {
        throw integrityError("a blob path holds content with a different digest", {
          ref,
          path: finalPath,
        });
      }
      return { ref, bytes: existing.length };
    }

    tempCounter += 1;
    const tempPath = `${finalPath}.${process.pid}.${tempCounter}.tmp`;
    await writeFile(tempPath, content);
    this.audit.record("blob.write_temp", tempPath, ref);
    await fsyncFile(tempPath);
    this.audit.record("blob.fsync_temp", tempPath, ref);
    try {
      await rename(tempPath, finalPath);
    } catch (error) {
      // A concurrent writer may have created the same content-addressed target.
      const raced = await this.readIfPresent(finalPath);
      await rm(tempPath, { force: true }).catch(() => undefined);
      if (raced !== null && sha256Hex(raced) === ref) {
        return { ref, bytes: raced.length };
      }
      throw error;
    }
    this.audit.record("blob.rename", finalPath, ref);
    const directorySync = await fsyncDirectory(this.dir);
    this.audit.record("blob.fsync_dir", this.dir, directorySync);
    return { ref, bytes: content.length };
  }

  async has(ref: string): Promise<boolean> {
    return (await this.readIfPresent(this.pathFor(ref))) !== null;
  }

  /**
   * Reads a blob and verifies its content address. A mismatch fails closed;
   * it is never silently repaired or replaced.
   */
  async get(ref: string): Promise<Buffer> {
    const path = this.pathFor(ref);
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if (isNotFound(error)) {
        throw integrityError("blob is missing", { ref, path });
      }
      throw error;
    }
    const observed = sha256Hex(bytes);
    if (observed !== ref) {
      throw integrityError("blob content does not match its content address", {
        ref,
        observed,
        path,
      });
    }
    return bytes;
  }

  async getText(ref: string): Promise<string> {
    return (await this.get(ref)).toString("utf8");
  }

  private async readIfPresent(path: string): Promise<Buffer | null> {
    try {
      return await readFile(path);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }
}

/**
 * The content address of exact bytes. Exported so callers can bind a
 * pre-image hash before persisting it.
 */
export function blobRefOf(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}
