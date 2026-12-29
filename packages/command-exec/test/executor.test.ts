import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  createCommandExecutor,
  type CommandDiagnostic,
} from "../src/index.ts";
import {
  CAPS_SCRIPT,
  FakeCommandBlobs,
  TREE_SCRIPT,
  delay,
  forceKillPid,
  isProcessAlive,
  isWindows,
  makeRequest,
  makeWorktree,
  platformNewline,
  sha256Hex,
  testHostEnv,
  waitForFileExists,
  waitForProcessDead,
  writeScript,
} from "./helpers.ts";

test("happy path: exit 0, exact blobs, metadata-only summary, progress chunk", async () => {
  const worktree = makeWorktree("violette-cmd-happy-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const progress: Array<{ channel: string; chunkSeq: number; message: string }> = [];
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo hello", {
        timeoutMs: 10_000,
        blobs,
        onProgress: (chunk) => progress.push(chunk),
      }),
    );

    assert.equal(outcome.status, "finished");
    assert.equal(outcome.error, null);
    assert.equal(outcome.stage, null);
    assert.equal(outcome.outcomeUnknownReason, null);
    assert.equal(outcome.targetPath, ".");
    assert.equal(outcome.sideEffectPossible, true);
    assert.deepEqual(outcome.scope, {
      projectId: "proj-1",
      taskId: "task-1",
      runId: "run-1",
      commandId: "cmd-1",
      toolCallId: "tool-1",
    });

    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.cwd, ".");
    assert.equal(summary.timeoutMs, 10_000);
    assert.equal(summary.shell, isWindows ? "cmd.exe" : "sh");
    assert.equal(summary.exitCode, 0);
    assert.equal(summary.signal, null);
    assert.equal(summary.timeout, false);
    assert.equal(summary.termination, "exited");
    assert.equal(Number.isInteger(summary.durationMs), true);
    assert.ok(summary.durationMs >= 0);

    const expectedStdout = Buffer.from(`hello${platformNewline}`, "utf8");
    assert.equal(summary.stdout.totalBytes, expectedStdout.length);
    assert.equal(summary.stdout.truncated, false);
    assert.ok(summary.stdout.blob !== null);
    assert.equal(summary.stdout.blob.bytes, expectedStdout.length);
    assert.equal(summary.stdout.blob.hash, sha256Hex(expectedStdout));
    assert.equal(summary.stdout.blob.ref, sha256Hex(expectedStdout));
    assert.deepEqual(blobs.bytesFor(summary.stdout.blob), expectedStdout);

    assert.equal(summary.stderr.totalBytes, 0);
    assert.equal(summary.stderr.truncated, false);
    assert.ok(summary.stderr.blob !== null);
    assert.equal(summary.stderr.blob.bytes, 0);
    assert.deepEqual(blobs.bytesFor(summary.stderr.blob), Buffer.alloc(0));

    // Summary never contains output text.
    assert.equal(JSON.stringify(summary).includes("hello"), false);

    assert.deepEqual(progress, [
      { channel: "stdout", chunkSeq: 0, message: `hello${platformNewline}` },
    ]);
  } finally {
    worktree.cleanup();
  }
});

test("stderr is captured separately from stdout", async () => {
  const worktree = makeWorktree("violette-cmd-stderr-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo err 1>&2", {
        timeoutMs: 10_000,
        blobs,
      }),
    );
    assert.equal(outcome.status, "finished");
    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.exitCode, 0);
    const expected = Buffer.from(`err ${platformNewline}`, "utf8");
    assert.equal(summary.stdout.totalBytes, 0);
    assert.equal(summary.stderr.totalBytes, expected.length);
    assert.deepEqual(blobs.bytesFor(summary.stderr.blob), expected);
  } finally {
    worktree.cleanup();
  }
});

test("non-zero exit is finished/succeeded with exitCode (not failed)", async () => {
  const worktree = makeWorktree("violette-cmd-nonzero-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "exit 7", {
        timeoutMs: 10_000,
        blobs,
      }),
    );
    assert.equal(outcome.status, "finished");
    assert.equal(outcome.error, null);
    assert.equal(outcome.stage, null);
    assert.equal(outcome.outcomeUnknownReason, null);
    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.exitCode, 7);
    assert.equal(summary.termination, "exited");
    assert.equal(summary.timeout, false);
    assert.equal(summary.signal, null);
  } finally {
    worktree.cleanup();
  }
});

test("CRLF is preserved byte-exactly in the blob and in progress text", async () => {
  const worktree = makeWorktree("violette-cmd-crlf-");
  try {
    writeScript(
      worktree.root,
      "crlf.js",
      'process.stdout.write(Buffer.from("a\\r\\nb\\nc\\r\\n", "utf8"));',
    );
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const progress: string[] = [];
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node crlf.js", {
        timeoutMs: 10_000,
        blobs,
        onProgress: (chunk) => progress.push(chunk.message),
      }),
    );
    assert.equal(outcome.status, "finished");
    const summary = outcome.command;
    assert.ok(summary !== null);
    const raw = Buffer.from("a\r\nb\nc\r\n", "utf8");
    assert.deepEqual(blobs.bytesFor(summary.stdout.blob), raw);
    assert.equal(progress.join(""), "a\r\nb\nc\r\n");
  } finally {
    worktree.cleanup();
  }
});

test("stdin is closed (reads reach EOF immediately)", async () => {
  const worktree = makeWorktree("violette-cmd-stdin-");
  try {
    writeScript(
      worktree.root,
      "stdin.js",
      `const stdin = process.stdin;
if (!stdin) {
  process.stdout.write("stdin=null");
} else {
  let n = 0;
  stdin.on("data", (c) => { n += c.length; });
  stdin.on("end", () => { process.stdout.write("stdin=" + n); });
  stdin.resume();
}
`,
    );
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node stdin.js", {
        timeoutMs: 10_000,
        blobs,
      }),
    );
    assert.equal(outcome.status, "finished");
    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.exitCode, 0);
    const text = blobs.bytesFor(summary.stdout.blob).toString("utf8");
    assert.equal(text, "stdin=0");
  } finally {
    worktree.cleanup();
  }
});

test("binary/invalid UTF-8 output is stored exactly and decoded with replacement", async () => {
  const worktree = makeWorktree("violette-cmd-binary-");
  try {
    writeScript(
      worktree.root,
      "binary.js",
      "process.stdout.write(Buffer.from([0x00, 0x01, 0x41, 0xff, 0xfe, 0x80, 0x0a, 0x0d]));",
    );
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const progress: string[] = [];
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node binary.js", {
        timeoutMs: 10_000,
        blobs,
        onProgress: (chunk) => progress.push(chunk.message),
      }),
    );
    assert.equal(outcome.status, "finished");
    const summary = outcome.command;
    assert.ok(summary !== null);
    const expected = Buffer.from([0x00, 0x01, 0x41, 0xff, 0xfe, 0x80, 0x0a, 0x0d]);
    assert.deepEqual(blobs.bytesFor(summary.stdout.blob), expected);
    assert.equal(summary.stdout.totalBytes, expected.length);
    const emitted = progress.join("");
    assert.equal(emitted.includes("A"), true);
    assert.equal(emitted.includes("\uFFFD"), true);
  } finally {
    worktree.cleanup();
  }
});

test("output caps: 1 MiB prefix per stream, totalBytes counted, progress framed and capped", async () => {
  const worktree = makeWorktree("violette-cmd-caps-");
  try {
    writeScript(worktree.root, "caps.js", CAPS_SCRIPT);
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const chunks: Array<{ channel: string; chunkSeq: number; message: string }> = [];
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node caps.js", {
        timeoutMs: 30_000,
        blobs,
        onProgress: (chunk) => chunks.push(chunk),
      }),
    );
    assert.equal(outcome.status, "finished");
    assert.equal(outcome.error, null);
    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.exitCode, 0);
    const full = 1.5 * 1024 * 1024;
    const cap = 1024 * 1024;
    assert.equal(summary.stdout.totalBytes, full);
    assert.equal(summary.stderr.totalBytes, full);
    assert.equal(summary.stdout.truncated, true);
    assert.equal(summary.stderr.truncated, true);

    const expectedPrefix = Buffer.alloc(cap, 0x41);
    const expectedHash = sha256Hex(expectedPrefix);
    for (const stream of [summary.stdout, summary.stderr]) {
      assert.ok(stream.blob !== null);
      assert.equal(stream.blob.bytes, cap);
      assert.equal(stream.blob.hash, expectedHash);
      assert.equal(stream.blob.ref, expectedHash);
      assert.deepEqual(blobs.bytesFor(stream.blob), expectedPrefix);
    }

    let aggregate = 0;
    const nextSeq: Record<string, number> = { stdout: 0, stderr: 0 };
    for (const chunk of chunks) {
      const bytes = Buffer.byteLength(chunk.message, "utf8");
      assert.ok(bytes <= 2048, "progress frame <= 2 KiB");
      assert.ok(chunk.message.length > 0);
      assert.equal(chunk.chunkSeq, nextSeq[chunk.channel]);
      nextSeq[chunk.channel] = (nextSeq[chunk.channel] ?? 0) + 1;
      aggregate += bytes;
    }
    assert.equal(aggregate, 65_536, "aggregate progress cap is 64 KiB");
  } finally {
    worktree.cleanup();
  }
});

test("real process progress is redacted while raw blobs stay exact", async () => {
  const worktree = makeWorktree("violette-cmd-redact-");
  try {
    writeScript(
      worktree.root,
      "secrets.js",
      `process.stdout.write("api_key=SUPERSECRET123\\nsk-abcdefghijklmnop1234567890\\nhttps://user:pass@example.com/x\\n");`,
    );
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const progress: string[] = [];
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node secrets.js", {
        timeoutMs: 10_000,
        blobs,
        onProgress: (chunk) => progress.push(chunk.message),
      }),
    );
    assert.equal(outcome.status, "finished");
    const summary = outcome.command;
    assert.ok(summary !== null);
    const raw = blobs.bytesFor(summary.stdout.blob).toString("utf8");
    assert.equal(raw.includes("SUPERSECRET123"), true);
    assert.equal(raw.includes("sk-abcdefghijklmnop1234567890"), true);
    assert.equal(raw.includes("user:pass@example.com"), true);
    const emitted = progress.join("");
    assert.equal(emitted.includes("SUPERSECRET123"), false);
    assert.equal(emitted.includes("sk-abcdefghijklmnop1234567890"), false);
    assert.equal(emitted.includes("user:pass"), false);
    assert.equal(emitted.includes("[REDACTED:assignment]"), true);
    assert.equal(emitted.includes("[REDACTED:openai]"), true);
    assert.equal(emitted.includes("[REDACTED:url-credentials]"), true);
  } finally {
    worktree.cleanup();
  }
});

test("long unbroken lines are split into <=2 KiB UTF-8 frames with sequential chunkSeq", async () => {
  const worktree = makeWorktree("violette-cmd-frames-");
  try {
    const text = "é😀".repeat(800); // 3200 code points, 6 bytes each = 4800 bytes
    writeScript(
      worktree.root,
      "line.js",
      `process.stdout.write(${JSON.stringify(text)});`,
    );
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const chunks: Array<{ channel: string; chunkSeq: number; message: string }> = [];
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node line.js", {
        timeoutMs: 10_000,
        blobs,
        onProgress: (chunk) => chunks.push(chunk),
      }),
    );
    assert.equal(outcome.status, "finished");
    let rebuilt = "";
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]!;
      assert.equal(chunk.channel, "stdout");
      assert.equal(chunk.chunkSeq, index);
      assert.ok(Buffer.byteLength(chunk.message, "utf8") <= 2048);
      assert.equal(chunk.message.includes("\uFFFD"), false);
      rebuilt += chunk.message;
    }
    assert.equal(rebuilt, text);
  } finally {
    worktree.cleanup();
  }
});

async function readPids(root: string): Promise<{ parent: number; grandchild: number }> {
  const file = join(root, "pids.json");
  const found = await waitForFileExists(file, 5_000);
  assert.equal(found, true, "tree script wrote pids.json");
  return JSON.parse(readFileSync(file, "utf8")) as {
    parent: number;
    grandchild: number;
  };
}

test(
  "timeout kills grandchildren and reports COMMAND_TIMEOUT with wall-clock accounting",
  async () => {
    const worktree = makeWorktree("violette-cmd-timeout-");
    try {
      writeScript(worktree.root, "tree.js", TREE_SCRIPT);
      const executor = createCommandExecutor({ hostEnv: testHostEnv() });
      const blobs = new FakeCommandBlobs();
      const timeoutMs = 1_500;
      const outcome = await executor.execute(
        makeRequest(worktree.root, "node tree.js", { timeoutMs, blobs }),
      );
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.stage, "post_start");
      assert.equal(outcome.sideEffectPossible, true);
      assert.equal(outcome.outcomeUnknownReason, null);
      assert.equal(outcome.targetPath, ".");
      assert.ok(outcome.error !== null);
      assert.equal(outcome.error.code, "COMMAND_TIMEOUT");
      assert.equal(outcome.error.retryable, false);
      assert.equal(JSON.stringify(outcome).includes("node tree.js"), false);
      const summary = outcome.command;
      assert.ok(summary !== null);
      assert.equal(summary.termination, "timed_out");
      assert.equal(summary.timeout, true);
      assert.equal(summary.exitCode, null);
      assert.equal(summary.timeoutMs, timeoutMs);
      assert.ok(
        summary.durationMs >= timeoutMs,
        `duration ${summary.durationMs} includes the timeout`,
      );
      assert.ok(
        summary.durationMs <= timeoutMs + 5_000 + 1_500,
        `duration ${summary.durationMs} bounded by timeout + kill grace`,
      );

      const pids = await readPids(worktree.root);
      assert.equal(await waitForProcessDead(pids.parent), true, "shell dead");
      assert.equal(await waitForProcessDead(pids.grandchild), true, "grandchild dead");
      assert.equal(isProcessAlive(pids.grandchild), false);
    } finally {
      worktree.cleanup();
    }
  },
);

test("cancel kills the process tree and reports COMMAND_CANCELLED", async () => {
  const worktree = makeWorktree("violette-cmd-cancel-");
  try {
    writeScript(worktree.root, "tree.js", TREE_SCRIPT);
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const controller = new AbortController();
    const outcomePromise = executor.execute(
      makeRequest(worktree.root, "node tree.js", {
        timeoutMs: 30_000,
        blobs,
        signal: controller.signal,
      }),
    );
    const pids = await readPids(worktree.root);
    controller.abort();
    const outcome = await outcomePromise;
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.stage, "post_start");
    assert.equal(outcome.sideEffectPossible, true);
    assert.equal(outcome.outcomeUnknownReason, null);
    assert.ok(outcome.error !== null);
    assert.equal(outcome.error.code, "COMMAND_CANCELLED");
    assert.equal(outcome.error.retryable, false);
    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.termination, "cancelled");
    assert.equal(summary.timeout, false);
    assert.equal(summary.exitCode, null);
    assert.ok(summary.durationMs >= 0);
    assert.ok(summary.durationMs < 30_000);

    assert.equal(await waitForProcessDead(pids.parent), true, "shell dead");
    assert.equal(await waitForProcessDead(pids.grandchild), true, "grandchild dead");
  } finally {
    worktree.cleanup();
  }
});

test("cancel after process exit but before terminal keeps the exited outcome", async () => {
  const worktree = makeWorktree("violette-cmd-cancel-after-exit-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const controller = new AbortController();
    let hookRan = false;
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo done", {
        timeoutMs: 10_000,
        blobs,
        signal: controller.signal,
        hooks: {
          afterExitBeforeTerminal: () => {
            hookRan = true;
            controller.abort();
          },
        },
      }),
    );
    assert.equal(hookRan, true);
    assert.equal(controller.signal.aborted, true);
    assert.equal(outcome.status, "finished");
    assert.equal(outcome.error, null);
    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.exitCode, 0);
    assert.equal(summary.termination, "exited");
    assert.equal(summary.timeout, false);
  } finally {
    worktree.cleanup();
  }
});

test("cancel wins when it fires before the timeout", async () => {
  const worktree = makeWorktree("violette-cmd-cancel-wins-");
  try {
    writeScript(worktree.root, "hang.js", "setInterval(() => {}, 1000);");
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const controller = new AbortController();
    const outcomePromise = executor.execute(
      makeRequest(worktree.root, "node hang.js", {
        timeoutMs: 30_000,
        signal: controller.signal,
      }),
    );
    await delay(150);
    controller.abort();
    const outcome = await outcomePromise;
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error?.code, "COMMAND_CANCELLED");
    assert.equal(outcome.command?.termination, "cancelled");
    assert.equal(outcome.command?.timeout, false);
  } finally {
    worktree.cleanup();
  }
});

test("timeout wins when the timeout fires first and cancel arrives during kill", async () => {
  const worktree = makeWorktree("violette-cmd-timeout-wins-");
  try {
    writeScript(worktree.root, "hang.js", "setInterval(() => {}, 1000);");
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const controller = new AbortController();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node hang.js", {
        timeoutMs: 1_000,
        signal: controller.signal,
        hooks: {
          beforeKill: () => {
            controller.abort();
          },
        },
      }),
    );
    assert.equal(controller.signal.aborted, true);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error?.code, "COMMAND_TIMEOUT");
    assert.equal(outcome.command?.termination, "timed_out");
    assert.equal(outcome.command?.timeout, true);
  } finally {
    worktree.cleanup();
  }
});

test("kill failure emits outcome_unknown(kill_failed) and does not persist output", async () => {
  const worktree = makeWorktree("violette-cmd-killfail-");
  let workerPid: number | null = null;
  try {
    writeScript(
      worktree.root,
      "worker.js",
      `const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync(path.join(__dirname, "pid.txt"), String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const controller = new AbortController();
    const outcomePromise = executor.execute(
      makeRequest(worktree.root, "node worker.js", {
        timeoutMs: 30_000,
        blobs,
        signal: controller.signal,
        hooks: { failKill: true },
      }),
    );
    assert.equal(await waitForFileExists(join(worktree.root, "pid.txt"), 5_000), true);
    workerPid = Number(readFileSync(join(worktree.root, "pid.txt"), "utf8"));
    const abortAt = Date.now();
    controller.abort();
    const outcome = await outcomePromise;
    assert.ok(Date.now() - abortAt < 3_000, "kill failure is not stalled by grace");
    assert.equal(outcome.status, "outcome_unknown");
    assert.equal(outcome.outcomeUnknownReason, "kill_failed");
    assert.equal(outcome.command, null);
    assert.equal(outcome.error, null);
    assert.equal(outcome.stage, null);
    assert.equal(outcome.sideEffectPossible, true);
    assert.equal(outcome.targetPath, ".");
    assert.equal(blobs.calls.length, 0, "no blob persistence on kill_failed");

    // The unkilled worker is still alive until the test cleans it up.
    assert.equal(isProcessAlive(workerPid), true);
    forceKillPid(workerPid);
    assert.equal(await waitForProcessDead(workerPid), true);
    workerPid = null;
  } finally {
    if (workerPid !== null) forceKillPid(workerPid);
    worktree.cleanup();
  }
});

test("afterStarted hook failure rejects (crash-after-started simulation) without spawning", async () => {
  const worktree = makeWorktree("violette-cmd-hook-start-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    await assert.rejects(
      executor.execute(
        makeRequest(worktree.root, "echo should-not-run", {
          timeoutMs: 10_000,
          blobs,
          hooks: {
            afterStarted: () => {
              throw new Error("simulated crash after started");
            },
          },
        }),
      ),
      /simulated crash after started/,
    );
    assert.equal(blobs.calls.length, 0);
    assert.equal(existsSync(join(worktree.root, "should-not-run")), false);
  } finally {
    worktree.cleanup();
  }
});

test("afterExitBeforeTerminal hook failure rejects (crash-after-exit simulation)", async () => {
  const worktree = makeWorktree("violette-cmd-hook-exit-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    await assert.rejects(
      executor.execute(
        makeRequest(worktree.root, "echo exited", {
          timeoutMs: 10_000,
          blobs,
          hooks: {
            afterExitBeforeTerminal: () => {
              throw new Error("simulated crash after exit");
            },
          },
        }),
      ),
      /simulated crash after exit/,
    );
    assert.equal(blobs.calls.length, 0);
  } finally {
    worktree.cleanup();
  }
});

test("signal already aborted before start cancels without spawning", async () => {
  const worktree = makeWorktree("violette-cmd-prestart-cancel-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const controller = new AbortController();
    controller.abort();
    const progress: unknown[] = [];
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo should-not-run", {
        timeoutMs: 10_000,
        blobs,
        signal: controller.signal,
        onProgress: (chunk) => progress.push(chunk),
      }),
    );
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.stage, "pre_start");
    assert.equal(outcome.sideEffectPossible, false);
    assert.equal(outcome.error?.code, "COMMAND_CANCELLED");
    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.termination, "cancelled");
    assert.equal(summary.exitCode, null);
    assert.equal(summary.timeout, false);
    assert.equal(summary.durationMs, 0);
    assert.equal(summary.stdout.totalBytes, 0);
    assert.equal(summary.stderr.totalBytes, 0);
    // Empty prefixes are persisted, never claimed as output.
    assert.ok(summary.stdout.blob !== null);
    assert.equal(summary.stdout.blob.bytes, 0);
    assert.equal(blobs.calls.length, 2);
    assert.deepEqual(progress, []);
  } finally {
    worktree.cleanup();
  }
});

test("abort during afterStarted hook cancels before spawn", async () => {
  const worktree = makeWorktree("violette-cmd-prestart-hook-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const controller = new AbortController();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo should-not-run > marker.txt", {
        timeoutMs: 10_000,
        blobs,
        signal: controller.signal,
        hooks: {
          afterStarted: () => {
            controller.abort();
          },
        },
      }),
    );
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.stage, "pre_start");
    assert.equal(outcome.sideEffectPossible, false);
    assert.equal(outcome.error?.code, "COMMAND_CANCELLED");
    assert.equal(existsSync(join(worktree.root, "marker.txt")), false);
  } finally {
    worktree.cleanup();
  }
});

test(
  "spawn failure reports COMMAND_SPAWN_FAILED with stage pre_start and no side effects",
  { skip: !isWindows },
  async () => {
    const worktree = makeWorktree("violette-cmd-spawnfail-");
    try {
      // SystemRoot with whitespace cannot be passed verbatim.
      const badRootExecutor = createCommandExecutor({
        hostEnv: testHostEnv({ SystemRoot: "C:\\Program Files\\Bad" }),
      });
      const blobs = new FakeCommandBlobs();
      const outcome = await badRootExecutor.execute(
        makeRequest(worktree.root, "echo SECRETCOMMANDSPAWN", {
          timeoutMs: 10_000,
          blobs,
        }),
      );
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.stage, "pre_start");
      assert.equal(outcome.sideEffectPossible, false);
      assert.equal(outcome.outcomeUnknownReason, null);
      assert.equal(outcome.error?.code, "COMMAND_SPAWN_FAILED");
      assert.equal(outcome.error?.retryable, false);
      assert.equal(JSON.stringify(outcome).includes("SECRETCOMMANDSPAWN"), false);
      const summary = outcome.command;
      assert.ok(summary !== null);
      assert.equal(summary.termination, "spawn_failed");
      assert.equal(summary.exitCode, null);
      assert.equal(summary.signal, null);
      assert.equal(summary.timeout, false);
      assert.equal(summary.durationMs, 0);
      assert.equal(summary.stdout.totalBytes, 0);
      assert.equal(summary.stderr.totalBytes, 0);
      assert.equal(summary.stdout.blob?.bytes, 0);
      assert.equal(blobs.calls.length, 2);

      // Nonexistent but whitespace-free SystemRoot fails closed as well.
      const missingRootExecutor = createCommandExecutor({
        hostEnv: testHostEnv({ SystemRoot: "C:\\nonexistent-violette-root" }),
      });
      const missing = await missingRootExecutor.execute(
        makeRequest(worktree.root, "echo nope", { timeoutMs: 10_000 }),
      );
      assert.equal(missing.status, "failed");
      assert.equal(missing.stage, "pre_start");
      assert.equal(missing.error?.code, "COMMAND_SPAWN_FAILED");
      assert.equal(missing.command?.termination, "spawn_failed");
    } finally {
      worktree.cleanup();
    }
  },
);

test("blob persistence failure after a command ran maps to INTERNAL_ERROR post_start", async () => {
  const worktree = makeWorktree("violette-cmd-blobfail-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });

    const oneFail = new FakeCommandBlobs();
    oneFail.failNext = true;
    const partial = await executor.execute(
      makeRequest(worktree.root, "echo hello", {
        timeoutMs: 10_000,
        blobs: oneFail,
      }),
    );
    assert.equal(partial.status, "failed");
    assert.equal(partial.stage, "post_start");
    assert.equal(partial.sideEffectPossible, true);
    assert.equal(partial.error?.code, "INTERNAL_ERROR");
    const partialSummary = partial.command;
    assert.ok(partialSummary !== null);
    assert.equal(partialSummary.termination, "exited");
    assert.equal(partialSummary.exitCode, 0);
    assert.equal(partialSummary.stdout.blob, null);
    assert.equal(partialSummary.stdout.truncated, true);
    assert.equal(partialSummary.stdout.totalBytes, Buffer.byteLength(`hello${platformNewline}`));
    assert.ok(partialSummary.stderr.blob !== null);
    assert.equal(partialSummary.stderr.truncated, false);

    const alwaysFail = new FakeCommandBlobs();
    alwaysFail.failAlways = true;
    const all = await executor.execute(
      makeRequest(worktree.root, "echo hello", {
        timeoutMs: 10_000,
        blobs: alwaysFail,
      }),
    );
    assert.equal(all.status, "failed");
    assert.equal(all.stage, "post_start");
    assert.equal(all.sideEffectPossible, true);
    assert.equal(all.error?.code, "INTERNAL_ERROR");
    assert.equal(all.command?.stdout.blob, null);
    assert.equal(all.command?.stderr.blob, null);
    assert.equal(all.command?.stdout.truncated, true);
    assert.equal(all.command?.stderr.truncated, true);
    assert.equal(all.command?.exitCode, 0);
  } finally {
    worktree.cleanup();
  }
});

test(
  "Windows taskkill fallback is recorded in diagnostics and still kills the tree",
  { skip: !isWindows },
  async () => {
    const worktree = makeWorktree("violette-cmd-fallback-");
    try {
      writeScript(worktree.root, "tree.js", TREE_SCRIPT);
      const diagnostics: CommandDiagnostic[] = [];
      const executor = createCommandExecutor({
        hostEnv: testHostEnv(),
        diagnostics: (event) => diagnostics.push(event),
      });
      const outcome = await executor.execute(
        makeRequest(worktree.root, "node tree.js", { timeoutMs: 1_500 }),
      );
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.error?.code, "COMMAND_TIMEOUT");
      assert.equal(
        diagnostics.some(
          (event) =>
            event.kind === "windows_kill_mechanism" &&
            event.mechanism === "taskkill_fallback",
        ),
        true,
        "fallback recorded in diagnostics",
      );
      const pids = await readPids(worktree.root);
      assert.equal(await waitForProcessDead(pids.parent), true);
      assert.equal(await waitForProcessDead(pids.grandchild), true);
    } finally {
      worktree.cleanup();
    }
  },
);

test(
  "Windows Job Object adapter seam is used when supplied, with taskkill fallback on failure",
  { skip: !isWindows },
  async () => {
    const worktree = makeWorktree("violette-cmd-job-");
    const taskkillPath = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    try {
      writeScript(worktree.root, "tree.js", TREE_SCRIPT);
      const diagnostics: CommandDiagnostic[] = [];
      const executor = createCommandExecutor({
        hostEnv: testHostEnv(),
        diagnostics: (event) => diagnostics.push(event),
        windowsJobObjectFactory: (pid) => ({
          closeAndKill: async () => {
            const result = spawnSync(
              taskkillPath,
              ["/PID", String(pid), "/T", "/F"],
              { stdio: "ignore", windowsHide: true },
            );
            return result.status === 0;
          },
        }),
      });
      const controller = new AbortController();
      const outcomePromise = executor.execute(
        makeRequest(worktree.root, "node tree.js", {
          timeoutMs: 30_000,
          signal: controller.signal,
        }),
      );
      const pids = await readPids(worktree.root);
      controller.abort();
      const outcome = await outcomePromise;
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.error?.code, "COMMAND_CANCELLED");
      assert.equal(
        diagnostics.some(
          (event) =>
            event.kind === "windows_kill_mechanism" &&
            event.mechanism === "job_object",
        ),
        true,
      );
      assert.equal(await waitForProcessDead(pids.parent), true);
      assert.equal(await waitForProcessDead(pids.grandchild), true);

      // Job object close failure falls back to taskkill and records both.
      const failDiagnostics: CommandDiagnostic[] = [];
      const fallbackExecutor = createCommandExecutor({
        hostEnv: testHostEnv(),
        diagnostics: (event) => failDiagnostics.push(event),
        windowsJobObjectFactory: () => ({
          closeAndKill: async () => false,
        }),
      });
      const timedOut = await fallbackExecutor.execute(
        makeRequest(worktree.root, "node tree.js", { timeoutMs: 1_500 }),
      );
      assert.equal(timedOut.status, "failed");
      assert.equal(timedOut.error?.code, "COMMAND_TIMEOUT");
      assert.equal(
        failDiagnostics.some((event) => event.kind === "windows_job_object_failed"),
        true,
      );
      assert.equal(
        failDiagnostics.some(
          (event) =>
            event.kind === "windows_kill_mechanism" &&
            event.mechanism === "taskkill_fallback",
        ),
        true,
      );
    } finally {
      worktree.cleanup();
    }
  },
);

test("POSIX natural signal exit reports exited with signal and null exitCode", { skip: isWindows }, async () => {
  const worktree = makeWorktree("violette-cmd-signal-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const outcome = await executor.execute(
      makeRequest(worktree.root, "kill -TERM $$", { timeoutMs: 10_000 }),
    );
    assert.equal(outcome.status, "finished");
    assert.equal(outcome.error, null);
    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.termination, "exited");
    assert.equal(summary.exitCode, null);
    assert.equal(summary.signal, "SIGTERM");
  } finally {
    worktree.cleanup();
  }
});

test("POSIX SIGTERM-ignoring processes are escalated to SIGKILL within bounded grace", { skip: isWindows }, async () => {
  const worktree = makeWorktree("violette-cmd-term-ignore-");
  try {
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const controller = new AbortController();
    const outcomePromise = executor.execute(
      makeRequest(worktree.root, "trap '' TERM; sleep 30", {
        timeoutMs: 30_000,
        signal: controller.signal,
      }),
    );
    await delay(200);
    const before = Date.now();
    controller.abort();
    const outcome = await outcomePromise;
    const elapsed = Date.now() - before;
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error?.code, "COMMAND_CANCELLED");
    assert.equal(outcome.command?.termination, "cancelled");
    assert.ok(elapsed >= 1_400, `waited the SIGTERM grace (${elapsed}ms)`);
    assert.ok(elapsed <= 5_000 + 1_000, `bounded kill grace (${elapsed}ms)`);
  } finally {
    worktree.cleanup();
  }
});
