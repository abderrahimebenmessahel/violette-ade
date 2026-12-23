/**
 * Review source tests.
 *
 * The real source is A4's `ReviewService` over the runtime's external blob
 * store; these tests build the exact durable payload pair, persist a real
 * pre-image blob, and assert the document the renderer receives.
 */
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { FileBlobStore } from "@violette/execution";
import {
  MAX_REVIEW_BYTES,
  FilesystemReviewSource,
  ReviewService,
  RuntimeHostReviewSource,
} from "../src/node/review-service";
import type { ToolView } from "../src/common/view-model";

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function toolView(overrides: Partial<ToolView>): ToolView {
  return {
    toolCallId: "tool-1",
    runId: "run-1",
    toolName: "write",
    phase: "succeeded",
    targetPath: "target.txt",
    baseContentHash: null,
    postContentHash: null,
    ...overrides,
  } as ToolView;
}

function durablePair(input: {
  toolCallId: string;
  targetPath: string;
  base: Buffer;
  after: Buffer;
  preImageRef: string;
}): { started: unknown; finished: unknown } {
  const baseHash = sha256Hex(input.base);
  const postHash = sha256Hex(input.after);
  return {
    started: {
      toolCallId: input.toolCallId,
      commandId: "command-1",
      toolName: "write",
      proposalHash: "a".repeat(64),
      targetPath: input.targetPath,
      baseContentHash: baseHash,
      plannedPostContentHash: postHash,
      preImageRef: input.preImageRef,
      tempFileName: ".violette-tmp-tool-1",
      raceDoctrine:
        "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas",
    },
    finished: {
      toolCallId: input.toolCallId,
      commandId: "command-1",
      toolName: "write",
      proposalHash: "a".repeat(64),
      targetPath: input.targetPath,
      postContentHash: postHash,
      result: { ref: postHash, bytes: input.after.length, hash: postHash },
      read: null,
      patch: null,
      directorySync: "unsupported_platform",
      verification: "content_hash",
    },
  };
}

test("A4-backed review returns exact before/after text, hashes and metadata", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-review-"));
  try {
    const projectRoot = path.join(dir, "project");
    const blobDir = path.join(dir, "blobs");
    fs.mkdirSync(projectRoot, { recursive: true });
    const blobs = new FileBlobStore({ directory: blobDir });
    const before = Buffer.from("before line\n", "utf8");
    const after = Buffer.from("after line\n", "utf8");
    const stored = await blobs.put(before);
    fs.writeFileSync(path.join(projectRoot, "target.txt"), after);
    const pair = durablePair({
      toolCallId: "tool-1",
      targetPath: "target.txt",
      base: before,
      after,
      preImageRef: stored.ref,
    });

    const service = new ReviewService({
      sources: [
        new RuntimeHostReviewSource(() => ({
          projectRoot,
          blobDir,
          started: pair.started,
          finished: pair.finished,
        })),
      ],
    });
    const document = await service.getReview({
      projectRoot,
      tool: toolView({ baseContentHash: sha256Hex(before), postContentHash: sha256Hex(after) }),
    });

    assert.equal(document.source, "runtime-host");
    assert.equal(document.before.text, "before line\n");
    assert.equal(document.before.hash, sha256Hex(before));
    assert.equal(document.before.missing, false);
    assert.equal(document.after.text, "after line\n");
    assert.equal(document.after.hash, sha256Hex(after));
    assert.equal(document.preImageRef, stored.ref);
    assert.equal(document.verification, "content_hash");
    assert.equal(document.directorySync, "unsupported_platform");
    assert.equal(document.drift, false);
    assert.ok(document.note.includes("unsupported on this platform"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A4-backed review reports drift when the file no longer matches the post image", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-review-"));
  try {
    const projectRoot = path.join(dir, "project");
    const blobDir = path.join(dir, "blobs");
    fs.mkdirSync(projectRoot, { recursive: true });
    const blobs = new FileBlobStore({ directory: blobDir });
    const before = Buffer.from("base\n", "utf8");
    const after = Buffer.from("planned\n", "utf8");
    const stored = await blobs.put(before);
    fs.writeFileSync(path.join(projectRoot, "target.txt"), "third party\n");
    const pair = durablePair({
      toolCallId: "tool-1",
      targetPath: "target.txt",
      base: before,
      after,
      preImageRef: stored.ref,
    });
    const service = new ReviewService({
      sources: [new RuntimeHostReviewSource(() => ({ projectRoot, blobDir, ...pair }))],
    });
    const document = await service.getReview({
      projectRoot,
      tool: toolView({ baseContentHash: sha256Hex(before), postContentHash: sha256Hex(after) }),
    });
    assert.equal(document.drift, true);
    assert.equal(document.after.text, "third party\n");
    assert.ok(document.note.includes("no longer matches"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no durable pair yields the unavailable document, never invented content", async () => {
  const service = new ReviewService({ sources: [new RuntimeHostReviewSource(() => null)] });
  const document = await service.getReview({
    projectRoot: os.tmpdir(),
    tool: toolView({}),
  });
  assert.equal(document.source, "unavailable");
  assert.equal(document.before.text, null);
  assert.equal(document.after.text, null);
  assert.equal(document.before.missing, true);
});

test("filesystem fallback cannot reconstruct the pre-image and bounds the post image", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-review-"));
  try {
    const big = Buffer.alloc(MAX_REVIEW_BYTES + 64, 0x61);
    fs.writeFileSync(path.join(dir, "big.txt"), big);
    const service = new ReviewService({ sources: [new FilesystemReviewSource()] });
    const document = await service.getReview({
      projectRoot: dir,
      tool: toolView({ targetPath: "big.txt" }),
    });
    assert.equal(document.source, "filesystem");
    assert.equal(document.before.missing, true);
    assert.equal(document.after.truncated, true);
    assert.equal(Buffer.byteLength(document.after.text ?? "", "utf8"), MAX_REVIEW_BYTES);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("binary content is reported as binary, not as text", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-review-"));
  try {
    const projectRoot = path.join(dir, "project");
    const blobDir = path.join(dir, "blobs");
    fs.mkdirSync(projectRoot, { recursive: true });
    const blobs = new FileBlobStore({ directory: blobDir });
    const before = Buffer.from([0x00, 0x01, 0x02, 0x00]);
    const after = Buffer.from([0x00, 0x03, 0x04]);
    const stored = await blobs.put(before);
    fs.writeFileSync(path.join(projectRoot, "target.bin"), after);
    const pair = durablePair({
      toolCallId: "tool-1",
      targetPath: "target.bin",
      base: before,
      after,
      preImageRef: stored.ref,
    });
    const service = new ReviewService({
      sources: [new RuntimeHostReviewSource(() => ({ projectRoot, blobDir, ...pair }))],
    });
    const document = await service.getReview({
      projectRoot,
      tool: toolView({
        targetPath: "target.bin",
        baseContentHash: sha256Hex(before),
        postContentHash: sha256Hex(after),
      }),
    });
    assert.equal(document.before.binary, true);
    assert.equal(document.after.binary, true);
    assert.equal(document.before.text, null);
    assert.equal(document.after.text, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
