import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import test from "node:test";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StreamHub } from "../dist/index.js";

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const serverModule = await import(
  pathToFileURL(path.join(WORKSPACE, "packages", "runtime-host", "dist", "rpc", "sidecar-server.js")).href,
);
const clientModule = await import(
  pathToFileURL(path.join(WORKSPACE, "packages", "client-sdk", "dist", "client.js")).href,
);

function frame(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    frameId: randomUUID(),
    streamId: "stream-1",
    frameSeq: 1,
    projectId: "violette-project",
    taskId: "task-1",
    runId: "run-1",
    timestamp: new Date().toISOString(),
    type: "provider.delta",
    durable: false,
    payload: { text: "hello" },
    ...overrides,
  };
}

class CaptureWriter {
  chunks = [];
  closed = false;
  write(chunk, callback) {
    this.chunks.push(chunk);
    callback?.(null);
    return true;
  }
  on() {}
  end() {}
}

test("the sidecar forwards ephemeral StreamFrames over violette/event with durable:false", async () => {
  const hub = new StreamHub();
  const output = new CaptureWriter();
  const input = new PassThrough();
  const runtime = {
    scope: { projectId: "violette-project", taskId: "task-1", branchId: "main" },
    core: { runState: () => "idle", runId: () => null },
    transport: { headSeq: async () => 0 },
    startup: {},
    streams: hub,
  };
  const server = new serverModule.SidecarServer(runtime, input, output, {
    maxFrameBytes: 1024 * 1024,
  });
  await server.start();
  const unsubscribe = runtime.streams.subscribe((value) => server.publishStreamFrame(value));
  try {
    hub.publish(frame());
    await new Promise((resolve) => setTimeout(resolve, 50));
    const messages = output.chunks
      .join("")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));
    const notification = messages.find((message) => message.method === "violette/event");
    assert.ok(notification, "an ephemeral frame arrived as violette/event");
    assert.equal(notification.params.subscriptionId, null);
    assert.equal(notification.params.event.durable, false);
    assert.equal(notification.params.event.seq, undefined);
    assert.equal(notification.params.event.type, "provider.delta");
  } finally {
    unsubscribe();
    await server.stop();
  }
});

test("the client routes ephemeral frames to onStream and never to a durable subscription", async () => {
  const io = new EventEmitter();
  io.stdout = new EventEmitter();
  io.stderr = new EventEmitter();
  io.stdin = { write: () => true, once() {}, removeListener() {} };
  const client = clientModule.SidecarClient.attach(io);
  const durable = [];
  const ephemeral = [];
  const unsubscribe = client.onStream((value) => ephemeral.push(value));
  try {
    io.stdout.emit(
      "data",
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "violette/event",
        params: { subscriptionId: null, event: frame() },
      })}\n`,
    );
    io.stdout.emit(
      "data",
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "violette/event",
        params: {
          subscriptionId: "sub-1",
          event: {
            schemaVersion: "2.0.0",
            eventId: randomUUID(),
            commandId: null,
            seq: 0,
            projectId: "violette-project",
            taskId: "task-1",
            runId: "run-1",
            causationId: null,
            correlationId: null,
            timestamp: new Date().toISOString(),
            canonRef: { branchId: "main", rowIndex: 0 },
            type: "runtime.started",
            payload: {
              runtimeId: randomUUID(),
              contractVersion: "2.0.0",
              platform: "win32",
              nodeVersion: "v22.24.0",
              pid: 1,
            },
          },
        },
      })}\n`,
    );
    assert.equal(ephemeral.length, 1, "one ephemeral frame reached onStream");
    assert.equal(ephemeral[0].durable, false);
    assert.equal(durable.length, 0);
    assert.equal(clientModule.isStreamFrame(ephemeral[0]), true);
  } finally {
    unsubscribe();
    await client.close();
  }
});
