import assert from "node:assert/strict";
import test from "node:test";
import { MultiTaskUiController } from "../src/browser/task-ui-controller";
import {
  buildCommandApprovalCardView,
  type CommandProposalDetail,
  type CommandProposalReadResult,
} from "../src/common/command-view-model";
import { createFakeBackend } from "./task-fake-backend";
import { PROJECT_ID, RUN_STARTED_PAYLOAD, makeTask } from "./task-fixtures";

const HASH = "b".repeat(64);
const REF = "c".repeat(64);
const CREATED_AT = "2026-12-24T10:00:00.000Z";

function detail(overrides: Partial<CommandProposalDetail> = {}): CommandProposalDetail {
  return {
    taskId: "task-a",
    toolCallId: "tool-1",
    proposalHash: HASH,
    toolName: "command",
    contractVersion: "2.1.0",
    normalizedArguments: { command: "echo hi", cwd: ".", timeoutMs: 120_000 },
    baseContentHash: null,
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function proposedPayload(overrides: Record<string, unknown> = {}) {
  return {
    toolCallId: "tool-1",
    providerToolCallId: "provider-1",
    origin: "provider",
    toolName: "command",
    proposalHash: HASH,
    proposalRef: REF,
    targetPath: ".",
    baseContentHash: null,
    argumentsBytes: 20,
    ...overrides,
  };
}

function approvalPayload(overrides: Record<string, unknown> = {}) {
  return {
    toolCallId: "tool-1",
    proposalHash: HASH,
    summary: "command (cwd: ., timeoutMs: 120000)",
    expiresAt: null,
    ...overrides,
  };
}

function startedPayload() {
  return {
    toolCallId: "tool-1",
    commandId: "cmd-1",
    toolName: "command",
    proposalHash: HASH,
    targetPath: ".",
    baseContentHash: null,
    plannedPostContentHash: null,
    preImageRef: null,
    tempFileName: null,
    raceDoctrine:
      "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas",
  };
}

function finishedPayload(command?: Record<string, unknown>) {
  return {
    toolCallId: "tool-1",
    commandId: "cmd-1",
    toolName: "command",
    proposalHash: HASH,
    targetPath: ".",
    postContentHash: null,
    result: null,
    read: null,
    patch: null,
    directorySync: "not_applicable",
    verification: "process_exit_observed",
    command:
      command ?? {
        cwd: ".",
        timeoutMs: 120_000,
        shell: "cmd.exe",
        exitCode: 0,
        signal: null,
        durationMs: 5,
        timeout: false,
        termination: "exited",
        stdout: { blob: null, totalBytes: 0, truncated: false },
        stderr: { blob: null, totalBytes: 0, truncated: false },
      },
  };
}

async function setup(
  options: Parameters<typeof createFakeBackend>[0] = {},
): Promise<{
  fake: ReturnType<typeof createFakeBackend>;
  controller: MultiTaskUiController;
}> {
  const task = makeTask({
    taskId: "task-a",
    contractVersion: "2.1.0",
    platform: "win32",
  });
  const fake = createFakeBackend({
    tasks: [task],
    selectedTaskId: "task-a",
    ...options,
  });
  const controller = new MultiTaskUiController({ service: fake.service });
  assert.equal(await controller.initialize(), "multi");
  await controller.whenIdle();
  return { fake, controller };
}

function deliverPendingCommand(
  fake: ReturnType<typeof createFakeBackend>,
  controller: MultiTaskUiController,
): void {
  const started = fake.emit(
    "task-a",
    "run.started",
    RUN_STARTED_PAYLOAD,
    { runId: "run-1", schemaVersion: "2.1.0" },
  );
  controller.deliverTaskEvent("task-a", started);
  const proposed = fake.emit(
    "task-a",
    "tool.proposed",
    proposedPayload(),
    { runId: "run-1", schemaVersion: "2.1.0" },
  );
  controller.deliverTaskEvent("task-a", proposed);
  const requested = fake.emit(
    "task-a",
    "tool.approval_requested",
    approvalPayload(),
    { runId: "run-1", schemaVersion: "2.1.0" },
  );
  controller.deliverTaskEvent("task-a", requested);
}

test("command proposal reader is selected-task scoped and sends no caller taskId", async () => {
  let result: CommandProposalReadResult = { ok: true, detail: detail(), proposalRef: REF };
  const { fake, controller } = await setup({
    commandProposalImpl: input => {
      assert.deepEqual(Object.keys(input).sort(), [
        "expectedProposalHash",
        "proposalRef",
        "toolCallId",
      ]);
      return result;
    },
  });
  deliverPendingCommand(fake, controller);
  await controller.ensureCommandProposal("task-a", {
    toolCallId: "tool-1",
    proposalHash: HASH,
    proposalRef: REF,
  });
  assert.equal(fake.calls.getCommandProposal.length, 1);
  assert.deepEqual(fake.calls.getCommandProposal[0], {
    toolCallId: "tool-1",
    proposalRef: REF,
    expectedProposalHash: HASH,
  });
  const state = controller.commandProposalState("task-a", "tool-1", HASH);
  assert.equal(state?.status, "verified");
  assert.equal(state?.detail?.normalizedArguments.command, "echo hi");

  // Dedupe: a second ensure does not re-read the same verified proposal.
  await controller.ensureCommandProposal("task-a", {
    toolCallId: "tool-1",
    proposalHash: HASH,
    proposalRef: REF,
  });
  assert.equal(fake.calls.getCommandProposal.length, 1);

  // Another task is refused locally; no backend read happens for it.
  await controller.ensureCommandProposal("task-b", {
    toolCallId: "tool-1",
    proposalHash: HASH,
    proposalRef: REF,
  });
  assert.equal(fake.calls.getCommandProposal.length, 1);
  assert.equal(controller.commandProposalState("task-b", "tool-1", HASH), undefined);

  // A malformed ref is refused before any backend call.
  await controller.ensureCommandProposal("task-a", {
    toolCallId: "tool-2",
    proposalHash: HASH,
    proposalRef: "../escape",
  });
  assert.equal(fake.calls.getCommandProposal.length, 1);
  assert.equal(
    controller.commandProposalState("task-a", "tool-2", HASH)?.error?.code,
    "PATH_ESCAPE",
  );
  void result;
});

test("command proposal state maps missing/mismatched blobs and rejects cross-task details", async () => {
  let response: CommandProposalReadResult = {
    ok: false,
    error: { code: "PROPOSAL_NOT_FOUND", message: "missing" },
  };
  const { controller } = await setup({ commandProposalImpl: () => response });
  await controller.ensureCommandProposal("task-a", {
    toolCallId: "tool-1",
    proposalHash: HASH,
    proposalRef: REF,
  });
  let state = controller.commandProposalState("task-a", "tool-1", HASH);
  assert.equal(state?.status, "missing");
  assert.equal(state?.error?.code, "PROPOSAL_NOT_FOUND");

  // Reset by constructing a fresh controller with hash-mismatch.
  const mismatch = await setup({
    commandProposalImpl: () => ({
      ok: false,
      error: { code: "PROPOSAL_HASH_MISMATCH", message: "tampered" },
    }),
  });
  await mismatch.controller.ensureCommandProposal("task-a", {
    toolCallId: "tool-1",
    proposalHash: HASH,
    proposalRef: REF,
  });
  state = mismatch.controller.commandProposalState("task-a", "tool-1", HASH);
  assert.equal(state?.status, "hash_mismatch");
  assert.equal(state?.error?.code, "PROPOSAL_HASH_MISMATCH");

  // A compromised backend returning another task's detail is rejected.
  const cross = await setup({
    commandProposalImpl: () => ({
      ok: true,
      detail: detail({ taskId: "task-b" }),
      proposalRef: REF,
    }),
  });
  await cross.controller.ensureCommandProposal("task-a", {
    toolCallId: "tool-1",
    proposalHash: HASH,
    proposalRef: REF,
  });
  state = cross.controller.commandProposalState("task-a", "tool-1", HASH);
  assert.equal(state?.status, "hash_mismatch");
  assert.equal(state?.error?.code, "PROPOSAL_HASH_MISMATCH");
  void response;
});

test("command approve requires verified proposal detail while deny remains possible; decide->execute flow is preserved", async () => {
  const missing = await setup();
  deliverPendingCommand(missing.fake, missing.controller);
  const missingCard = buildCommandApprovalCardView({
    taskId: "task-a",
    approval: { toolCallId: "tool-1", proposalHash: HASH, proposalRef: REF },
    worktreePath: "C:/work/task-a",
    platform: "win32",
    state: { status: "missing", error: { code: "PROPOSAL_NOT_FOUND", message: "absent" } },
  });
  const denied = await missing.controller.decideCommandTool("task-a", missingCard, "approve");
  assert.equal(denied, null);
  assert.equal(missing.fake.calls.decideTool.length, 0);
  assert.match(missing.controller.taskError("task-a") ?? "", /PROPOSAL_NOT_FOUND/);

  // Deny remains possible for an unverifiable proposal under the exact binding.
  const deniedOutcome = await missing.controller.decideCommandTool(
    "task-a",
    missingCard,
    "deny",
  );
  assert.equal(deniedOutcome?.ok, true);
  assert.equal(missing.fake.calls.decideTool.length, 1);
  assert.equal(missing.fake.calls.decideTool[0]?.decision, "deny");

  const verified = await setup({
    commandProposalImpl: () => ({ ok: true, detail: detail(), proposalRef: REF }),
  });
  deliverPendingCommand(verified.fake, verified.controller);
  await verified.controller.ensureCommandProposal("task-a", {
    toolCallId: "tool-1",
    proposalHash: HASH,
    proposalRef: REF,
  });
  const card = buildCommandApprovalCardView({
    taskId: "task-a",
    approval: {
      toolCallId: "tool-1",
      proposalHash: HASH,
      proposalRef: REF,
      summary: "command (cwd: ., timeoutMs: 120000)",
      targetPath: ".",
    },
    worktreePath: "C:/work/task-a",
    platform: "win32",
    state: verified.controller.commandProposalState("task-a", "tool-1", HASH),
  });
  assert.equal(card.canDecide, true);
  const approved = await verified.controller.decideCommandTool("task-a", card, "approve");
  assert.equal(approved?.ok, true);
  assert.equal(verified.fake.calls.decideTool.length, 1);
  assert.deepEqual(verified.fake.calls.decideTool[0], {
    taskId: "task-a",
    toolCallId: "tool-1",
    proposalHash: HASH,
    baseContentHash: null,
    decision: "approve",
    reason: null,
  });
});

test("command output reader is requested once after durable completion and cached", async () => {
  const { fake, controller } = await setup({
    commandOutputImpl: () => ({
      ok: true,
      stdout: { text: "out", truncated: false, redacted: false },
      stderr: null,
    }),
  });
  deliverPendingCommand(fake, controller);
  const approved = fake.emit(
    "task-a",
    "tool.approved",
    { toolCallId: "tool-1", proposalHash: HASH, approvalId: "approval-1", approvedBy: "user" },
    { runId: "run-1", schemaVersion: "2.1.0" },
  );
  controller.deliverTaskEvent("task-a", approved);
  const started = fake.emit(
    "task-a",
    "tool.started",
    startedPayload(),
    { runId: "run-1", schemaVersion: "2.1.0" },
  );
  controller.deliverTaskEvent("task-a", started);
  const finished = fake.emit(
    "task-a",
    "tool.finished",
    finishedPayload({ exitCode: 3, stdout: { blob: null, totalBytes: 3, truncated: false }, stderr: { blob: null, totalBytes: 0, truncated: false }, cwd: ".", timeoutMs: 120000, shell: "cmd.exe", signal: null, durationMs: 5, timeout: false, termination: "exited" }),
    { runId: "run-1", schemaVersion: "2.1.0" },
  );
  controller.deliverTaskEvent("task-a", finished);
  await controller.ensureCommandOutput("task-a", "tool-1");
  assert.equal(fake.calls.getCommandOutput.length, 1);
  assert.deepEqual(fake.calls.getCommandOutput[0], { toolCallId: "tool-1" });
  assert.equal(controller.commandOutputState("task-a", "tool-1")?.stdout?.text, "out");
  await controller.ensureCommandOutput("task-a", "tool-1");
  assert.equal(fake.calls.getCommandOutput.length, 1);
});

test("ephemeral command progress flows through the controller and clears on durable completion", async () => {
  const { fake, controller } = await setup();
  deliverPendingCommand(fake, controller);
  const approved = fake.emit(
    "task-a",
    "tool.approved",
    { toolCallId: "tool-1", proposalHash: HASH, approvalId: "approval-1", approvedBy: "user" },
    { runId: "run-1", schemaVersion: "2.1.0" },
  );
  controller.deliverTaskEvent("task-a", approved);
  const started = fake.emit(
    "task-a",
    "tool.started",
    startedPayload(),
    { runId: "run-1", schemaVersion: "2.1.0" },
  );
  controller.deliverTaskEvent("task-a", started);
  controller.deliverTaskStream("task-a", {
    schemaVersion: "2.1.0",
    frameId: "frame-0",
    streamId: "stream-progress",
    frameSeq: 0,
    projectId: PROJECT_ID,
    taskId: "task-a",
    runId: "run-1",
    timestamp: "2026-12-24T10:00:00.000Z",
    type: "tool.progress",
    durable: false,
    payload: { message: "live", toolCallId: "tool-1", channel: "stdout", chunkSeq: 0 },
  });
  assert.equal(controller.snapshotFor("task-a")?.tools["tool-1"]?.liveProgress?.stdout, "live");
  const finished = fake.emit(
    "task-a",
    "tool.finished",
    finishedPayload(),
    { runId: "run-1", schemaVersion: "2.1.0" },
  );
  controller.deliverTaskEvent("task-a", finished);
  assert.equal(controller.snapshotFor("task-a")?.tools["tool-1"]?.liveProgress, null);
});
