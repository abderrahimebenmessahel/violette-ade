import type {
  CanonPort,
  DurableEventDraft,
  EventEnvelope,
  EventTransport,
} from "@violette/contracts";
import { violetteError } from "@violette/contracts";

type QueueResult<T> =
  | { kind: "value"; value: T }
  | { kind: "done" }
  | { kind: "overflow" };

/**
 * Bounded subscriber queue (TRANS-10).
 *
 * A slow consumer never grows the queue without bound. Once the bound is
 * reached the queue is poisoned: further pushes are dropped and the consumer
 * observes `overflow` on its next pull. The subscriber generator turns that
 * into a typed `BACKPRESSURE` failure carrying the last seq it delivered, so
 * the caller can resynchronize with `subscribe(afterSeq)`.
 */
export class BoundedEventQueue<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: QueueResult<T>) => void> = [];
  private ended = false;
  private overflowed = false;
  private readonly maxQueued: number;

  constructor(maxQueued: number) {
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 1) {
      throw violetteError("INVALID_PARAMS", "maxQueued must be a positive integer");
    }
    this.maxQueued = maxQueued;
  }

  get size(): number {
    return this.values.length;
  }

  get isOverflowed(): boolean {
    return this.overflowed;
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
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ kind: "done" });
  }

  next(): Promise<QueueResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ kind: "value", value });
    if (this.overflowed) return Promise.resolve({ kind: "overflow" });
    if (this.ended) return Promise.resolve({ kind: "done" });
    return new Promise<QueueResult<T>>((resolve) => this.waiters.push(resolve));
  }
}

export interface HostEventTransportOptions {
  /** Per-subscriber queue bound. Also the host's memory bound. */
  maxQueuedEvents?: number;
  /**
   * Testing hook: simulates a compacted log so the gap path is executable.
   * Production is 0 (every row is retained; no GC exists).
   */
  retainFromSeq?: number;
}

/**
 * Durable transport owned by the runtime host.
 *
 * `append` = canonical Canon append (which fsyncs) and only then publication
 * (TRANS-1). Appends are serialized so a subscriber never observes two events
 * out of seq order from concurrent commands. Subscribers receive replay from
 * `afterSeq` followed by live delivery with no gap at the join; duplicates are
 * permitted by the contract batch and suppressed here by seq before they reach
 * the pipe (TRANS-2, TRANS-3).
 */
export class HostEventTransport implements EventTransport {
  private readonly canon: CanonPort;
  private readonly maxQueuedEvents: number;
  private readonly retainFromSeq: number;
  private readonly subscribers = new Set<BoundedEventQueue<EventEnvelope>>();
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(canon: CanonPort, options: HostEventTransportOptions = {}) {
    this.canon = canon;
    this.maxQueuedEvents = options.maxQueuedEvents ?? 512;
    this.retainFromSeq = options.retainFromSeq ?? 0;
  }

  /** Diagnostics only; never a wire value. */
  subscriberCount(): number {
    return this.subscribers.size;
  }

  get maxQueueDepth(): number {
    return this.maxQueuedEvents;
  }

  async append(draft: DurableEventDraft): Promise<EventEnvelope> {
    if (this.closed) {
      throw violetteError("INTERNAL_ERROR", "durable transport is closed");
    }
    return this.serialize(async () => {
      // Canon append persists and fsyncs the frame before returning.
      const envelope = await this.canon.append(draft);
      this.publish(envelope);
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

    const queue = new BoundedEventQueue<EventEnvelope>(this.maxQueuedEvents);
    this.subscribers.add(queue);
    try {
      let last = afterSeq;

      // Replay first. A live event that lands during replay is buffered and
      // deduplicated below because its seq is <= the replay position.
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
    if (this.closed) return;
    this.closed = true;
    for (const subscriber of this.subscribers) subscriber.end();
    this.subscribers.clear();
  }

  private publish(envelope: EventEnvelope): void {
    for (const subscriber of this.subscribers) {
      // Events are plain JSON. Clone so one subscriber cannot mutate another's
      // view through the shared object graph.
      subscriber.push(structuredClone(envelope));
    }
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
