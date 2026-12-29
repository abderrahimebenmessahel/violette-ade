import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { violetteError, type EventEnvelope } from "@violette/contracts";
import { eventsOfType } from "@violette/conformance";
import { HarnessSystem } from "./support/harness.ts";
import { CommandHarnessSystem } from "./support/command-harness.ts";
import {
  commandFailureOutcome,
  commandKillFailedOutcome,
  commandSummary,
  commandSuccessOutcome,
} from "./support/command-gateway.ts";

async function makeRoot(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `violette-c2-split-${name}-`));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor<T>(
  producer: () => Promise<T | null>,
  label: string,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await producer();
    if (value !== null) return value;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function proposeAndApproveCommand(
  system: CommandHarnessSystem,
  args: { command: string; cwd?: string; timeoutMs?: number } = { command: "echo hi" },
): Promise<{ toolCallId: string; proposalHash: string }> {
  const proposal = await system.propose({
    toolName: "command",
    args: { cwd: ".", timeoutMs: 60_000, ...args },
    contractVersion: "2.1.0",
  });
  await system.decide({
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    decision: "approve",
    contractVersion: "2.1.0",
  });
  return { toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash };
}

test("split-lock begin rejection appends tool.failed from approved with stage preflight and no tool.started", async () => {
  const dir = await makeRoot("reject");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "reject",
      message: "reject begin",
      contractVersion: "2.1.0",
    });
    const beginInputs: Array<{ toolName?: string; contractVersion?: string }> = [];
    system.gateway.beginHandler = (input, proposal) => {
      beginInputs.push({ toolName: proposal.toolName, contractVersion: input.contractVersion });
      return {
        status: "rejected",
        error: violetteError("STALE_BASE", "stale base"),
        stage: "preflight",
        sideEffectPossible: false,
      };
    };

    const command = await proposeAndApproveCommand(system);
    const commandResult = await system.execute({
      toolCallId: command.toolCallId,
      proposalHash: command.proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(commandResult.status, "failed");
    assert.equal(commandResult.error?.code, "STALE_BASE");

    let events = await system.events();
    const commandFailed = eventsOfType(events, "tool.failed").find(
      (event) => event.payload.toolCallId === command.toolCallId,
    );
    assert.ok(commandFailed !== undefined);
    assert.equal(commandFailed.payload.stage, "preflight");
    assert.equal(commandFailed.payload.sideEffectPossible, false);
    assert.equal(commandFailed.payload.error.code, "STALE_BASE");
    assert.equal(commandFailed.payload.command, null);
    assert.equal(eventsOfType(events, "tool.started").length, 0);
    assert.equal(system.toolState(command.toolCallId), "failed");
    const receipt = eventsOfType(events, "command.completed").find(
      (event) => event.payload.commandId === commandResult.commandId,
    );
    assert.equal(receipt?.payload.outcome, "failed");
    assert.equal(receipt?.schemaVersion, "2.1.0");

    // The split-lock begin path applies to file tools (read/write/edit) too.
    const read = await system.propose({
      toolName: "read",
      args: { path: "missing.txt" },
      contractVersion: "2.1.0",
    });
    assert.equal(read.state, "approved");
    const readResult = await system.execute({
      toolCallId: read.toolCallId,
      proposalHash: read.proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(readResult.status, "failed");
    assert.equal(readResult.error?.code, "STALE_BASE");
    events = await system.events();
    assert.equal(eventsOfType(events, "tool.started").length, 0);
    assert.deepEqual(beginInputs, [
      { toolName: "command", contractVersion: "2.1.0" },
      { toolName: "read", contractVersion: "2.1.0" },
    ]);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("split-lock releases the runtime lock for run(), publishes progress frames, and closes the sink", async () => {
  const dir = await makeRoot("start");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "start",
      message: "run outside lock",
      contractVersion: "2.1.0",
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let savedProgress: import("@violette/contracts").CommandProgressSink | undefined;
    system.gateway.commandRunHandler = async (context) => {
      savedProgress = context.progress;
      enteredResolve();
      context.progress?.publish({ channel: "stdout", chunkSeq: 0, message: "chunk-0" });
      context.progress?.publish({ channel: "stderr", chunkSeq: 0, message: "err-0" });
      context.progress?.publish({ channel: "stdout", chunkSeq: 1, message: "chunk-1" });
      await gate;
      return commandSuccessOutcome(context, commandSummary({ cwd: context.targetPath }));
    };

    const command = await proposeAndApproveCommand(system);
    const executePromise = system.execute({
      toolCallId: command.toolCallId,
      proposalHash: command.proposalHash,
      commandId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      contractVersion: "2.1.0",
    });
    await entered;
    await waitFor(
      async () =>
        eventsOfType(await system.events(), "tool.started").length === 1 ? true : null,
      "tool.started",
    );
    assert.equal(system.toolState(command.toolCallId), "executing");

    const progressFrames = await waitFor(
      async () => {
        const frames = system
          .streamFrames()
          .filter((frame) => frame.type === "tool.progress");
        return frames.length === 3 ? frames : null;
      },
      "tool.progress frames",
    );
    assert.deepEqual(
      progressFrames.map((frame) => [frame.frameSeq, frame.payload]),
      [
        [
          0,
          {
            message: "chunk-0",
            toolCallId: command.toolCallId,
            channel: "stdout",
            chunkSeq: 0,
          },
        ],
        [
          1,
          {
            message: "err-0",
            toolCallId: command.toolCallId,
            channel: "stderr",
            chunkSeq: 0,
          },
        ],
        [
          2,
          {
            message: "chunk-1",
            toolCallId: command.toolCallId,
            channel: "stdout",
            chunkSeq: 1,
          },
        ],
      ],
    );
    for (let index = 0; index < progressFrames.length; index += 1) {
      const frame = progressFrames[index]!;
      assert.equal(frame.schemaVersion, "2.1.0");
      assert.equal(frame.durable, false);
      assert.equal(frame.type, "tool.progress");
      assert.equal(frame.runId, system.runId());
      assert.equal(frame.streamId, progressFrames[0]?.streamId);
      if (index > 0) {
        assert.notEqual(frame.frameId, progressFrames[index - 1]?.frameId);
      }
    }

    // The runtime lock is free while run() is pending: a new command can run.
    const summaryEvent = await system.appendSessionSummary({
      summary: "note during command",
      commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      contractVersion: "2.1.0",
    });
    assert.ok(summaryEvent.seq >= 0);
    assert.equal(system.toolState(command.toolCallId), "executing");
    assert.equal(
      eventsOfType(await system.events(), "tool.finished").length,
      0,
      "run has not finished before the gate is released",
    );

    releaseGate();
    const executed = await executePromise;
    assert.equal(executed.status, "succeeded");
    const events = await system.events();
    const startedIndex = events.findIndex(
      (event) =>
        event.type === "tool.started" &&
        event.payload.toolCallId === command.toolCallId,
    );
    const summaryIndex = events.findIndex(
      (event) =>
        event.type === "session.summary_appended" &&
        event.payload.summary === "note during command",
    );
    const finishedIndex = events.findIndex(
      (event) =>
        event.type === "tool.finished" &&
        event.payload.toolCallId === command.toolCallId,
    );
    assert.ok(startedIndex >= 0 && summaryIndex > startedIndex && finishedIndex > summaryIndex);
    assert.equal(eventsOfType(events, "tool.started").length, 1);
    assert.equal(eventsOfType(events, "tool.finished").length, 1);
    const startedEvent = events[startedIndex]!;
    assert.equal(
      startedEvent.type === "tool.started" ? startedEvent.payload.commandId : null,
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    assert.equal(system.toolState(command.toolCallId), "succeeded");

    // The sink is closed after the terminal boundary; late chunks are ignored.
    const beforeLate = system.streamFrames().length;
    savedProgress?.publish({ channel: "stdout", chunkSeq: 2, message: "late" });
    assert.equal(system.streamFrames().length, beforeLate);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a 2.1.0 host gateway without begin fails closed with INTERNAL_ERROR and no tool event", async () => {
  const dir = await makeRoot("missing-begin");
  const system = await HarnessSystem.create({ dir });
  try {
    await system.core.startTask({
      objective: "no begin",
      message: "fail closed",
      contractVersion: "2.1.0",
    });
    const proposal = await system.core.propose({
      toolName: "read",
      args: { path: "any.txt" },
      contractVersion: "2.1.0",
    });
    assert.equal(proposal.state, "approved");
    const eventsBefore = (await system.events()).length;
    await assert.rejects(
      system.core.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        contractVersion: "2.1.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "INTERNAL_ERROR",
    );
    const events = await system.events();
    assert.equal(events.length, eventsBefore, "missing begin writes no Canon row");
    assert.equal(eventsOfType(events, "tool.started").length, 0);
    assert.equal(system.toolState(proposal.toolCallId), "approved");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("cancel mid-command aborts the registered controller, waits for the terminal event, and orders the receipt before run.cancelled", async () => {
  const dir = await makeRoot("cancel");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "cancel",
      message: "cancel mid command",
      contractVersion: "2.1.0",
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let signalAborted = false;
    system.gateway.commandRunHandler = async (context) => {
      enteredResolve();
      await new Promise<void>((resolve) => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      signalAborted = context.signal.aborted;
      return commandFailureOutcome(context, {
        code: "COMMAND_CANCELLED",
        message: "command was cancelled",
        termination: "cancelled",
        summary: commandSummary({
          cwd: context.targetPath,
          exitCode: null,
          termination: "cancelled",
          timeout: false,
          durationMs: 50,
        }),
      });
    };
    const command = await proposeAndApproveCommand(system);
    const executePromise = system.execute({
      toolCallId: command.toolCallId,
      proposalHash: command.proposalHash,
      contractVersion: "2.1.0",
    });
    await entered;
    await waitFor(
      async () =>
        eventsOfType(await system.events(), "tool.started").length === 1 ? true : null,
      "tool.started before cancel",
    );
    const cancelCommandId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const cancelled = await system.cancel({
      reason: "stop mid command",
      commandId: cancelCommandId,
      contractVersion: "2.1.0",
    });
    const executed = await executePromise;
    assert.equal(signalAborted, true);
    assert.equal(cancelled.stage, "tool");
    assert.equal(cancelled.replayed, false);
    assert.equal(executed.status, "failed");
    assert.equal(executed.error?.code, "COMMAND_CANCELLED");
    assert.equal(executed.command?.termination, "cancelled");
    assert.equal(executed.command?.exitCode, null);
    assert.equal(system.runState(), "cancelled");
    assert.equal(system.toolState(command.toolCallId), "failed");

    const events = await system.events();
    const indexOf = (predicate: (event: EventEnvelope) => boolean): number =>
      events.findIndex(predicate);
    const cancelRequested = indexOf((event) => event.type === "run.cancel_requested");
    const toolFailed = indexOf(
      (event) =>
        event.type === "tool.failed" && event.payload.toolCallId === command.toolCallId,
    );
    const executeReceipt = indexOf(
      (event) =>
        event.type === "command.completed" &&
        event.payload.commandId === executed.commandId,
    );
    const cancelReceipt = indexOf(
      (event) =>
        event.type === "command.completed" &&
        event.payload.commandId === cancelCommandId,
    );
    const runCancelled = indexOf((event) => event.type === "run.cancelled");
    assert.ok(cancelRequested >= 0);
    assert.ok(toolFailed > cancelRequested);
    assert.ok(executeReceipt > toolFailed);
    assert.ok(cancelReceipt > executeReceipt);
    assert.ok(runCancelled > cancelReceipt, "cancel receipt precedes run.cancelled");
    const failed = events[toolFailed]!;
    assert.equal(
      failed.type === "tool.failed" ? failed.payload.stage : null,
      "post_start",
    );
    assert.equal(
      failed.type === "tool.failed" ? failed.payload.sideEffectPossible : null,
      true,
    );
    assert.equal(eventsOfType(events, "tool.failed").length, 1);
    assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
    assert.equal(eventsOfType(events, "run.cancelled").length, 1);
    assert.equal(
      eventsOfType(events, "run.cancelled")[0]?.payload.stage,
      "tool",
    );
    const afterTerminal = events.slice(runCancelled + 1);
    assert.deepEqual(
      afterTerminal.filter((event) => /^(provider|tool|run)\./.test(event.type)),
      [],
      "no run-work event follows the terminal run event",
    );
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("cancel after the command exited before its terminal row wins: finished outcome stands and run cancels", async () => {
  const dir = await makeRoot("cancel-after-exit");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "cancel after exit",
      message: "exit races cancel",
      contractVersion: "2.1.0",
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let releaseResolve!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    system.gateway.commandRunHandler = async (context) => {
      enteredResolve();
      await release;
      return commandSuccessOutcome(context, commandSummary({ cwd: context.targetPath, exitCode: 0 }));
    };
    const command = await proposeAndApproveCommand(system);
    const executePromise = system.execute({
      toolCallId: command.toolCallId,
      proposalHash: command.proposalHash,
      contractVersion: "2.1.0",
    });
    await entered;
    await waitFor(
      async () =>
        eventsOfType(await system.events(), "tool.started").length === 1 ? true : null,
      "tool.started before cancel",
    );
    const cancelCommandId = "abababab-abab-4bab-8bab-abababababab";
    const cancelPromise = system.cancel({
      reason: "cancel after exit",
      commandId: cancelCommandId,
      contractVersion: "2.1.0",
    });
    await delay(20);
    releaseResolve();
    const [cancelled, executed] = await Promise.all([cancelPromise, executePromise]);
    assert.equal(executed.status, "succeeded");
    assert.equal(executed.command?.exitCode, 0);
    assert.equal(cancelled.stage, "tool");
    assert.equal(system.runState(), "cancelled");
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.finished").length, 1);
    assert.equal(eventsOfType(events, "tool.failed").length, 0);
    const runCancelled = events.findIndex((event) => event.type === "run.cancelled");
    assert.ok(runCancelled >= 0);
    assert.deepEqual(
      events.slice(runCancelled + 1).filter((event) => /^(provider|tool|run)\./.test(event.type)),
      [],
    );
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("cancel after the command terminal outcome only terminalizes the run without new tool events", async () => {
  const dir = await makeRoot("cancel-after-terminal");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "cancel after terminal",
      message: "terminal already durable",
      contractVersion: "2.1.0",
    });
    system.gateway.commandRunHandler = async (context) =>
      commandSuccessOutcome(context, commandSummary({ cwd: context.targetPath, exitCode: 0 }));
    const command = await proposeAndApproveCommand(system);
    const executed = await system.execute({
      toolCallId: command.toolCallId,
      proposalHash: command.proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(executed.status, "succeeded");
    const cancelled = await system.cancel({
      reason: "too late",
      commandId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
      contractVersion: "2.1.0",
    });
    assert.equal(cancelled.stage, "idle");
    assert.equal(system.runState(), "cancelled");
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.finished").length, 1);
    assert.equal(eventsOfType(events, "tool.failed").length, 0);
    assert.equal(eventsOfType(events, "tool.started").length, 1);
    assert.equal(eventsOfType(events, "run.cancelled").length, 1);
    const runCancelled = events.findIndex((event) => event.type === "run.cancelled");
    assert.deepEqual(
      events.slice(runCancelled + 1).filter((event) => /^(provider|tool|run)\./.test(event.type)),
      [],
    );
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("timeout racing cancel: actual terminator decides COMMAND_TIMEOUT while the run still cancels", async () => {
  const dir = await makeRoot("timeout-race");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "race",
      message: "timeout races cancel",
      contractVersion: "2.1.0",
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    system.gateway.commandRunHandler = async (context) => {
      enteredResolve();
      await new Promise<void>((resolve) => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return commandFailureOutcome(context, {
        code: "COMMAND_TIMEOUT",
        message: "command timed out",
        termination: "timed_out",
        summary: commandSummary({
          cwd: context.targetPath,
          exitCode: null,
          termination: "timed_out",
          timeout: true,
          durationMs: 1_000,
        }),
      });
    };
    const command = await proposeAndApproveCommand(system);
    const executePromise = system.execute({
      toolCallId: command.toolCallId,
      proposalHash: command.proposalHash,
      contractVersion: "2.1.0",
    });
    await entered;
    await waitFor(
      async () =>
        eventsOfType(await system.events(), "tool.started").length === 1 ? true : null,
      "tool.started before race cancel",
    );
    const cancelled = await system.cancel({
      reason: "cancel races timeout",
      contractVersion: "2.1.0",
    });
    const executed = await executePromise;
    assert.equal(cancelled.stage, "tool");
    assert.equal(executed.status, "failed");
    assert.equal(executed.error?.code, "COMMAND_TIMEOUT");
    assert.equal(executed.command?.termination, "timed_out");
    assert.equal(executed.command?.timeout, true);
    const events = await system.events();
    const failedEvents = eventsOfType(events, "tool.failed");
    assert.equal(failedEvents.length, 1);
    assert.equal(failedEvents[0]?.payload.error.code, "COMMAND_TIMEOUT");
    assert.equal(eventsOfType(events, "run.cancelled").length, 1);
    assert.equal(eventsOfType(events, "run.cancelled")[0]?.payload.stage, "tool");
    assert.equal(system.runState(), "cancelled");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("duplicate/replayed cancels emit no extra durable events", async () => {
  const dir = await makeRoot("duplicate-cancel");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "dup",
      message: "dup cancel",
      contractVersion: "2.1.0",
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    system.gateway.commandRunHandler = async (context) => {
      enteredResolve();
      await new Promise<void>((resolve) => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return commandFailureOutcome(context, {
        code: "COMMAND_CANCELLED",
        termination: "cancelled",
      });
    };
    const command = await proposeAndApproveCommand(system);
    const executePromise = system.execute({
      toolCallId: command.toolCallId,
      proposalHash: command.proposalHash,
      contractVersion: "2.1.0",
    });
    await entered;
    const cancelCommandId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const first = await system.cancel({
      reason: "stop",
      commandId: cancelCommandId,
      contractVersion: "2.1.0",
    });
    await executePromise;
    assert.equal(first.replayed, false);
    const eventsAfterFirst = await system.events();
    const countAfterFirst = eventsAfterFirst.length;

    const replay = await system.cancel({
      reason: "stop",
      commandId: cancelCommandId,
      contractVersion: "2.1.0",
    });
    assert.equal(replay.replayed, true);
    assert.equal((await system.events()).length, countAfterFirst);

    const freshId = await system.cancel({
      reason: "stop again",
      commandId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      contractVersion: "2.1.0",
    });
    assert.equal(freshId.replayed, true);
    assert.equal(freshId.stage, "tool");
    assert.equal((await system.events()).length, countAfterFirst);
    assert.equal(eventsOfType(eventsAfterFirst, "run.cancelled").length, 1);
    assert.equal(
      eventsOfType(eventsAfterFirst, "command.completed").filter(
        (event) => event.payload.commandId === cancelCommandId,
      ).length,
      1,
    );
    assert.equal(eventsOfType(eventsAfterFirst, "command.completed").length, 5);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("cancel while command approval is pending emits tool.cancelled and never spawns", async () => {
  const dir = await makeRoot("cancel-approval");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "cancel approval",
      message: "pending approval",
      contractVersion: "2.1.0",
    });
    const proposal = await system.propose({
      toolName: "command",
      args: { command: "echo never", cwd: ".", timeoutMs: 60_000 },
      contractVersion: "2.1.0",
    });
    assert.equal(proposal.state, "awaiting_approval");
    const cancelled = await system.cancel({
      reason: "stop before approval",
      contractVersion: "2.1.0",
    });
    assert.equal(cancelled.stage, "approval");
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.started").length, 0);
    assert.equal(eventsOfType(events, "tool.finished").length, 0);
    const toolCancelled = eventsOfType(events, "tool.cancelled");
    assert.equal(toolCancelled.length, 1);
    assert.equal(toolCancelled[0]?.payload.stage, "proposed");
    assert.equal(system.toolState(proposal.toolCallId), "cancelled");
    assert.equal(system.runState(), "cancelled");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("kill failure cancels the run with task-scoped unresolved outcome; reconciliation is user_decision only", async () => {
  const dir = await makeRoot("kill-failed");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "kill failed",
      message: "kill failure",
      contractVersion: "2.1.0",
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    system.gateway.commandRunHandler = async (context) => {
      enteredResolve();
      await new Promise<void>((resolve) => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return commandKillFailedOutcome(context);
    };
    const command = await proposeAndApproveCommand(system);
    const executePromise = system.execute({
      toolCallId: command.toolCallId,
      proposalHash: command.proposalHash,
      contractVersion: "2.1.0",
    });
    await entered;
    const cancelCommandId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const cancelled = await system.cancel({
      reason: "stop with kill failure",
      commandId: cancelCommandId,
      contractVersion: "2.1.0",
    });
    const executed = await executePromise;
    assert.equal(cancelled.stage, "tool");
    assert.equal(executed.status, "outcome_unknown");
    assert.equal(executed.error, null);
    assert.equal(executed.command, null);
    assert.equal(system.runState(), "cancelled");
    assert.equal(system.toolState(command.toolCallId), "outcome_unknown");
    assert.deepEqual(system.unresolvedToolCallIds(), [command.toolCallId]);

    let events = await system.events();
    const unknown = eventsOfType(events, "tool.outcome_unknown")[0];
    assert.ok(unknown !== undefined);
    assert.equal(unknown.payload.reason, "kill_failed");
    assert.deepEqual(unknown.payload.evidence, {
      targetPath: ".",
      baseContentHash: null,
      plannedPostContentHash: null,
      observedContentHash: null,
      tempPresent: false,
      preImageRef: null,
    });
    assert.equal(unknown.schemaVersion, "2.1.0");
    const cancelReceiptIndex = events.findIndex(
      (event) =>
        event.type === "command.completed" &&
        event.payload.commandId === cancelCommandId,
    );
    const runCancelledIndex = events.findIndex((event) => event.type === "run.cancelled");
    assert.ok(cancelReceiptIndex >= 0 && runCancelledIndex > cancelReceiptIndex);
    assert.equal(eventsOfType(events, "run.cancelled")[0]?.payload.stage, "tool");
    assert.equal(
      events
        .slice(runCancelledIndex + 1)
        .filter((event) => /^(provider|tool|run)\./.test(event.type)).length,
      0,
    );
    assert.deepEqual(system.evidenceCalls, {
      observedContentHash: 0,
      tempPresent: 0,
      cleanupTemp: 0,
    });

    // Version mismatch on reconcile writes no row.
    const beforeReconcileMismatch = events.length;
    await assert.rejects(
      system.reconcile({
        toolCallId: command.toolCallId,
        resolution: "applied",
        decisionId: "decision-mismatch",
        contractVersion: "2.0.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
    );
    assert.equal((await system.events()).length, beforeReconcileMismatch);

    const reconciled = await system.reconcile({
      toolCallId: command.toolCallId,
      resolution: "applied",
      decisionId: "decision-1",
      note: "user marked effects",
      contractVersion: "2.1.0",
    });
    assert.equal(reconciled.mode, "user_decision");
    assert.equal(reconciled.resolution, "applied");
    assert.equal(reconciled.state, "reconciled_applied");
    assert.equal(system.toolState(command.toolCallId), "reconciled_applied");
    assert.deepEqual(system.unresolvedToolCallIds(), []);
    assert.equal(system.runState(), "cancelled", "reconciliation never reopens a terminal run");
    assert.deepEqual(system.evidenceCalls, {
      observedContentHash: 0,
      tempPresent: 0,
      cleanupTemp: 0,
    });
    events = await system.events();
    const postTerminal = events.slice(runCancelledIndex + 1);
    for (const event of postTerminal) {
      if (/^(provider|tool|run)\./.test(event.type)) {
        assert.equal(event.type, "tool.reconciled", `unexpected ${event.type}`);
      }
    }
    const reconciledEvents = eventsOfType(events, "tool.reconciled");
    assert.equal(reconciledEvents.length, 1);
    assert.equal(reconciledEvents[0]?.payload.mode, "user_decision");
    assert.equal(reconciledEvents[0]?.payload.decidedBy, "user");
    assert.equal(reconciledEvents[0]?.payload.decisionId, "decision-1");
    assert.equal(reconciledEvents[0]?.schemaVersion, "2.1.0");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
