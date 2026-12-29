import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventEnvelope, RpcMessage } from "@violette/contracts";
import { SidecarClient, type SidecarSubscription } from "../../../client-sdk/src/index.ts";
import { createLineReader } from "../support/child-lines.ts";
import { spawnSidecar, waitForExit } from "../support/spawn-sidecar.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCode(message: RpcMessage): string | null {
  if (!("error" in message)) return null;
  const data = message.error.data as { code?: unknown } | undefined;
  return typeof data?.code === "string" ? data.code : null;
}

function idOf(message: RpcMessage): unknown {
  return (message as { id?: unknown }).id;
}

describe("real stdio framing and process death", () => {
  it("survives split, malformed, and oversized frames on the real pipe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "violette-a3-frames-"));
    const spawned = spawnSidecar({ dir, maxFrameBytes: 2_048 });
    const stdout = spawned.child.stdout;
    const stdin = spawned.child.stdin;
    assert.ok(stdout !== null && stdin !== null);
    const reader = createLineReader(stdout);
    try {
      const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "violette/ping" });
      stdin.write(ping.slice(0, 11));
      await delay(150);
      assert.equal(reader.pending(), 0, "a partial frame produces no response");
      stdin.write(`${ping.slice(11)}\r\n`);
      const response = await reader.next();
      assert.equal(idOf(response), 1);

      stdin.write("{not json}\n");
      const parseError = await reader.next();
      assert.equal(errorCode(parseError), "PARSE_ERROR");
      assert.equal(idOf(parseError), null);

      stdin.write(`${"x".repeat(4_096)}\n`);
      const oversized = await reader.next();
      assert.equal(errorCode(oversized), "FRAME_TOO_LARGE");

      // The decoder is still usable after both failures.
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "violette/ping" })}\n`);
      const after = await reader.next();
      assert.equal(idOf(after), 2);
      assert.ok("result" in after);

      // An unterminated final frame is reported, then the host stops cleanly.
      stdin.write('{"jsonrpc":"2.0","id":3,"method":"violette/ping"}');
      stdin.end();
      const eof = await reader.next();
      assert.equal(errorCode(eof), "PARSE_ERROR");
      assert.equal(await waitForExit(spawned.child), 0);
    } finally {
      reader.close();
      spawned.child.kill();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("detects process death, reconnects to a new sole writer, and resumes the subscription", async () => {
    const dir = await mkdtemp(join(tmpdir(), "violette-a3-death-"));
    const first = spawnSidecar({ dir });
    const client = SidecarClient.attach(first.io, { requestTimeoutMs: 20_000 });
    let second = null as ReturnType<typeof spawnSidecar> | null;
    try {
      const init = await client.initialize({ contractVersion: "2.0.0" });
      const start = await client.startTask({ objective: "survive", message: "go" });
      const subscription = await client.subscribe(-1);
      const header = await subscription.next();
      assert.equal(header.value?.type, "runtime.started");
      const consumedBeforeDeath = subscription.lastSeq;

      // Hard kill: no shutdown, no lease release.
      first.child.kill();
      await delay(300);
      assert.equal(client.state, "disconnected");
      await assert.rejects(subscription.next(), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "INTERNAL_ERROR");
        return true;
      });
      await assert.rejects(
        client.cancelRun({ runId: start.runId }),
        (error: unknown) => (error as { code?: string }).code === "INTERNAL_ERROR",
      );

      // A new sidecar takes the dead lease, restarts the runtime, and the
      // client resynchronizes from its last consumed seq.
      second = spawnSidecar({ dir });
      const reconnected = await client.reconnect(second.io);
      assert.equal(reconnected.initialize.projectId, init.projectId);
      assert.ok(reconnected.initialize.headSeq >= consumedBeforeDeath);
      const replacement = reconnected.resubscribed.get(subscription.id) as
        | SidecarSubscription
        | undefined;
      assert.ok(replacement !== undefined);

      let sawRestarted = false;
      let previousSeq = consumedBeforeDeath;
      for (let index = 0; index < 40 && !sawRestarted; index += 1) {
        const next: IteratorResult<EventEnvelope> = await replacement.next();
        if (next.done === true) break;
        const event: EventEnvelope | undefined = next.value;
        assert.ok(event !== undefined);
        assert.equal(event.seq, previousSeq + 1, "reconnect replay is contiguous");
        previousSeq = event.seq;
        if (event.type === "runtime.restarted") sawRestarted = true;
      }
      assert.equal(sawRestarted, true, "the restarted runtime is observed by the client");

      await client.shutdown();
      assert.equal(await waitForExit(second.child), 0);
      assert.equal(client.stderrText(), "");
    } finally {
      await client.close().catch(() => undefined);
      first.child.kill();
      second?.child.kill();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
