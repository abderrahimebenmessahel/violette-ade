import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@violette/contracts";
import { BlobIntegrityError } from "./errors.ts";
import { fsyncDirectory, fsyncFile } from "./fs-durability.ts";
import type { BlobStorePort, ExecutionAuditSink } from "./types.ts";

let tempCounter = 0;

/**
 * Local content-addressed blob store for exact pre-images, read slices, and
 * display patches.
 *
 * `put` is durable before it returns: temp write → fsync → rename → directory
 * fsync where the platform supports it. Blob content never enters Canon and is
 * never redacted here; redaction applies only to provider-bound projections
 * (SEC-8). The directory is treated as sensitive.
 */
export class FileBlobStore implements BlobStorePort {
  readonly directory: string;
  private readonly audit: ExecutionAuditSink | undefined;
  private initialized = false;

  constructor(options: { directory: string; audit?: ExecutionAuditSink }) {
    this.directory = options.directory;
    this.audit = options.audit;
  }

  async init(): Promise<void> {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(this.directory, { recursive: true });
    this.initialized = true;
  }

  pathFor(ref: string): string {
    if (!/^[0-9a-f]{64}$/.test(ref)) throw new Error(`invalid blob ref ${ref}`);
    return join(this.directory, ref);
  }

  async has(ref: string): Promise<boolean> {
    try {
      const existing = await readFile(this.pathFor(ref));
      return sha256Hex(existing) === ref;
    } catch {
      return false;
    }
  }

  async put(bytes: Uint8Array): Promise<{ ref: string; bytes: number }> {
    if (!this.initialized) await this.init();
    const ref = sha256Hex(bytes);
    const finalPath = this.pathFor(ref);
    try {
      const existing = await readFile(finalPath);
      if (sha256Hex(existing) === ref) {
        return { ref, bytes: existing.length };
      }
      // A file at the content address with different bytes is corruption.
      // Rewrite it from the authoritative input rather than trusting it.
    } catch {
      // absent: write below
    }

    tempCounter += 1;
    const tempPath = `${finalPath}.tmp-${process.pid}-${tempCounter}`;
    await writeFile(tempPath, bytes);
    this.audit?.record("blob.write_temp", tempPath, ref);
    await fsyncFile(tempPath);
    this.audit?.record("blob.fsync_temp", tempPath, ref);
    await rename(tempPath, finalPath);
    this.audit?.record("blob.rename", finalPath, ref);
    const sync = await fsyncDirectory(this.directory);
    this.audit?.record("blob.fsync_dir", this.directory, sync);
    return { ref, bytes: bytes.length };
  }

  async get(ref: string): Promise<Buffer> {
    const bytes = await readFile(this.pathFor(ref));
    if (sha256Hex(bytes) !== ref) {
      throw new BlobIntegrityError(ref, "content does not hash to its ref");
    }
    return bytes;
  }
}
