import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  EMPTY_CONTENT_HASH,
  PROVIDER_TOOL_RESULT_MAX_BYTES,
  sha256Hex,
  type ProviderFrame,
  type ProviderPort,
} from "@violette/contracts";
import { eventsOfType, newFakeProvider } from "@violette/conformance";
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

test("model -> read -> tool result -> write proposal -> approval -> completion", async () => {
  const dir = await makeRoot("loop");
  const system = await HarnessSystem.create({ dir });
  try {
    await externalWrite(dir, "readme.txt", "hello\n");
    await system.startTask({ objective: "edit", message: "read then write" });

    const reader = newFakeProvider([
      {
        toolCall: {
          providerToolCallId: "p-read-1",
          toolName: "read",
          arguments: { path: "readme.txt" },
        },
      },
      { text: "done reading" },
    ]);
    const readLoop = await system.runAgentLoop(reader);
    assert.equal(readLoop.status, "completed");
    if (readLoop.status !== "completed") throw new Error("expected completion");
    assert.equal(readLoop.iterations, 2);
    assert.equal(reader.calls.length, 2);
    assert.equal(reader.calls[0]?.tools.length, 3, "the provider receives tool definitions");

    let events = await system.events();
    const proposed = eventsOfType(events, "tool.proposed")[0];
    assert.ok(proposed !== undefined);
    assert.equal(proposed.payload.origin, "provider");
    assert.equal(proposed.payload.providerToolCallId, "p-read-1");
    assert.notEqual(proposed.payload.toolCallId, "p-read-1");
    assert.equal(eventsOfType(events, "tool.approved")[0]?.payload.approvedBy, "policy");
    assert.equal(eventsOfType(events, "tool.result_projected").length, 1);
    const toolMessage = reader.calls[1]?.messages.at(-1);
    assert.equal(toolMessage?.role, "tool");
    assert.equal(toolMessage?.content, "hello\n");
    assert.equal(toolMessage?.providerToolCallId, "p-read-1");

    // A mutating turn requires the host oracle, then executes and completes.
    const baseHash = await externalWrite(dir, "write.txt", "base\n");
    const writer = newFakeProvider([
      {
        toolCall: {
          providerToolCallId: "p-write-1",
          toolName: "write",
          arguments: {
            path: "write.txt",
            content: "approved\n",
            baseContentHash: baseHash,
          },
        },
      },
      { text: "done writing" },
    ]);
    const writeLoop = await system.runAgentLoop(writer, { approve: () => true });
    assert.equal(writeLoop.status, "completed");
    assert.equal(await readFile(join(dir, "write.txt"), "utf8"), "approved\n");
    events = await system.events();
    const writeApproval = eventsOfType(events, "tool.approved").at(-1);
    assert.equal(writeApproval?.payload.approvedBy, "user");
    await system.completeRun();
    assert.equal(system.runState(), "completed");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a background driver loop failure leaves no non-terminal run", async () => {
  const dir = await makeRoot("driver-fail");
  const provider = newFakeProvider({
    toolCall: {
      providerToolCallId: "p-escape",
      toolName: "read",
      arguments: { path: "../escape.txt" },
    },
  });
  const system = await HarnessSystem.create({
    dir,
    provider: {
      config: {
        providerId: "fake-driver",
        model: "fake-driver",
        transport: "fake",
        maxOutputBytes: 4096,
      },
      networkEnabled: false,
    },
    providerFactory: () => provider,
  });
  try {
    await system.startTask({ objective: "fail", message: "escape the project root" });
    const deadline = Date.now() + 5_000;
    while (system.runState() === "running" && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(system.runState(), "failed");
    const events = await system.events();
    assert.equal(eventsOfType(events, "run.failed").length, 1);
    assert.equal(eventsOfType(events, "run.completed").length, 0);
    assert.equal(provider.calls.length, 1);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("replaying an old cancel command does not abort a later run", async () => {
  const dir = await makeRoot("driver-cancel-replay");
  const first = new ScriptedProvider(
    { providerId: "scripted", model: "scripted-1", transport: "fake", maxOutputBytes: 4096 },
    { text: "first run", chunkSize: 1, gateAfterFrame: 1 },
  );
  const second = new ScriptedProvider(
    { providerId: "scripted", model: "scripted-1", transport: "fake", maxOutputBytes: 4096 },
    { text: "second run", chunkSize: 1, gateAfterFrame: 1 },
  );
  const providers = [first, second];
  const system = await HarnessSystem.create({
    dir,
    provider: {
      config: {
        providerId: "scripted",
        model: "scripted-1",
        transport: "fake",
        maxOutputBytes: 4096,
      },
      networkEnabled: false,
    },
    providerFactory: () => {
      const provider = providers.shift();
      if (provider === undefined) throw new Error("no scripted provider left");
      return provider;
    },
  });
  try {
    const oldCancelId = "00000000-0000-4000-8000-000000000001";
    const firstRun = await system.startTask({ objective: "first", message: "first run" });
    await first.waitForFrame(1);
    const firstCancel = await system.cancel({ commandId: oldCancelId, reason: "first" });
    assert.equal(firstCancel.replayed, false);
    assert.equal(system.runState(), "cancelled");

    const secondRun = await system.startTask({ objective: "second", message: "second run" });
    await second.waitForFrame(1);
    const replay = await system.cancel({ commandId: oldCancelId });
    assert.equal(replay.replayed, true);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(system.runState(), "running", "the replay must not abort the new run");
    const events = await system.events();
    assert.equal(
      events.filter(
        event => event.type === "run.cancelled" && event.runId === secondRun.runId,
      ).length,
      0,
    );
    assert.equal(
      events.filter(
        event => event.type === "run.cancelled" && event.runId === firstRun.runId,
      ).length,
      1,
    );

    await system.cancel({
      commandId: "00000000-0000-4000-8000-000000000002",
      reason: "second",
    });
    assert.equal(system.runState(), "cancelled");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a write without the oracle stops awaiting approval and executes nothing", async () => {
  const dir = await makeRoot("loop-approval");
  const system = await HarnessSystem.create({ dir });
  try {
    const baseHash = await externalWrite(dir, "second.txt", "base\n");
    await system.startTask({ objective: "write", message: "write it" });
    const provider = newFakeProvider({
      toolCall: {
        providerToolCallId: "p-write-2",
        toolName: "write",
        arguments: { path: "second.txt", content: "guarded\n", baseContentHash: baseHash },
      },
    });
    const result = await system.runAgentLoop(provider, { maxToolIterations: 1 });
    assert.equal(result.status, "awaiting_approval");
    if (result.status !== "awaiting_approval") throw new Error("expected approval gate");
    assert.equal(eventsOfType(await system.events(), "tool.finished").length, 0);

    await system.decide({
      toolCallId: result.toolCallId,
      proposalHash: result.proposalHash,
      decision: "approve",
    });
    await system.execute({ toolCallId: result.toolCallId, proposalHash: result.proposalHash });
    assert.equal(await readFile(join(dir, "second.txt"), "utf8"), "guarded\n");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("tool-result projections are bounded and redacted before provider egress", async () => {
  const dir = await makeRoot("projection");
  const system = await HarnessSystem.create({ dir });
  const syntheticKey = ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("-");
  try {
    await externalWrite(dir, "secret.txt", `token=${syntheticKey}\n${"A".repeat(8_000)}\n`);
    await system.startTask({ objective: "read", message: "read the secret file" });
    const provider = newFakeProvider([
      {
        toolCall: {
          providerToolCallId: "p-secret-1",
          toolName: "read",
          arguments: { path: "secret.txt" },
        },
      },
      { text: "done" },
    ]);
    const result = await system.runAgentLoop(provider);
    assert.equal(result.status, "completed");

    const projection = eventsOfType(await system.events(), "tool.result_projected")[0];
    assert.ok(projection !== undefined);
    assert.equal(projection.payload.truncated, true);
    assert.equal(projection.payload.redactions.includes("openai"), true);
    assert.ok(projection.payload.projectionBytes <= PROVIDER_TOOL_RESULT_MAX_BYTES);
    assert.ok(projection.payload.originalBytes > PROVIDER_TOOL_RESULT_MAX_BYTES);
    assert.equal(projection.payload.summary.includes(syntheticKey), false);

    const toolMessage = provider.calls[1]?.messages.at(-1);
    assert.equal(toolMessage?.role, "tool");
    assert.equal(toolMessage?.content.includes(syntheticKey), false);
    assert.equal(toolMessage?.content.includes("[REDACTED:openai]"), true);
    assert.ok(
      Buffer.byteLength(toolMessage?.content ?? "", "utf8") <= PROVIDER_TOOL_RESULT_MAX_BYTES,
    );
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("the agent loop ends at the iteration limit without failing the run", async () => {
  const dir = await makeRoot("limit");
  const system = await HarnessSystem.create({ dir });
  try {
    await externalWrite(dir, "loop.txt", "loop\n");
    await system.startTask({ objective: "loop", message: "loop" });
    const provider = newFakeProvider({
      toolCall: {
        providerToolCallId: "p-loop",
        toolName: "read",
        arguments: { path: "loop.txt" },
      },
    });
    const result = await system.runAgentLoop(provider, { maxToolIterations: 2 });
    assert.equal(result.status, "iteration_limit");
    if (result.status !== "iteration_limit") throw new Error("expected a limit");
    assert.equal(result.maxToolIterations, 2);
    assert.equal(provider.calls.length, 2);
    assert.equal(system.runState(), "running", "the limit is not a run failure");
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("an aborted provider turn never executes its tool call", async () => {
  const dir = await makeRoot("abort");
  const system = await HarnessSystem.create({ dir });
  try {
    await externalWrite(dir, "cancel.txt", "cancel\n");
    await system.startTask({ objective: "cancel", message: "cancel" });
    const provider = new ScriptedProvider(
      { providerId: "scripted", model: "scripted-1", transport: "fake", maxOutputBytes: 4096 },
      {
        text: "xx",
        chunkSize: 1,
        gateAfterFrame: 1,
        toolCall: {
          providerToolCallId: "p-cancel",
          toolName: "write",
          arguments: {
            path: "cancel.txt",
            content: "no\n",
            baseContentHash: EMPTY_CONTENT_HASH,
          },
        },
      },
    );
    const turnPromise = system.startTurn(provider);
    await provider.waitForFrame(1);
    await system.cancel({ reason: "stop before the tool call" });
    provider.releaseGate();
    const turn = await turnPromise;
    assert.equal(turn.aborted, true);
    assert.equal(turn.toolCall, null, "the aborted turn exposes no tool call");
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.proposed").length, 0);
    assert.equal(eventsOfType(events, "tool.finished").length, 0);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a provider failure fails the run and never claims completion", async () => {
  const dir = await makeRoot("provider-fail");
  const system = await HarnessSystem.create({ dir });
  try {
    await system.startTask({ objective: "fail", message: "fail" });
    const provider: ProviderPort = {
      providerId: "broken",
      model: "broken-1",
      async *stream(): AsyncIterable<ProviderFrame> {
        yield { type: "delta", text: "partial " };
        yield { type: "error", error: { code: "PROVIDER_FAILED", message: "boom", retryable: false } };
      },
    };
    const turn = await system.startTurn(provider);
    assert.equal(turn.error?.code, "PROVIDER_FAILED");
    assert.equal(system.runState(), "failed");
    const events = await system.events();
    assert.equal(eventsOfType(events, "run.completed").length, 0);
    assert.equal(eventsOfType(events, "provider.message_completed").length, 0);
    assert.equal(eventsOfType(events, "run.failed").length, 1);
  } finally {
    await system.dispose();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
