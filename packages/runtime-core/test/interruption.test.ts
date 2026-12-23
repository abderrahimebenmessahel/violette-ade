import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { EMPTY_CONTENT_HASH, buildEventDraft, type EventEnvelope } from "@violette/contracts";
import { SimulatedCrash, eventsOfType } from "@violette/conformance";
import { HarnessSystem, PROJECT_ID, TASK_ID } from "./support/harness.ts";

async function makeRoot(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `violette-a1-interrupt-${name}-`));
}

function eventsOfRun(events: readonly EventEnvelope[], runId: string): EventEnvelope[] {
  return events.filter((event) => event.runId === runId);
}

test("startup terminalization: a running run becomes run.failed INTERNAL_ERROR app_closed", async () => {
  const dir = await makeRoot("running");
  let system = await HarnessSystem.create({ dir });
  let runId = "";
  try {
    const started = await system.startTask({ objective: "long", message: "work" });
    runId = started.runId;
    // Simulate a durable provider turn that never produced a terminal provider
    // event (the process died while the provider stream was open).
    const requestHash = "c".repeat(64);
    await system.canon.append(
      buildEventDraft({
        type: "provider.started",
        payload: {
          providerId: "scripted",
          model: "scripted-1",
          requestHash,
          promptBytes: 10,
          estimatedTokens: 3,
          messageCount: 1,
          toolsProvided: 3,
          iteration: 1,
        },
        eventId: randomUUID(),
        projectId: PROJECT_ID,
        taskId: TASK_ID,
        runId,
        timestamp: new Date().toISOString(),
        commandId: null,
        causationId: null,
        correlationId: null,
      }) as never,
    );
  } finally {
    await system.dispose();
  }

  system = await HarnessSystem.create({ dir, interruptNonTerminalRunsOnInit: true });
  try {
    const events = await system.events();
    const failed = eventsOfType(events, "run.failed");
    assert.equal(failed.length, 1, "exactly one run.failed");
    assert.equal(failed[0]?.runId, runId);
    assert.equal(failed[0]?.payload.error.code, "INTERNAL_ERROR");
    assert.equal(failed[0]?.payload.error.retryable, false);
    assert.deepEqual(failed[0]?.payload.error.details, { reason: "app_closed" });

    const providerFailed = eventsOfType(events, "provider.failed");
    assert.equal(providerFailed.length, 1, "open provider turn is failed first");
    assert.equal(providerFailed[0]?.runId, runId);
    assert.equal(providerFailed[0]?.payload.requestHash, "c".repeat(64));
    assert.equal(providerFailed[0]?.payload.error.code, "INTERNAL_ERROR");
    assert.deepEqual(providerFailed[0]?.payload.error.details, {
      reason: "app_closed",
    });

    const sequence = eventsOfRun(events, runId).map((event) => event.type);
    const providerIndex = sequence.lastIndexOf("provider.failed");
    const runIndex = sequence.lastIndexOf("run.failed");
    assert.ok(providerIndex >= 0 && runIndex > providerIndex, "provider.failed precedes run.failed");

    assert.equal(system.runState(), "failed");
    assert.equal(
      eventsOfType(events, "run.started").length,
      1,
      "interruption never starts or resumes a run",
    );
    assert.equal((await system.verifyCanon()).ok, true);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("startup terminalization keeps task-scoped unresolved outcomes and allows reconciliation", async () => {
  const dir = await makeRoot("blocked");
  let system = await HarnessSystem.create({
    dir,
    crashAt: "tool.after_started_persist",
    reconcilePolicy: "always_ask",
  });
  let toolCallId = "";
  let runId = "";
  try {
    const started = await system.startTask({ objective: "write", message: "write it" });
    runId = started.runId;
    const proposal = await system.propose({
      toolName: "write",
      args: { path: "doc.txt", content: "planned\n", baseContentHash: EMPTY_CONTENT_HASH },
    });
    toolCallId = proposal.toolCallId;
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    await assert.rejects(
      system.execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash }),
      (error) => error instanceof SimulatedCrash,
    );
  } finally {
    await system.dispose().catch(() => undefined);
  }

  system = await HarnessSystem.create({
    dir,
    reconcilePolicy: "always_ask",
    interruptNonTerminalRunsOnInit: true,
  });
  try {
    assert.equal(system.runState(), "failed");
    assert.deepEqual(system.unresolvedToolCallIds(), [toolCallId]);
    assert.equal(system.toolState(toolCallId), "outcome_unknown");
    const events = await system.events();
    const failed = eventsOfType(events, "run.failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.runId, runId);
    assert.equal(failed[0]?.payload.error.code, "INTERNAL_ERROR");
    assert.deepEqual(failed[0]?.payload.error.details, { reason: "app_closed" });
    assert.equal(
      events.filter(
        (event) =>
          event.type === "provider.failed" && event.payload.error.details?.["reason"] === "app_closed",
      ).length,
      0,
      "no provider turn was open",
    );

    const reconciled = await system.reconcile({
      toolCallId,
      resolution: "not_applied",
      decisionId: "human-1",
    });
    assert.equal(reconciled.resolution, "not_applied");
    assert.deepEqual(system.unresolvedToolCallIds(), []);
    assert.equal(system.runState(), "failed", "reconciliation never reopens the interrupted run");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("cancelling run is completed with run.cancelled, not interrupted", async () => {
  const dir = await makeRoot("cancelling");
  let system = await HarnessSystem.create({ dir });
  try {
    await system.startTask({ objective: "cancel", message: "cancel" });
    await system.cancel({ reason: "stop" });
  } finally {
    await system.dispose();
  }
  system = await HarnessSystem.create({ dir, interruptNonTerminalRunsOnInit: true });
  try {
    assert.equal(system.runState(), "cancelled");
    const events = await system.events();
    assert.equal(eventsOfType(events, "run.cancelled").length, 1);
    assert.equal(eventsOfType(events, "run.failed").length, 0);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
