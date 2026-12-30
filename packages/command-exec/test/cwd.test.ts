import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  createCommandExecutor,
  preflightCommandExecution,
  resolveCommandWorkingDirectory,
  validateCommandExecutionArguments,
} from "../src/index.ts";
import {
  FakeCommandBlobs,
  isWindows,
  makeRequest,
  makeWorktree,
  testHostEnv,
  writeScript,
} from "./helpers.ts";

function createDirLink(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, isWindows ? "junction" : "dir");
}

function removeDirLink(linkPath: string): void {
  try {
    if (isWindows) {
      rmdirSync(linkPath);
    } else {
      unlinkSync(linkPath);
    }
  } catch {
    // best effort
  }
}

test("executor resolves a nested cwd inside the worktree and reports normalized targetPath", async () => {
  const worktree = makeWorktree("violette-cmd-cwd-");
  try {
    mkdirSync(join(worktree.root, "sub", "nested"), { recursive: true });
    writeScript(
      join(worktree.root, "sub", "nested"),
      "print-cwd.js",
      "process.stdout.write(process.cwd());",
    );
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node print-cwd.js", {
        cwd: "sub/nested",
        timeoutMs: 10_000,
        blobs,
      }),
    );
    assert.equal(outcome.status, "finished");
    assert.equal(outcome.targetPath, "sub/nested");
    const summary = outcome.command;
    assert.ok(summary !== null);
    assert.equal(summary.cwd, "sub/nested");
    const observed = blobs
      .bytesFor(summary.stdout.blob)
      .toString("utf8")
      .trim();
    const expected = realpathSync(join(worktree.root, "sub", "nested"));
    assert.equal(
      isWindows ? observed.toLowerCase() : observed,
      isWindows ? expected.toLowerCase() : expected,
    );
  } finally {
    worktree.cleanup();
  }
});

test("cwd \".\" runs at the worktree root", async () => {
  const worktree = makeWorktree("violette-cmd-cwd-root-");
  try {
    writeScript(worktree.root, "print-cwd.js", "process.stdout.write(process.cwd());");
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node print-cwd.js", {
        cwd: ".",
        timeoutMs: 10_000,
        blobs,
      }),
    );
    assert.equal(outcome.status, "finished");
    assert.equal(outcome.targetPath, ".");
    const summary = outcome.command;
    assert.ok(summary !== null);
    const observed = blobs.bytesFor(summary.stdout.blob).toString("utf8").trim();
    const expected = realpathSync(worktree.root);
    assert.equal(
      isWindows ? observed.toLowerCase() : observed,
      isWindows ? expected.toLowerCase() : expected,
    );
  } finally {
    worktree.cleanup();
  }
});

async function assertPreflightFailure(options: {
  command?: string;
  cwd: string;
  timeoutMs?: number;
  expectedCode: string;
  worktreeRoot?: string;
}): Promise<void> {
  const worktree = makeWorktree("violette-cmd-preflight-");
  try {
    const root = options.worktreeRoot ?? worktree.root;
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const progress: unknown[] = [];
    const outcome = await executor.execute(
      makeRequest(root, options.command ?? "echo should-not-run", {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs ?? 10_000,
        blobs,
        onProgress: (chunk) => progress.push(chunk),
      }),
    );
    assert.equal(outcome.status, "failed", options.cwd);
    assert.equal(outcome.stage, "preflight", options.cwd);
    assert.equal(outcome.sideEffectPossible, false, options.cwd);
    assert.equal(outcome.command, null, options.cwd);
    assert.ok(outcome.error !== null, options.cwd);
    assert.equal(outcome.error.code, options.expectedCode, options.cwd);
    assert.equal(outcome.error.retryable, false);
    assert.equal(blobs.calls.length, 0, "preflight never persists blobs");
    assert.deepEqual(progress, []);
  } finally {
    worktree.cleanup();
  }
}

test("cwd preflight rejects a missing directory with INVALID_PARAMS before spawn", async () => {
  await assertPreflightFailure({ cwd: "missing", expectedCode: "INVALID_PARAMS" });
});

test("cwd preflight rejects a file target with TARGET_NOT_FILE", async () => {
  const worktree = makeWorktree("violette-cmd-cwd-file-");
  try {
    writeFileSync(join(worktree.root, "afile.txt"), "content");
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo should-not-run", {
        cwd: "afile.txt",
        blobs,
      }),
    );
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.stage, "preflight");
    assert.equal(outcome.sideEffectPossible, false);
    assert.equal(outcome.command, null);
    assert.equal(outcome.error?.code, "TARGET_NOT_FILE");
    assert.equal(blobs.calls.length, 0);
  } finally {
    worktree.cleanup();
  }
});

test("cwd preflight rejects traversal, absolute, drive-qualified, UNC, and control-character paths", async () => {
  await assertPreflightFailure({ cwd: "../escape", expectedCode: "PATH_ESCAPE" });
  await assertPreflightFailure({ cwd: "a/../b", expectedCode: "PATH_ESCAPE" });
  await assertPreflightFailure({ cwd: "/etc", expectedCode: "PATH_ESCAPE" });
  await assertPreflightFailure({ cwd: "C:\\Windows", expectedCode: "PATH_ESCAPE" });
  await assertPreflightFailure({
    cwd: "\\\\server\\share",
    expectedCode: "PATH_ESCAPE",
  });
  await assertPreflightFailure({ cwd: "bad\u0001dir", expectedCode: "INVALID_PARAMS" });
});

test("cwd preflight rejects non-normalized paths and invalid worktree roots", async () => {
  await assertPreflightFailure({ cwd: "a/./b", expectedCode: "INVALID_PARAMS" });
  await assertPreflightFailure({ cwd: "sub\\nested", expectedCode: "INVALID_PARAMS" });
  await assertPreflightFailure({
    cwd: ".",
    expectedCode: "INVALID_PARAMS",
    worktreeRoot: join(makeWorktree("violette-cmd-missing-root-").root, "does-not-exist"),
  });
  await assertPreflightFailure({ cwd: ".", expectedCode: "INVALID_PARAMS", worktreeRoot: "" });
});

test("cwd preflight rejects an escaping symlink/junction and allows an inside link", async () => {
  const worktree = makeWorktree("violette-cmd-cwd-link-");
  const outside = makeWorktree("violette-cmd-outside-");
  try {
    mkdirSync(join(worktree.root, "sub"));
    createDirLink(outside.root, join(worktree.root, "escape"));
    createDirLink(join(worktree.root, "sub"), join(worktree.root, "inside-link"));

    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const escaped = await executor.execute(
      makeRequest(worktree.root, "echo should-not-run", {
        cwd: "escape",
        blobs,
      }),
    );
    assert.equal(escaped.status, "failed");
    assert.equal(escaped.stage, "preflight");
    assert.equal(escaped.error?.code, "PATH_ESCAPE");
    assert.equal(escaped.command, null);
    assert.equal(blobs.calls.length, 0);

    const preflight = await preflightCommandExecution({
      worktreeRoot: worktree.root,
      arguments: { command: "echo hi", cwd: "inside-link", timeoutMs: 10_000 },
    });
    assert.equal(preflight.ok, true);
    if (preflight.ok) {
      const expected = realpathSync(join(worktree.root, "sub"));
      assert.equal(
        isWindows
          ? preflight.resolvedCwd.toLowerCase()
          : preflight.resolvedCwd,
        isWindows ? expected.toLowerCase() : expected,
      );
    }

    removeDirLink(join(worktree.root, "escape"));
    removeDirLink(join(worktree.root, "inside-link"));
  } finally {
    worktree.cleanup();
    outside.cleanup();
  }
});

test("cwd revalidation before spawn detects a path swap to an escaping link (PATH_ESCAPE, pre_start)", async () => {
  const worktree = makeWorktree("violette-cmd-cwd-swap-");
  const outside = makeWorktree("violette-cmd-outside-swap-");
  try {
    mkdirSync(join(worktree.root, "sub"));
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo should-not-run > marker.txt", {
        cwd: "sub",
        timeoutMs: 10_000,
        blobs,
        hooks: {
          afterStarted: () => {
            renameSync(join(worktree.root, "sub"), join(worktree.root, "sub-old"));
            createDirLink(outside.root, join(worktree.root, "sub"));
          },
        },
      }),
    );
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.stage, "pre_start");
    assert.equal(outcome.sideEffectPossible, false);
    assert.equal(outcome.command, null);
    assert.equal(outcome.error?.code, "PATH_ESCAPE");
    assert.equal(blobs.calls.length, 0, "no spawn and no blob writes");
    assert.equal(existsSync(join(worktree.root, "marker.txt")), false);
    assert.equal(existsSync(join(outside.root, "marker.txt")), false);
    removeDirLink(join(worktree.root, "sub"));
  } finally {
    worktree.cleanup();
    outside.cleanup();
  }
});

test("cwd revalidation detects a swapped directory identity at the same path (PATH_CHANGED)", async () => {
  const worktree = makeWorktree("violette-cmd-cwd-inode-");
  try {
    mkdirSync(join(worktree.root, "sub"));
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo should-not-run > marker.txt", {
        cwd: "sub",
        timeoutMs: 10_000,
        blobs,
        hooks: {
          afterStarted: () => {
            rmSync(join(worktree.root, "sub"), { recursive: true, force: true });
            mkdirSync(join(worktree.root, "sub"));
          },
        },
      }),
    );
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.stage, "pre_start");
    assert.equal(outcome.sideEffectPossible, false);
    assert.equal(outcome.command, null);
    assert.equal(outcome.error?.code, "PATH_CHANGED");
    assert.equal(blobs.calls.length, 0);
    assert.equal(existsSync(join(worktree.root, "marker.txt")), false);
  } finally {
    worktree.cleanup();
  }
});

test("cwd revalidation detects a removed cwd before spawn (PATH_CHANGED)", async () => {
  const worktree = makeWorktree("violette-cmd-cwd-removed-");
  try {
    mkdirSync(join(worktree.root, "sub"));
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo should-not-run", {
        cwd: "sub",
        timeoutMs: 10_000,
        blobs,
        hooks: {
          afterStarted: () => {
            rmSync(join(worktree.root, "sub"), { recursive: true, force: true });
          },
        },
      }),
    );
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.stage, "pre_start");
    assert.equal(outcome.sideEffectPossible, false);
    assert.equal(outcome.command, null);
    assert.equal(outcome.error?.code, "PATH_CHANGED");
    assert.equal(blobs.calls.length, 0);
  } finally {
    worktree.cleanup();
  }
});

test("resolveCommandWorkingDirectory returns typed preflight results", async () => {
  const worktree = makeWorktree("violette-cmd-cwd-api-");
  try {
    mkdirSync(join(worktree.root, "sub"));
    const ok = await resolveCommandWorkingDirectory({
      worktreeRoot: worktree.root,
      cwd: "sub",
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.targetPath, "sub");
      assert.equal(
        isWindows ? ok.resolvedCwd.toLowerCase() : ok.resolvedCwd,
        isWindows
          ? realpathSync(join(worktree.root, "sub")).toLowerCase()
          : realpathSync(join(worktree.root, "sub")),
      );
    }
    const missing = await resolveCommandWorkingDirectory({
      worktreeRoot: worktree.root,
      cwd: "nope",
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error.code, "INVALID_PARAMS");

    const preflight = await preflightCommandExecution({
      worktreeRoot: worktree.root,
      arguments: { command: "echo hi", cwd: "sub", timeoutMs: 10_000 },
    });
    assert.equal(preflight.ok, true);
    if (preflight.ok) {
      assert.equal(preflight.arguments.cwd, "sub");
      assert.equal(preflight.targetPath, "sub");
    }

    const badArgs = await preflightCommandExecution({
      worktreeRoot: worktree.root,
      arguments: { command: "echo a\necho b", cwd: "sub", timeoutMs: 10_000 },
    });
    assert.equal(badArgs.ok, false);
    if (!badArgs.ok) assert.equal(badArgs.error.code, "INVALID_PARAMS");
  } finally {
    worktree.cleanup();
  }
});

test("validateCommandExecutionArguments enforces single-line, UTF-8 byte, and timeout bounds", () => {
  const accepted = validateCommandExecutionArguments({
    command: "echo hello",
    cwd: ".",
    timeoutMs: 1_000,
  });
  assert.equal(accepted.ok, true);

  const tabAccepted = validateCommandExecutionArguments({
    command: "printf 'a\tb'",
    cwd: ".",
    timeoutMs: 600_000,
  });
  assert.equal(tabAccepted.ok, true);

  const rejectedCommands = [
    "",
    "echo a\necho b",
    "echo a\recho b",
    "echo a\u0000b",
    "echo a\u001bb",
    "echo a\u0001b",
    "echo a\u007fb",
    "echo a\u0085b",
    "echo a\u2028b",
    "echo a\u2029b",
    "echo a\u202eb",
    "echo a\u200eb",
    "echo a\u2066b",
    "x".repeat(8_193),
    "é".repeat(4_097), // 8194 UTF-8 bytes
  ];
  for (const command of rejectedCommands) {
    const result = validateCommandExecutionArguments({
      command,
      cwd: ".",
      timeoutMs: 10_000,
    });
    assert.equal(
      result.ok,
      false,
      `expected rejection for command ${JSON.stringify(command.slice(0, 30))}`,
    );
    if (!result.ok) assert.equal(result.error.code, "INVALID_PARAMS");
  }

  assert.equal(
    validateCommandExecutionArguments({
      command: "x".repeat(8_192),
      cwd: ".",
      timeoutMs: 10_000,
    }).ok,
    true,
  );
  assert.equal(
    validateCommandExecutionArguments({
      command: "é".repeat(4_096), // exactly 8192 UTF-8 bytes
      cwd: ".",
      timeoutMs: 10_000,
    }).ok,
    true,
  );

  for (const timeoutMs of [999, 0, -1, 600_001, 1_000.5, Number.NaN]) {
    const result = validateCommandExecutionArguments({
      command: "echo x",
      cwd: ".",
      timeoutMs,
    });
    assert.equal(result.ok, false, `timeoutMs ${String(timeoutMs)}`);
    if (!result.ok) assert.equal(result.error.code, "INVALID_PARAMS");
  }

  for (const badCwd of ["", "a/./b", "../x", "/abs", "C:\\x", "bad\u0001cwd"]) {
    const result = validateCommandExecutionArguments({
      command: "echo x",
      cwd: badCwd,
      timeoutMs: 10_000,
    });
    assert.equal(result.ok, false, `cwd ${JSON.stringify(badCwd)}`);
  }
});

test("preflight rejection errors never include the command text", async () => {
  const worktree = makeWorktree("violette-cmd-preflight-msg-");
  try {
    mkdirSync(join(worktree.root, "sub"));
    const executor = createCommandExecutor({ hostEnv: testHostEnv() });
    const outcome = await executor.execute(
      makeRequest(worktree.root, "echo SUPERSECRETCOMMAND\nsecond", {
        cwd: "missing",
        timeoutMs: 10_000,
      }),
    );
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.stage, "preflight");
    const serialized = JSON.stringify(outcome);
    assert.equal(serialized.includes("SUPERSECRETCOMMAND"), false);
  } finally {
    worktree.cleanup();
  }
});
