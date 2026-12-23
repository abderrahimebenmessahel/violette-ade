import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { EMPTY_CONTENT_HASH, sha256Hex } from "@violette/contracts";
import { mutationRecordFrom, type MutationRecord } from "../src/index.ts";
import {
  createMutationFixture,
  executeProposal,
  makeProposal,
  writeProjectBytes,
  type MutationFixture,
} from "./helpers/fixture.ts";
import { ReviewService } from "../src/index.ts";

async function writeDocument(
  fixture: MutationFixture,
  path: string,
  content: string,
): Promise<{ baseHash: string; record: MutationRecord }> {
  const baseBytes = Buffer.from(content, "utf8");
  await writeProjectBytes(fixture.workspace, path, baseBytes);
  const baseHash = sha256Hex(baseBytes);
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path, content: `updated ${content}`, baseContentHash: baseHash },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  const started = fixture.host.started.at(-1);
  const finished = fixture.host.finished.at(-1);
  assert.ok(started !== undefined && finished !== undefined);
  return { baseHash, record: mutationRecordFrom(started, finished) };
}

test("review exposes exact pre-image, post state, recorded diff, and a normal-flow undo request", async (t) => {
  const fixture = await createMutationFixture();
  t.after(async () => fixture.cleanup());
  const { baseHash, record } = await writeDocument(fixture, "notes.txt", "old line\n");

  const review = new ReviewService({
    projectRoot: fixture.workspace.projectRoot,
    blobs: fixture.blobs,
  });
  const data = await review.getMutationReview(record);

  assert.equal(data.baseContentHash, baseHash);
  assert.equal(data.preImageRef, record.preImageRef);
  assert.equal(data.preImage.hash, baseHash);
  assert.equal(data.preImage.bytes, Buffer.byteLength("old line\n", "utf8"));
  assert.equal(data.preImage.text, "old line\n");
  assert.equal(data.preImage.binary, false);
  assert.equal(data.after?.hash, record.postContentHash);
  assert.equal(data.after?.matchesPostHash, true);
  assert.equal(data.after?.text, "updated old line\n");

  assert.ok(data.diff !== null);
  assert.equal(data.diff?.source, "recorded_patch");
  assert.equal(data.diff?.addedLines, 1);
  assert.equal(data.diff?.removedLines, 1);
  assert.match(data.diff?.text ?? "", /^-old line$/m);
  assert.match(data.diff?.text ?? "", /^\+updated old line$/m);
  assert.equal(data.diffUnavailableReason, null);

  assert.equal(data.undo.available, true);
  if (!data.undo.available) return;
  assert.equal(data.undo.request.toolName, "write");
  assert.equal(data.undo.request.arguments.path, "notes.txt");
  assert.equal(data.undo.request.arguments.content, "old line\n");
  assert.equal(data.undo.request.arguments.baseContentHash, record.postContentHash);
  assert.equal(data.undo.request.requiresUserApproval, true);

  // Undo is expressible through the existing frozen commands: propose a write
  // in the normal flow and execute it with ordinary user approval.
  const undoProposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: data.undo.request.arguments,
  });
  const undone = await executeProposal(fixture, undoProposal);
  assert.equal(undone.status, "succeeded");
  assert.equal(
    (await readFile(join(fixture.workspace.projectRoot, "notes.txt"), "utf8")),
    "old line\n",
  );
});

test("a drifted file is reported as drifted; the recorded mutation diff stays exact", async (t) => {
  const fixture = await createMutationFixture();
  t.after(async () => fixture.cleanup());
  const { record } = await writeDocument(fixture, "notes.txt", "before\n");
  const file = join(fixture.workspace.projectRoot, "notes.txt");
  await writeFile(file, "external change\n");

  const review = new ReviewService({
    projectRoot: fixture.workspace.projectRoot,
    blobs: fixture.blobs,
  });
  const data = await review.getMutationReview(record);

  assert.equal(data.after?.matchesPostHash, false);
  assert.equal(data.after?.hash, sha256Hex(Buffer.from("external change\n", "utf8")));
  assert.equal(data.diff?.source, "recorded_patch");
  assert.equal(data.undo.available, false);
  if (!data.undo.available) {
    assert.equal(data.undo.reason, "file_changed_since_mutation");
  }
});

test("a missing file after the mutation is reported and blocks undo", async (t) => {
  const fixture = await createMutationFixture();
  t.after(async () => fixture.cleanup());
  const { record } = await writeDocument(fixture, "gone.txt", "before\n");
  await rm(join(fixture.workspace.projectRoot, "gone.txt"), { force: true });

  const review = new ReviewService({
    projectRoot: fixture.workspace.projectRoot,
    blobs: fixture.blobs,
  });
  const data = await review.getMutationReview(record);
  assert.equal(data.after, null);
  assert.equal(data.undo.available, false);
  if (!data.undo.available) assert.equal(data.undo.reason, "file_missing");
});

test("a non-regular target is distinguished from a missing file", async (t) => {
  const fixture = await createMutationFixture();
  t.after(async () => fixture.cleanup());
  const { record } = await writeDocument(fixture, "shape.txt", "before\n");
  const file = join(fixture.workspace.projectRoot, "shape.txt");
  await rm(file, { force: true });
  await mkdir(file);

  const review = new ReviewService({
    projectRoot: fixture.workspace.projectRoot,
    blobs: fixture.blobs,
  });
  const data = await review.getMutationReview(record);
  assert.equal(data.after, null);
  // The recorded patch still describes the mutation; only the current state is
  // unavailable, so the diff reason stays null and the state is reported apart.
  assert.equal(data.diff?.source, "recorded_patch");
  assert.equal(data.diffUnavailableReason, null);
  assert.equal(data.undo.available, false);
  if (!data.undo.available) assert.equal(data.undo.reason, "file_not_regular");
});

test("a recomputed diff is used when no patch blob was recorded", async (t) => {
  const fixture = await createMutationFixture();
  t.after(async () => fixture.cleanup());
  const { record } = await writeDocument(fixture, "notes.txt", "before\n");
  const withoutPatch: MutationRecord = { ...record, patch: null };

  const review = new ReviewService({
    projectRoot: fixture.workspace.projectRoot,
    blobs: fixture.blobs,
  });
  const data = await review.getMutationReview(withoutPatch);
  assert.ok(data.diff !== null);
  assert.equal(data.diff?.source, "recomputed");
  assert.equal(data.diff?.addedLines, 1);
  assert.equal(data.diff?.removedLines, 1);
});

test("a binary pre-image is returned exactly and cannot be expressed as a write undo", async (t) => {
  const fixture = await createMutationFixture();
  t.after(async () => fixture.cleanup());
  const binary = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x41]);
  await writeProjectBytes(fixture.workspace, "asset.bin", binary);
  const baseHash = sha256Hex(binary);
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "asset.bin", content: "replaced as text\n", baseContentHash: baseHash },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  const started = fixture.host.started.at(-1);
  const finished = fixture.host.finished.at(-1);
  assert.ok(started !== undefined && finished !== undefined);
  const record = mutationRecordFrom(started, finished);

  const review = new ReviewService({
    projectRoot: fixture.workspace.projectRoot,
    blobs: fixture.blobs,
  });
  const data = await review.getMutationReview(record);
  assert.equal(data.preImage.binary, true);
  assert.equal(data.preImage.text, null);
  assert.equal(data.preImage.hash, baseHash);
  assert.equal(data.preImage.bytes, binary.length);
  assert.equal(data.undo.available, false);
  if (!data.undo.available) assert.equal(data.undo.reason, "pre_image_not_text");
});

test("a corrupted pre-image blob is refused, and undo reports an integrity failure", async (t) => {
  const fixture = await createMutationFixture();
  t.after(async () => fixture.cleanup());
  const { record } = await writeDocument(fixture, "notes.txt", "before\n");
  await writeFile(join(fixture.workspace.blobDir, record.preImageRef), "corrupt");

  const review = new ReviewService({
    projectRoot: fixture.workspace.projectRoot,
    blobs: fixture.blobs,
  });
  await assert.rejects(review.getPreImage(record), /integrity|content does not hash/i);
  const undo = await review.buildUndoRequest(record);
  assert.equal(undo.available, false);
  if (!undo.available) assert.equal(undo.reason, "pre_image_integrity");
});

test("mutationRecordFrom refuses incomplete or mismatched payload pairs", async (t) => {
  const fixture = await createMutationFixture();
  t.after(async () => fixture.cleanup());
  const { record } = await writeDocument(fixture, "notes.txt", "before\n");
  const started = fixture.host.started.at(-1);
  const finished = fixture.host.finished.at(-1);
  assert.ok(started !== undefined && finished !== undefined);
  assert.throws(() =>
    mutationRecordFrom({ ...started, toolCallId: "other" }, finished),
  );
  assert.throws(() =>
    mutationRecordFrom({ ...started, commandId: "other-command" }, finished),
  );
  assert.throws(() =>
    mutationRecordFrom({ ...started, proposalHash: "0".repeat(64) }, finished),
  );
  assert.throws(() =>
    mutationRecordFrom({ ...started, targetPath: "other.txt" }, finished),
  );
  assert.throws(() =>
    mutationRecordFrom(started, { ...finished, verification: "read_completed" }),
  );
  assert.throws(() =>
    mutationRecordFrom(started, { ...finished, postContentHash: null }),
  );
  assert.equal(record.toolName, "write");
});

test("empty-file mutations review correctly and undo restores an empty file", async (t) => {
  const fixture = await createMutationFixture();
  t.after(async () => fixture.cleanup());
  await writeProjectBytes(fixture.workspace, "empty.txt", Buffer.alloc(0));
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "empty.txt", content: "now has text\n", baseContentHash: EMPTY_CONTENT_HASH },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  const started = fixture.host.started.at(-1);
  const finished = fixture.host.finished.at(-1);
  assert.ok(started !== undefined && finished !== undefined);
  const record = mutationRecordFrom(started, finished);

  const review = new ReviewService({
    projectRoot: fixture.workspace.projectRoot,
    blobs: fixture.blobs,
  });
  const data = await review.getMutationReview(record);
  assert.equal(data.preImage.text, "");
  assert.equal(data.undo.available, true);
  if (data.undo.available) {
    assert.equal(data.undo.request.arguments.content, "");
    const undoProposal = makeProposal({
      scope: fixture.scope,
      toolName: "write",
      args: data.undo.request.arguments,
    });
    const undone = await executeProposal(fixture, undoProposal);
    assert.equal(undone.status, "succeeded");
    assert.equal(
      (await readFile(join(fixture.workspace.projectRoot, "empty.txt"), "utf8")),
      "",
    );
  }
});
