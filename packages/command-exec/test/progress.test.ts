import assert from "node:assert/strict";
import test from "node:test";
import {
  CommandProgressEmitter,
  CommandStreamCapture,
  persistStreamSummary,
  redactCommandText,
  splitUtf8Prefix,
} from "../src/index.ts";
import { FakeCommandBlobs } from "./helpers.ts";

test("redactCommandText redacts known secret shapes and records kinds", () => {
  const googleKey = `AIza${"A".repeat(35)}`;
  const cases: ReadonlyArray<{ input: string; kind: string; secret: string }> = [
    {
      input: `openai sk-abcdefghijklmnop1234567890 end`,
      kind: "openai",
      secret: "sk-abcdefghijklmnop1234567890",
    },
    {
      input: "aws AKIA1234567890ABCDEF end",
      kind: "aws",
      secret: "AKIA1234567890ABCDEF",
    },
    {
      input: `google ${googleKey} end`,
      kind: "google",
      secret: googleKey,
    },
    {
      input: `github ghp_${"A".repeat(30)} end`,
      kind: "github",
      secret: `ghp_${"A".repeat(30)}`,
    },
    {
      input: "slack xoxb-1234567890abc end",
      kind: "slack",
      secret: "xoxb-1234567890abc",
    },
    {
      input: `hf_${"B".repeat(25)}`,
      kind: "huggingface",
      secret: `hf_${"B".repeat(25)}`,
    },
    {
      input: "authorization: Bearer abcdefghijklmnopqrstuvwxyz012345",
      kind: "bearer",
      secret: "abcdefghijklmnopqrstuvwxyz012345",
    },
    {
      input: "authorization: Basic dXNlcjpwYXNzd29yZA==",
      kind: "basic",
      secret: "dXNlcjpwYXNzd29yZA==",
    },
    {
      input: "api_key=SUPERSECRETVALUE",
      kind: "assignment",
      secret: "SUPERSECRETVALUE",
    },
    {
      input: 'password: "hunter2"',
      kind: "assignment",
      secret: "hunter2",
    },
    {
      input: "client_secret: 'topsecret'",
      kind: "assignment",
      secret: "topsecret",
    },
  ];
  for (const entry of cases) {
    const result = redactCommandText(entry.input);
    assert.equal(result.text.includes(entry.secret), false, entry.kind);
    assert.equal(result.text.includes(`[REDACTED:${entry.kind}]`), true, entry.kind);
    assert.equal(result.redactions.includes(entry.kind), true, entry.kind);
  }
});

test("redactCommandText redacts URL credentials while preserving scheme and host", () => {
  const result = redactCommandText("https://alice:hunter2@example.com/path?x=1");
  assert.equal(result.text, "https://[REDACTED:url-credentials]@example.com/path?x=1");
  assert.deepEqual(result.redactions, ["url-credentials"]);
});

test("redactCommandText redacts complete and incomplete PEM private key blocks", () => {
  const pem = `before\n-----BEGIN PRIVATE KEY-----\nBODYLINE\n-----END PRIVATE KEY-----\nafter`;
  const complete = redactCommandText(pem);
  assert.equal(complete.text.includes("BODYLINE"), false);
  assert.equal(complete.text.includes("BEGIN PRIVATE KEY"), false);
  assert.equal(complete.text.includes("[REDACTED:private-key]"), true);
  assert.equal(complete.text.includes("after"), true);
  assert.equal(complete.redactions.includes("private-key"), true);

  const truncated = redactCommandText(
    "x -----BEGIN RSA PRIVATE KEY-----\nunclosedsecret",
  );
  assert.equal(truncated.text.includes("unclosedsecret"), false);
  assert.equal(truncated.text.includes("[REDACTED:private-key]"), true);
});

test("redactCommandText leaves benign text untouched", () => {
  const input = "echo hello world\r\n";
  const result = redactCommandText(input);
  assert.equal(result.text, input);
  assert.deepEqual(result.redactions, []);
});

test("progress emitter line-buffers, preserves CRLF, and numbers chunks per channel", () => {
  const chunks: Array<{ channel: string; chunkSeq: number; message: string }> = [];
  const emitter = new CommandProgressEmitter({
    onProgress: (chunk) => chunks.push(chunk),
  });
  emitter.push("stdout", Buffer.from("hello\r\nworld\r\n"));
  emitter.push("stderr", Buffer.from("warn\r\n"));
  emitter.push("stdout", Buffer.from("tail"));
  emitter.end("stdout");
  emitter.end("stderr");

  assert.deepEqual(
    chunks.map((chunk) => [chunk.channel, chunk.chunkSeq, chunk.message]),
    [
      ["stdout", 0, "hello\r\n"],
      ["stdout", 1, "world\r\n"],
      ["stderr", 0, "warn\r\n"],
      ["stdout", 2, "tail"],
    ],
  );
});

test("progress emitter splits long lines into <=2 KiB UTF-8 frames without losing bytes", () => {
  const chunks: Array<{ channel: string; chunkSeq: number; message: string }> = [];
  const emitter = new CommandProgressEmitter({
    onProgress: (chunk) => chunks.push(chunk),
  });
  const text = `${"é".repeat(1500)}${"😀".repeat(400)}`; // 3000 + 1600 UTF-8 bytes
  emitter.push("stdout", Buffer.from(text, "utf8"));
  emitter.end("stdout");

  assert.ok(chunks.length > 1);
  let rebuilt = "";
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]!;
    assert.equal(chunk.chunkSeq, index);
    assert.equal(chunk.channel, "stdout");
    assert.ok(Buffer.byteLength(chunk.message, "utf8") <= 2048);
    assert.ok(chunk.message.length > 0);
    assert.equal(chunk.message.includes("\uFFFD"), false, "no broken code points");
    rebuilt += chunk.message;
  }
  assert.equal(rebuilt, text);
});

test("progress emitter decodes UTF-8 split across input chunks", () => {
  const chunks: string[] = [];
  const emitter = new CommandProgressEmitter({
    onProgress: (chunk) => chunks.push(chunk.message),
  });
  const bytes = Buffer.from("a😀b", "utf8");
  emitter.push("stdout", bytes.subarray(0, 2));
  emitter.push("stdout", bytes.subarray(2, 4));
  emitter.push("stdout", bytes.subarray(4));
  emitter.end("stdout");
  assert.equal(chunks.join(""), "a😀b");
  assert.equal(chunks.join("").includes("\uFFFD"), false);
});

test("progress emitter replaces invalid UTF-8 bytes with U+FFFD", () => {
  const chunks: string[] = [];
  const emitter = new CommandProgressEmitter({
    onProgress: (chunk) => chunks.push(chunk.message),
  });
  emitter.push("stderr", Buffer.from([0xff, 0xfe, 0x41, 0x0a]));
  emitter.end("stderr");
  const text = chunks.join("");
  assert.equal(text.includes("A\n"), true);
  assert.equal(text.includes("\uFFFD"), true);
});

test("progress emitter caps aggregate output at 64 KiB across channels and respects 2 KiB frames", () => {
  const chunks: Array<{ channel: string; chunkSeq: number; message: string }> = [];
  const emitter = new CommandProgressEmitter({
    onProgress: (chunk) => chunks.push(chunk),
  });
  emitter.push("stdout", Buffer.from("A".repeat(70_000), "ascii"));
  emitter.push("stderr", Buffer.from("B".repeat(1_000), "ascii"));
  emitter.end("stdout");
  emitter.end("stderr");

  let total = 0;
  let stdoutSeq = 0;
  let stderrSeq = 0;
  for (const chunk of chunks) {
    const bytes = Buffer.byteLength(chunk.message, "utf8");
    assert.ok(bytes <= 2048, "frame <= 2 KiB");
    assert.ok(bytes > 0);
    total += bytes;
    if (chunk.channel === "stdout") {
      assert.equal(chunk.chunkSeq, stdoutSeq);
      stdoutSeq += 1;
    } else {
      assert.equal(chunk.chunkSeq, stderrSeq);
      stderrSeq += 1;
    }
  }
  assert.equal(total, 65_536);
  assert.equal(total, emitter.totalEmittedBytes);
  assert.equal(stderrSeq, 0);
  assert.equal(chunks.length, 32);
});

test("progress emitter applies redaction before emitting chunks", () => {
  const chunks: string[] = [];
  const emitter = new CommandProgressEmitter({
    onProgress: (chunk) => chunks.push(chunk.message),
  });
  emitter.push(
    "stdout",
    Buffer.from("token=SUPERSECRETVALUE\nsk-abcdefghijklmnop1234567890\n"),
  );
  emitter.end("stdout");
  const emitted = chunks.join("");
  assert.equal(emitted.includes("SUPERSECRETVALUE"), false);
  assert.equal(emitted.includes("sk-abcdefghijklmnop1234567890"), false);
  assert.equal(emitted.includes("[REDACTED:assignment]"), true);
  assert.equal(emitted.includes("[REDACTED:openai]"), true);
});

test("progress emitter suppresses PEM private-key body lines across chunks", () => {
  const chunks: string[] = [];
  const emitter = new CommandProgressEmitter({
    onProgress: (chunk) => chunks.push(chunk.message),
  });
  emitter.push(
    "stdout",
    Buffer.from(
      "prefix\n-----BEGIN PRIVATE KEY-----\nMIIEsecretbodyline1\nMIIEsecretbodyline2\n-----END PRIVATE KEY-----\nafter\n",
    ),
  );
  emitter.end("stdout");
  const emitted = chunks.join("");
  assert.equal(emitted.includes("MIIEsecretbodyline"), false);
  assert.equal(emitted.includes("[REDACTED:private-key]"), true);
  assert.equal(emitted.includes("after"), true);
});

test("progress emitter swallows onProgress callback failures (best effort)", () => {
  const emitter = new CommandProgressEmitter({
    onProgress: () => {
      throw new Error("consumer exploded");
    },
  });
  assert.doesNotThrow(() => {
    emitter.push("stdout", Buffer.from("line\n"));
    emitter.end("stdout");
  });
  assert.equal(emitter.totalEmittedBytes, 5);
});

test("splitUtf8Prefix refuses to split a code point", () => {
  assert.deepEqual(splitUtf8Prefix("abc", 2), ["ab", "c"]);
  assert.deepEqual(splitUtf8Prefix("😀", 2), ["", "😀"]);
  assert.deepEqual(splitUtf8Prefix("😀", 4), ["😀", ""]);
  assert.deepEqual(splitUtf8Prefix("a😀b", 3), ["a", "😀b"]);
});

test("CommandStreamCapture stores exact prefixes and counts bytes beyond the cap", async () => {
  const capture = new CommandStreamCapture(10);
  capture.append(Buffer.from("abcd"));
  capture.append(Buffer.from("efghijkl"));
  assert.equal(capture.totalBytes, 12);
  assert.equal(capture.outputTruncated, true);
  assert.deepEqual(Buffer.from(capture.prefixBytes()), Buffer.from("abcdefghij"));

  const exact = new CommandStreamCapture(4);
  exact.append(Buffer.from("abcd"));
  assert.equal(exact.outputTruncated, false);
  const exactPlusOne = new CommandStreamCapture(4);
  exactPlusOne.append(Buffer.from("abcde"));
  assert.equal(exactPlusOne.outputTruncated, true);
  assert.deepEqual(Buffer.from(exactPlusOne.prefixBytes()), Buffer.from("abcd"));

  const blobs = new FakeCommandBlobs();
  const ok = await persistStreamSummary(capture, blobs);
  assert.equal(ok.persistenceFailed, false);
  assert.equal(ok.summary.blob?.bytes, 10);
  assert.equal(ok.summary.totalBytes, 12);
  assert.equal(ok.summary.truncated, true);
  assert.equal(ok.summary.blob?.hash, ok.summary.blob?.ref);

  const failing = new FakeCommandBlobs();
  failing.failAlways = true;
  const failed = await persistStreamSummary(capture, failing);
  assert.equal(failed.persistenceFailed, true);
  assert.equal(failed.summary.blob, null);
  assert.equal(failed.summary.totalBytes, 12);
  assert.equal(failed.summary.truncated, true);
});
