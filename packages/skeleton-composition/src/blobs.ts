import { BlobStore } from "@violette/blob-store";
import type { CompositionAudit } from "./audit.ts";

/**
 * One A2 content-addressed blob store behind every port shape the composition
 * needs:
 *
 * - A3 host: `root`, `init`, `put -> {hash, ref}`, `read(hash)`, `close`
 * - A4 execution: `put -> {ref, bytes}`, `get(ref)`, `has(ref)`
 * - A1 runtime: `read(hash)` for tool-result projections and Compile blobs
 *
 * The ref and the hash are the same SHA-256 value in A2. Nothing is copied and
 * there is exactly one writer path to the blob directory.
 */
export class CompositionBlobs {
  readonly root: string;

  constructor(
    private readonly inner: BlobStore,
    private readonly audit: CompositionAudit,
  ) {
    this.root = inner.dir;
  }

  init(): Promise<void> {
    return this.inner.init();
  }

  async put(bytes: Uint8Array): Promise<{ ref: string; hash: string; bytes: number }> {
    const result = await this.inner.put(bytes);
    return { ref: result.ref, hash: result.ref, bytes: result.bytes };
  }

  get(ref: string): Promise<Buffer> {
    return this.inner.get(ref);
  }

  has(ref: string): Promise<boolean> {
    return this.inner.has(ref);
  }

  getText(ref: string): Promise<string> {
    return this.inner.getText(ref);
  }

  async read(hash: string): Promise<Uint8Array | null> {
    try {
      return await this.inner.get(hash);
    } catch {
      return null;
    }
  }

  pathFor(ref: string): string {
    return this.inner.pathFor(ref);
  }

  /** The blob directory is durable after each put; nothing is held open. */
  async close(): Promise<void> {
    void this.audit;
  }
}

export function createBlobStore(blobDir: string, audit: CompositionAudit): CompositionBlobs {
  return new CompositionBlobs(new BlobStore({ dir: blobDir, audit }), audit);
}
