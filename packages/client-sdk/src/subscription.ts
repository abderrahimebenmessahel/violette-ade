import type { EventEnvelope, VioletteError } from "@violette/contracts";
import { violetteError } from "@violette/contracts";

export interface SidecarSubscriptionOptions {
  id: string;
  afterSeq: number;
  maxQueuedEvents: number;
  /** Called once when the client-side buffer overflows. */
  onOverflow?: (subscription: SidecarSubscription, error: VioletteError) => void;
}

/**
 * One durable subscription on the client side.
 *
 * - Duplicates are dropped by seq (TRANS-3/4); out-of-order delivery fails the
 *   subscription with EVENT_GAP rather than silently skipping (TRANS-5/7).
 * - The buffer is bounded. On overflow the subscription fails with
 *   BACKPRESSURE carrying `lastDeliveredSeq` (the last event handed to the
 *   consumer) and the caller resynchronizes with `client.resync(subscription)`
 *   (TRANS-10).
 * - Ephemeral stream frames never arrive here: the sidecar transport only
 *   carries durable events (TRANS-8).
 */
export class SidecarSubscription implements AsyncIterable<EventEnvelope> {
  readonly id: string;
  readonly initialAfterSeq: number;
  readonly maxQueuedEvents: number;

  private readonly events: EventEnvelope[] = [];
  private readonly waiters: Array<(event: EventEnvelope | null) => void> = [];
  private receivedSeq: number;
  private consumedSeq: number;
  private failure: VioletteError | null = null;
  private ended = false;
  private readonly onOverflow: SidecarSubscriptionOptions["onOverflow"];

  constructor(options: SidecarSubscriptionOptions) {
    if (!Number.isSafeInteger(options.maxQueuedEvents) || options.maxQueuedEvents < 1) {
      throw violetteError("INVALID_PARAMS", "maxQueuedEvents must be a positive integer");
    }
    this.id = options.id;
    this.initialAfterSeq = options.afterSeq;
    this.maxQueuedEvents = options.maxQueuedEvents;
    this.receivedSeq = options.afterSeq;
    this.consumedSeq = options.afterSeq;
    this.onOverflow = options.onOverflow;
  }

  /** Last seq handed to the consumer; the resync position. */
  get lastSeq(): number {
    return this.consumedSeq;
  }

  /** Last seq received from the sidecar (may exceed `lastSeq` if buffered). */
  get lastReceivedSeq(): number {
    return this.receivedSeq;
  }

  get lastFailure(): VioletteError | null {
    return this.failure;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  push(event: EventEnvelope): void {
    if (this.ended || this.failure !== null) return;
    if (event.seq <= this.receivedSeq) return; // duplicate delivery
    if (event.seq !== this.receivedSeq + 1) {
      this.fail(
        violetteError("EVENT_GAP", "subscription event seq is not contiguous", {
          details: { expectedSeq: this.receivedSeq + 1, receivedSeq: event.seq },
        }),
      );
      return;
    }
    this.receivedSeq = event.seq;

    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      this.consumedSeq = event.seq;
      waiter(event);
      return;
    }
    if (this.events.length >= this.maxQueuedEvents) {
      const error = violetteError(
        "BACKPRESSURE",
        "client subscription buffer overflowed; resynchronize with resync()",
        {
          details: {
            lastDeliveredSeq: this.consumedSeq,
            receivedSeq: this.receivedSeq,
            maxQueuedEvents: this.maxQueuedEvents,
          },
        },
      );
      this.fail(error);
      this.onOverflow?.(this, error);
      return;
    }
    this.events.push(event);
  }

  fail(error: VioletteError): void {
    if (this.ended || this.failure !== null) return;
    this.failure = error;
    this.events.length = 0;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }

  /** Terminal end with no failure (server `subscription_ended`). */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.events.length = 0;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }

  async next(): Promise<IteratorResult<EventEnvelope>> {
    if (this.failure !== null) throw this.failure;
    const queued = this.events.shift();
    if (queued !== undefined) {
      this.consumedSeq = queued.seq;
      return { value: queued, done: false };
    }
    if (this.ended) return { value: undefined, done: true };
    const next = await new Promise<EventEnvelope | null>((resolve) => {
      this.waiters.push(resolve);
    });
    if (this.failure !== null) throw this.failure;
    if (next === null) return { value: undefined, done: true };
    return { value: next, done: false };
  }

  [Symbol.asyncIterator](): AsyncIterator<EventEnvelope> {
    return {
      next: () => this.next(),
    };
  }
}
