import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createComposition } from "../dist/a6/index.js";
import { buildRuntimeComposition } from "../dist/index.js";

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const COMMAND_TEXT = "node -e \"process.stdout.write('command-ok')\"";
const WAIT_COMMAND = (file) =>
  `node -e "require('fs').writeFileSync('${file}','1');setTimeout(function(){},30000)"`;

function eventsOfType(events, type) {
  return events.filter((event) => event.type === type);
}

async function waitFor(predicate, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function summaryFor(request, blob) {
  return {
    cwd: request.arguments.cwd,
    timeoutMs: request.arguments.timeoutMs,
    shell: process.platform === "win32" ? "cmd.exe" : "sh",
    exitCode: 0,
    signal: null,
    durationMs: 7,
    timeout: false,
    termination: "exited",
    stdout: { blob, totalBytes: 6, truncated: false },
    stderr: { blob: null, totalBytes: 0, truncated: false },
  };
}

async function withSystem(options, work) {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-cmd-composition-"));
  const storage = `${dir}-storage`;
  const composition = createComposition({ workspaceRoot: WORKSPACE });
  const target = composition.createTarget();
  let system = null;
  try {
    system = await target.create({ dir, ...options });
    return await work({ system, dir, target, composition });
  } finally {
    await system?.dispose().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(storage, { recursive: true, force: true }).catch(() => undefined);
  }
}

test("A6 real target exposes 2.1 command capability while preserving the 2.0.0 default", async () => {
  const composition = createComposition({ workspaceRoot: WORKSPACE });
  const target = composition.createTarget();
  assert.equal(target.capabilities.command, true);
  assert.deepEqual(target.contractVersions, ["2.0.0", "2.1.0"]);
  await withSystem({}, async ({ system, dir }) => {
    await system.startTask({ objective: "default version", message: "hello" });
    const events = await system.events();
    assert.equal(eventsOfType(events, "run.started")[0]?.schemaVersion, "2.0.0");
    await assert.rejects(
      system.propose({
        toolName: "command",
        args: { command: "echo nope" },
      }),
      (error) => error.code === "TOOL_NOT_ALLOWED",
    );
    const after = await system.events();
    assert.equal(eventsOfType(after, "tool.proposed").length, 0);
    assert.equal(dir.length > 0, true);
  });
});

test("real 2.1.0 command flow: propose, approval summary, execute, projection, complete, all rows stamped 2.1.0", async () => {
  await withSystem({ contractVersion: "2.1.0" }, async ({ system, dir }) => {
    await system.startTask({ objective: "command", message: "run the command" });
    let events = await system.events();
    const runStarted = eventsOfType(events, "run.started")[0];
    assert.equal(runStarted?.schemaVersion, "2.1.0");
    const runId = runStarted?.runId;
    assert.equal(typeof runId, "string");

    const proposal = await system.propose({
      toolName: "command",
      args: { command: COMMAND_TEXT, cwd: ".", timeoutMs: 30_000 },
    });
    assert.equal(proposal.state, "awaiting_approval");
    assert.equal(proposal.targetPath, ".");
    assert.equal(proposal.toolName, "command");

    events = await system.events();
    const proposed = eventsOfType(events, "tool.proposed")[0];
    assert.equal(proposed?.schemaVersion, "2.1.0");
    assert.equal(proposed?.payload.targetPath, ".");
    assert.equal(proposed?.payload.baseContentHash, null);
    assert.equal(proposed?.payload.origin, "host");
    const approvalRequested = eventsOfType(events, "tool.approval_requested")[0];
    assert.equal(
      approvalRequested?.payload.summary,
      "command (cwd: ., timeoutMs: 30000)",
    );
    assert.equal(JSON.stringify(events).includes("command-ok"), false);

    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    const executed = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
    });
    assert.equal(executed.status, "succeeded");
    assert.equal(executed.toolName, "command");
    assert.equal(executed.command?.exitCode, 0);
    assert.equal(executed.command?.termination, "exited");
    assert.equal(executed.command?.timeout, false);
    assert.equal(executed.command?.durationMs >= 0, true);
    assert.ok(executed.command?.stdout.blob?.ref);
    assert.equal(executed.command?.stdout.totalBytes > 0, true);

    events = await system.events();
    const started = eventsOfType(events, "tool.started")[0];
    assert.equal(started?.schemaVersion, "2.1.0");
    assert.equal(started?.payload.toolName, "command");
    assert.equal(started?.payload.baseContentHash, null);
    assert.equal(started?.payload.preImageRef, null);
    assert.equal(started?.payload.tempFileName, null);
    const finished = eventsOfType(events, "tool.finished")[0];
    assert.equal(finished?.schemaVersion, "2.1.0");
    assert.equal(finished?.payload.verification, "process_exit_observed");
    assert.equal(finished?.payload.command?.exitCode, 0);
    assert.equal(JSON.stringify(events).includes("command-ok"), false);

    const blobPath = path.join(dir, ".violette", "blobs", executed.command.stdout.blob.ref);
    const raw = await readFile(blobPath, "utf8");
    assert.equal(raw, "command-ok");

    for (const event of events) {
      if (event.runId === runId) {
        assert.equal(event.schemaVersion, "2.1.0", event.type);
      }
    }
    assert.equal(eventsOfType(events, "tool.approved")[0]?.payload.approvedBy, "user");
    await system.completeRun();
    assert.equal(system.runState(), "completed");
  });
});

test("real 2.1.0 command preflight rejection produces tool.failed preflight with no tool.started", async () => {
  await withSystem({ contractVersion: "2.1.0" }, async ({ system }) => {
    await system.startTask({ objective: "bad cwd", message: "run" });
    const proposal = await system.propose({
      toolName: "command",
      args: { command: "echo nope", cwd: "missing-dir", timeoutMs: 30_000 },
    });
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    const executed = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
    });
    assert.equal(executed.status, "failed");
    assert.equal(executed.error?.code, "INVALID_PARAMS");
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.started").length, 0);
    const failed = eventsOfType(events, "tool.failed")[0];
    assert.equal(failed?.schemaVersion, "2.1.0");
    assert.equal(failed?.payload.error.code, "INVALID_PARAMS");
    assert.equal(failed?.payload.stage, "preflight");
    assert.equal(failed?.payload.sideEffectPossible, false);
    assert.equal(failed?.payload.command, null);
  });
});

test("real 2.1.0 command cancellation kills the tree and terminalizes the run once", async () => {
  await withSystem({ contractVersion: "2.1.0" }, async ({ system }) => {
    await system.startTask({ objective: "cancel", message: "run long command" });
    const proposal = await system.propose({
      toolName: "command",
      args: { command: WAIT_COMMAND("started.txt"), cwd: ".", timeoutMs: 30_000 },
    });
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    const executePromise = system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
    });
    await waitFor(
      async () => (await system.readFile("started.txt")) !== null,
      15_000,
      "command start marker",
    );
    const cancelCommandId = "9f9f9f9f-9f9f-4f9f-8f9f-9f9f9f9f9f9f";
    const cancelled = await system.cancel({
      reason: "stop command",
      commandId: cancelCommandId,
      contractVersion: "2.1.0",
    });
    const executed = await executePromise;
    assert.equal(cancelled.stage, "tool");
    assert.equal(executed.status, "failed");
    assert.equal(executed.error?.code, "COMMAND_CANCELLED");
    assert.equal(executed.command?.termination, "cancelled");
    assert.equal(executed.command?.exitCode, null);
    assert.equal(system.runState(), "cancelled");
    const events = await system.events();
    const failed = eventsOfType(events, "tool.failed")[0];
    assert.equal(failed?.schemaVersion, "2.1.0");
    assert.equal(failed?.payload.stage, "post_start");
    assert.equal(failed?.payload.sideEffectPossible, true);
    assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
    assert.equal(eventsOfType(events, "run.cancelled").length, 1);
    const terminalIndex = events.findIndex((event) => event.type === "run.cancelled");
    const after = events
      .slice(terminalIndex + 1)
      .filter((event) => /^(provider|tool|run)\./.test(event.type));
    assert.deepEqual(after, []);
  });
});

test("composition with an injected deterministic executor publishes tool.progress and command results", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "violette-cmd-injected-"));
  const projectRoot = path.join(root, "project");
  const storageRoot = path.join(root, "storage");
  const canonDir = path.join(storageRoot, "canon");
  const blobDir = path.join(storageRoot, "blobs");
  for (const directory of [projectRoot, canonDir, blobDir]) {
    await mkdir(directory, { recursive: true });
  }
  const calls = [];
  const commandExecutor = {
    async execute(request) {
      calls.push(request);
      const bytes = Buffer.from("injected-output\n", "utf8");
      const stored = await request.blobs.put(bytes);
      request.onProgress?.({ channel: "stdout", chunkSeq: 1, message: "injected" });
      return {
        scope: request.scope,
        targetPath: request.arguments.cwd,
        status: "finished",
        command: summaryFor(request, stored),
        error: null,
        sideEffectPossible: true,
        stage: null,
        outcomeUnknownReason: null,
      };
    },
  };
  const { composition, streams } = buildRuntimeComposition({ commandExecutor });
  let runtime = null;
  try {
    runtime = await composition.open({
      storageRoot,
      canonDir,
      blobDir,
      projectRoot,
      scope: { projectId: "cmd-project", taskId: "cmd-task", branchId: "main" },
      repair: null,
      leaseOverride: null,
      provider: null,
      maxFrameBytes: 1024 * 1024,
      subscriptionQueue: 512,
    });
    const frames = [];
    streams.subscribe((frame) => frames.push(frame));
    await runtime.core.startTask({
      objective: "injected",
      message: "run",
      contractVersion: "2.1.0",
    });
    const proposal = await runtime.core.propose({
      toolName: "command",
      args: { command: "echo injected", cwd: ".", timeoutMs: 30_000 },
      contractVersion: "2.1.0",
    });
    await runtime.core.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
      contractVersion: "2.1.0",
    });
    const executed = await runtime.core.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(executed.status, "succeeded");
    assert.equal(executed.command?.exitCode, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].worktreeRoot.length > 0, true);
    assert.equal(calls[0].arguments.cwd, ".");
    const progress = frames.filter((frame) => frame.type === "tool.progress");
    assert.equal(progress.length, 1);
    assert.equal(progress[0].schemaVersion, "2.1.0");
    assert.equal(progress[0].durable, false);
    assert.equal(progress[0].payload.toolCallId, proposal.toolCallId);
    assert.equal(progress[0].payload.channel, "stdout");
    assert.equal(progress[0].payload.chunkSeq, 1);
    assert.equal(progress[0].payload.message, "injected");
  } finally {
    await runtime?.dispose().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
