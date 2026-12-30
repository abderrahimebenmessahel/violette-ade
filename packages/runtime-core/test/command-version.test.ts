import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  type EventEnvelope,
  type ProviderFrame,
  type ProviderConfig,
} from "@violette/contracts";
import { eventsOfType } from "@violette/conformance";
import { ScriptedProvider } from "../src/index.ts";
import { CommandHarnessSystem } from "./support/command-harness.ts";

async function makeRoot(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `violette-c2-version-${name}-`));
}

const FAKE_CONFIG: ProviderConfig = {
  providerId: "scripted",
  model: "scripted-1",
  transport: "fake",
  maxOutputBytes: 4096,
};

function scriptedProvider(
  turns: ConstructorParameters<typeof ScriptedProvider>[1],
): ScriptedProvider {
  return new ScriptedProvider(FAKE_CONFIG, turns);
}

function eventsOfRun(events: readonly EventEnvelope[], runId: string): EventEnvelope[] {
  return events.filter((event) => event.runId === runId);
}

test("2.0.0 runs keep the three-tool catalog and reject command everywhere", async () => {
  const dir = await makeRoot("legacy");
  let system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "legacy",
      message: "hi",
      contractVersion: "2.0.0",
    });
    let events = await system.events();
    const runId = eventsOfType(events, "run.started")[0]?.runId;
    assert.ok(runId !== undefined && runId !== null);
    assert.equal(eventsOfType(events, "runtime.started")[0]?.schemaVersion, "2.0.0");
    assert.equal(eventsOfType(events, "run.started")[0]?.schemaVersion, "2.0.0");
    assert.equal(eventsOfType(events, "user.message")[0]?.schemaVersion, "2.0.0");
    for (const event of eventsOfRun(events, runId)) {
      assert.equal(event.schemaVersion, "2.0.0", event.type);
    }

    // A 2.1.0 command against a 2.0.0 run is a version mismatch with no row.
    const beforeMismatch = events.length;
    await assert.rejects(
      system.propose({
        toolName: "command",
        args: { command: "echo hi" },
        contractVersion: "2.1.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
    );
    events = await system.events();
    assert.equal(events.length, beforeMismatch);

    // Legacy `command` proposal is rejected by the legacy tool surface.
    await assert.rejects(
      system.propose({
        toolName: "command",
        args: { command: "echo hi" },
        contractVersion: "2.0.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "TOOL_NOT_ALLOWED",
    );
    events = await system.events();
    assert.equal(events.length, beforeMismatch);
    assert.equal(eventsOfType(events, "tool.proposed").length, 0);

    // Provider receives the legacy three definitions and 2.0.0 frame stamping.
    const provider = scriptedProvider({ text: "hello there", chunkSize: 3 });
    const turn = await system.startTurn(provider);
    assert.equal(turn.message, "hello there");
    assert.deepEqual(
      provider.calls[0]?.tools.map((tool) => tool.name),
      ["read", "write", "edit"],
    );
    assert.ok(turn.frames.length > 0);
    for (const frame of turn.frames) {
      assert.equal(frame.schemaVersion, "2.0.0");
    }
    events = await system.events();
    for (const event of eventsOfRun(events, runId)) {
      assert.equal(event.schemaVersion, "2.0.0", event.type);
    }
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  // A 2.0.0 provider command call is rejected before any stream frame.
  const failDir = await makeRoot("legacy-provider-command");
  system = await CommandHarnessSystem.create({ dir: failDir });
  try {
    await system.startTask({
      objective: "legacy-provider",
      message: "hi",
      contractVersion: "2.0.0",
    });
    const provider = scriptedProvider({
      toolCall: {
        providerToolCallId: "p-command",
        toolName: "command",
        arguments: { command: "echo hi" },
      },
    });
    const turn = await system.startTurn(provider);
    assert.equal(turn.error?.code, "TOOL_NOT_ALLOWED");
    assert.equal(turn.toolCalls.length, 0);
    assert.equal(turn.toolCall, null);
    assert.equal(
      system.streamFrames().some((frame) => frame.type === "provider.tool_call"),
      false,
    );
    assert.equal(system.streamFrames().length, 0);
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.proposed").length, 0);
    assert.equal(
      eventsOfType(events, "provider.message_completed").length,
      0,
    );
    assert.equal(eventsOfType(events, "run.failed")[0]?.payload.error.code, "TOOL_NOT_ALLOWED");
    assert.equal(system.runState(), "failed");
  } finally {
    await system.dispose();
    await rm(failDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("2.1.0 runs stamp run-scoped events and stream frames 2.1.0 and expose four tools", async () => {
  const dir = await makeRoot("v21");
  let system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "command run",
      message: "do it",
      contractVersion: "2.1.0",
    });
    let events = await system.events();
    const runId = eventsOfType(events, "run.started")[0]?.runId;
    assert.ok(runId !== undefined && runId !== null);
    assert.equal(eventsOfType(events, "runtime.started")[0]?.schemaVersion, "2.0.0");
    assert.equal(eventsOfType(events, "run.started")[0]?.schemaVersion, "2.1.0");
    assert.equal(eventsOfType(events, "user.message")[0]?.schemaVersion, "2.1.0");
    for (const type of ["command.received", "command.completed"] as const) {
      for (const event of eventsOfType(events, type)) {
        assert.equal(event.schemaVersion, "2.1.0", type);
      }
    }

    const provider = scriptedProvider({ text: "ok", chunkSize: 1 });
    const turn = await system.startTurn(provider);
    assert.deepEqual(
      provider.calls[0]?.tools.map((tool) => tool.name),
      ["read", "write", "edit", "command"],
    );
    assert.ok(turn.frames.length > 0);
    for (const frame of turn.frames) {
      assert.equal(frame.schemaVersion, "2.1.0");
    }
    events = await system.events();
    assert.equal(eventsOfType(events, "provider.started")[0]?.schemaVersion, "2.1.0");
    assert.equal(eventsOfType(events, "provider.message_completed")[0]?.schemaVersion, "2.1.0");

    // Command proposal/approval/execution rows use 2.1.0.
    const proposal = await system.propose({
      toolName: "command",
      args: { command: "echo hi", cwd: ".", timeoutMs: 50_000 },
      contractVersion: "2.1.0",
    });
    assert.equal(proposal.state, "awaiting_approval");
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
      contractVersion: "2.1.0",
    });
    const executed = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(executed.status, "succeeded");
    events = await system.events();
    for (const event of eventsOfRun(events, runId)) {
      assert.equal(event.schemaVersion, "2.1.0", event.type);
    }

    // A 2.1.0 provider command tool_call frame is stamped 2.1.0.
    const commandProvider = scriptedProvider({
      toolCall: {
        providerToolCallId: "p-command-ok",
        toolName: "command",
        arguments: { command: "echo next" },
      },
    });
    const commandTurn = await system.startTurn(commandProvider);
    assert.equal(commandTurn.error, null);
    assert.equal(commandTurn.toolCalls.length, 1);
    assert.equal(commandTurn.toolCalls[0]?.toolName, "command");
    const commandFrame = system
      .streamFrames()
      .find(
        (frame) =>
          frame.type === "provider.tool_call" &&
          (frame.payload as { providerToolCallId?: string }).providerToolCallId === "p-command-ok",
      );
    assert.ok(commandFrame !== undefined);
    assert.equal(commandFrame.schemaVersion, "2.1.0");
    assert.equal(commandFrame.durable, false);
    assert.equal(
      (commandFrame.payload as { toolName?: string }).toolName,
      "command",
    );
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("commands with a mismatched contractVersion fail SCHEMA_VERSION_UNSUPPORTED with no Canon row", async () => {
  const dir = await makeRoot("mismatch");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "mixed",
      message: "hi",
      contractVersion: "2.1.0",
    });
    let events = await system.events();
    const beforePropose = events.length;

    await assert.rejects(
      system.propose({
        toolName: "command",
        args: { command: "echo hi" },
        contractVersion: "2.0.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
    );
    assert.equal((await system.events()).length, beforePropose);

    const proposal = await system.propose({
      toolName: "command",
      args: { command: "echo hi" },
      contractVersion: "2.1.0",
    });
    events = await system.events();
    const beforeDecide = events.length;

    await assert.rejects(
      system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
        contractVersion: "2.0.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
    );
    assert.equal((await system.events()).length, beforeDecide);
    assert.equal(system.toolState(proposal.toolCallId), "awaiting_approval");

    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
      contractVersion: "2.1.0",
    });
    events = await system.events();
    const beforeExecute = events.length;
    await assert.rejects(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        contractVersion: "2.0.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
    );
    assert.equal((await system.events()).length, beforeExecute);
    assert.equal(system.toolState(proposal.toolCallId), "approved");

    const executed = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(executed.status, "succeeded");
    events = await system.events();
    const beforeCancelMismatch = events.length;
    await assert.rejects(
      system.cancel({ reason: "stop", contractVersion: "2.0.0" }),
      (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
    );
    assert.equal((await system.events()).length, beforeCancelMismatch);
    await assert.rejects(
      system.appendSessionSummary({
        summary: "note",
        contractVersion: "2.0.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
    );
    assert.equal((await system.events()).length, beforeCancelMismatch);
    assert.equal(system.runState(), "running");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("sequential 2.0.0 then 2.1.0 runs keep per-run version stamping", async () => {
  const dir = await makeRoot("sequential");
  let system = await CommandHarnessSystem.create({ dir });
  try {
    const first = await system.startTask({
      objective: "first",
      message: "first",
      contractVersion: "2.0.0",
    });
    await system.completeRun();
    const second = await system.startTask({
      objective: "second",
      message: "second",
      contractVersion: "2.1.0",
    });
    let events = await system.events();
    assert.notEqual(first.runId, second.runId);
    for (const event of eventsOfRun(events, first.runId)) {
      assert.equal(event.schemaVersion, "2.0.0", `first ${event.type}`);
    }
    for (const event of eventsOfRun(events, second.runId)) {
      assert.equal(event.schemaVersion, "2.1.0", `second ${event.type}`);
    }
    for (const event of eventsOfType(events, "runtime.restarted")) {
      assert.equal(event.schemaVersion, "2.0.0");
    }
    // Command is admitted only in the 2.1.0 run.
    await assert.rejects(
      system.propose({
        toolName: "command",
        args: { command: "echo hi" },
        contractVersion: "2.0.0",
      }),
      (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
    );
    const proposal = await system.propose({
      toolName: "command",
      args: { command: "echo hi" },
      contractVersion: "2.1.0",
    });
    assert.equal(proposal.state, "awaiting_approval");
    events = await system.events();
    assert.equal(eventsOfType(events, "tool.proposed")[0]?.schemaVersion, "2.1.0");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
