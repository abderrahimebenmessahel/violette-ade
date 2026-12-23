import assert from "node:assert/strict";
import { OrderedEventConsumer } from "@violette/contracts";
import { assertContiguous, expectVioletteError, scenario, startRun } from "../kit/helpers.ts";

export const reconnectGapScenario = scenario(
  "reconnect-with-gap-and-out-of-order",
  "Gap detection, duplicate suppression, and ordered consumption across reconnect",
  ["TRANS-2", "TRANS-3", "TRANS-4", "TRANS-5", "TRANS-7"],
  async (ctx) => {
    let system = await ctx.newSystem();
    await startRun(system);
    const all = await system.events();
    const verified = await system.verifyCanon();
    if (!verified.ok) assert.fail("Canon must verify before the reconnect test");
    const head = verified.lastSeq;
    assert.ok(head >= 4);

    // Replay from just after seq 1, then continue with live delivery.
    const iterator = system.subscribe(1)[Symbol.asyncIterator]();
    for (let expected = 2; expected <= head; expected += 1) {
      const next = await iterator.next();
      assert.equal(next.done, false);
      assert.equal(next.value?.seq, expected);
    }
    const summary = await system.appendSessionSummary({ summary: "live event" });
    let lastLiveSeq = head;
    for (;;) {
      const live = await iterator.next();
      assert.equal(live.done, false);
      const seq = live.value?.seq ?? -1;
      assert.equal(seq, lastLiveSeq + 1, "live delivery continues without a gap");
      lastLiveSeq = seq;
      if (seq === summary.seq) break;
    }
    await iterator.return?.();

    // Consumer-side ordering: a future event is buffered, duplicates drop,
    // and the gap fills strictly in seq order.
    const applied: number[] = [];
    const consumer = new OrderedEventConsumer({
      afterSeq: -1,
      onEvent: (event) => {
        applied.push(event.seq);
      },
    });
    assert.equal(await consumer.accept(all[2] as never), "buffered");
    assert.equal(consumer.bufferedSeq()[0], 2);
    assert.equal(await consumer.accept(all[0] as never), "applied");
    assert.equal(await consumer.accept(all[1] as never), "applied");
    assert.equal(await consumer.accept(all[0] as never), "duplicate");
    assert.equal(await consumer.accept(all[1] as never), "duplicate");
    assert.deepEqual(applied, [0, 1, 2]);
    assert.ok(consumer.duplicateCount >= 2);
    for (let index = 3; index < all.length; index += 1) {
      await consumer.accept(all[index] as never);
    }
    assert.deepEqual(applied, all.map((event) => event.seq));

    // Retention gap: a subscriber below retained history gets a typed error,
    // never a silent skip.
    await system.dispose();
    system = await ctx.newSystem({ retainFromSeq: 3 });
    const gapIterator = system.subscribe(0)[Symbol.asyncIterator]();
    await expectVioletteError(gapIterator.next(), "EVENT_GAP");
    await system.dispose();
  },
);

export const restartReplayScenario = scenario(
  "restart-seq-continuity-and-replay",
  "Restart continues durable seq without reuse and replays exactly from the requested position",
  ["TRANS-3", "TRANS-6", "TRANS-8", "TRANS-9"],
  async (ctx) => {
    let system = await ctx.newSystem();
    await startRun(system);
    const before = await system.events();
    const verified = await system.verifyCanon();
    if (!verified.ok) assert.fail("Canon must verify before restart");
    const previousHead = verified.lastSeq;
    await system.dispose();

    system = await ctx.newSystem();
    const after = await system.events();
    assert.ok(after.length > before.length);
    for (let index = 0; index < before.length; index += 1) {
      assert.equal(after[index]?.eventId, before[index]?.eventId, "existing rows are unchanged");
    }
    const firstNew = after[before.length];
    assert.equal(firstNew?.type, "runtime.restarted");
    assert.equal(firstNew?.seq, previousHead + 1, "no seq reuse after restart");
    assert.equal(firstNew?.payload.previousRuntimeId !== null, true);
    assertContiguous(after);

    const iterator = system.subscribe(previousHead)[Symbol.asyncIterator]();
    const expectedNewEvents = after.length - before.length;
    const replayedAll: number[] = [];
    for (let index = 0; index < expectedNewEvents; index += 1) {
      const next = await iterator.next();
      assert.equal(next.done, false);
      replayedAll.push(next.value.seq);
    }
    await iterator.return?.();
    assert.deepEqual(replayedAll, after.slice(before.length).map((event) => event.seq));

    const applied: string[] = [];
    const consumer = new OrderedEventConsumer({
      afterSeq: previousHead,
      onEvent: (event) => {
        applied.push(event.eventId);
      },
      maxBuffered: 1000,
    });
    for (const event of after.slice(before.length)) {
      await consumer.accept(event);
    }
    await consumer.accept(firstNew as never);
    assert.equal(applied.length, after.length - before.length, "duplicate replay applied once");

    await expectVioletteError(
      system.execute({
        toolCallId: "99999999-9999-4999-8999-999999999999",
        proposalHash: "0".repeat(64),
      }),
      "TOOL_NOT_FOUND",
    );

    await system.dispose();
  },
);
