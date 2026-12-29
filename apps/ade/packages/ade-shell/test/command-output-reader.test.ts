import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { CommandStreamSummary } from "../src/common/contracts";
import { COMMAND_UI_EXCERPT_MAX_BYTES } from "../src/common/contracts";
import { redactCommandText, sliceUtf8Text } from "../src/common/command-redaction";
import { sha256Hex } from "../src/node/command-blob";
import { CommandOutputReaderImpl } from "../src/node/command-output-reader";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "violette-cmd-output-"));
  const blobDir = path.join(root, "blobs");
  fs.mkdirSync(blobDir, { recursive: true });
  const reader = new CommandOutputReaderImpl(id =>
    id === "task-a" ? { blobDir } : null,
  );
  return { root, blobDir, reader, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function putBlob(blobDir: string, content: Buffer | string): {
  summary: CommandStreamSummary;
  ref: string;
} {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const ref = sha256Hex(bytes);
  fs.writeFileSync(path.join(blobDir, ref), bytes);
  return {
    ref,
    summary: {
      blob: { ref, hash: ref, bytes: bytes.length },
      totalBytes: bytes.length,
      truncated: false,
    },
  };
}

const empty: CommandStreamSummary = { blob: null, totalBytes: 0, truncated: false };

test("output reader returns bounded redacted excerpts from the selected task's blob store", async () => {
  const { blobDir, reader, cleanup } = setup();
  try {
    const stdout = putBlob(blobDir, "token: sk-1234567890abcdefghij\ndone\n");
    const stderr = putBlob(blobDir, "warning: password=hunter2\n");
    const result = await reader.readCommandOutput({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      stdout: stdout.summary,
      stderr: stderr.summary,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.ok(result.stdout !== null);
    assert.ok(result.stderr !== null);
    assert.match(result.stdout!.text, /\[REDACTED:openai\]/);
    assert.equal(result.stdout!.text.includes("sk-1234567890abcdefghij"), false);
    assert.equal(result.stdout!.redacted, true);
    assert.match(result.stderr!.text, /\[REDACTED:password\]/);
    assert.equal(result.stderr!.text.includes("hunter2"), false);
    assert.equal(result.stderr!.redacted, true);
    assert.equal(result.stdout!.truncated, false);
  } finally {
    cleanup();
  }
});

test("output excerpts are UTF-8 bounded to 8 KiB and carry truncation flags", async () => {
  const { blobDir, reader, cleanup } = setup();
  try {
    const big = putBlob(blobDir, "a".repeat(COMMAND_UI_EXCERPT_MAX_BYTES + 500));
    const result = await reader.readCommandOutput({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      stdout: { ...big.summary, truncated: true },
      stderr: empty,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.ok(result.stdout !== null);
    assert.equal(result.stderr, null);
    assert.equal(Buffer.byteLength(result.stdout!.text, "utf8") <= COMMAND_UI_EXCERPT_MAX_BYTES, true);
    assert.equal(result.stdout!.truncated, true);

    // UTF-8 boundary safety with multi-byte code points.
    const multibyte = "é".repeat(5000); // 10,000 bytes
    const bounded = sliceUtf8Text(multibyte, COMMAND_UI_EXCERPT_MAX_BYTES);
    assert.equal(bounded.truncated, true);
    assert.ok(Buffer.byteLength(bounded.text, "utf8") <= COMMAND_UI_EXCERPT_MAX_BYTES);
    assert.equal(bounded.text.includes("\uFFFD"), false);
  } finally {
    cleanup();
  }
});

test("missing, corrupt and path-escaping blobs fail closed; null blob has no excerpt", async () => {
  const { blobDir, reader, cleanup } = setup();
  try {
    const noBlob = await reader.readCommandOutput({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      stdout: empty,
      stderr: empty,
    });
    assert.equal(noBlob.ok, true);
    if (noBlob.ok) {
      assert.equal(noBlob.stdout, null);
      assert.equal(noBlob.stderr, null);
    }

    const missing = await reader.readCommandOutput({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      stdout: {
        blob: { ref: "a".repeat(64), hash: "a".repeat(64), bytes: 3 },
        totalBytes: 3,
        truncated: false,
      },
      stderr: empty,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error.code, "OUTPUT_NOT_FOUND");

    const good = putBlob(blobDir, "original");
    fs.writeFileSync(path.join(blobDir, good.ref), "corrupted");
    const corrupt = await reader.readCommandOutput({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      stdout: good.summary,
      stderr: empty,
    });
    assert.equal(corrupt.ok, false);
    if (!corrupt.ok) assert.equal(corrupt.error.code, "OUTPUT_HASH_MISMATCH");

    const escape = await reader.readCommandOutput({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      stdout: {
        blob: { ref: "../escape", hash: "../escape", bytes: 1 },
        totalBytes: 1,
        truncated: false,
      },
      stderr: empty,
    });
    assert.equal(escape.ok, false);
    if (!escape.ok) assert.equal(escape.error.code, "PATH_ESCAPE");

    const crossTask = await reader.readCommandOutput({
      sessionTaskId: "task-b",
      toolCallId: "tool-1",
      stdout: empty,
      stderr: empty,
    });
    assert.equal(crossTask.ok, false);
    if (!crossTask.ok) assert.equal(crossTask.error.code, "TASK_NOT_FOUND");
  } finally {
    cleanup();
  }
});

test("redaction covers the shared heuristic shapes and stays local", () => {
  const result = redactCommandText(
    [
      "OPENAI=sk-abcdefghijklmnopqrstuv",
      "AWS=AKIAABCDEFGHIJKLMNOP",
      "GITHUB=ghp_abcdefghijklmnopqrstuvwxyz",
      "SLACK=xoxb-1234567890-abcdef",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
      "https://user:secret@example.test/path?token=abc",
      "-----BEGIN RSA PRIVATE KEY-----",
      "BodyContent",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n"),
  );
  assert.equal(result.text.includes("sk-abcdefghijklmnopqrstuv"), false);
  assert.equal(result.text.includes("AKIAABCDEFGHIJKLMNOP"), false);
  assert.equal(result.text.includes("ghp_abcdefghijklmnopqrstuvwxyz"), false);
  assert.equal(result.text.includes("xoxb-1234567890-abcdef"), false);
  assert.equal(result.text.includes("user:secret"), false);
  assert.equal(result.text.includes("BodyContent"), false);
  assert.ok(result.redactions.length >= 6);
});
