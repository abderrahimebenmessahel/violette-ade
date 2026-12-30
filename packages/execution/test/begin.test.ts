import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  EMPTY_CONTENT_HASH,
  newUuid,
  sha256Hex,
  violetteError,
  type CommandResultSummary,
  type NormalizedCommandToolArguments,
  type StoredProposal2_1_0,
  type ToolName,
} from "@violette/contracts";
import type {
  CommandExecutionOutcome,
  CommandExecutionRequest,
  CommandExecutorPort,
} from "@violette/command-exec";
import {
  ExecutionAudit,
  ExecutionGateway,
  FileBlobStore,
  ToolProtocolFailure,
  buildProposalCore,
  computeProposalHash,
  normalizeArguments,
  verifyStoredProposal,
  type ApprovalBinding,
  type ToolEventScope,
} from "../src/index.ts";
import {
  TestHost,
  makeScope,
  makeWorkspace,
  readProjectFile,
  writeProjectFile,
} from "./helpers/fixture.ts";

function sha(text: string): string {
  return sha256Hex(Buffer.from(text, "utf8"));
}

function scope21(overrides: Partial<ToolEventScope> = {}): ToolEventScope {
  return { ...makeScope(overrides), contractVersion: "2.1.0" };
}

function makeProposalWithVersion(input: {
  scope: ToolEventScope;
  toolName: ToolName;
  args: unknown;
  contractVersion?: string;
  toolCallId?: string;
}): StoredProposal2_1_0 {
  const version = (input.contractVersion ?? input.scope.contractVersion ?? "2.0.0") as
    | "2.0.0"
    | "2.1.0";
  const normalized = normalizeArguments(input.toolName, input.args, version);
  const core = buildProposalCore({
    scope: input.scope,
    toolName: input.toolName,
    normalized,
    contractVersion: version,
  });
  const proposalHash = computeProposalHash(core);
  return {
    ...core,
    proposalHash,
    toolCallId: input.toolCallId ?? newUuid(),
    createdAt: "2026-12-14T00:00:00.000Z",
  } as unknown as StoredProposal2_1_0;
}

function approval(
  proposal: StoredProposal2_1_0,
  approvedBy: ApprovalBinding["approvedBy"] = "user",
): ApprovalBinding {
  return {
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    approvalId: `approval-${proposal.toolCallId}`,
    approvedBy,
  };
}

function commandSummary(
  overrides: Partial<CommandResultSummary> = {},
): CommandResultSummary {
  return {
    cwd: ".",
    timeoutMs: 5_000,
    shell: "sh",
    exitCode: 0,
    signal: null,
    durationMs: 12,
    timeout: false,
    termination: "exited",
    stdout: { blob: null, totalBytes: 0, truncated: false },
    stderr: { blob: null, totalBytes: 0, truncated: false },
    ...overrides,
  };
}

interface Fixture {
  workspace: Awaited<ReturnType<typeof makeWorkspace>>;
  blobs: FileBlobStore;
  host: TestHost;
  audit: ExecutionAudit;
  gateway: ExecutionGateway;
  scope: ToolEventScope;
  cleanup(): Promise<void>;
}

async function createGateway(options: {
  commandExecutor?: CommandExecutorPort;
  hooks?: { atBoundary?: (boundary: string) => void | Promise<void> };
  setup?: (workspace: Awaited<ReturnType<typeof makeWorkspace>>) => Promise<void>;
} = {}): Promise<Fixture> {
  const workspace = await makeWorkspace();
  if (options.setup !== undefined) await options.setup(workspace);
  const blobs = new FileBlobStore({ directory: workspace.blobDir });
  await blobs.init();
  const host = new TestHost(workspace.logPath);
  const audit = new ExecutionAudit();
  const gateway = new ExecutionGateway({
    projectRoot: workspace.projectRoot,
    blobs,
    host,
    audit,
    ...(options.commandExecutor === undefined
      ? {}
      : { commandExecutor: options.commandExecutor }),
    ...(options.hooks === undefined ? {} : { hooks: options.hooks as never }),
  });
  return {
    workspace,
    blobs,
    host,
    audit,
    gateway,
    scope: scope21(),
    cleanup: () => workspace.cleanup(),
  };
}

function fakeExecutor(
  outcome: (request: CommandExecutionRequest) => Promise<CommandExecutionOutcome> | CommandExecutionOutcome,
): { port: CommandExecutorPort; calls: CommandExecutionRequest[] } {
  const calls: CommandExecutionRequest[] = [];
  return {
    calls,
    port: {
      execute: async (request) => {
        calls.push(request);
        return await outcome(request);
      },
    },
  };
}

function outcomeFor(
  request: CommandExecutionRequest,
  fields: Partial<CommandExecutionOutcome> & Pick<CommandExecutionOutcome, "status">,
): CommandExecutionOutcome {
  return {
    scope: request.scope,
    targetPath: request.arguments.cwd,
    command: null,
    error: null,
    sideEffectPossible: false,
    stage: null,
    outcomeUnknownReason: null,
    ...fields,
  };
}

function rejectsProtocol(
  promise: Promise<unknown> | (() => unknown),
  code: string,
): Promise<void> {
  return assert.rejects(
    async () => (typeof promise === "function" ? promise() : await promise),
    (error: unknown) => {
      assert.ok(error instanceof ToolProtocolFailure, `expected ToolProtocolFailure, got ${String(error)}`);
      assert.equal(error.error.code, code);
      return true;
    },
  );
}

test("2.1.0 command arguments normalize, validate, and 2.0.0 rejects command", () => {
  const normalized = normalizeArguments(
    "command",
    { command: "echo hi", cwd: "./sub//dir", timeoutMs: 2_000 },
    "2.1.0",
  );
  assert.deepEqual(normalized.arguments, {
    command: "echo hi",
    cwd: "sub/dir",
    timeoutMs: 2_000,
  });
  assert.equal(normalized.baseContentHash, null);

  assert.deepEqual(
    normalizeArguments("command", { command: "true" }, "2.1.0").arguments,
    { command: "true", cwd: ".", timeoutMs: 120_000 },
  );

  const reject = (args: unknown, code = "INVALID_PARAMS"): void => {
    assert.throws(
      () => normalizeArguments("command", args, "2.1.0"),
      (error: unknown) => error instanceof ToolProtocolFailure && error.error.code === code,
    );
  };
  reject({});
  reject({ command: "" });
  reject({ command: "echo a\necho b" });
  reject({ command: "echo \u0007" });
  reject({ command: "echo ok", extra: true });
  reject({ command: "echo ok", timeoutMs: 999 });
  reject({ command: "echo ok", timeoutMs: 600_001 });
  reject({ command: "echo ok", timeoutMs: 1.5 });
  reject({ command: "echo ok", cwd: "../outside" }, "PATH_ESCAPE");
  reject({ command: "echo ok", cwd: "/abs" }, "PATH_ESCAPE");
  reject({ command: "echo ok", cwd: 5 });

  assert.throws(
    () => normalizeArguments("command", { command: "echo hi" }, "2.0.0"),
    (error: unknown) =>
      error instanceof ToolProtocolFailure && error.error.code === "TOOL_NOT_ALLOWED",
  );
});

test("verifyStoredProposal accepts a 2.1.0 command proposal and rejects 2.0.0 command", () => {
  const scope = scope21();
  const proposal = makeProposalWithVersion({
    scope,
    toolName: "command",
    args: { command: "echo hi", cwd: ".", timeoutMs: 5_000 },
  });
  assert.equal(proposal.contractVersion, "2.1.0");
  assert.equal(proposal.baseContentHash, null);
  const core = verifyStoredProposal({
    proposal,
    scope,
    toolName: "command",
    proposalHash: proposal.proposalHash,
  });
  assert.equal(core.toolName, "command");

  const legacyCore = {
    kind: "violette.tool-proposal" as const,
    contractVersion: "2.0.0",
    projectId: proposal.projectId,
    taskId: proposal.taskId,
    runId: proposal.runId,
    toolName: "command" as const,
    arguments: proposal.arguments,
    baseContentHash: null,
  };
  const legacy = {
    ...legacyCore,
    proposalHash: computeProposalHash(legacyCore as never),
    toolCallId: newUuid(),
    createdAt: "2026-12-14T00:00:00.000Z",
  } as unknown as StoredProposal2_1_0;
  assert.throws(
    () =>
      verifyStoredProposal({
        proposal: legacy,
        scope: { ...makeScope(), contractVersion: "2.0.0" },
        toolName: "command",
        proposalHash: legacy.proposalHash,
      }),
    (error: unknown) => error instanceof ToolProtocolFailure,
  );

  const wrongScopeVersion = { ...scope, contractVersion: "2.0.0" as const };
  assert.throws(
    () =>
      verifyStoredProposal({
        proposal,
        scope: wrongScopeVersion,
        toolName: "command",
        proposalHash: proposal.proposalHash,
      }),
    (error: unknown) =>
      error instanceof ToolProtocolFailure && error.error.code === "PROPOSAL_HASH_MISMATCH",
  );
});

test("begin preflight rejections return rejected without tool.started or side effects", async (t) => {
  const fixture = await createGateway({
    setup: async (workspace) => {
      await mkdir(join(workspace.projectRoot, "sub"), { recursive: true });
      await writeProjectFile(workspace, "doc.txt", "current\n");
      await writeFile(join(workspace.projectRoot, "not-dir"), "file\n", "utf8");
    },
  });
  t.after(() => fixture.cleanup());

  const stale = makeProposalWithVersion({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "next\n", baseContentHash: sha("old\n") },
  });
  const staleResult = await fixture.gateway.begin({
    scope: { ...fixture.scope, commandId: newUuid() },
    toolCallId: stale.toolCallId,
    proposalHash: stale.proposalHash,
    proposal: stale,
    approval: approval(stale, "user"),
  });
  assert.equal(staleResult.status, "rejected");
  if (staleResult.status === "rejected") {
    assert.equal(staleResult.error.code, "STALE_BASE");
    assert.equal(staleResult.stage, "preflight");
    assert.equal(staleResult.sideEffectPossible, false);
  }
  assert.equal(await readProjectFile(fixture.workspace, "doc.txt"), "current\n");
  assert.equal(fixture.host.started.length, 0);

  const missingRead = makeProposalWithVersion({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "missing.txt" },
  });
  const missingResult = await fixture.gateway.begin({
    scope: { ...fixture.scope, commandId: newUuid() },
    toolCallId: missingRead.toolCallId,
    proposalHash: missingRead.proposalHash,
    proposal: missingRead,
    approval: approval(missingRead, "policy"),
  });
  assert.equal(missingResult.status, "rejected");
  if (missingResult.status === "rejected") assert.equal(missingResult.error.code, "TARGET_NOT_FILE");

  const pastEof = makeProposalWithVersion({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "doc.txt", offset: 999 },
  });
  const pastResult = await fixture.gateway.begin({
    scope: { ...fixture.scope, commandId: newUuid() },
    toolCallId: pastEof.toolCallId,
    proposalHash: pastEof.proposalHash,
    proposal: pastEof,
    approval: approval(pastEof, "policy"),
  });
  assert.equal(pastResult.status, "rejected");
  if (pastResult.status === "rejected") assert.equal(pastResult.error.code, "INVALID_PARAMS");

  // Command preflight: missing cwd, file-as-cwd, escape link.
  const executor = fakeExecutor((request) =>
    outcomeFor(request, { status: "finished", command: commandSummary(), sideEffectPossible: true }),
  );
  const commandFixture = await createGateway({ commandExecutor: executor.port });
  t.after(() => commandFixture.cleanup());
  await mkdir(join(commandFixture.workspace.projectRoot, "sub"), { recursive: true });
  await writeFile(join(commandFixture.workspace.projectRoot, "not-dir"), "x", "utf8");
  await mkdir(join(commandFixture.workspace.outsideRoot, "outside"), { recursive: true });
  await symlink(
    join(commandFixture.workspace.outsideRoot, "outside"),
    join(commandFixture.workspace.projectRoot, "escape"),
    process.platform === "win32" ? "junction" : "dir",
  );
  for (const [cwd, expected] of [
    ["missing", "INVALID_PARAMS"],
    ["not-dir", "TARGET_NOT_FILE"],
    ["escape", "PATH_ESCAPE"],
  ] as const) {
    const proposal = makeProposalWithVersion({
      scope: commandFixture.scope,
      toolName: "command",
      args: { command: "echo hi", cwd, timeoutMs: 5_000 },
    });
    const result = await commandFixture.gateway.begin({
      scope: { ...commandFixture.scope, commandId: newUuid() },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: approval(proposal, "user"),
    });
    assert.equal(result.status, "rejected", cwd);
    if (result.status === "rejected") {
      assert.equal(result.error.code, expected, cwd);
      assert.equal(result.stage, "preflight");
      assert.equal(result.sideEffectPossible, false);
    }
  }
  assert.equal(executor.calls.length, 0);
  assert.equal(commandFixture.host.started.length, 0);
});

test("begin read/write start returns payload and run executes outside the host callbacks", async (t) => {
  const fixture = await createGateway({
    setup: async (workspace) => {
      await writeProjectFile(workspace, "doc.txt", "base\n");
    },
  });
  t.after(() => fixture.cleanup());

  const read = makeProposalWithVersion({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "doc.txt" },
  });
  const readStarted = await fixture.gateway.begin({
    scope: { ...fixture.scope, commandId: newUuid() },
    toolCallId: read.toolCallId,
    proposalHash: read.proposalHash,
    proposal: read,
    approval: approval(read, "policy"),
  });
  assert.equal(readStarted.status, "started");
  if (readStarted.status !== "started") throw new Error("expected started");
  assert.equal(readStarted.started.toolName, "read");
  assert.equal(readStarted.started.baseContentHash, null);
  assert.equal(fixture.host.started.length, 0);
  const readOutcome = await readStarted.run(new AbortController().signal);
  assert.equal(readOutcome.terminal.type, "tool.finished");
  if (readOutcome.terminal.type === "tool.finished") {
    assert.equal(readOutcome.terminal.payload.verification, "read_completed");
    assert.ok(readOutcome.terminal.payload.result !== null);
  }
  assert.equal(readOutcome.result.status, "succeeded");
  assert.equal(fixture.host.finished.length, 0);

  const write = makeProposalWithVersion({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "next\n", baseContentHash: sha("base\n") },
  });
  const writeStarted = await fixture.gateway.begin({
    scope: { ...fixture.scope, commandId: newUuid() },
    toolCallId: write.toolCallId,
    proposalHash: write.proposalHash,
    proposal: write,
    approval: approval(write, "user"),
  });
  assert.equal(writeStarted.status, "started");
  if (writeStarted.status !== "started") throw new Error("expected started");
  assert.equal(writeStarted.started.toolName, "write");
  assert.equal(writeStarted.started.baseContentHash, sha("base\n"));
  assert.equal(writeStarted.started.plannedPostContentHash, sha("next\n"));
  assert.ok(writeStarted.started.preImageRef !== null);
  assert.ok(writeStarted.started.tempFileName !== null);
  assert.equal(fixture.host.started.length, 0);
  await writeStarted.run(new AbortController().signal);
  assert.equal(await readProjectFile(fixture.workspace, "doc.txt"), "next\n");
  assert.equal(fixture.host.finished.length, 0);

  // Preflight failure: a directory junction resolving outside is PATH_ESCAPE.
  await writeFile(join(fixture.workspace.outsideRoot, "outside-file.txt"), "secret\n", "utf8");
  await symlink(
    fixture.workspace.outsideRoot,
    join(fixture.workspace.projectRoot, "escape-dir"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const escapeRead = makeProposalWithVersion({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "escape-dir/outside-file.txt" },
  });
  const escapeResult = await fixture.gateway.begin({
    scope: { ...fixture.scope, commandId: newUuid() },
    toolCallId: escapeRead.toolCallId,
    proposalHash: escapeRead.proposalHash,
    proposal: escapeRead,
    approval: approval(escapeRead, "policy"),
  });
  assert.equal(escapeResult.status, "rejected");
  if (escapeResult.status === "rejected") assert.equal(escapeResult.error.code, "PATH_ESCAPE");
});

test("begin write race after started yields a pre_start failure and preserves the target", async (t) => {
  let fixture!: Fixture;
  fixture = await createGateway({
    setup: async (workspace) => {
      await writeProjectFile(workspace, "doc.txt", "base\n");
    },
    hooks: {
      atBoundary: async (boundary: string) => {
        if (boundary === "before_revalidate") {
          await writeProjectFile(fixture.workspace, "doc.txt", "raced\n");
        }
      },
    },
  });
  t.after(() => fixture.cleanup());

  const write = makeProposalWithVersion({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "next\n", baseContentHash: sha("base\n") },
  });
  const started = await fixture.gateway.begin({
    scope: { ...fixture.scope, commandId: newUuid() },
    toolCallId: write.toolCallId,
    proposalHash: write.proposalHash,
    proposal: write,
    approval: approval(write, "user"),
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") throw new Error("expected started");
  const outcome = await started.run(new AbortController().signal);
  assert.equal(outcome.terminal.type, "tool.failed");
  if (outcome.terminal.type === "tool.failed") {
    assert.equal(outcome.terminal.payload.error.code, "STALE_BASE");
    assert.equal(outcome.terminal.payload.stage, "pre_start");
    assert.equal(outcome.terminal.payload.sideEffectPossible, false);
  }
  assert.equal(outcome.result.status, "failed");
  assert.equal(await readProjectFile(fixture.workspace, "doc.txt"), "raced\n");
});

test("command begin delegates to the executor with progress/abort and maps outcomes", async (t) => {
  const progressObserved: Array<{ channel: string; chunkSeq: number; message: string }> = [];
  const executor = fakeExecutor(async (request) => {
    const put = await request.blobs.put(Buffer.from("out\n", "utf8"));
    assert.match(put.ref, /^[0-9a-f]{64}$/);
    assert.match(put.hash, /^[0-9a-f]{64}$/);
    request.onProgress?.({ channel: "stdout", chunkSeq: 1, message: "out" });
    return outcomeFor(request, {
      status: "finished",
      command: commandSummary({
        exitCode: 7,
        stdout: { blob: put, totalBytes: 4, truncated: false },
      }),
      sideEffectPossible: true,
    });
  });
  const fixture = await createGateway({
    commandExecutor: executor.port,
    setup: async (workspace) => {
      await mkdir(join(workspace.projectRoot, "sub"), { recursive: true });
    },
  });
  t.after(() => fixture.cleanup());
  const command = makeProposalWithVersion({
    scope: fixture.scope,
    toolName: "command",
    args: { command: "echo hi", cwd: "sub", timeoutMs: 5_000 },
  });
  const started = await fixture.gateway.begin({
    scope: { ...fixture.scope, commandId: newUuid() },
    toolCallId: command.toolCallId,
    proposalHash: command.proposalHash,
    proposal: command,
    approval: approval(command, "user"),
  });
  assert.equal(started.status, "started");
  if (started.status !== "started") throw new Error("expected started");
  assert.equal(started.started.toolName, "command");
  assert.equal(started.started.targetPath, "sub");
  assert.equal(started.started.baseContentHash, null);
  assert.equal(started.started.preImageRef, null);
  assert.equal(started.started.tempFileName, null);
  assert.equal(executor.calls.length, 0, "no execution before run()");

  const controller = new AbortController();
  const outcome = await started.run(controller.signal, {
    publish: (chunk) => progressObserved.push(chunk),
  });
  assert.equal(executor.calls.length, 1);
  const request = executor.calls[0]!;
  assert.deepEqual(request.scope, {
    projectId: fixture.scope.projectId,
    taskId: fixture.scope.taskId,
    runId: fixture.scope.runId,
    commandId: started.started.commandId,
    toolCallId: command.toolCallId,
  });
  assert.equal(request.arguments.command, "echo hi");
  assert.equal(request.arguments.cwd, "sub");
  assert.equal(request.arguments.timeoutMs, 5_000);
  assert.equal(request.signal, controller.signal);
  assert.deepEqual(progressObserved, [{ channel: "stdout", chunkSeq: 1, message: "out" }]);
  assert.equal(outcome.terminal.type, "tool.finished");
  if (outcome.terminal.type === "tool.finished") {
    assert.equal(outcome.terminal.payload.toolName, "command");
    assert.equal(outcome.terminal.payload.verification, "process_exit_observed");
    assert.equal(outcome.terminal.payload.command?.exitCode, 7);
    assert.equal(outcome.terminal.payload.command?.termination, "exited");
  }
  assert.equal(outcome.result.status, "succeeded");
  assert.equal(outcome.result.command?.exitCode, 7);
  assert.equal(fixture.host.started.length, 0);
  assert.equal(fixture.host.finished.length, 0);
});

test("command outcome mapping: timeout/cancel/spawn/internal failed and kill_failed unknown", async (t) => {
  const cases: Array<{
    name: string;
    outcome: (request: CommandExecutionRequest) => CommandExecutionOutcome;
    terminal: "tool.failed" | "tool.outcome_unknown";
    code?: string;
    stage?: string;
    sideEffectPossible?: boolean;
    resultStatus: string;
  }> = [
    {
      name: "timeout",
      outcome: (request) =>
        outcomeFor(request, {
          status: "failed",
          command: commandSummary({
            exitCode: null,
            termination: "timed_out",
            timeout: true,
            durationMs: 5_000,
          }),
          error: violetteError("COMMAND_TIMEOUT", "command timed out"),
          sideEffectPossible: true,
          stage: "post_start",
        }),
      terminal: "tool.failed",
      code: "COMMAND_TIMEOUT",
      stage: "post_start",
      sideEffectPossible: true,
      resultStatus: "failed",
    },
    {
      name: "cancelled",
      outcome: (request) =>
        outcomeFor(request, {
          status: "failed",
          command: commandSummary({
            exitCode: null,
            termination: "cancelled",
            timeout: false,
          }),
          error: violetteError("COMMAND_CANCELLED", "command was cancelled"),
          sideEffectPossible: true,
          stage: "post_start",
        }),
      terminal: "tool.failed",
      code: "COMMAND_CANCELLED",
      stage: "post_start",
      sideEffectPossible: true,
      resultStatus: "failed",
    },
    {
      name: "spawn_failed",
      outcome: (request) =>
        outcomeFor(request, {
          status: "failed",
          command: commandSummary({
            exitCode: null,
            termination: "spawn_failed",
            timeout: false,
            durationMs: 0,
          }),
          error: violetteError("COMMAND_SPAWN_FAILED", "spawn failed"),
          sideEffectPossible: false,
          stage: "pre_start",
        }),
      terminal: "tool.failed",
      code: "COMMAND_SPAWN_FAILED",
      stage: "pre_start",
      sideEffectPossible: false,
      resultStatus: "failed",
    },
    {
      name: "post_start internal",
      outcome: (request) =>
        outcomeFor(request, {
          status: "failed",
          command: commandSummary({
            stdout: { blob: null, totalBytes: 4, truncated: true },
          }),
          error: violetteError("INTERNAL_ERROR", "output persistence failed"),
          sideEffectPossible: true,
          stage: "post_start",
        }),
      terminal: "tool.failed",
      code: "INTERNAL_ERROR",
      stage: "post_start",
      sideEffectPossible: true,
      resultStatus: "failed",
    },
    {
      name: "kill_failed",
      outcome: (request) =>
        outcomeFor(request, {
          status: "outcome_unknown",
          outcomeUnknownReason: "kill_failed",
          sideEffectPossible: true,
        }),
      terminal: "tool.outcome_unknown",
      resultStatus: "outcome_unknown",
    },
  ];

  for (const entry of cases) {
    const executor = fakeExecutor(entry.outcome);
    const fixture = await createGateway({ commandExecutor: executor.port });
    t.after(() => fixture.cleanup());
    const proposal = makeProposalWithVersion({
      scope: fixture.scope,
      toolName: "command",
      args: { command: "echo hi", cwd: ".", timeoutMs: 5_000 },
    });
    const started = await fixture.gateway.begin({
      scope: { ...fixture.scope, commandId: newUuid() },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: approval(proposal, "user"),
    });
    assert.equal(started.status, "started", entry.name);
    if (started.status !== "started") continue;
    const outcome = await started.run(new AbortController().signal);
    assert.equal(executor.calls.length, 1, entry.name);
    assert.equal(outcome.terminal.type, entry.terminal, entry.name);
    assert.equal(outcome.result.status, entry.resultStatus, entry.name);
    if (entry.terminal === "tool.failed" && outcome.terminal.type === "tool.failed") {
      assert.equal(outcome.terminal.payload.error.code, entry.code, entry.name);
      assert.equal(outcome.terminal.payload.stage, entry.stage, entry.name);
      assert.equal(
        outcome.terminal.payload.sideEffectPossible,
        entry.sideEffectPossible,
        entry.name,
      );
    }
    if (entry.terminal === "tool.outcome_unknown" && outcome.terminal.type === "tool.outcome_unknown") {
      assert.equal(outcome.terminal.payload.reason, "kill_failed", entry.name);
      assert.deepEqual(outcome.terminal.payload.evidence, {
        targetPath: ".",
        baseContentHash: null,
        plannedPostContentHash: null,
        observedContentHash: null,
        tempPresent: false,
        preImageRef: null,
      });
      assert.equal(outcome.result.error, null);
      assert.equal(outcome.result.command, null);
    }
  }
});

test("begin throws proposal/approval mismatches with no tool event", async (t) => {
  const executor = fakeExecutor((request) =>
    outcomeFor(request, { status: "finished", command: commandSummary(), sideEffectPossible: true }),
  );
  const fixture = await createGateway({ commandExecutor: executor.port });
  t.after(() => fixture.cleanup());
  const proposal = makeProposalWithVersion({
    scope: fixture.scope,
    toolName: "command",
    args: { command: "echo hi" },
  });
  await rejectsProtocol(
    fixture.gateway.begin({
      scope: { ...fixture.scope, commandId: newUuid() },
      toolCallId: proposal.toolCallId,
      proposalHash: "0".repeat(64),
      proposal,
      approval: approval(proposal, "user"),
    }),
    "PROPOSAL_HASH_MISMATCH",
  );
  await rejectsProtocol(
    fixture.gateway.begin({
      scope: { ...fixture.scope, commandId: newUuid() },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: approval(proposal, "policy"),
    }),
    "TOOL_NOT_APPROVED",
  );
  await rejectsProtocol(
    fixture.gateway.begin({
      scope: { ...fixture.scope, commandId: newUuid() },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: { ...approval(proposal, "user"), toolCallId: newUuid() },
    }),
    "APPROVAL_MISMATCH",
  );
  assert.equal(executor.calls.length, 0);
});
