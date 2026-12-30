import assert from "node:assert/strict";
import test from "node:test";
import {
  sha256Hex,
  violetteError,
  type CommandResultSummary,
  type EventEnvelope,
  type ToolExecuteResult,
} from "@violette/contracts";
import {
  buildToolResultProjection,
  redactProjection,
} from "../src/index.ts";
import type { BlobStorePort } from "../src/types.ts";
import { commandSummary, emptyStream } from "./support/command-gateway.ts";

class MemoryBlobs implements BlobStorePort {
  private readonly values = new Map<string, Uint8Array>();

  add(bytes: Uint8Array): { ref: string; bytes: number; hash: string } {
    const buffer = Buffer.from(bytes);
    const hash = sha256Hex(buffer);
    this.values.set(hash, buffer);
    return { ref: hash, bytes: buffer.length, hash };
  }

  async read(ref: string): Promise<Uint8Array | null> {
    return this.values.get(ref) ?? null;
  }
}

function commandResult(
  overrides: Partial<ToolExecuteResult> = {},
): ToolExecuteResult {
  return {
    toolCallId: "tc-1",
    commandId: "cmd-1",
    toolName: "command",
    targetPath: "src",
    status: "succeeded",
    postContentHash: null,
    error: null,
    seq: 5,
    replayed: false,
    ...overrides,
  };
}

test("command projection includes required metadata, redacted excerpts, and blob indicators", async () => {
  const syntheticKey = ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("-");
  const blobs = new MemoryBlobs();
  const stdoutBytes = Buffer.from(`stdout-line\n${syntheticKey}\n`, "utf8");
  const stderrBytes = Buffer.from("stderr-line\ntoken=SUPERSECRET123\n", "utf8");
  const stdoutRef = blobs.add(stdoutBytes);
  const stderrRef = blobs.add(stderrBytes);
  const summary = commandSummary({
    cwd: "src",
    timeoutMs: 5_000,
    shell: "cmd.exe",
    exitCode: 7,
    signal: "SIGTERM",
    durationMs: 1_234,
    timeout: false,
    termination: "exited",
    stdout: {
      blob: stdoutRef,
      totalBytes: stdoutBytes.length,
      truncated: false,
    },
    stderr: {
      blob: stderrRef,
      totalBytes: stderrBytes.length + 50,
      truncated: true,
    },
  });

  const built = await buildToolResultProjection({
    executed: commandResult({ command: summary }),
    providerToolCallId: "p-1",
    events: [],
    blobs,
  });
  assert.equal(built.toolName, "command");
  assert.equal(built.status, "succeeded");
  assert.ok(built.projectionBytes <= 4096);
  assert.equal(built.projectionBytes, Buffer.byteLength(built.content, "utf8"));
  assert.match(built.originalHash, /^[0-9a-f]{64}$/);
  assert.match(built.projectionHash, /^[0-9a-f]{64}$/);
  assert.ok(built.originalBytes >= built.projectionBytes);
  assert.ok(built.content.includes('"exitCode":7'));
  assert.ok(built.content.includes('"termination":"exited"'));
  assert.ok(built.content.includes('"timeout":false'));
  assert.ok(built.content.includes('"durationMs":1234'));
  assert.ok(built.content.includes('"signal":"SIGTERM"'));
  assert.ok(built.content.includes('"shell":"cmd.exe"'));
  assert.ok(built.content.includes('"timeoutMs":5000'));
  assert.ok(built.content.includes('"cwd":"src"'));
  assert.ok(built.content.includes('"totalBytes":'));
  assert.ok(built.content.includes('"truncated":true'));
  assert.ok(built.content.includes("stdout-line"));
  assert.ok(built.content.includes("stderr-line"));
  assert.equal(built.content.includes(syntheticKey), false);
  assert.equal(built.content.includes("SUPERSECRET123"), false);
  assert.ok(built.content.includes("[REDACTED:openai]"));
  assert.ok(built.content.includes("[REDACTED:assignment]"));
  assert.ok(built.redactions.includes("openai"));
  assert.ok(built.redactions.includes("assignment"));
  assert.equal(built.summary.includes(syntheticKey), false);
  assert.equal(built.summary.includes("SUPERSECRET123"), false);
  assert.ok(built.summary.startsWith("command succeeded: "));
  assert.equal("stdoutText" in summary, false);
});

test("command projection falls back to the durable terminal event summary", async () => {
  const blobs = new MemoryBlobs();
  const stdoutRef = blobs.add(Buffer.from("out\n", "utf8"));
  const summary = commandSummary({
    stdout: {
      blob: stdoutRef,
      totalBytes: 4,
      truncated: false,
    },
  });
  const events = [
    {
      type: "tool.finished",
      payload: { toolCallId: "tc-2", command: summary },
    },
  ] as unknown as EventEnvelope[];
  const built = await buildToolResultProjection({
    executed: commandResult({ toolCallId: "tc-2", command: undefined }),
    providerToolCallId: "p-2",
    events,
    blobs,
  });
  assert.ok(built.content.includes('"exitCode":0'));
  assert.ok(built.content.includes("out\n"));
});

test("timeout command projection records termination/timeout/error metadata", async () => {
  const summary = commandSummary({
    exitCode: null,
    signal: null,
    termination: "timed_out",
    timeout: true,
    durationMs: 1_000,
    stdout: emptyStream(0),
    stderr: emptyStream(0),
  });
  const error = violetteError("COMMAND_TIMEOUT", "command timed out");
  const events = [
    {
      type: "tool.failed",
      payload: { toolCallId: "tc-3", command: summary, error },
    },
  ] as unknown as EventEnvelope[];
  const built = await buildToolResultProjection({
    executed: commandResult({
      toolCallId: "tc-3",
      targetPath: ".",
      status: "failed",
      error,
      command: undefined,
    }),
    providerToolCallId: "p-3",
    events,
    blobs: new MemoryBlobs(),
  });
  assert.equal(built.status, "failed");
  assert.ok(built.content.includes('"exitCode":null'));
  assert.ok(built.content.includes('"termination":"timed_out"'));
  assert.ok(built.content.includes('"timeout":true'));
  assert.ok(built.content.includes('"durationMs":1000'));
  assert.ok(built.content.includes('"signal":null'));
  assert.ok(built.content.includes('"code":"COMMAND_TIMEOUT"'));
  assert.ok(built.summary.startsWith("command failed: "));
});

test("command projection bounds both stream excerpts within 4 KiB", async () => {
  const blobs = new MemoryBlobs();
  const stdoutBytes = Buffer.from(`OUTSTART${"A".repeat(20_000)}`, "utf8");
  const stderrBytes = Buffer.from(`ERRSTART${"B".repeat(20_000)}`, "utf8");
  const summary = commandSummary({
    stdout: {
      blob: blobs.add(stdoutBytes),
      totalBytes: stdoutBytes.length,
      truncated: true,
    },
    stderr: {
      blob: blobs.add(stderrBytes),
      totalBytes: stderrBytes.length,
      truncated: true,
    },
  });
  const built = await buildToolResultProjection({
    executed: commandResult({ command: summary }),
    providerToolCallId: "p-4",
    events: [],
    blobs,
  });
  assert.ok(built.projectionBytes <= 4096);
  assert.ok(built.content.includes("OUTSTART"));
  assert.ok(built.content.includes("ERRSTART"));
  assert.ok(built.content.includes("--- stdout ---"));
  assert.ok(built.content.includes("--- stderr ---"));
  assert.equal(built.content.includes("A".repeat(2_000)), false);
  assert.equal(built.content.includes("B".repeat(2_000)), false);
});

test("command projection tolerates missing blobs and decodes invalid UTF-8 with replacement", async () => {
  const summary = commandSummary();
  const missing = await buildToolResultProjection({
    executed: commandResult({ command: summary }),
    providerToolCallId: "p-5",
    events: [],
    blobs: undefined,
  });
  assert.ok(missing.content.includes('"exitCode":0'));
  assert.ok(missing.content.includes("--- stdout ---"));

  const blobs = new MemoryBlobs();
  const invalid = blobs.add(Buffer.from([0xff, 0xfe, 0x41, 0x0a]));
  const binarySummary = commandSummary({
    stdout: { blob: invalid, totalBytes: 4, truncated: false },
  });
  const built = await buildToolResultProjection({
    executed: commandResult({ command: binarySummary }),
    providerToolCallId: "p-6",
    events: [],
    blobs,
  });
  assert.ok(built.content.includes("\uFFFD"));
  assert.ok(built.content.includes("A"));
});

test("redactProjection covers the shared command/output secret shapes", () => {
  const googleKey = `AIza${"A".repeat(35)}`;
  const input = [
    `openai sk-${"a".repeat(24)}`,
    `aws AKIA1234567890ABCDEF`,
    `google ${googleKey}`,
    `github ghp_${"A".repeat(30)}`,
    `slack xoxb-1234567890abc`,
    "authorization: Bearer abcdefghijklmnopqrstuvwxyz012345",
    "authorization: Basic dXNlcjpwYXNzd29yZA==",
    "https://user:pass@example.com/path",
    "token=SUPERSECRET",
    "-----BEGIN PRIVATE KEY-----",
    "BODYLINE",
    "-----END PRIVATE KEY-----",
  ].join("\n");
  const result = redactProjection(input);
  for (const secret of [
    "sk-aaaaaaaaaaaaaaaaaaaaaaaa",
    "AKIA1234567890ABCDEF",
    googleKey,
    `ghp_${"A".repeat(30)}`,
    "xoxb-1234567890abc",
    "abcdefghijklmnopqrstuvwxyz012345",
    "dXNlcjpwYXNzd29yZA==",
    "user:pass",
    "SUPERSECRET",
    "BODYLINE",
  ]) {
    assert.equal(result.text.includes(secret), false, secret);
  }
  for (const kind of [
    "openai",
    "aws",
    "google",
    "slack",
    "bearer",
    "basic",
    "url-credentials",
    "assignment",
    "private-key",
  ]) {
    assert.ok(result.redactions.includes(kind), kind);
  }
  assert.ok(result.text.includes("https://[REDACTED:url-credentials]@example.com/path"));
  assert.ok(result.text.includes("token=[REDACTED:assignment]"));
});
