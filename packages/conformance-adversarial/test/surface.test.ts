import assert from "node:assert/strict";
import test from "node:test";
import { FakeProvider, newProviderConfig, referenceTarget } from "@violette/conformance";
import type { ProviderFrame, ProviderPort } from "@violette/contracts";
import { CONFIG, newDir } from "./util.ts";

/**
 * F7 (was R10): v1's provider surface was text-only, so `CAN-5` was vacuous.
 * v2 adds a `tool_call` frame; the runtime creates its own `toolCallId` and the
 * proposal is durable and attributable to the provider.
 */
test("F7: provider output can request a tool, with distinct provider and runtime ids", async () => {
  const dir = await newDir("tool-call-provider");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const provider = new FakeProvider(newProviderConfig(), {
      toolCall: {
        providerToolCallId: "provider-call-1",
        toolName: "read",
        arguments: { path: "a.txt" },
      },
    });
    const turn = await system.startTurn(provider);
    assert.equal(turn.toolCall?.providerToolCallId, "provider-call-1");
    assert.equal(turn.toolCall?.toolName, "read");

    const proposal = await system.propose({
      toolName: "read",
      args: { path: "a.txt" },
      providerToolCallId: turn.toolCall?.providerToolCallId,
    });
    const events = await system.events();
    const proposed = events.filter((event) => event.type === "tool.proposed");
    assert.equal(proposed.length, 1);
    assert.equal(proposed[0]?.type, "tool.proposed");
    if (proposed[0]?.type !== "tool.proposed") throw new Error("expected tool.proposed");
    assert.equal(proposed[0].payload.origin, "provider");
    assert.equal(proposed[0].payload.providerToolCallId, "provider-call-1");
    assert.equal(
      proposed[0].payload.toolCallId,
      proposal.toolCallId,
      "the runtime toolCallId is its own authority",
    );
    assert.notEqual(proposed[0].payload.toolCallId, "provider-call-1");
    assert.equal(
      events.filter((event) => event.type === "provider.message_completed").length,
      1,
      "the assistant text before the call is durable",
    );
  } finally {
    await system.dispose();
  }
});

/**
 * F10 (was R11): `startTurn` had no in-flight guard, so two turns could run and
 * the first could append a completion after `run.cancelled`. v2 refuses the
 * second turn with TURN_IN_PROGRESS; no run-scoped event follows the terminal.
 */
test("F10: a second provider turn is refused and no completion follows the terminal event", async () => {
  const dir = await newDir("two-turns");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const first = new FakeProvider(newProviderConfig({ providerId: "first" }), {
      text: "first output",
      gateAfterFrame: 1,
    });
    const second = new FakeProvider(newProviderConfig({ providerId: "second" }), {
      text: "second output",
    });

    const firstTurn = system.startTurn(first);
    await first.waitForFrame(1);
    await assert.rejects(
      system.startTurn(second),
      (error: unknown) => (error as { code?: string }).code === "TURN_IN_PROGRESS",
    );
    assert.equal(second.calls.length, 0, "the second provider was never invoked");

    first.releaseGate();
    await firstTurn;
    await system.cancel({ reason: "stop" });

    const events = await system.events();
    const terminalIndex = events.findIndex((event) => event.type === "run.cancelled");
    assert.ok(terminalIndex >= 0, "the run reached a terminal state");
    const afterTerminal = events
      .slice(terminalIndex + 1)
      .filter((event) => event.runId === events[terminalIndex]?.runId)
      // A command receipt records the cancel itself; it is not run work.
      .filter((event) => !event.type.startsWith("command."));
    assert.deepEqual(
      afterTerminal.map((event) => event.type),
      [],
      "no provider, tool, or run event may follow the terminal event",
    );
  } finally {
    await system.dispose();
  }
});

/**
 * CAN-5 is real in v2: an aborted turn exposes no tool call even when the
 * provider would have emitted one.
 */
test("CAN-5: an aborted turn cannot execute a tool call", async () => {
  const dir = await newDir("aborted-tool-call");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const provider = new FakeProvider(newProviderConfig(), {
      text: "partial",
      gateAfterFrame: 1,
      toolCall: {
        providerToolCallId: "provider-call-abort",
        toolName: "read",
        arguments: { path: "a.txt" },
      },
    });
    const turnPromise = system.startTurn(provider);
    await provider.waitForFrame(1);
    const cancelPromise = system.cancel({ reason: "abort" });
    provider.releaseGate();
    await cancelPromise;
    const turn = await turnPromise;
    assert.equal(turn.aborted, true);
    assert.equal(turn.toolCall, null);
    const events = await system.events();
    assert.equal(events.filter((event) => event.type === "tool.proposed").length, 0);
  } finally {
    await system.dispose();
  }
});

/** Type-level sanity: the stream contract still allows text-only providers. */
test("PROV-5: text-only provider frames still complete normally", async () => {
  const dir = await newDir("text-only");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const provider: ProviderPort = {
      providerId: "text",
      model: "text-1",
      async *stream(): AsyncIterable<ProviderFrame> {
        yield { type: "delta", text: "hello" };
        yield { type: "completed", message: "hello", frameCount: 1 };
      },
    };
    const turn = await system.startTurn(provider);
    assert.equal(turn.message, "hello");
    assert.equal(turn.toolCall, null);
  } finally {
    await system.dispose();
  }
});
