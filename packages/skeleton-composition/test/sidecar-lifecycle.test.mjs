import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openCanon, CompositionAudit } from "../dist/index.js";
import { createComposition } from "../dist/a6/index.js";

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const transportModule = await import(
  pathToFileURL(path.join(WORKSPACE, "packages", "runtime-host", "dist", "transport", "durable-transport.js"))
    .href,
);
const { PipeRpcClient } = await import(
  pathToFileURL(path.join(WORKSPACE, "packages", "verification", "dist", "index.js")).href,
);

function eventDraft(type, payload) {
  return {
    schemaVersion: "2.0.0",
    eventId: randomUUID(),
    commandId: null,
    seq: null,
    projectId: "violette-project",
    taskId: null,
    runId: null,
    causationId: null,
    correlationId: null,
    timestamp: new Date().toISOString(),
    canonRef: null,
    type,
    payload,
  };
}

function started() {
  return eventDraft("runtime.started", {
    runtimeId: randomUUID(),
    contractVersion: "2.0.0",
    platform: "win32",
    nodeVersion: "v22.24.0",
    pid: process.pid,
  });
}

function restarted() {
  return eventDraft("runtime.restarted", {
    runtimeId: randomUUID(),
    previousRuntimeId: null,
    recoveredTools: 0,
    unresolvedOutcomes: 0,
  });
}

test("the real durable transport bounds a slow subscriber and resyncs from the last seq", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-backpressure-"));
  try {
    const opened = await openCanon(
      {
        canonDir: dir,
        branchId: "main",
        now: () => new Date().toISOString(),
        newId: randomUUID,
        repair: null,
        leaseOverride: null,
      },
      { faults: null, audit: new CompositionAudit() },
    );
    const transport = new transportModule.HostEventTransport(opened.canon, {
      maxQueuedEvents: 2,
    });
    try {
      const iterator = transport.subscribe(-1)[Symbol.asyncIterator]();
      const first = iterator.next();
      await transport.append(started());
      assert.equal((await first).value?.seq, 0);
      // Two more fill the bound; the fourth is dropped by the bounded queue.
      await transport.append(restarted());
      await transport.append(restarted());
      await transport.append(restarted());

      assert.equal((await iterator.next()).value?.seq, 1);
      assert.equal((await iterator.next()).value?.seq, 2);
      const failure = await iterator.next().then(
        () => null,
        (error) => error,
      );
      assert.equal(failure?.code, "BACKPRESSURE");
      assert.equal(failure?.details?.lastDeliveredSeq, 2);
      assert.equal(failure?.details?.maxQueuedEvents, 2);

      // Resync from the last delivered seq: replay picks up the dropped row.
      const resync = transport.subscribe(2)[Symbol.asyncIterator]();
      const replayed = await resync.next();
      assert.equal(replayed.value?.seq, 3);
      await resync.return?.();
    } finally {
      await transport.close();
      await opened.canon.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a sidecar exits on stdin EOF and releases its Canon lease", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-eof-"));
  const storage = `${dir}-storage`;
  try {
    const composition = createComposition({ workspaceRoot: WORKSPACE });
    const spec = await composition.createSidecar({
      dir,
      projectId: "violette-project",
      taskId: "task-1",
    });
    const client = PipeRpcClient.spawn(spec);
    const init = await client.initialize();
    assert.equal(init.headSeq >= 0, true);
    const exited = new Promise((resolve) => {
      client.child.once("exit", (code) => resolve(code));
    });
    await client.close();
    const code = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 15_000)),
    ]);
    assert.equal(code, 0, "EOF is the primary lifetime signal and exits cleanly");
    const lease = await readFile(path.join(storage, "canon", "main.lock"), "utf8").catch(
      () => null,
    );
    assert.equal(lease, null, "the Canon lease is released last on shutdown");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(storage, { recursive: true, force: true }).catch(() => undefined);
  }
});
