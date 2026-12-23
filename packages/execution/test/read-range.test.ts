import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { READ_DEFAULT_LIMIT_BYTES, READ_MAX_LIMIT_BYTES, sha256Hex } from "@violette/contracts";
import { ToolProtocolFailure, sliceUtf8Range } from "../src/index.ts";
import {
  blobPath,
  createFixture,
  executeProposal,
  makeProposal,
  makeWorkspace,
  writeProjectFile,
} from "./helpers/fixture.ts";

function expectRangeError(
  bytes: Buffer,
  offset: number,
  limit: number,
  code = "INVALID_PARAMS",
): void {
  assert.throws(
    () => sliceUtf8Range(bytes, offset, limit),
    (error: unknown) => error instanceof ToolProtocolFailure && error.error.code === code,
  );
}

test("byte ranges never split a UTF-8 code point and preserve CRLF exactly", () => {
  const content = Buffer.from("Aé€\r\nZ", "utf8"); // 41 c3 a9 e2 82 ac 0d 0a 5a

  const full = sliceUtf8Range(content);
  assert.deepEqual(full.summary, {
    offset: 0,
    totalBytes: content.length,
    returnedBytes: content.length,
    truncated: false,
    nextOffset: null,
  });

  const ranged = sliceUtf8Range(content, 1, 2);
  assert.deepEqual(ranged.summary, {
    offset: 1,
    totalBytes: content.length,
    returnedBytes: 2,
    truncated: true,
    nextOffset: 3,
  });
  assert.deepEqual(ranged.content, Buffer.from("é", "utf8"));

  // An offset inside a multibyte sequence advances to the next boundary.
  const inside = sliceUtf8Range(content, 2, 5);
  assert.equal(inside.summary.offset, 3);
  assert.deepEqual(inside.content, Buffer.from("€\r\n", "utf8"));
  assert.equal(inside.summary.nextOffset, 8);

  // A limit above the hard maximum is clamped, not rejected.
  const clamped = sliceUtf8Range(content, 0, 300_000);
  assert.equal(clamped.summary.returnedBytes, content.length);
  assert.equal(clamped.summary.truncated, false);

  // Offset exactly at EOF returns an empty slice; beyond EOF is invalid.
  const atEof = sliceUtf8Range(content, content.length, 10);
  assert.deepEqual(atEof.summary, {
    offset: content.length,
    totalBytes: content.length,
    returnedBytes: 0,
    truncated: false,
    nextOffset: null,
  });
  expectRangeError(content, content.length + 1, 10);
  expectRangeError(content, 0, 0);
  expectRangeError(content, -1, 10);
  expectRangeError(content, 1.5, 10);
});

test("a one-byte range at a multibyte lead retreats to an empty slice", () => {
  const content = Buffer.from("é", "utf8"); // c3 a9
  const result = sliceUtf8Range(content, 0, 1);
  assert.equal(result.summary.returnedBytes, 0);
  assert.equal(result.summary.truncated, true);
  assert.equal(result.summary.nextOffset, 0);
});

test("default read limit is 64 KiB and the hard maximum clamps at 256 KiB", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  const fixture = await createFixture({ workspace });

  const big = "a".repeat(70_000);
  await writeProjectFile(workspace, "big.txt", big);
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "big.txt" },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  assert.ok(outcome.read !== null);
  assert.equal(outcome.read?.offset, 0);
  assert.equal(outcome.read?.totalBytes, 70_000);
  assert.equal(outcome.read?.returnedBytes, READ_DEFAULT_LIMIT_BYTES);
  assert.equal(outcome.read?.truncated, true);
  assert.equal(outcome.read?.nextOffset, READ_DEFAULT_LIMIT_BYTES);

  const finished = fixture.host.finished.at(-1);
  assert.ok(finished !== undefined && finished.result !== null);
  const stored = await readFile(blobPath(workspace, finished.result.ref));
  assert.equal(stored.length, READ_DEFAULT_LIMIT_BYTES);
  assert.equal(finished.result.hash, sha256Hex(stored));

  const huge = "b".repeat(300_000);
  await writeProjectFile(workspace, "huge.txt", huge);
  const clamped = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "huge.txt", limit: 300_000 },
  });
  const clampedOutcome = await executeProposal(fixture, clamped);
  assert.equal(clampedOutcome.read?.returnedBytes, READ_MAX_LIMIT_BYTES);
  assert.equal(clampedOutcome.read?.truncated, true);
  assert.equal(clampedOutcome.read?.nextOffset, READ_MAX_LIMIT_BYTES);
});

test("a read range through the gateway returns exact bytes and stores exactly that slice", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  const content = "Aé€\r\nZ";
  await writeProjectFile(workspace, "bytes.txt", content);

  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "bytes.txt", offset: 2, limit: 5 },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(outcome.read, {
    offset: 3,
    totalBytes: Buffer.byteLength(content, "utf8"),
    returnedBytes: 5,
    truncated: true,
    nextOffset: 8,
  });

  const finished = fixture.host.finished.at(-1);
  assert.ok(finished !== undefined && finished.result !== null);
  const stored = await readFile(blobPath(workspace, finished.result.ref));
  assert.deepEqual(stored, Buffer.from("€\r\n", "utf8"));
  assert.equal(finished.read?.returnedBytes, 5);
});

test("reading an empty file succeeds with a null nextOffset", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "empty.txt", "");
  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "empty.txt" },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(outcome.read, {
    offset: 0,
    totalBytes: 0,
    returnedBytes: 0,
    truncated: false,
    nextOffset: null,
  });
});

test("a missing target and an offset beyond EOF are typed failures", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "short.txt", "abc");
  const fixture = await createFixture({ workspace });

  const missing = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "nope.txt" },
  });
  const missingOutcome = await executeProposal(fixture, missing);
  assert.equal(missingOutcome.status, "failed");
  assert.equal(missingOutcome.error?.code, "TARGET_NOT_FILE");
  assert.equal(missingOutcome.stage, "pre_start", "tool.started is already durable");

  const beyond = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "short.txt", offset: 4 },
  });
  const beyondOutcome = await executeProposal(fixture, beyond);
  assert.equal(beyondOutcome.status, "failed");
  assert.equal(beyondOutcome.error?.code, "INVALID_PARAMS");
  assert.equal(beyondOutcome.stage, "pre_start");
  assert.equal(beyondOutcome.sideEffectPossible, false);
});
