import assert from "node:assert/strict";
import type { ProviderConfig } from "@violette/contracts";
import {
  eventsOfType,
  newFakeProvider,
  newProviderConfig,
  scenario,
  startRun,
} from "../kit/helpers.ts";
import { FakeProvider } from "../reference/provider.ts";

export const providerCancellationScenario = scenario(
  "cancel-during-provider-streaming",
  "AbortSignal stops provider streaming promptly with no completion or tool events",
  ["CAN-1", "CAN-5", "PROV-2", "PROV-5", "TRANS-8"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      const provider = newFakeProvider(
        { text: "streaming output that must stop mid-flight", chunkSize: 4, gateAfterFrame: 1 },
        { providerId: "cancel-provider" },
      );

      const turnPromise = system.startTurn(provider);
      await provider.waitForFrame(1);
      const cancelPromise = system.cancel({
        reason: "user pressed stop",
        commandId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      });
      // Release inside the cancellation window: the provider observes the
      // abort and the runtime must record provider.aborted before run.cancelled.
      provider.releaseGate();
      const cancelResult = await cancelPromise;
      assert.equal(cancelResult.stage, "provider");

      const turn = await turnPromise;
      assert.equal(turn.aborted, true);
      assert.equal(turn.message, null);
      assert.equal(turn.frames.length, 1, "only the frame emitted before abort survives");
      assert.equal(turn.frames[0]?.frameSeq, 0);
      assert.equal(turn.frames[0]?.durable, false);
      assert.equal("seq" in (turn.frames[0] as object), false);
      assert.equal("eventId" in (turn.frames[0] as object), false);

      const events = await system.events();
      assert.equal(eventsOfType(events, "provider.message_completed").length, 0);
      assert.equal(eventsOfType(events, "tool.proposed").length, 0);
      assert.equal(eventsOfType(events, "provider.aborted").length, 1);
      const aborted = eventsOfType(events, "provider.aborted")[0];
      assert.equal(aborted?.payload.framesEmitted, 1);
      const cancelled = eventsOfType(events, "run.cancelled")[0];
      assert.equal(cancelled?.payload.stage, "provider");
      assert.equal(cancelled?.payload.framesEmitted, 1);
      assert.equal(system.runState(), "cancelled");

      const indexOf = (type: string): number => events.findIndex((event) => event.type === type);
      assert.ok(indexOf("provider.started") < indexOf("run.cancel_requested"));
      assert.ok(indexOf("run.cancel_requested") < indexOf("provider.aborted"));
      assert.ok(indexOf("provider.aborted") < indexOf("run.cancelled"));
    } finally {
      await system.dispose();
    }
  },
);

export const providerIndependenceScenario = scenario(
  "provider-explicit-config-and-independence",
  "Providers require explicit configuration, share no client, and stream deterministically",
  ["PROV-1", "PROV-3", "PROV-4", "SEC-1"],
  async (ctx) => {
    assert.throws(
      () => new FakeProvider({} as ProviderConfig, { text: "x" }),
      (error: unknown) =>
        (error as { code?: string }).code === "PROVIDER_CONFIG_REQUIRED",
    );
    assert.throws(
      () => new FakeProvider(newProviderConfig({ transport: "http" }), { text: "x" }),
      (error: unknown) =>
        (error as { code?: string }).code === "PROVIDER_CONFIG_REQUIRED",
    );

    const system = await ctx.newSystem();
    try {
      await startRun(system);
      const first = newFakeProvider({ text: "alpha alpha alpha" }, { providerId: "provider-a" });
      const second = newFakeProvider({ text: "beta beta" }, { providerId: "provider-b" });

      const firstTurn = await system.startTurn(first);
      const secondTurn = await system.startTurn(second);

      assert.equal(firstTurn.message, "alpha alpha alpha");
      assert.equal(secondTurn.message, "beta beta");
      assert.equal(first.calls.length, 1);
      assert.equal(second.calls.length, 1);
      assert.notEqual(first.calls[0], second.calls[0]);
      assert.deepEqual(
        firstTurn.frames.map((frame) => (frame.payload as { text: string }).text).join(""),
        "alpha alpha alpha",
      );
      assert.deepEqual(
        secondTurn.frames.map((frame) => (frame.payload as { text: string }).text).join(""),
        "beta beta",
      );
      assert.equal(eventsOfType(await system.events(), "provider.message_completed").length, 2);
    } finally {
      await system.dispose();
    }
  },
);
