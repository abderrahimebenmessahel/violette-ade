import type { DurableEventDraft, EventEnvelope } from "../envelope.ts";

/**
 * Durable event transport.
 *
 * Contract obligations:
 * - `append` persists and fsyncs the event to Canon BEFORE any subscriber can
 *   observe it, then publishes.
 * - `subscribe(afterSeq)` yields durable events strictly after `afterSeq`, in
 *   ascending seq order. Duplicates are permitted (at-least-once); consumers
 *   deduplicate by eventId and reject gaps.
 * - If the requested position predates retained history, the subscription
 *   fails with EVENT_GAP/EVENT_TRUNCATED rather than silently skipping.
 * - After a restart, seq continues from the last durable row; no seq is reused.
 * - Ephemeral provider/tool progress frames are NOT part of this transport and
 *   are never replayed.
 */
export interface EventTransport {
  append(draft: DurableEventDraft): Promise<EventEnvelope>;
  subscribe(afterSeq: number): AsyncIterable<EventEnvelope>;
  headSeq(): Promise<number>;
  close(): Promise<void>;
}
