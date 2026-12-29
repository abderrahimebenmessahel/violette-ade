import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildEventDraft, type DurableEventDraft } from "@violette/contracts";
import {
  DurableTransport,
  eventsOfType,
  FsAudit,
  JsonlCanon,
  SimulatedCrash,
} from "@violette/conformance";
import {
  COMMAND_BRANCH_ID,
  COMMAND_PROJECT_ID,
  COMMAND_TASK_ID,
  CommandHarnessSystem,
  type EvidenceCalls,
} from "./support/command-harness.ts";

async function makeRoot(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `violette-c2-recovery-${name}-`));
}

function zeroEvidenceCalls(): EvidenceCalls {
  return { observedContentHash: 0, tempPresent: 0, cleanupTemp: 0 };
}

async function crashCommandAfterStarted(dir: string): Promise<{
  toolCallId: string;
  executeCommandId: string;
}> {
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "crash",
      message: "crash after started",
      contractVersion: "2.1.0",
    });
    system.gateway.commandRunHandler = async () => {
      throw new SimulatedCrash("tool.after_started_persist");
    };
    const proposal = await system.propose({
      toolName: "command",
      args: { command: "echo crash", cwd: "src", timeoutMs: 60_000 },
      contractVersion: "2.1.0",
    });
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
      contractVersion: "2.1.0",
    });
    const executeCommandId = "12121212-1212-4212-8212-121212121212";
    await assert.rejects(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: executeCommandId,
        contractVersion: "2.1.0",
      }),
      (error: unknown) => error instanceof SimulatedCrash,
    );
    assert.equal(system.toolState(proposal.toolCallId), "executing");
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.started").length, 1);
    assert.equal(eventsOfType(events, "tool.finished").length, 0);
    assert.equal(eventsOfType(events, "tool.failed").length, 0);
    assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
    return { toolCallId: proposal.toolCallId, executeCommandId };
  } finally {
    await system.dispose();
  }
}

test("command crash after tool.started recovers as outcome_unknown(crash_after_started) with null evidence and blocks the task", async () => {
  const dir = await makeRoot("blocked");
  const { toolCallId, executeCommandId } = await crashCommandAfterStarted(dir);
  const evidenceCalls = zeroEvidenceCalls();
  const system = await CommandHarnessSystem.create({ dir, evidenceCalls });
  try {
    assert.equal(system.runState(), "blocked");
    assert.equal(system.toolState(toolCallId), "outcome_unknown");
    assert.deepEqual(system.unresolvedToolCallIds(), [toolCallId]);
    assert.deepEqual(evidenceCalls, zeroEvidenceCalls());

    const events = await system.events();
    assert.equal(eventsOfType(events, "runtime.restarted")[0]?.schemaVersion, "2.0.0");
    const unknown = eventsOfType(events, "tool.outcome_unknown")[0];
    assert.ok(unknown !== undefined);
    assert.equal(unknown.schemaVersion, "2.1.0");
    assert.equal(unknown.payload.reason, "crash_after_started");
    assert.deepEqual(unknown.payload.evidence, {
      targetPath: "src",
      baseContentHash: null,
      plannedPostContentHash: null,
      observedContentHash: null,
      tempPresent: false,
      preImageRef: null,
    });
    const blocked = eventsOfType(events, "run.blocked")[0];
    assert.ok(blocked !== undefined);
    assert.equal(blocked.schemaVersion, "2.1.0");
    assert.deepEqual(blocked.payload.toolCallIds, [toolCallId]);
    const interruptedReceipt = eventsOfType(events, "command.completed").find(
      (event) => event.payload.commandId === executeCommandId,
    );
    assert.equal(interruptedReceipt?.payload.outcome, "unknown");

    // Unresolved command blocks new mutating proposals.
    await assert.rejects(
      system.propose({
        toolName: "command",
        args: { command: "echo blocked" },
        contractVersion: "2.1.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "RUN_BLOCKED",
    );
    assert.deepEqual(evidenceCalls, zeroEvidenceCalls());

    const reconciled = await system.reconcile({
      toolCallId,
      resolution: "applied",
      decisionId: "human-1",
      contractVersion: "2.1.0",
    });
    assert.equal(reconciled.mode, "user_decision");
    assert.equal(reconciled.resolution, "applied");
    assert.equal(system.toolState(toolCallId), "reconciled_applied");
    assert.deepEqual(system.unresolvedToolCallIds(), []);
    assert.deepEqual(evidenceCalls, zeroEvidenceCalls());
    assert.equal(system.runState(), "running");
    const after = await system.events();
    assert.equal(eventsOfType(after, "run.unblocked").length, 1);
    assert.equal(eventsOfType(after, "tool.reconciled")[0]?.payload.mode, "user_decision");
    assert.equal(eventsOfType(after, "tool.reconciled")[0]?.schemaVersion, "2.1.0");
    const next = await system.propose({
      toolName: "command",
      args: { command: "echo after reconcile" },
      contractVersion: "2.1.0",
    });
    assert.equal(next.state, "awaiting_approval");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("orphan command.received task-start recovery uses the receipt row's schemaVersion", async () => {
  const dir = await makeRoot("orphan-receipt");
  await mkdir(join(dir, ".violette", "canon"), { recursive: true });
  const clock = (): string => new Date().toISOString();
  const canon = new JsonlCanon({
    dir: join(dir, ".violette", "canon"),
    branchId: COMMAND_BRANCH_ID,
    audit: new FsAudit(),
    clock,
  });
  await canon.init();
  const transport = new DurableTransport(canon);
  const orphanCommandId = "34343434-3434-4434-8434-343434343434";
  try {
    const draft = buildEventDraft({
      type: "command.received",
      payload: {
        commandId: orphanCommandId,
        commandType: "command.task.start",
        toolCallId: null,
      },
      eventId: "34343434-3434-4434-8434-343434343435",
      projectId: COMMAND_PROJECT_ID,
      taskId: COMMAND_TASK_ID,
      runId: null,
      timestamp: clock(),
      commandId: orphanCommandId,
      schemaVersion: "2.1.0",
    });
    await transport.append(draft as DurableEventDraft);
  } finally {
    await transport.close().catch(() => undefined);
    await canon.close().catch(() => undefined);
  }

  const system = await CommandHarnessSystem.create({ dir });
  try {
    const events = await system.events();
    const completed = eventsOfType(events, "command.completed").find(
      (event) => event.payload.commandId === orphanCommandId,
    );
    assert.ok(completed !== undefined);
    assert.equal(completed.payload.outcome, "unknown");
    assert.equal(
      completed.schemaVersion,
      "2.1.0",
      "orphan receipt completion uses the receipt row version",
    );
    assert.equal(eventsOfType(events, "run.started").length, 0);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("startup interruption terminalizes a command-blocked run while retaining the unresolved outcome for user reconciliation", async () => {
  const dir = await makeRoot("interrupted");
  const { toolCallId } = await crashCommandAfterStarted(dir);
  const evidenceCalls = zeroEvidenceCalls();
  const system = await CommandHarnessSystem.create({
    dir,
    interruptNonTerminalRunsOnInit: true,
    evidenceCalls,
  });
  try {
    assert.equal(system.runState(), "failed");
    assert.equal(system.toolState(toolCallId), "outcome_unknown");
    assert.deepEqual(system.unresolvedToolCallIds(), [toolCallId]);
    assert.deepEqual(evidenceCalls, zeroEvidenceCalls());

    const events = await system.events();
    const failed = eventsOfType(events, "run.failed")[0];
    assert.ok(failed !== undefined);
    assert.equal(failed.schemaVersion, "2.1.0");
    assert.equal(failed.payload.error.code, "INTERNAL_ERROR");
    assert.deepEqual(failed.payload.error.details, { reason: "app_closed" });
    const unknownIndex = events.findIndex((event) => event.type === "tool.outcome_unknown");
    const blockedIndex = events.findIndex((event) => event.type === "run.blocked");
    const failedIndex = events.findIndex((event) => event.type === "run.failed");
    assert.ok(unknownIndex >= 0 && blockedIndex > unknownIndex && failedIndex > blockedIndex);

    // REC-14: reconciliation stays available after the terminal run.
    const reconciled = await system.reconcile({
      toolCallId,
      resolution: "not_applied",
      decisionId: "human-after-app-close",
      note: "operator decision",
      contractVersion: "2.1.0",
    });
    assert.equal(reconciled.mode, "user_decision");
    assert.equal(reconciled.resolution, "not_applied");
    assert.equal(system.toolState(toolCallId), "reconciled_not_applied");
    assert.deepEqual(system.unresolvedToolCallIds(), []);
    assert.equal(system.runState(), "failed", "reconciliation never reopens the run");
    assert.deepEqual(evidenceCalls, zeroEvidenceCalls());
    const reconciledEvent = eventsOfType(await system.events(), "tool.reconciled")[0];
    assert.equal(reconciledEvent?.payload.decidedBy, "user");
    assert.equal(reconciledEvent?.payload.evidence.tempPresent, false);
    assert.equal(reconciledEvent?.payload.evidence.observedContentHash, null);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
