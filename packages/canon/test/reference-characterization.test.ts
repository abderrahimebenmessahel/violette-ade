/**
 * REFERENCE-ONLY CHARACTERIZATION.
 *
 * These tests execute or read `vendor/polycode-reference/` to record what the
 * upstream implementation actually does. They are NOT Violette ADE requirements and
 * must never be treated as production behavior: the upstream modules use
 * uncanonical JSON, unbounded/undeclared framing, no lease, no fsync, and the
 * compiler module imports a network SDK.
 *
 * Reuse decision for A2: REIMPLEMENT. No upstream code is copied or adapted
 * into `@violette/canon`, `@violette/compile`, or `@violette/blob-store`, so the
 * MIT notice obligation is not triggered for product code. Provenance is
 * recorded in docs/implementation/A2_CANON_COMPILE.md.
 *
 * This file is the only place in the A2 packages that names the reference tree.
 * The static guard tests in these packages scan `src/` only; a production
 * import of the reference remains a violation.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import test from "node:test";

const vendorCanonPath = fileURLToPath(
  new URL("../../../vendor/polycode-reference/lib/canon.mjs", import.meta.url),
);
const vendorCompilerPath = fileURLToPath(
  new URL("../../../vendor/polycode-reference/lib/compiler.mjs", import.meta.url),
);

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "violette-a2-vendor-"));
}

test("reference-only: upstream Canon is JSONL with a JSON.stringify hash chain and no framing", async () => {
  const dir = await tempDir();
  try {
    const canonPath = join(dir, "session.jsonl");
    const { createCanon } = await import(pathToFileURL(vendorCanonPath).href);
    const canon = createCanon(canonPath);
    const row = canon.append("user_turn", { message: "hello" });

    assert.equal(row.row_index, 0);
    assert.equal(row.prev_hash, "0".repeat(64));
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          row_index: row.row_index,
          ts: row.ts,
          type: row.type,
          payload: row.payload,
          prev_hash: row.prev_hash,
        }),
      )
      .digest("hex");
    assert.equal(row.row_hash, expected, "upstream hashes JSON.stringify, not canonical JSON");

    const raw = await readFile(canonPath, "utf8");
    assert.equal(raw.endsWith("\n"), true);
    assert.equal(raw.includes("COMMIT"), false, "upstream has no commit marker");
    assert.equal(/VIOLETTE-CANON-FRAME/.test(raw), false, "upstream has no length-prefixed frame");
    assert.deepEqual(canon.verify(), {
      valid: true,
      rows: 1,
      last_hash: row.row_hash,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reference-only: upstream silently skips malformed lines, including a torn final append", async () => {
  const dir = await tempDir();
  try {
    const canonPath = join(dir, "session.jsonl");
    const { createCanon } = await import(pathToFileURL(vendorCanonPath).href);
    const canon = createCanon(canonPath);
    canon.append("user_turn", { message: "durable" });
    await writeFile(canonPath, '{not json}\n', { flag: "a" });

    // A fresh instance parses the file and drops the unparsable line without a
    // typed failure. This is the behavior Violette ADE rejects: CANON-10 requires a
    // torn append to be detectable, and CANON-9 requires an explicit human
    // repair rather than silent loss.
    const reopened = createCanon(canonPath);
    const verified = reopened.verify();
    assert.equal(verified.valid, true);
    assert.equal(verified.rows, 1, "the malformed line is silently discarded");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reference-only: upstream loads sibling .jsonl files, the layout Violette ADE must not inherit", async () => {
  const dir = await tempDir();
  try {
    const first = join(dir, "a.jsonl");
    const second = join(dir, "b.jsonl");
    const { createCanon } = await import(pathToFileURL(vendorCanonPath).href);
    const a = createCanon(first);
    a.append("user_turn", { message: "from a" });
    const b = createCanon(second);
    b.append("user_turn", { message: "from b" });

    const loaded = createCanon(join(dir, "c.jsonl"));
    assert.equal(loaded.size(), 2, "sibling journals are concatenated");
    assert.equal(loaded.verify().valid, true, "only the current file's chain is verified");
    // Violette ADE CANON-13 verifies exactly `<branchId>.branch` and ignores
    // sibling files; this upstream behavior is not inherited.
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reference-only: upstream Canon has no lease, fsync, branch id, or repair surface", async () => {
  const source = await readFile(vendorCanonPath, "utf8");
  assert.ok(source.includes("appendFileSync"), "observed: synchronous append");
  assert.equal(source.includes("fsync"), false, "observed: no fsync");
  assert.equal(source.includes(".lock"), false, "observed: no lease file");
  assert.equal(/branchId|branch_id/.test(source), false, "observed: no branch identity");
  assert.equal(source.includes("repair"), false, "observed: no repair surface");
  assert.equal(source.includes("quarantine"), false, "observed: no quarantine");
});

test("reference-only: the upstream compiler is impure, network-enabled, unbudgeted, and UTF-16 sized", async () => {
  // The module imports a network SDK and key loader, so it is characterized by
  // reading its source rather than importing it. Importing it in a test would
  // both execute a network client path and contradict the no-egress rule.
  const source = await readFile(vendorCompilerPath, "utf8");
  assert.ok(source.includes("@anthropic-ai/sdk"), "observed: hosted SDK import");
  assert.ok(source.includes("loadAnthropicKeys"), "observed: key loader");
  assert.ok(source.includes("process.cwd()"), "observed: ambient working directory");
  assert.ok(source.includes("canon.append('session_summary'"), "observed: compile writes Canon");
  assert.ok(source.includes("prompt.length / 4"), "observed: UTF-16 length, not UTF-8 bytes");
  assert.equal(source.includes("maxPromptBytes"), false, "observed: no byte budget");
  assert.equal(source.includes("snapshotDigest"), false, "observed: no attested snapshot");

  // Violette ADE's CMP-1/CMP-6/CMP-13 require the opposite. The product compiler is
  // a separate implementation with a source guard (compile-purity.test.ts).
});
