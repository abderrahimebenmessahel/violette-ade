import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  EMPTY_CONTENT_HASH,
  sha256Hex,
  type EventEnvelope,
} from "@violette/contracts";
import { SimulatedCrash, eventsOfType } from "@violette/conformance";
import { ScriptedProvider } from "../src/index.ts";
import { HarnessSystem } from "./support/harness.ts";

async function makeRoot(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `violette-a1-${name}-`));
}

async function externalWrite(root: string, path: string, content: string): Promise<string> {
  const absolute = join(root, ...path.split("/"));
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
  return sha256Hex(Buffer.from(content, "utf8"));
}

function terminalRunEvents(events: readonly EventEnvelope[], runId: string): EventEnvelope[] {
  return events.filter(
    (event) =>
      event.runId === runId &&
      (event.type === "run.completed" ||
        event.type === "run.cancelled" ||
        event.type === "run.failed"),
  );
}

test("sequential runs are keyed by runId and replay exactly", async () => {
  const dir = await makeRoot("sequential");
  let system = await HarnessSystem.create({ dir });
  try {
    const first = await system.startTask({ objective: "first", message: "do it" });
    await assert.rejects(system.startTask({ objective: "overlap", message: "no" }), (error) =>
      (error as { code?: string }).code === "RUN_ALREADY_ACTIVE",
    );
    await system.completeRun();
    assert.equal(system.runState(), "completed");

    const second = await system.startTask({ objective: "second", message: "again" });
    assert.notEqual(second.runId, first.runId);
    await system.cancel({ reason: "stop" });
    assert.equal(system.runState(), "cancelled");

    const third = await system.startTask({ objective: "third", message: "third" });
    assert.notEqual(third.runId, second.runId);
    await system.completeRun();
    await system.dispose();

    system = await HarnessSystem.create({ dir });
    const events = await system.events();
    assert.deepEqual(
      eventsOfType(events, "run.started").map((event) => event.runId),
      [first.runId, second.runId, third.runId],
    );
    for (const runId of [first.runId, second.runId, third.runId]) {
      assert.equal(terminalRunEvents(events, runId).length, 1);
    }
    assert.equal((await system.verifyCanon()).ok, true);
    assert.equal(system.runState(), "completed");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("cancelling as the provider completes yields exactly one terminal outcome", async () => {
  const dir = await makeRoot("cancel-race");
  const system = await HarnessSystem.create({ dir });
  try {
    await system.startTask({ objective: "race", message: "race" });
    let release!: () => void;
    const reached = new Promise<void>((resolve) => {
      release = resolve;
    });
    const text = "z".repeat(2_000);
    const provider = {
      providerId: "completion-gate",
      model: "completion-gate-1",
      async *stream(): AsyncIterable<import("@violette/contracts").ProviderFrame> {
        yield { type: "delta" as const, text };
        release();
        yield { type: "completed" as const, message: text, frameCount: 1 };
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      },
    };
    const turn = system.startTurn(provider);
    await reached;
    const cancelled = await system.cancel({ reason: "race the completion" });
    assert.ok(["provider", "approval", "idle", "tool"].includes(cancelled.stage));
    await turn.catch(() => undefined);

    assert.notEqual(system.runState(), "cancelling");
    const events = await system.events();
    const runId = eventsOfType(events, "run.started")[0]?.runId;
    assert.ok(runId !== undefined && runId !== null);
    const terminal = terminalRunEvents(events, runId);
    assert.equal(terminal.length, 1, "exactly one terminal event");
    assert.equal(eventsOfType(events, "run.failed").length, 0);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("at most one provider turn and one outstanding tool per run", async () => {
  const dir = await makeRoot("one-turn");
  const system = await HarnessSystem.create({ dir });
  try {
    await system.startTask({ objective: "one", message: "one" });
    const first = new ScriptedProvider(
      { providerId: "scripted", model: "scripted-1", transport: "fake", maxOutputBytes: 4096 },
      { text: "first output", chunkSize: 4, gateAfterFrame: 1 },
    );
    const second = new ScriptedProvider(
      { providerId: "scripted-2", model: "scripted-2", transport: "fake", maxOutputBytes: 4096 },
      { text: "second output" },
    );
    const turn = system.startTurn(first);
    await first.waitForFrame(1);
    await assert.rejects(system.startTurn(second), (error) =>
      (error as { code?: string }).code === "TURN_IN_PROGRESS",
    );
    first.releaseGate();
    const result = await turn;
    assert.equal(result.message, "first output");
    assert.equal(second.calls.length, 0, "the second turn never reached the provider");

    const write = await system.propose({
      toolName: "write",
      args: { path: "one.txt", content: "x\n", baseContentHash: EMPTY_CONTENT_HASH },
    });
    await assert.rejects(
      system.propose({
        toolName: "write",
        args: { path: "two.txt", content: "y\n", baseContentHash: EMPTY_CONTENT_HASH },
      }),
      (error) => (error as { code?: string }).code === "TOOL_IN_PROGRESS",
    );
    await system.decide({
      toolCallId: write.toolCallId,
      proposalHash: write.proposalHash,
      decision: "approve",
    });
    await system.execute({ toolCallId: write.toolCallId, proposalHash: write.proposalHash });
    const read = await system.propose({ toolName: "read", args: { path: "one.txt" } });
    assert.equal(read.state, "approved");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("unresolved mutation survives cancel and reconciliation stays available (REC-14)", async () => {
  const dir = await makeRoot("rec14");
  let system = await HarnessSystem.create({
    dir,
    crashAt: "tool.after_started_persist",
  });
  const baseHash = await externalWrite(dir, "doc.txt", "base\n");
  const runA = await system.startTask({ objective: "A", message: "go" });
  const proposal = await system.propose({
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: baseHash },
  });
  await system.decide({
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    decision: "approve",
  });
  await assert.rejects(
    system.execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash }),
    (error) => error instanceof SimulatedCrash,
  );
  // Make the evidence ambiguous: neither base nor planned post.
  await externalWrite(dir, "doc.txt", "external interference\n");
  await system.dispose().catch(() => undefined);

  system = await HarnessSystem.create({ dir, reconcilePolicy: "always_ask" });
  try {
    assert.equal(system.runState(), "blocked");
    assert.deepEqual(system.unresolvedToolCallIds(), [proposal.toolCallId]);

    // Cancelling run A does not absolve the unknown side effect.
    await system.cancel({ reason: "give up on this run" });
    assert.equal(system.runState(), "cancelled");
    assert.deepEqual(system.unresolvedToolCallIds(), [proposal.toolCallId]);

    // The owning run is terminal and there is no later active run: REC-14
    // requires reconciliation to remain available.
    const reconciled = await system.reconcile({
      toolCallId: proposal.toolCallId,
      resolution: "not_applied",
      decisionId: "human-decision-1",
    });
    assert.equal(reconciled.resolution, "not_applied");
    assert.deepEqual(system.unresolvedToolCallIds(), []);
    assert.equal(system.toolState(proposal.toolCallId), "reconciled_not_applied");

    // The next run starts running, not blocked, and mutations are admitted.
    const runB = await system.startTask({ objective: "B", message: "try again" });
    assert.notEqual(runB.runId, runA.runId);
    assert.equal(system.runState(), "running");
    const next = await system.propose({
      toolName: "write",
      args: { path: "after.txt", content: "ok\n", baseContentHash: EMPTY_CONTENT_HASH },
    });
    assert.equal(next.state, "awaiting_approval");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("an old run's tool cannot execute in a later run", async () => {
  const dir = await makeRoot("old-run");
  const system = await HarnessSystem.create({ dir });
  try {
    const runA = await system.startTask({ objective: "A", message: "A" });
    const proposal = await system.propose({
      toolName: "write",
      args: { path: "a.txt", content: "a\n", baseContentHash: EMPTY_CONTENT_HASH },
    });
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    await system.cancel({ reason: "drop run A" });
    assert.equal(system.toolState(proposal.toolCallId), "cancelled");

    const runB = await system.startTask({ objective: "B", message: "B" });
    assert.notEqual(runB.runId, runA.runId);
    await assert.rejects(
      system.execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash }),
      (error) => (error as { code?: string }).code === "RUN_TERMINAL",
    );
    const events = await system.events();
    assert.equal(
      eventsOfType(events, "tool.started").length,
      0,
      "no side effect may be attempted for a terminal run's tool",
    );
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a crashed read aborts and does not block the run", async () => {
  const dir = await makeRoot("crashed-read");
  let system = await HarnessSystem.create({ dir, crashAt: "tool.read_after_started" });
  await externalWrite(dir, "readable.txt", "readable\n");
  await system.startTask({ objective: "read", message: "read it" });
  const proposal = await system.propose({ toolName: "read", args: { path: "readable.txt" } });
  await assert.rejects(
    system.execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash }),
    (error) => error instanceof SimulatedCrash,
  );
  await system.dispose().catch(() => undefined);

  system = await HarnessSystem.create({ dir });
  try {
    assert.notEqual(system.runState(), "blocked");
    assert.equal(system.toolState(proposal.toolCallId), "aborted");
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
    const aborted = eventsOfType(events, "tool.aborted");
    assert.equal(aborted.length, 1);
    assert.equal(aborted[0]?.payload.reason, "crashed_during_read");
    const next = await system.propose({
      toolName: "write",
      args: { path: "next.txt", content: "ok\n", baseContentHash: EMPTY_CONTENT_HASH },
    });
    assert.equal(next.state, "awaiting_approval");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("duplicate command delivery replays the recorded result without a side effect", async () => {
  const dir = await makeRoot("duplicate");
  const system = await HarnessSystem.create({ dir });
  try {
    const commandId = "11111111-1111-4111-8111-111111111111";
    const first = await system.startTask({ objective: "one", message: "one", commandId });
    const replay = await system.startTask({ objective: "one", message: "one", commandId });
    assert.equal(replay.runId, first.runId);
    assert.equal(replay.replayed, true);
    let events = await system.events();
    assert.equal(eventsOfType(events, "run.started").length, 1);
    assert.equal(eventsOfType(events, "command.received").length, 1);

    const cancelCommand = "22222222-2222-4222-8222-222222222222";
    await system.cancel({ reason: "stop", commandId: cancelCommand });
    const cancelAgain = await system.cancel({ reason: "stop", commandId: cancelCommand });
    assert.equal(cancelAgain.replayed, true);
    events = await system.events();
    assert.equal(eventsOfType(events, "run.cancelled").length, 1);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("compile carries every task-scoped unresolved outcome", async () => {
  const dir = await makeRoot("compile");
  let system = await HarnessSystem.create({ dir, crashAt: "tool.after_started_persist" });
  const baseHash = await externalWrite(dir, "doc.txt", "base\n");
  await system.startTask({ objective: "write", message: "write it" });
  const proposal = await system.propose({
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: baseHash },
  });
  await system.decide({
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    decision: "approve",
  });
  await assert.rejects(
    system.execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash }),
    (error) => error instanceof SimulatedCrash,
  );
  await externalWrite(dir, "doc.txt", "external\n");
  await system.dispose().catch(() => undefined);

  system = await HarnessSystem.create({ dir, reconcilePolicy: "always_ask" });
  try {
    assert.equal(system.runState(), "blocked");
    const headBefore = await system.headSeq();
    const compiled = await system.compile({
      compileId: "33333333-3333-4333-8333-333333333333",
      userMessage: "what happened?",
      budget: { maxPromptBytes: 64 * 1024, maxEstimatedTokens: null },
      selection: { mode: "provided", rowIndices: [], sessionSummary: null, selectionHash: null },
    });
    assert.deepEqual(compiled.provenance.unresolvedToolCallIds, [proposal.toolCallId]);
    assert.match(compiled.prompt, /UNRESOLVED SIDE EFFECTS/);
    assert.equal(await system.headSeq(), headBefore, "Compile appended nothing");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
