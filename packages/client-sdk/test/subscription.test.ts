import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { EventEnvelope } from "@violette/contracts";
import { SidecarSubscription } from "../src/subscription.ts";

function event(seq: number, overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    schemaVersion: "2.0.0",
    eventId: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    commandId: null,
    seq,
    projectId: "project-1",
    taskId: "task-1",
    runId: null,
    causationId: null,
    correlationId: null,
    timestamp: "2026-12-14T10:00:00.000Z",
    type: "command.completed",
    canonRef: { branchId: "main", rowIndex: seq },
    payload: {},
    ...overrides,
  } as EventEnvelope;
}

function subscription(maxQueuedEvents = 4): SidecarSubscription {
  return new SidecarSubscription({ id: "sub-1", afterSeq: -1, maxQueuedEvents });
}

describe("client subscription", () => {
  it("delivers in order and drops duplicate seq values", async () => {
    const sub = subscription();
    sub.push(event(0));
    sub.push(event(0));
    const first = await sub.next();
    assert.equal(first.value?.seq, 0);
    assert.equal(sub.lastSeq, 0);
    assert.equal(sub.lastReceivedSeq, 0);
    sub.end();
    assert.equal((await sub.next()).done, true);
  });

  it("fails with EVENT_GAP instead of skipping a hole", async () => {
    const sub = subscription();
    sub.push(event(0));
    sub.push(event(2));
    await assert.rejects(sub.next(), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "EVENT_GAP");
      assert.equal((error as { details?: { expectedSeq?: number } }).details?.expectedSeq, 1);
      return true;
    });
  });

  it("bounds its buffer and reports BACKPRESSURE with the last delivered seq", async () => {
    let overflowError: unknown = null;
    const sub = new SidecarSubscription({
      id: "sub-bp",
      afterSeq: -1,
      maxQueuedEvents: 2,
      onOverflow: (_subscription, error) => {
        overflowError = error;
      },
    });
    const pending = sub.next();
    sub.push(event(0)); // handed directly to the waiting consumer
    assert.equal((await pending).value?.seq, 0);
    sub.push(event(1));
    sub.push(event(2));
    sub.push(event(3)); // over the bound
    assert.equal((overflowError as { code?: string }).code, "BACKPRESSURE");
    assert.equal(
      (overflowError as { details?: { lastDeliveredSeq?: number } }).details?.lastDeliveredSeq,
      0,
    );
    await assert.rejects(sub.next(), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "BACKPRESSURE");
      return true;
    });
  });

  it("resynchronizes from the last consumed seq after a failure", async () => {
    const first = subscription(2);
    const pending = first.next();
    first.push(event(0)); // handed to the waiting consumer
    const received = [(await pending).value?.seq];
    first.push(event(1));
    first.push(event(2));
    first.push(event(3)); // over the bound
    await assert.rejects(async () => {
      for (;;) {
        const next = await first.next();
        if (next.done === true) return;
        if (next.value !== undefined) received.push(next.value.seq);
      }
    }, (error: unknown) => (error as { code?: string }).code === "BACKPRESSURE");
    assert.deepEqual(received, [0], "overflow drops the buffer; resync re-fetches it");

    const replacement = new SidecarSubscription({
      id: "sub-2",
      afterSeq: first.lastSeq,
      maxQueuedEvents: 8,
    });
    replacement.push(event(1));
    replacement.push(event(2));
    assert.equal((await replacement.next()).value?.seq, 1);
    assert.equal((await replacement.next()).value?.seq, 2);
  });

  it("ends without a failure when the server ends the subscription", async () => {
    const sub = subscription();
    const pending = sub.next();
    sub.end();
    const result = await pending;
    assert.equal(result.done, true);
    assert.equal(sub.lastFailure, null);
  });
});
