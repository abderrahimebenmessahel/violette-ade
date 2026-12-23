import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@violette/contracts";
import { fsyncDirectory, fsyncFile, type FsAudit } from "./fs-audit.ts";

let tempCounter = 0;

/**
 * Content-addressed blob store for pre-images, post-images, proposals, read
 * results, and patches. Blob contents never enter Canon; only hashes do.
 *
 * `put` is durable before it returns: temp write -> fsync -> rename -> fsync
 * directory (when the platform supports it).
 */
export class BlobStore {
  readonly dir: string;
  private readonly audit: FsAudit;

  constructor(root: string, audit: FsAudit) {
    this.dir = join(root, ".violette", "blobs");
    this.audit = audit;
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  pathFor(ref: string): string {
    if (!/^[0-9a-f]{64}$/.test(ref)) throw new Error(`invalid blob ref ${ref}`);
    return join(this.dir, ref);
  }

  async has(ref: string): Promise<boolean> {
    try {
      await readFile(this.pathFor(ref));
      return true;
    } catch {
      return false;
    }
  }

  async put(bytes: Uint8Array): Promise<{ ref: string; bytes: number }> {
    const ref = sha256Hex(bytes);
    const finalPath = this.pathFor(ref);
    try {
      const existing = await readFile(finalPath);
      if (sha256Hex(existing) === ref) {
        return { ref, bytes: existing.length };
      }
    } catch {
      // absent: write below
    }

    tempCounter += 1;
    const tempPath = `${finalPath}.tmp-${process.pid}-${tempCounter}`;
    await writeFile(tempPath, bytes);
    this.audit.record("blob.write_temp", tempPath, ref);
    await fsyncFile(tempPath);
    this.audit.record("blob.fsync_temp", tempPath, ref);
    await rename(tempPath, finalPath);
    this.audit.record("blob.rename", finalPath, ref);
    const sync = await fsyncDirectory(this.dir);
    this.audit.record("blob.fsync_dir", this.dir, sync);
    return { ref, bytes: bytes.length };
  }

  async get(ref: string): Promise<Buffer> {
    const bytes = await readFile(this.pathFor(ref));
    if (sha256Hex(bytes) !== ref) {
      throw new Error(`blob ${ref} failed content verification`);
    }
    return bytes;
  }

  async getText(ref: string): Promise<string> {
    return (await this.get(ref)).toString("utf8");
  }
}
