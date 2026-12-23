import type { StreamFrame } from "@violette/contracts";

/**
 * Ephemeral stream fan-out for one runtime instance.
 *
 * StreamFrames are not durable events: they have no `seq`, are never replayed,
 * and are never written to Canon. The sidecar forwards them over the existing
 * `violette/event` notification with `event.durable: false`; the durable path is
 * unchanged. Delivery is bounded at the server (it drops frames on overflow)
 * and the durable `provider.message_completed` row remains the completion
 * fallback.
 */
export class StreamHub {
  private readonly listeners = new Set<(frame: StreamFrame) => void>();
  private published = 0;

  subscribe(listener: (frame: StreamFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(frame: StreamFrame): void {
    this.published += 1;
    for (const listener of this.listeners) {
      try {
        listener(frame);
      } catch {
        // A consumer cannot break the producer.
      }
    }
  }

  get publishedCount(): number {
    return this.published;
  }

  clear(): void {
    this.listeners.clear();
  }
}
