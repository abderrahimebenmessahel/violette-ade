import assert from "node:assert/strict";
import test from "node:test";
import { PROVIDER_TOOL_RESULT_MAX_BYTES, sha256Hex } from "@violette/contracts";
import {
  buildToolResultProjection,
  describeExecutionOutcome,
  redactProjectionText,
} from "../src/index.ts";
import type { ToolExecutionOutcome } from "../src/index.ts";

test("projections are capped at the frozen byte limit without splitting a code point", () => {
  const original = "a".repeat(5000);
  const projection = buildToolResultProjection({
    toolCallId: "t1",
    providerToolCallId: "p1",
    toolName: "read",
    status: "succeeded",
    original,
  });
  assert.equal(Buffer.byteLength(projection.content, "utf8"), PROVIDER_TOOL_RESULT_MAX_BYTES);
  assert.equal(projection.content.length, 4096);
  assert.equal(projection.payload.truncated, true);
  assert.equal(projection.payload.originalBytes, 5000);
  assert.equal(projection.payload.projectionBytes, 4096);
  assert.equal(projection.payload.originalHash, sha256Hex(Buffer.from(original, "utf8")));
  assert.equal(
    projection.payload.projectionHash,
    sha256Hex(Buffer.from(projection.content, "utf8")),
  );

  // 4095 ASCII bytes followed by a two-byte character: the boundary retreats.
  const atBoundary = `${"a".repeat(4095)}é`;
  const boundaryProjection = buildToolResultProjection({
    toolCallId: "t2",
    providerToolCallId: null,
    toolName: "read",
    status: "succeeded",
    original: atBoundary,
  });
  assert.equal(Buffer.byteLength(boundaryProjection.content, "utf8"), 4095);
  assert.equal(boundaryProjection.content.includes("\uFFFD"), false);
  assert.equal(boundaryProjection.payload.truncated, true);
});

test("redaction replaces credential shapes and records only their kinds", () => {
  const original = [
    "token=sk-abcdefghijklmnopqrstu",
    "aws=AKIAABCDEFGHIJKLMNOP",
    "github=ghp_abcdefghijklmnopqrstuvwxyz",
    "auth=Bearer abcdefghijklmnopqrstuvwxyz",
    "-----BEGIN RSA PRIVATE KEY-----",
  ].join("\n");
  const redacted = redactProjectionText(original);
  assert.deepEqual(redacted.redactions, ["openai", "aws", "github", "private-key", "bearer"]);
  assert.equal(redacted.text.includes("sk-abcdefghijklmnopqrstu"), false);
  assert.equal(redacted.text.includes("[REDACTED:openai]"), true);
  assert.equal(redacted.text.includes("[REDACTED:aws]"), true);
  assert.equal(redacted.text.includes("[REDACTED:private-key]"), true);
});

test("private-key bodies are redacted, not only their headers", () => {
  const pem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "SECRET_BODY_MUST_NOT_ESCAPE",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const redacted = redactProjectionText(pem);
  assert.deepEqual(redacted.redactions, ["private-key"]);
  assert.equal(redacted.text.includes("SECRET_BODY_MUST_NOT_ESCAPE"), false);
  assert.equal(redacted.text.includes("[REDACTED:private-key]"), true);
});

test("projection metadata carries no file content", () => {
  const secretText = "SECRET_CONTENT_SHOULD_NOT_APPEAR";
  const projection = buildToolResultProjection({
    toolCallId: "t3",
    providerToolCallId: "p3",
    toolName: "read",
    status: "succeeded",
    original: secretText,
  });
  assert.equal(projection.content, secretText);
  assert.equal(JSON.stringify(projection.payload).includes(secretText), false);
  assert.match(projection.payload.summary, /read succeeded: \d+ -> \d+ bytes/);
});

test("outcome descriptions are bounded structured summaries", () => {
  const outcome: ToolExecutionOutcome = {
    toolCallId: "t4",
    commandId: "c4",
    toolName: "write",
    targetPath: "doc.txt",
    status: "failed",
    postContentHash: null,
    error: { code: "STALE_BASE", message: "file changed since the proposal was created", retryable: false },
    sideEffectPossible: false,
    stage: "preflight",
    read: null,
    patch: null,
    directorySync: null,
    outcomeUnknown: null,
  };
  const text = describeExecutionOutcome(outcome);
  const parsed = JSON.parse(text) as Record<string, unknown>;
  assert.equal(parsed["toolName"], "write");
  assert.equal(parsed["status"], "failed");
  assert.equal(text.includes("content"), false);
});
