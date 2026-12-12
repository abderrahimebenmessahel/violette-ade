import assert from "node:assert/strict";
import test from "node:test";
import { FakeProvider, newProviderConfig, referenceTarget } from "@novaade/conformance";
import { CONFIG, newDir } from "./util.ts";

/**
 * Finding R10: the provider surface is text-only. There is no tool-call frame,
 * no parser, and no path from a provider turn to `tool.proposed`. CAN-5 ("an
 * aborted provider turn emits no tool proposals") is therefore vacuous: no code
 * could emit a proposal from a turn. The test records the missing interface.
 */
test("CAN-5 observation: provider output cannot produce a tool proposal", async () => {
  const dir = await newDir("text-only-provider");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const toolCallText = JSON.stringify({
      tool: "write",
      arguments: { path: "a.txt", content: "x" },
    });
    const provider = new FakeProvider(newProviderConfig(), { text: `I will call ${toolCallText}` });
    await system.startTurn(provider);
    const events = await system.events();
    assert.equal(events.filter((event) => event.type === "tool.proposed").length, 0);
    assert.equal(events.filter((event) => event.type === "provider.message_completed").length, 1);
  } finally {
    await system.dispose();
  }
});

/**
 * Finding R11: `startTurn` has no "a turn is already running" state. It
 * overwrites `activeTurn`, so cancellation aborts only the most recent turn.
 * The first turn then completes *after* `run.cancelled`, appending a durable
 * message to a terminal run.
 */
test("RUN-5/CAN-6: a terminal run cannot accrue a provider completion from an earlier concurrent turn", async () => {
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
      gateAfterFrame: 1,
    });

    const firstTurn = system.startTurn(first);
    await first.waitForFrame(1);
    const secondTurn = system.startTurn(second);
    await second.waitForFrame(1);

    await system.cancel({ reason: "stop" });
    second.releaseGate();
    await secondTurn.catch(() => undefined);

    // The first turn was never aborted; let it finish.
    first.releaseGate();
    await firstTurn.catch(() => undefined);

    const events = await system.events();
    const terminalIndex = events.findIndex((event) => event.type === "run.cancelled");
    assert.ok(terminalIndex >= 0, "the run reached a terminal state");
    const afterTerminal = events.slice(terminalIndex + 1).filter(
      (event) => event.runId === events[terminalIndex]?.runId,
    );
    assert.deepEqual(
      afterTerminal.map((event) => event.type),
      [],
      "no run-scoped event may follow the terminal event",
    );
  } finally {
    await system.dispose();
  }
});
