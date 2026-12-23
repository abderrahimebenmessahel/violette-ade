import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type {
  CanonPort,
  CanonVerifyResult,
  DurableEventDraft,
  EventEnvelope,
  EventType,
} from "@violette/contracts";
import { buildEventDraft } from "@violette/contracts";
import { HostEventTransport } from "../../src/transport/durable-transport.ts";

class FakeCanon implements CanonPort {
  readonly branchId = "main";
  readonly events: EventEnvelope[] = [];
  readonly appendCalls: Array<{ seq: number; at: number }> = [];
  beforeAppend: (() => Promise<void>) | null = null;
  readAfterOverride: EventEnvelope[] | null = null;
  closed = false;

  async append(draft: DurableEventDraft): Promise<EventEnvelope> {
    if (this.beforeAppend !== null) await this.beforeAppend();
    const seq = this.events.length;
    const envelope = {
      ...draft,
      seq,
      canonRef: { branchId: this.branchId, rowIndex: seq },
    } as unknown as EventEnvelope;
    this.events.push(envelope);
    this.appendCalls.push({ seq, at: Date.now() });
    return envelope;
  }

  async readAll(): Promise<readonly EventEnvelope[]> {
    return this.events;
  }

  async readAfter(seq: number): Promise<readonly EventEnvelope[]> {
    if (this.readAfterOverride !== null) return this.readAfterOverride;
    return this.events.filter((event) => event.seq > seq);
  }

  async headSeq(): Promise<number> {
    return this.events.length - 1;
  }

  async verify(): Promise<CanonVerifyResult> {
    return {
      ok: true,
      rows: this.events.length,
      lastRowHash: "f".repeat(64),
      lastSeq: this.events.length - 1,
      fileBytes: 0,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function draft<T extends EventType>(type: T, payload: unknown): DurableEventDraft<T> {
  return buildEventDraft({
    type,
    payload: payload as never,
    eventId: randomUUID(),
    projectId: "project-1",
    taskId: "task-1",
    runId: null,
    timestamp: new Date().toISOString(),
  });
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("host durable transport", () => {
  it("persists in Canon before publishing, then delivers live", async () => {
    const canon = new FakeCanon();
    const transport = new HostEventTransport(canon);
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    canon.beforeAppend = () => gate;

    const iterator = transport.subscribe(-1)[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();

    const appendPromise = transport.append(draft("runtime.started", {
      runtimeId: randomUUID(),
      contractVersion: "2.0.0",
      platform: "other",
      nodeVersion: "v22.24.0",
      pid: 1,
    }));
    await tick();
    const early = await Promise.race([
      first.then(() => "published"),
      tick().then(() => "pending"),
    ]);
    assert.equal(early, "pending", "no subscriber sees the event before Canon append resolves");
    assert.equal(canon.appendCalls.length, 0);

    released();
    const appended = await appendPromise;
    const delivered = await first;
    assert.equal(delivered.done, false);
    assert.equal(delivered.value?.eventId, appended.eventId);
    assert.equal(delivered.value?.seq, 0);

    await transport.close();
    await iterator.return?.(undefined);
  });

  it("replays from afterSeq and continues live without a gap", async () => {
    const canon = new FakeCanon();
    const transport = new HostEventTransport(canon);
    await transport.append(draft("runtime.started", {}));
    await transport.append(draft("command.received", {}));

    const iterator = transport.subscribe(0)[Symbol.asyncIterator]();
    const replay = await iterator.next();
    assert.equal(replay.value?.seq, 1);

    const livePromise = iterator.next();
    await transport.append(draft("command.completed", {}));
    const live = await livePromise;
    assert.equal(live.value?.seq, 2);

    await transport.close();
    await iterator.return?.(undefined);
  });

  it("skips duplicates but rejects a replay hole", async () => {
    const canon = new FakeCanon();
    const transport = new HostEventTransport(canon);
    await transport.append(draft("runtime.started", {}));

    const duplicateView = [canon.events[0]!, canon.events[0]!];
    canon.readAfterOverride = duplicateView;
    const iterator = transport.subscribe(-1)[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.value?.seq, 0);
    const live = iterator.next();
    await tick();
    await transport.close();
    const ended = await live;
    assert.equal(ended.done, true);

    const hole = canon.events[0]!;
    const gapEvent = {
      ...hole,
      seq: 2,
      canonRef: { branchId: "main", rowIndex: 2 },
    } as unknown as EventEnvelope;
    canon.readAfterOverride = [hole, gapEvent];
    const gapTransport = new HostEventTransport(canon);
    const gapIterator = gapTransport.subscribe(-1)[Symbol.asyncIterator]();
    assert.equal((await gapIterator.next()).value?.seq, 0);
    await assert.rejects(gapIterator.next(), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "EVENT_GAP");
      assert.equal((error as { details?: { expectedSeq?: number } }).details?.expectedSeq, 1);
      return true;
    });
    await gapTransport.close();
  });

  it("bounds every subscriber queue and reports BACKPRESSURE with the last delivered seq", async () => {
    const canon = new FakeCanon();
    const transport = new HostEventTransport(canon, { maxQueuedEvents: 2 });
    const iterator = transport.subscribe(-1)[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();

    for (let index = 0; index < 6; index += 1) {
      await transport.append(draft("command.completed", { index }));
    }

    const delivered: number[] = [];
    let lastDelivered = -1;
    const firstResult = await first;
    if (firstResult.done !== true && firstResult.value !== undefined) {
      delivered.push(firstResult.value.seq);
      lastDelivered = firstResult.value.seq;
    }
    await assert.rejects(
      async () => {
        for (;;) {
          const next = await iterator.next();
          if (next.done === true) return;
          if (next.value !== undefined) {
            delivered.push(next.value.seq);
            lastDelivered = next.value.seq;
          }
        }
      },
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "BACKPRESSURE");
        assert.equal(
          (error as { details?: { lastDeliveredSeq?: number } }).details?.lastDeliveredSeq,
          lastDelivered,
        );
        assert.equal(
          (error as { details?: { maxQueuedEvents?: number } }).details?.maxQueuedEvents,
          2,
        );
        return true;
      },
    );
    assert.deepEqual(delivered, [0, 1, 2]);

    // Resync replays the events the failed subscription did not deliver.
    const resync = transport.subscribe(lastDelivered)[Symbol.asyncIterator]();
    const replayed: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const next = await resync.next();
      assert.equal(next.done, false);
      if (next.value !== undefined) replayed.push(next.value.seq);
    }
    assert.deepEqual(replayed, [3, 4, 5]);

    await transport.close();
    await resync.return?.(undefined);
  });

  it("refuses a subscription position before retained history", async () => {
    const canon = new FakeCanon();
    const transport = new HostEventTransport(canon, { retainFromSeq: 5 });
    const iterator = transport.subscribe(1)[Symbol.asyncIterator]();
    await assert.rejects(iterator.next(), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "EVENT_GAP");
      assert.equal(
        (error as { details?: { earliestAvailableSeq?: number } }).details?.earliestAvailableSeq,
        5,
      );
      return true;
    });
  });

  it("ends subscribers on close and rejects appends afterwards", async () => {
    const canon = new FakeCanon();
    const transport = new HostEventTransport(canon);
    const iterator = transport.subscribe(-1)[Symbol.asyncIterator]();
    const pending = iterator.next();
    await tick();
    await transport.close();
    assert.equal((await pending).done, true);
    await assert.rejects(transport.append(draft("command.completed", {})), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "INTERNAL_ERROR");
      return true;
    });
    assert.equal(transport.subscriberCount(), 0);
  });
});
