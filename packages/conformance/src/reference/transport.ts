import type { EventEnvelope } from "@novaade/contracts";
import { novaError, type EventTransport } from "@novaade/contracts";
import type { JsonlCanon } from "./canon.ts";

class AsyncQueue<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private ended = false;

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter({ value, done: false });
    } else {
      this.values.push(value);
    }
  }

  end(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ value, done: false });
    if (this.ended) return Promise.resolve({ value: undefined, done: true });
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
  private readonly subscribers = new Set<AsyncQueue<EventEnvelope>>();
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(canon: JsonlCanon, options: { retainFromSeq?: number } = {}) {
    this.canon = canon;
    this.retainFromSeq = options.retainFromSeq ?? 0;
  }

  async append(draft: Parameters<EventTransport["append"]>[0]): Promise<EventEnvelope> {
    if (this.closed) throw novaError("INTERNAL_ERROR", "transport is closed");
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
      throw novaError("INVALID_PARAMS", "afterSeq must be an integer >= -1");
    }
    if (afterSeq + 1 < this.retainFromSeq) {
      throw novaError(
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

    const queue = new AsyncQueue<EventEnvelope>();
    this.subscribers.add(queue);
    try {
      let last = afterSeq;
      const replay = await this.canon.readAfter(afterSeq);
      for (const event of replay) {
        if (event.seq < this.retainFromSeq) continue;
        if (event.seq <= last) continue;
        if (event.seq !== last + 1) {
          throw novaError("EVENT_GAP", "durable log has a hole during replay", {
            details: { expectedSeq: last + 1, receivedSeq: event.seq },
          });
        }
        last = event.seq;
        yield event;
      }

      for (;;) {
        const next = await queue.next();
        if (next.done) return;
        const event = next.value;
        if (event.seq <= last) continue;
        if (event.seq !== last + 1) {
          throw novaError("EVENT_GAP", "live event arrived out of order", {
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
