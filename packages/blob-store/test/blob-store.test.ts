import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EMPTY_CONTENT_HASH, sha256Hex } from "@violette/contracts";
import {
  BlobStore,
  blobRefOf,
  type BlobAuditOperation,
} from "../dist/index.js";

class RecordingAudit {
  readonly ops: BlobAuditOperation[] = [];
  record(op: BlobAuditOperation): void {
    this.ops.push(op);
  }
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "violette-a2-blob-"));
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

test("exact bytes round-trip under their SHA-256 content address", async () => {
  const dir = await tempDir();
  const store = new BlobStore({ dir });
  await store.init();
  try {
    const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x41, 0x0a, 0x0d, 0x7f]);
    const result = await store.put(bytes);
    assert.equal(result.ref, sha256Hex(bytes));
    assert.equal(result.bytes, bytes.length);
    assert.equal(store.pathFor(result.ref), join(dir, result.ref));
    assert.deepEqual(await store.get(result.ref), bytes, "no transcoding, redaction, or trimming");
    assert.equal(await store.has(result.ref), true);

    const text = "token=" + ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("-");
    const secretBlob = await store.put(Buffer.from(text, "utf8"));
    assert.equal((await store.getText(secretBlob.ref)).includes("sk-live"), true);
    assert.equal("redact" in store, false, "the exact store has no redaction API");
    assert.equal("truncate" in store, false, "the exact store has no truncation API");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("put is idempotent and empty content uses the frozen empty hash", async () => {
  const dir = await tempDir();
  const store = new BlobStore({ dir });
  await store.init();
  try {
    const empty = await store.put(Buffer.alloc(0));
    assert.equal(empty.ref, EMPTY_CONTENT_HASH);
    assert.equal(empty.bytes, 0);
    assert.deepEqual(await store.get(empty.ref), Buffer.alloc(0));

    const content = Buffer.from("same bytes", "utf8");
    const first = await store.put(content);
    const second = await store.put(content);
    assert.equal(first.ref, second.ref);
    assert.deepEqual(await store.get(first.ref), content);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent puts of the same content converge on one verified blob", async () => {
  const dir = await tempDir();
  const store = new BlobStore({ dir });
  await store.init();
  try {
    const content = Buffer.from("race-content".repeat(1000), "utf8");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => store.put(content)),
    );
    const refs = new Set(results.map((entry) => entry.ref));
    assert.equal(refs.size, 1);
    assert.deepEqual(await store.get(results[0]?.ref as string), content);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a corrupt or missing blob fails closed and is never overwritten by put", async () => {
  const dir = await tempDir();
  const store = new BlobStore({ dir });
  await store.init();
  const content = Buffer.from("canonical pre-image", "utf8");
  const { ref } = await store.put(content);
  try {
    await writeFile(join(dir, ref), "tampered", "utf8");
    await assert.rejects(
      store.get(ref),
      (error: unknown) => errorCode(error) === "INTERNAL_ERROR",
    );
    await assert.rejects(
      store.put(content),
      (error: unknown) => errorCode(error) === "INTERNAL_ERROR",
      "put must not overwrite a path whose content does not match",
    );
    assert.equal(await readFile(join(dir, ref), "utf8"), "tampered");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const missing = new BlobStore({ dir: join(dir, "missing") });
  await missing.init();
  await assert.rejects(
    missing.get("0".repeat(64)),
    (error: unknown) => errorCode(error) === "INTERNAL_ERROR",
  );
  await rm(dir, { recursive: true, force: true });
});

test("invalid references are rejected before any path is built", async () => {
  const dir = await tempDir();
  const store = new BlobStore({ dir });
  await store.init();
  try {
    for (const ref of ["..", "../escape", "A".repeat(64), "0".repeat(63), "0".repeat(65)]) {
      assert.throws(() => store.pathFor(ref), /invalid blob ref/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the audit records the mandated order: temp write, fsync, rename, directory sync", async () => {
  const dir = await tempDir();
  const audit = new RecordingAudit();
  const store = new BlobStore({ dir, audit });
  await store.init();
  try {
    await store.put(Buffer.from("ordered", "utf8"));
    assert.deepEqual(audit.ops, [
      "blob.write_temp",
      "blob.fsync_temp",
      "blob.rename",
      "blob.fsync_dir",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the content address helper agrees with put", async () => {
  const bytes = Buffer.from("address me", "utf8");
  assert.equal(blobRefOf(bytes), sha256Hex(bytes));
});

test("an explicit directory is required and always resolved by the caller", () => {
  assert.throws(() => new BlobStore({ dir: "" }), /explicit directory/);
});
