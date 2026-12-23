import type { EventEnvelope } from "@violette/contracts";
import { violetteError, type EventTransport } from "@violette/contracts";
import type { JsonlCanon } from "./canon.ts";

type Next<T> =
  | { kind: "value"; value: T }
  | { kind: "done" }
  | { kind: "overflow" };

/**
 * Bounded subscriber queue (TRANS-10). A slow consumer never grows the queue
 * without bound; on overflow the subscription fails with BACKPRESSURE and the
 * last delivered seq, and the caller resynchronizes with subscribe(afterSeq).
 */
class BoundedQueue<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: Next<T>) => void> = [];
  private ended = false;
  private overflowed = false;
  private readonly maxQueued: number;

  constructor(maxQueued: number) {
    this.maxQueued = maxQueued;
  }

  push(value: T): boolean {
    if (this.overflowed) return false;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter({ kind: "value", value });
      return true;
    }
    if (this.values.length >= this.maxQueued) {
      this.overflowed = true;
      return false;
    }
    this.values.push(value);
    return true;
  }

  end(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ kind: "done" });
  }

  next(): Promise<Next<T>> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ kind: "value", value });
    if (this.overflowed) return Promise.resolve({ kind: "overflow" });
    if (this.ended) return Promise.resolve({ kind: "done" });
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

/**
 * Durable transport reference implementation.
 *
 * `append` = Canon append + fsync, THEN publish. Subscribers may see duplicates
 * during replay/live merge; the consumer-side dedupe is part of the contract.
 * `retainFromSeq` simulates compaction for reconnect-gap conformance.
 */
export class DurableTransport implements EventTransport {
  private readonly canon: JsonlCanon;
  private readonly retainFromSeq: number;
  private readonly maxQueuedEvents: number;
  private readonly subscribers = new Set<BoundedQueue<EventEnvelope>>();
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(canon: JsonlCanon, options: { retainFromSeq?: number; maxQueuedEvents?: number } = {}) {
    this.canon = canon;
    this.retainFromSeq = options.retainFromSeq ?? 0;
    this.maxQueuedEvents = options.maxQueuedEvents ?? 512;
  }

  async append(draft: Parameters<EventTransport["append"]>[0]): Promise<EventEnvelope> {
    if (this.closed) throw violetteError("INTERNAL_ERROR", "transport is closed");
    return this.serialize(async () => {
      const envelope = await this.canon.append(draft);
      for (const subscriber of this.subscribers) {
        subscriber.push(structuredClone(envelope));
      }
      return envelope;
    });
  }

  async headSeq(): Promise<number> {
    return this.canon.headSeq();
  }

  async *subscribe(afterSeq: number): AsyncGenerator<EventEnvelope> {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < -1) {
      throw violetteError("INVALID_PARAMS", "afterSeq must be an integer >= -1");
    }
    if (afterSeq + 1 < this.retainFromSeq) {
      throw violetteError(
        "EVENT_GAP",
        "requested position predates retained history; a full resync is required",
        {
          details: {
            requestedAfterSeq: afterSeq,
            earliestAvailableSeq: this.retainFromSeq,
          },
        },
      );
    }

    const queue = new BoundedQueue<EventEnvelope>(this.maxQueuedEvents);
    this.subscribers.add(queue);
    try {
      let last = afterSeq;
      const replay = await this.canon.readAfter(afterSeq);
      for (const event of replay) {
        if (event.seq < this.retainFromSeq) continue;
        if (event.seq <= last) continue;
        if (event.seq !== last + 1) {
          throw violetteError("EVENT_GAP", "durable log has a hole during replay", {
            details: { expectedSeq: last + 1, receivedSeq: event.seq },
          });
        }
        last = event.seq;
        yield event;
      }

      for (;;) {
        const next = await queue.next();
        if (next.kind === "done") return;
        if (next.kind === "overflow") {
          throw violetteError(
            "BACKPRESSURE",
            "subscriber queue overflowed; resynchronize with subscribe(afterSeq)",
            {
              details: {
                lastDeliveredSeq: last,
                maxQueuedEvents: this.maxQueuedEvents,
              },
            },
          );
        }
        const event = next.value;
        if (event.seq <= last) continue;
        if (event.seq !== last + 1) {
          throw violetteError("EVENT_GAP", "live event arrived out of order", {
            details: { expectedSeq: last + 1, receivedSeq: event.seq },
          });
        }
        last = event.seq;
        yield event;
      }
    } finally {
      this.subscribers.delete(queue);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const subscriber of this.subscribers) subscriber.end();
    this.subscribers.clear();
  }

  private async serialize<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }
}
