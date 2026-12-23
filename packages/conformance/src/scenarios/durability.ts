import assert from "node:assert/strict";
import {
  EMPTY_HASH,
  eventsOfType,
  expectVioletteError,
  externalWrite,
  proposeRead,
  proposeWrite,
  readProjectFile,
  scenario,
  startRun,
} from "../kit/helpers.ts";

export const approvalBindingScenario = scenario(
  "approval-bound-to-exact-proposal",
  "An approval under a different proposalHash is rejected; approvals are single-use",
  ["TOOL-2", "TOOL-3", "TOOL-4", "TOOL-5", "TOOL-6", "TOOL-7", "TEX-1"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      await expectVioletteError(
        system.propose({
          toolName: "write",
          args: { path: "missing-base.txt", content: "x" } as never,
        }),
        "INVALID_PARAMS",
      );

      const proposal = await proposeWrite(system, "bound.txt", "content\n", EMPTY_HASH);

      await expectVioletteError(
        system.decide({
          toolCallId: proposal.toolCallId,
          proposalHash: "f".repeat(64),
          decision: "approve",
        }),
        "APPROVAL_MISMATCH",
      );
      assert.equal(system.toolState(proposal.toolCallId), "awaiting_approval");

      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
        approvalId: "approval-1",
      });
      assert.equal(system.toolState(proposal.toolCallId), "approved");

      // A second decision under a new commandId is not another approval.
      await expectVioletteError(
        system.decide({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
          decision: "approve",
        }),
        "TOOL_NOT_APPROVED",
      );

      const executed = await system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
      });
      assert.equal(executed.status, "succeeded");

      const deniedProposal = await proposeWrite(system, "denied.txt", "never\n", EMPTY_HASH);
      await system.decide({
        toolCallId: deniedProposal.toolCallId,
        proposalHash: deniedProposal.proposalHash,
        decision: "deny",
        reason: "not needed",
      });
      assert.equal(system.toolState(deniedProposal.toolCallId), "denied");
      const deniedEvents = eventsOfType(await system.events(), "tool.denied");
      assert.equal(deniedEvents.length, 1);
      assert.equal(deniedEvents[0]?.payload.reason, "not needed");
      await expectVioletteError(
        system.execute({
          toolCallId: deniedProposal.toolCallId,
          proposalHash: deniedProposal.proposalHash,
        }),
        "TOOL_ALREADY_FINISHED",
      );
    } finally {
      await system.dispose();
    }
  },
);

export const cancelDuringExecutionScenario = scenario(
  "cancel-during-tool-execution",
  "Cancellation during execution waits for the durable step boundary; no partial mutation is left",
  ["CAN-3", "CAN-6", "TEX-9"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      const baseHash = await externalWrite(system, "race.txt", "old\n");
      await startRun(system);
      const proposal = await proposeWrite(system, "race.txt", "new\n", baseHash);
      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });

      const executePromise = system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
      });
      const cancelPromise = system.cancel({ reason: "stop during write" });
      const [executed, cancelled] = await Promise.all([executePromise, cancelPromise]);

      assert.equal(executed.status, "succeeded");
      assert.equal(cancelled.stage, "tool");
      assert.equal(system.runState(), "cancelled");
      assert.equal(await readProjectFile(system, "race.txt"), "new\n");
      const events = await system.events();
      assert.equal(eventsOfType(events, "run.cancelled").length, 1);
      assert.equal(eventsOfType(events, "tool.cancelled").length, 0);
      assert.equal(eventsOfType(events, "tool.finished").length, 1);
    } finally {
      await system.dispose();
    }
  },
);

export const canonLeaseScenario = scenario(
  "one-writer-canon-lease",
  "A second writer over the same Canon branch is refused, and restart after release succeeds",
  ["CANON-1"],
  async (ctx) => {
    const first = await ctx.newSystem();
    await startRun(first);
    await expectVioletteError(ctx.newSystem(), "CANON_LOCKED");
    await first.dispose();
    const second = await ctx.newSystem();
    assert.equal(second.runState(), "running");
    await second.dispose();
  },
);

export const durableBeforePublishScenario = scenario(
  "durable-persist-before-publication",
  "Every event observed by a subscriber is already durable in Canon",
  ["TRANS-1"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      const iterator = system.subscribe(-1)[Symbol.asyncIterator]();
      const replayed = await iterator.next();
      assert.equal(replayed.done, false);
      const replayedEvent = replayed.value;
      assert.ok(replayedEvent !== undefined);
      const afterReplay = await system.verifyCanon();
      assert.equal(afterReplay.ok, true);
      if (!afterReplay.ok) throw new Error("Canon must verify");
      assert.ok(afterReplay.lastSeq >= replayedEvent.seq);
      assert.ok(
        (await system.events()).some((event) => event.eventId === replayedEvent.eventId),
      );

      await startRun(system);
      // Live delivery: the next event must already be in the verified log.
      const live = await iterator.next();
      assert.equal(live.done, false);
      const liveEvent = live.value;
      assert.ok(liveEvent !== undefined);
      const verify = await system.verifyCanon();
      assert.equal(verify.ok, true);
      if (!verify.ok) throw new Error("Canon must verify");
      assert.ok(
        verify.lastSeq >= liveEvent.seq,
        "published event position must be durable",
      );
      assert.ok((await system.events()).some((event) => event.eventId === liveEvent.eventId));
      await iterator.return?.();
    } finally {
      await system.dispose();
    }
  },
);
