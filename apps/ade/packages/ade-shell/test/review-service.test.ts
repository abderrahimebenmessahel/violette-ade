import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  FilesystemReviewSource,
  ReviewService,
  TestRuntimeReviewSource,
} from "../src/node/review-service";
import type { ToolView } from "../src/common/view-model";

function tempProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "novaade-review-"));
}

function tool(overrides: Partial<ToolView> = {}): ToolView {
  return {
    toolCallId: "tool-1",
    runId: "run-1",
    toolName: "write",
    targetPath: "src/greeter.ts",
    proposalHash: "b".repeat(64),
    baseContentHash: "a".repeat(64),
    phase: "succeeded",
    proposedSeq: 1,
    postContentHash: "c".repeat(64),
    ...overrides,
  };
}

test("test-runtime review artifacts provide exact before/after data", async () => {
  const root = tempProject();
  fs.mkdirSync(path.join(root, ".novaade-test-review"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".novaade-test-review", "tool-1.json"),
    JSON.stringify({
      before: { text: "before", hash: "a".repeat(64), bytes: 6 },
      after: { text: "after", hash: "c".repeat(64), bytes: 5 },
      note: "fixture",
    }),
    "utf8",
  );
  const service = new ReviewService({ sources: [new TestRuntimeReviewSource()] });
  const document = await service.getReview({ projectRoot: root, tool: tool() });
  assert.equal(document.source, "test-runtime");
  assert.equal(document.before.text, "before");
  assert.equal(document.after.text, "after");
  assert.equal(document.note, "fixture");
});

test("review data is bounded to 256 KiB without splitting a UTF-8 sequence", async () => {
  const root = tempProject();
  fs.mkdirSync(path.join(root, ".novaade-test-review"), { recursive: true });
  const large = "é".repeat(200_000);
  fs.writeFileSync(
    path.join(root, ".novaade-test-review", "tool-1.json"),
    JSON.stringify({ before: { text: large }, after: { text: large } }),
    "utf8",
  );
  const service = new ReviewService({ sources: [new TestRuntimeReviewSource()] });
  const document = await service.getReview({ projectRoot: root, tool: tool() });
  assert.ok(Buffer.byteLength(document.before.text ?? "", "utf8") <= 256 * 1024);
  assert.ok(Buffer.byteLength(document.after.text ?? "", "utf8") <= 256 * 1024);
  assert.equal(document.before.text?.endsWith("\uFFFD"), false);
});

test("the filesystem source exposes current bytes but never invents a pre-image", async () => {
  const root = tempProject();
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "greeter.ts"), "export const x = 1;\n", "utf8");
  const service = new ReviewService({ sources: [new FilesystemReviewSource()] });
  const document = await service.getReview({ projectRoot: root, tool: tool() });
  assert.equal(document.source, "filesystem");
  assert.equal(document.before.missing, true);
  assert.equal(document.after.text, "export const x = 1;\n");
  assert.match(document.note, /A4 review data/);
});

test("no source means an explicit unavailable document, not fabricated content", async () => {
  const service = new ReviewService({ sources: [] });
  const document = await service.getReview({ projectRoot: tempProject(), tool: tool() });
  assert.equal(document.source, "unavailable");
  assert.equal(document.before.text, null);
  assert.equal(document.after.text, null);
  assert.match(document.note, /A4 must provide/);
});
