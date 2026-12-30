import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  buildPosixShArgv,
  buildWindowsCmdArgv,
  buildWindowsCmdOperand,
  CommandShellError,
  createCommandExecutor,
} from "../src/index.ts";
import {
  FakeCommandBlobs,
  isWindows,
  makeRequest,
  makeWorktree,
  testHostEnv,
} from "./helpers.ts";

const QUOTING_CASES: readonly string[] = [
  "echo hello",
  'echo "a b"',
  'echo "a""b"',
  "echo a&echo b",
  "echo a|findstr a",
  "echo a^&echo b",
  "echo 100%",
  "echo %SystemRoot%",
  "echo !PATH!",
  "echo (parens)",
  'echo ""',
  "echo trailing ",
  'echo "a&|<>^%!()"',
  'echo A"B"C',
];

test("buildWindowsCmdArgv returns the exact /d /s /c operand with no escaping or rewriting", () => {
  for (const command of QUOTING_CASES) {
    const argv = buildWindowsCmdArgv(command, "C:\\Windows");
    assert.deepEqual(argv, [
      "C:\\Windows\\System32\\cmd.exe",
      [`/d /s /c "${command}"`],
    ]);
    const operand = argv[1][0];
    assert.equal(operand, buildWindowsCmdOperand(command));
    assert.equal(operand, `/d /s /c "${command}"`);
    // `/s` strips the first and last quote; the delivered command bytes are
    // identical to the approved command string (shown == executed).
    assert.equal(operand.slice('/d /s /c "'.length, -1), command);
    assert.equal(operand.endsWith('"'), true);
  }
});

test("buildWindowsCmdArgv preserves trailing spaces, embedded quotes, and metacharacters verbatim", () => {
  const crafted = 'echo "trailing  " & echo ^"x^" | findstr "a b" %SystemRoot% !v! (x)';
  const [, [operand]] = buildWindowsCmdArgv(crafted, "C:\\Windows");
  assert.equal(operand, `/d /s /c "${crafted}"`);
  assert.equal(operand.slice('/d /s /c "'.length, -1), crafted);

  const withSpaces = "   echo   spaced   ";
  const [, [spaceOperand]] = buildWindowsCmdArgv(withSpaces, "C:\\Windows");
  assert.equal(spaceOperand.slice('/d /s /c "'.length, -1), withSpaces);
});

test("buildWindowsCmdArgv fails closed when SystemRoot or the cmd.exe path cannot be passed verbatim", () => {
  const badRoots = [
    "",
    "Windows",
    "C:\\Program Files\\Windows",
    'C:\\Win"dows',
    "C:\\Windows\tbad",
  ];
  for (const root of badRoots) {
    assert.throws(
      () => buildWindowsCmdArgv("echo x", root),
      (error: unknown) =>
        error instanceof CommandShellError &&
        error.code === "COMMAND_SPAWN_FAILED",
      `expected fail-closed for ${JSON.stringify(root)}`,
    );
  }
});

test("buildPosixShArgv passes the command as the exact third argv element", () => {
  for (const command of QUOTING_CASES) {
    assert.deepEqual(buildPosixShArgv(command), ["/bin/sh", ["-c", command]]);
  }
  const crafted = "printf '%s' \"a b\" && echo `x` $(y) ; echo $HOME";
  const argv = buildPosixShArgv(crafted);
  assert.equal(argv[0], "/bin/sh");
  assert.equal(argv[1].length, 2);
  assert.equal(argv[1][0], "-c");
  assert.equal(argv[1][1], crafted);
});

const WINDOWS_EXPECTED: ReadonlyArray<{
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}> = [
  { command: "echo hello", stdout: "hello\r\n", stderr: "", exitCode: 0 },
  { command: 'echo "a b"', stdout: '"a b"\r\n', stderr: "", exitCode: 0 },
  { command: 'echo "a""b"', stdout: '"a""b"\r\n', stderr: "", exitCode: 0 },
  { command: "echo a&echo b", stdout: "a\r\nb\r\n", stderr: "", exitCode: 0 },
  { command: "echo a|findstr a", stdout: "a\r\n", stderr: "", exitCode: 0 },
  { command: "echo a^&echo b", stdout: "a&echo b\r\n", stderr: "", exitCode: 0 },
  { command: "echo 100%", stdout: "100%\r\n", stderr: "", exitCode: 0 },
  { command: "echo !PATH!", stdout: "!PATH!\r\n", stderr: "", exitCode: 0 },
  { command: "echo (parens)", stdout: "(parens)\r\n", stderr: "", exitCode: 0 },
  { command: 'echo ""', stdout: '""\r\n', stderr: "", exitCode: 0 },
  { command: "echo trailing ", stdout: "trailing \r\n", stderr: "", exitCode: 0 },
  { command: "exit 7", stdout: "", stderr: "", exitCode: 7 },
  { command: "echo err 1>&2", stdout: "", stderr: "err \r\n", exitCode: 0 },
];

test(
  "Windows integration fixtures match the observed shell result and the direct /d /s /c reference",
  { skip: !isWindows },
  async () => {
    const worktree = makeWorktree("violette-cmd-argv-");
    try {
      const executor = createCommandExecutor({ hostEnv: testHostEnv() });
      const referenceCmd = buildWindowsCmdArgv("echo x", process.env.SystemRoot)[0];

      for (const entry of WINDOWS_EXPECTED) {
        const blobs = new FakeCommandBlobs();
        const outcome = await executor.execute(
          makeRequest(worktree.root, entry.command, {
            timeoutMs: 10_000,
            blobs,
          }),
        );
        assert.equal(outcome.status, "finished", entry.command);
        assert.equal(outcome.error, null, entry.command);
        const summary = outcome.command;
        assert.ok(summary !== null);
        assert.equal(summary.exitCode, entry.exitCode, entry.command);
        assert.equal(summary.termination, "exited", entry.command);
        assert.equal(
          blobs.bytesFor(summary.stdout.blob).toString("utf8"),
          entry.stdout,
          `stdout for ${JSON.stringify(entry.command)}`,
        );
        assert.equal(
          blobs.bytesFor(summary.stderr.blob).toString("utf8"),
          entry.stderr,
          `stderr for ${JSON.stringify(entry.command)}`,
        );

        // Independent reference spawn using the exact recipe.
        const reference = spawnSync(
          referenceCmd,
          [`/d /s /c "${entry.command}"`],
          {
            windowsVerbatimArguments: true,
            windowsHide: true,
            cwd: worktree.root,
            env: process.env,
            timeout: 10_000,
          },
        );
        assert.equal(reference.status, entry.exitCode, entry.command);
        assert.deepEqual(
          Buffer.from(blobs.bytesFor(summary.stdout.blob)),
          reference.stdout,
          `reference stdout for ${JSON.stringify(entry.command)}`,
        );
        assert.deepEqual(
          Buffer.from(blobs.bytesFor(summary.stderr.blob)),
          reference.stderr,
          `reference stderr for ${JSON.stringify(entry.command)}`,
        );
      }

      // Crafted metacharacter/quote inputs: observed result equals the direct
      // reference for the same string (never re-quoted).
      const craftedCommands = [
        'echo "quoted & | < > ^ % ! ()"',
        'echo "a" "b" ""',
        "echo ^\"escaped^\"",
      ];
      for (const command of craftedCommands) {
        const blobs = new FakeCommandBlobs();
        const outcome = await executor.execute(
          makeRequest(worktree.root, command, { timeoutMs: 10_000, blobs }),
        );
        const reference = spawnSync(referenceCmd, [`/d /s /c "${command}"`], {
          windowsVerbatimArguments: true,
          windowsHide: true,
          cwd: worktree.root,
          env: process.env,
          timeout: 10_000,
        });
        assert.equal(outcome.status, "finished");
        const summary = outcome.command;
        assert.ok(summary !== null);
        assert.equal(summary.exitCode, reference.status, command);
        assert.deepEqual(
          Buffer.from(blobs.bytesFor(summary.stdout.blob)),
          reference.stdout,
          `crafted reference stdout for ${JSON.stringify(command)}`,
        );
        assert.deepEqual(
          Buffer.from(blobs.bytesFor(summary.stderr.blob)),
          reference.stderr,
          `crafted reference stderr for ${JSON.stringify(command)}`,
        );
      }
    } finally {
      worktree.cleanup();
    }
  },
);
