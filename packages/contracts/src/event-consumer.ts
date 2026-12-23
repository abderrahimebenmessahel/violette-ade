import { violetteError } from "./errors.ts";
import type { EventEnvelope } from "./envelope.ts";

/**
 * Consumer-side at-least-once / out-of-order protection.
 *
 * The transport promises ascending order, but restart replay merges can
 * duplicate events and a buggy producer can reorder. This consumer:
 * - deduplicates by `eventId` and by already-applied `seq`;
 * - buffers future events until the gap fills;
 * - applies handlers strictly in seq order;
 * - fails loudly when the buffer exceeds its bound or when two different
 *   *buffered* events claim the same seq.
 *
 * It does not detect a different event that arrives for an already-applied
 * seq: TRANS-4 permits dedupe by applied seq, and the event is dropped as a
 * duplicate without comparing ids. The transport's chain verification is the
 * authority for "two events at one seq"; a consumer that needs stronger
 * id-conflict detection must retain ids per applied seq itself.
 */
export interface OrderedEventConsumerOptions {
  /** Last already-applied seq. Use -1 to consume from the beginning. */
  afterSeq?: number;
  onEvent: (event: EventEnvelope) => void | Promise<void>;
  maxBuffered?: number;
}

export type AcceptOutcome = "applied" | "buffered" | "duplicate";

const DEFAULT_MAX_BUFFERED = 1024;

export class OrderedEventConsumer {
  private lastSeq: number;
  private readonly onEvent: (event: EventEnvelope) => void | Promise<void>;
  private readonly maxBuffered: number;
  private readonly seenEventIds = new Set<string>();
  private readonly buffer = new Map<number, EventEnvelope>();
  private appliedCountValue = 0;
  private duplicateCountValue = 0;

  constructor(options: OrderedEventConsumerOptions) {
    this.lastSeq = options.afterSeq ?? -1;
    this.onEvent = options.onEvent;
    this.maxBuffered = options.maxBuffered ?? DEFAULT_MAX_BUFFERED;
  }

  get lastAppliedSeq(): number {
    return this.lastSeq;
  }

  get appliedCount(): number {
    return this.appliedCountValue;
  }

  get duplicateCount(): number {
    return this.duplicateCountValue;
  }

  get bufferedCount(): number {
    return this.buffer.size;
  }

  bufferedSeq(): number[] {
    return [...this.buffer.keys()].sort((a, b) => a - b);
  }

  async accept(event: EventEnvelope): Promise<AcceptOutcome> {
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) {
      throw violetteError("INVALID_PARAMS", "event seq must be a non-negative integer");
    }

    if (this.seenEventIds.has(event.eventId) || event.seq <= this.lastSeq) {
      this.duplicateCountValue += 1;
      return "duplicate";
    }

    const existing = this.buffer.get(event.seq);
    if (existing !== undefined) {
      if (existing.eventId !== event.eventId) {
        throw violetteError(
          "EVENT_GAP",
          `two different events claim seq ${event.seq}`,
          { details: { seq: event.seq, firstEventId: existing.eventId, secondEventId: event.eventId } },
        );
      }
      this.duplicateCountValue += 1;
      return "duplicate";
    }

    if (event.seq === this.lastSeq + 1) {
      await this.apply(event);
      await this.drain();
      return "applied";
    }

    this.buffer.set(event.seq, event);
    if (this.buffer.size > this.maxBuffered) {
      const received = event.seq;
      this.buffer.clear();
      throw violetteError(
        "EVENT_GAP",
        `out-of-order buffer exceeded ${this.maxBuffered} events`,
        { details: { expectedSeq: this.lastSeq + 1, receivedSeq: received } },
      );
    }
    return "buffered";
  }

  private async drain(): Promise<void> {
    for (;;) {
      const next = this.buffer.get(this.lastSeq + 1);
      if (next === undefined) return;
      this.buffer.delete(next.seq);
      await this.apply(next);
    }
  }

  private async apply(event: EventEnvelope): Promise<void> {
    this.seenEventIds.add(event.eventId);
    await this.onEvent(event);
    this.lastSeq = event.seq;
    this.appliedCountValue += 1;
  }
}
