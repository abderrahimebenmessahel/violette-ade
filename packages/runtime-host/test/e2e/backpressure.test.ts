import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EventEnvelope, VioletteError } from "@violette/contracts";
import { SidecarClient } from "../../../client-sdk/src/index.ts";
import { spawnSidecar, waitForExit } from "../support/spawn-sidecar.ts";

const SLOW_COMPOSITION = fileURLToPath(
  new URL("../fixtures/slow-consumer-composition.ts", import.meta.url),
);

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

describe("backpressure across the real stdio pipe", () => {
  it("fails a slow subscription with BACKPRESSURE and resynchronizes from the last delivered seq", async () => {
    const dir = await mkdtemp(join(tmpdir(), "violette-a3-bp-"));
    const spawned = spawnSidecar({
      dir,
      subscriptionQueue: 4,
      composition: SLOW_COMPOSITION,
    });
    const client = SidecarClient.attach(spawned.io, {
      requestTimeoutMs: 60_000,
      maxQueuedEvents: 512,
    });
    const noteCount = 30;
    try {
      const init = await client.initialize({ contractVersion: "2.0.0" });
      const start = await client.startTask({ objective: "backpressure", message: "go" });
      assert.equal(init.branchId, "main");
      assert.ok(start.runId.length > 0);

      const subscription = await client.subscribe(-1);
      const first = await subscription.next();
      assert.equal(first.value?.type, "runtime.started");

      // Produce faster than the throttled subscriber consumes. The production
      // bounded transport queue (4) must overflow rather than grow.
      const commands = [];
      for (let index = 0; index < noteCount; index += 1) {
        commands.push(client.appendSessionNote({ summary: `note-${index}` }));
      }

      const captured: { error: VioletteError | null } = { error: null };
      const seen = new Set<string>();
      let summaries = 0;
      const count = (event: EventEnvelope | undefined): void => {
        if (event?.type !== "session.summary_appended") return;
        if (seen.has(event.eventId)) return;
        seen.add(event.eventId);
        summaries += 1;
      };
      await assert.rejects(
        async () => {
          for (let index = 0; index < 200; index += 1) {
            const next = await withDeadline(subscription.next(), 10_000, "subscription");
            if (next.done === true) break;
            count(next.value);
          }
        },
        (error: unknown) => {
          captured.error = error as VioletteError;
          return (error as VioletteError).code === "BACKPRESSURE";
        },
      );
      assert.ok(captured.error !== null);
      assert.equal(captured.error.details?.["maxQueuedEvents"], 4);
      assert.equal(typeof captured.error.details?.["lastDeliveredSeq"], "number");

      const results = await withDeadline(Promise.all(commands), 30_000, "commands");
      assert.equal(results.length, noteCount);

      // Resync from the last delivered seq and recover every durable event.
      const current = await client.resync(subscription);
      assert.ok(current.lastSeq >= subscription.lastSeq);
      for (let index = 0; index < 200 && summaries < noteCount; index += 1) {
        const next = await withDeadline(current.next(), 10_000, "resync");
        if (next.done === true) break;
        count(next.value as EventEnvelope | undefined);
      }
      assert.equal(summaries, noteCount, "replay after resync is complete and duplicate-free");

      await client.shutdown();
      assert.equal(await waitForExit(spawned.child), 0);
      assert.equal(client.stderrText(), "");
    } finally {
      await client.close().catch(() => undefined);
      spawned.child.kill();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
