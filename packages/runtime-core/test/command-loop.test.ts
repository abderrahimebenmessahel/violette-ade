import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EventEnvelope, ProviderConfig } from "@violette/contracts";
import { eventsOfType } from "@violette/conformance";
import { ScriptedProvider } from "../src/index.ts";
import { CommandHarnessSystem } from "./support/command-harness.ts";
import {
  commandSummary,
  commandSuccessOutcome,
} from "./support/command-gateway.ts";

async function makeRoot(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `violette-c2-loop-${name}-`));
}

const FAKE_CONFIG: ProviderConfig = {
  providerId: "scripted",
  model: "scripted-1",
  transport: "fake",
  maxOutputBytes: 4096,
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForEvents(
  system: CommandHarnessSystem,
  predicate: (events: readonly EventEnvelope[]) => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<readonly EventEnvelope[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = await system.events();
    if (predicate(events)) return events;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("driver pauses command at approval and resumes after decide+execute; non-zero exit continues", async () => {
  const dir = await makeRoot("driver-command");
  const provider = new ScriptedProvider(FAKE_CONFIG, [
    {
      toolCall: {
        providerToolCallId: "p-cmd-1",
        toolName: "command",
        arguments: { command: "echo hi", cwd: ".", timeoutMs: 50_000 },
      },
    },
    { text: "finished after command" },
  ]);
  const system = await CommandHarnessSystem.create({
    dir,
    provider: { config: FAKE_CONFIG, networkEnabled: false },
    providerFactory: () => provider,
    configureGateway: (gateway) => {
      gateway.commandRunHandler = async (context) =>
        commandSuccessOutcome(
          context,
          commandSummary({
            cwd: context.targetPath,
            timeoutMs: 50_000,
            exitCode: 7,
            termination: "exited",
            timeout: false,
            durationMs: 25,
          }),
        );
    },
  });
  try {
    await system.startTask({
      objective: "run command",
      message: "run it",
      contractVersion: "2.1.0",
    });
    let events = await waitForEvents(
      system,
      (all) => eventsOfType(all, "tool.approval_requested").length === 1,
      "command approval request",
    );
    const proposed = eventsOfType(events, "tool.proposed")[0];
    assert.ok(proposed !== undefined);
    const { toolCallId, proposalHash } = proposed.payload;
    assert.equal(proposed.payload.toolName, "command");
    assert.equal(proposed.payload.origin, "provider");
    assert.equal(proposed.payload.providerToolCallId, "p-cmd-1");
    assert.equal(system.toolState(toolCallId), "awaiting_approval");
    assert.equal(provider.calls.length, 1);
    assert.equal(eventsOfType(events, "tool.started").length, 0);
    assert.deepEqual(
      provider.calls[0]?.tools.map((tool) => tool.name),
      ["read", "write", "edit", "command"],
    );

    await system.decide({
      toolCallId,
      proposalHash,
      decision: "approve",
      contractVersion: "2.1.0",
    });
    assert.equal(system.toolState(toolCallId), "approved");
    assert.equal(eventsOfType(await system.events(), "tool.started").length, 0);
    assert.equal(provider.calls.length, 1, "approval alone does not execute");

    const executed = await system.execute({
      toolCallId,
      proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(executed.status, "succeeded");
    assert.equal(executed.error, null);
    assert.equal(executed.command?.exitCode, 7);

    events = await waitForEvents(
      system,
      (all) => eventsOfType(all, "run.completed").length === 1,
      "run completion after command",
    );
    assert.equal(provider.calls.length, 2);
    const secondCall = provider.calls[1];
    assert.ok(secondCall !== undefined);
    const toolMessage = secondCall.messages.at(-1);
    assert.equal(toolMessage?.role, "tool");
    assert.equal(toolMessage?.providerToolCallId, "p-cmd-1");
    assert.ok(toolMessage?.content.includes('"exitCode":7'));
    assert.ok(toolMessage?.content.includes('"termination":"exited"'));
    assert.ok(toolMessage?.content.includes('"timeout":false'));
    assert.ok(toolMessage?.content.includes('"durationMs":25'));
    const assistantMessage = secondCall.messages.find(
      (message) => message.role === "assistant",
    ) as
      | {
          toolCalls?: Array<{ providerToolCallId: string; toolName: string }>;
        }
      | undefined;
    assert.equal(assistantMessage?.toolCalls?.[0]?.toolName, "command");
    assert.equal(assistantMessage?.toolCalls?.[0]?.providerToolCallId, "p-cmd-1");

    const finished = eventsOfType(events, "tool.finished")[0];
    assert.ok(finished !== undefined);
    assert.equal(finished.payload.verification, "process_exit_observed");
    assert.equal(finished.payload.command?.exitCode, 7);
    assert.equal(finished.payload.command?.termination, "exited");
    assert.equal(finished.schemaVersion, "2.1.0");
    const approved = eventsOfType(events, "tool.approved")[0];
    assert.equal(approved?.payload.approvedBy, "user");
    const projected = eventsOfType(events, "tool.result_projected")[0];
    assert.ok(projected !== undefined);
    assert.equal(projected.payload.toolName, "command");
    assert.equal(projected.payload.status, "succeeded");
    assert.ok(projected.payload.projectionBytes <= 4096);
    assert.equal(projected.payload.summary.includes("echo hi"), false);
    assert.equal(system.toolState(toolCallId), "succeeded");
    assert.equal(system.runState(), "completed");
    for (const event of eventsOfType(events, "run.failed")) {
      assert.fail(`unexpected run.failed: ${JSON.stringify(event.payload)}`);
    }
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("AgentLoopOptions.approve oracle is never invoked for command proposals", async () => {
  const dir = await makeRoot("oracle");
  const system = await CommandHarnessSystem.create({ dir });
  try {
    await system.startTask({
      objective: "oracle",
      message: "run",
      contractVersion: "2.1.0",
    });
    const provider = new ScriptedProvider(FAKE_CONFIG, [
      {
        toolCall: {
          providerToolCallId: "p-cmd-oracle",
          toolName: "command",
          arguments: { command: "echo oracle" },
        },
      },
      { text: "done" },
    ]);
    let oracleCalls = 0;
    const result = await system.runAgentLoop(provider, {
      approve: () => {
        oracleCalls += 1;
        return true;
      },
    });
    assert.equal(result.status, "awaiting_approval");
    if (result.status !== "awaiting_approval") throw new Error("expected approval pause");
    assert.equal(result.toolName, "command");
    assert.equal(oracleCalls, 0, "oracle is never called for command");
    assert.equal(provider.calls.length, 1);
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.approved").length, 0);
    assert.equal(eventsOfType(events, "tool.started").length, 0);
    assert.equal(system.toolState(result.toolCallId), "awaiting_approval");

    await system.decide({
      toolCallId: result.toolCallId,
      proposalHash: result.proposalHash,
      decision: "approve",
      contractVersion: "2.1.0",
    });
    const executed = await system.execute({
      toolCallId: result.toolCallId,
      proposalHash: result.proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(executed.status, "succeeded");
    const approved = eventsOfType(await system.events(), "tool.approved")[0];
    assert.equal(approved?.payload.approvedBy, "user");
    await system.completeRun();
    assert.equal(system.runState(), "completed");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("policy approval is rejected for command proposals and at the execution boundary", async () => {
  const dir = await makeRoot("policy");
  const system = await CommandHarnessSystem.create({
    dir,
    configureGateway: (gateway) => {
      gateway.policyApproveCommand = true;
    },
  });
  try {
    await system.startTask({
      objective: "policy",
      message: "run",
      contractVersion: "2.1.0",
    });
    await assert.rejects(
      system.propose({
        toolName: "command",
        args: { command: "echo policy" },
        contractVersion: "2.1.0",
      }),
      (error: unknown) => {
        const record = error as { code?: string; details?: Record<string, unknown> };
        return (
          record.code === "TOOL_NOT_APPROVED" &&
          record.details?.["reason"] === "command_requires_user_approval"
        );
      },
    );
    let events = await system.events();
    assert.equal(eventsOfType(events, "tool.started").length, 0);
    const proposed = eventsOfType(events, "tool.proposed")[0];
    assert.ok(proposed !== undefined);
    const beforeExecute = events.length;
    await assert.rejects(
      system.execute({
        toolCallId: proposed.payload.toolCallId,
        proposalHash: proposed.payload.proposalHash,
        contractVersion: "2.1.0",
      }),
      (error: unknown) => {
        const record = error as { code?: string; details?: Record<string, unknown> };
        return (
          record.code === "TOOL_NOT_APPROVED" &&
          record.details?.["reason"] === "command_requires_user_approval"
        );
      },
    );
    events = await system.events();
    assert.equal(events.length, beforeExecute, "execution-boundary policy rejection writes no row");
    assert.equal(eventsOfType(events, "tool.started").length, 0);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  const decideDir = await makeRoot("policy-decide");
  const decideSystem = await CommandHarnessSystem.create({ dir: decideDir });
  try {
    await decideSystem.startTask({
      objective: "policy decide",
      message: "run",
      contractVersion: "2.1.0",
    });
    const proposal = await decideSystem.propose({
      toolName: "command",
      args: { command: "echo policy decide" },
      contractVersion: "2.1.0",
    });
    decideSystem.gateway.decideApprovedByOverride = () => "policy";
    await assert.rejects(
      decideSystem.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
        contractVersion: "2.1.0",
      }),
      (error: unknown) => {
        const record = error as { code?: string; details?: Record<string, unknown> };
        return (
          record.code === "TOOL_NOT_APPROVED" &&
          record.details?.["reason"] === "command_requires_user_approval"
        );
      },
    );
    const events = await decideSystem.events();
    assert.equal(eventsOfType(events, "tool.started").length, 0);
  } finally {
    await decideSystem.dispose();
    await rm(decideDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("multi-command provider batch serializes approvals/executions and ignores command path args in conflict check", async () => {
  const dir = await makeRoot("batch");
  const provider = new ScriptedProvider(FAKE_CONFIG, [
    {
      toolCalls: [
        {
          providerToolCallId: "p-c1",
          toolName: "command",
          arguments: { command: "echo one", path: "same.txt" },
        },
        {
          providerToolCallId: "p-c2",
          toolName: "command",
          arguments: { command: "echo two", path: "same.txt" },
        },
      ],
    },
    { text: "both done" },
  ]);
  let runs = 0;
  const system = await CommandHarnessSystem.create({
    dir,
    provider: { config: FAKE_CONFIG, networkEnabled: false },
    providerFactory: () => provider,
    configureGateway: (gateway) => {
      gateway.commandRunHandler = async (context) => {
        runs += 1;
        return commandSuccessOutcome(
          context,
          commandSummary({ cwd: context.targetPath, exitCode: 0 }),
        );
      };
    },
  });
  try {
    await system.startTask({
      objective: "batch",
      message: "two commands",
      contractVersion: "2.1.0",
    });
    let events = await waitForEvents(
      system,
      (all) =>
        eventsOfType(all, "tool.proposed").length === 1 &&
        eventsOfType(all, "tool.approval_requested").length === 1,
      "first command proposal",
    );
    assert.equal(eventsOfType(events, "tool.proposed")[0]?.payload.providerToolCallId, "p-c1");
    assert.equal(system.toolState(eventsOfType(events, "tool.proposed")[0]!.payload.toolCallId), "awaiting_approval");
    assert.equal(provider.calls.length, 1);
    assert.equal(eventsOfType(events, "provider.failed").length, 0);
    const first = eventsOfType(events, "tool.proposed")[0]!;
    await system.decide({
      toolCallId: first.payload.toolCallId,
      proposalHash: first.payload.proposalHash,
      decision: "approve",
      contractVersion: "2.1.0",
    });
    await system.execute({
      toolCallId: first.payload.toolCallId,
      proposalHash: first.payload.proposalHash,
      contractVersion: "2.1.0",
    });

    events = await waitForEvents(
      system,
      (all) =>
        eventsOfType(all, "tool.proposed").length === 2 &&
        eventsOfType(all, "tool.approval_requested").length === 2,
      "second command proposal",
    );
    const proposedSecond = eventsOfType(events, "tool.proposed")[1]!;
    assert.equal(proposedSecond.payload.providerToolCallId, "p-c2");
    assert.equal(system.toolState(proposedSecond.payload.toolCallId), "awaiting_approval");
    const firstFinishedIndex = events.findIndex(
      (event) =>
        event.type === "tool.finished" &&
        event.payload.toolCallId === first.payload.toolCallId,
    );
    const secondProposedIndex = events.findIndex(
      (event) =>
        event.type === "tool.proposed" &&
        event.payload.toolCallId === proposedSecond.payload.toolCallId,
    );
    assert.ok(firstFinishedIndex > 0 && secondProposedIndex > firstFinishedIndex);
    assert.equal(provider.calls.length, 1, "second call waits at approval before next turn");

    await system.decide({
      toolCallId: proposedSecond.payload.toolCallId,
      proposalHash: proposedSecond.payload.proposalHash,
      decision: "approve",
      contractVersion: "2.1.0",
    });
    const secondResult = await system.execute({
      toolCallId: proposedSecond.payload.toolCallId,
      proposalHash: proposedSecond.payload.proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(secondResult.status, "succeeded");
    events = await waitForEvents(
      system,
      (all) => eventsOfType(all, "run.completed").length === 1,
      "batch run completion",
    );
    assert.equal(runs, 2);
    assert.equal(provider.calls.length, 2);
    const secondCallMessages = provider.calls[1]?.messages ?? [];
    const toolMessages = secondCallMessages.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 2);
    assert.equal(toolMessages[0]?.providerToolCallId, "p-c1");
    assert.equal(toolMessages[1]?.providerToolCallId, "p-c2");
    assert.equal(eventsOfType(events, "provider.failed").length, 0);
    assert.equal(eventsOfType(events, "run.failed").length, 0);
    const diagnostics = system.providerBatchDiagnostics();
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.status, "completed");
    assert.deepEqual(
      diagnostics[0]?.calls.map((call) => [call.providerToolCallId, call.status]),
      [
        ["p-c1", "succeeded"],
        ["p-c2", "succeeded"],
      ],
    );
    assert.equal(system.runState(), "completed");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
