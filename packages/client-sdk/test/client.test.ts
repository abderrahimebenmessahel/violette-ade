import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { RpcMessage } from "@violette/contracts";
import { SidecarClient } from "../src/index.ts";
import type { SidecarIo } from "../src/transport.ts";

interface Capture {
  io: SidecarIo;
  writes: string[];
  requests(): Array<{ id: string | number; method: string; params?: unknown }>;
  respond(message: unknown): void;
  exit(): void;
  lines(): number;
}

function capture(): Capture {
  const writes: string[] = [];
  const output = new PassThrough();
  const processEvents = new EventEmitter();
  const io: SidecarIo = {
    stdin: {
      write(chunk: string): boolean {
        writes.push(chunk);
        return true;
      },
      end(): void {
        // no-op
      },
    },
    stdout: output,
    on(event, listener) {
      processEvents.on(event, listener);
      return processEvents;
    },
    removeListener(event, listener) {
      processEvents.removeListener(event, listener);
      return processEvents;
    },
    pid: 1234,
  };
  return {
    io,
    writes,
    requests: () =>
      writes.map((line) => JSON.parse(line) as { id: string | number; method: string; params?: unknown }),
    respond: (message: unknown) => {
      output.write(`${JSON.stringify(message)}\n`);
    },
    exit: () => {
      processEvents.emit("exit", 1, null);
    },
    lines: () => writes.length,
  };
}

function initializeResult(contractVersion = "2.0.0") {
  return {
    contractVersion,
    protocolVersion: "2.0",
    sessionId: "00000000-0000-4000-8000-000000000001",
    projectId: "project-1",
    taskId: "task-1",
    branchId: "main",
    headSeq: -1,
    runState: "idle",
    runId: null,
    methods: ["violette/initialize"],
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe("typed sidecar client", () => {
  it("matches the frozen initialize contract and builds scoped command envelopes", async () => {
    const c = capture();
    const client = SidecarClient.attach(c.io, {
      now: () => "2026-12-14T10:00:00.000Z",
      requestTimeoutMs: 2_000,
    });
    try {
      const initPromise = client.initialize();
      const [initializeRequest] = c.requests();
      assert.equal(initializeRequest?.method, "violette/initialize");
      assert.deepEqual(
        (initializeRequest?.params as { contractVersion?: string }).contractVersion,
        "2.1.0",
      );
      c.respond({
        jsonrpc: "2.0",
        id: initializeRequest?.id,
        result: initializeResult("2.1.0"),
      });
      const init = await initPromise;
      assert.equal(init.projectId, "project-1");
      assert.equal(init.contractVersion, "2.1.0");

      const startPromise = client.startTask({ objective: "o", message: "m" });
      const startRequest = c.requests().at(-1);
      const startEnvelope = (startRequest?.params as { envelope: Record<string, unknown> })
        .envelope;
      assert.equal(startEnvelope["type"], "command.task.start");
      assert.equal(startEnvelope["runId"], null);
      assert.equal(startEnvelope["projectId"], "project-1");
      assert.equal(startEnvelope["taskId"], "task-1");
      assert.equal(startEnvelope["schemaVersion"], "2.1.0");
      assert.equal(startEnvelope["timestamp"], "2026-12-14T10:00:00.000Z");
      assert.match(String(startEnvelope["commandId"]), UUID);
      assert.equal(startEnvelope["seq"], null);
      assert.equal(startEnvelope["eventId"], null);
      assert.equal(startEnvelope["canonRef"], null);
      assert.deepEqual(startEnvelope["payload"], { objective: "o", message: "m" });
      c.respond({
        jsonrpc: "2.0",
        id: startRequest?.id,
        result: { runId: "run-1", replayed: false, seq: 0 },
      });
      const started = await startPromise;
      assert.equal(started.runId, "run-1");
      assert.equal(client.runId, "run-1");

      const cancelPromise = client.cancelRun({ reason: "stop" });
      const cancelEnvelope = (
        c.requests().at(-1)?.params as { envelope: Record<string, unknown> }
      ).envelope;
      assert.equal(cancelEnvelope["runId"], "run-1");
      assert.equal(cancelEnvelope["schemaVersion"], "2.1.0");
      assert.deepEqual(cancelEnvelope["payload"], { reason: "stop" });
      c.respond({ jsonrpc: "2.0", id: c.requests().at(-1)?.id, result: { ok: true } });
      await cancelPromise;

      const writesBefore = c.lines();
      await assert.rejects(
        client.command({
          ...startEnvelope,
          schemaVersion: "1.0.0",
        } as never),
        (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
      );
      assert.equal(c.lines(), writesBefore, "an invalid envelope never reaches the wire");

      await assert.rejects(client.cancelRun({ runId: "" }), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "INVALID_PARAMS");
        return true;
      });
      assert.equal(client.state, "attached");
      assert.match(String(startEnvelope["timestamp"]), TIMESTAMP);
    } finally {
      await client.close();
    }
  });

  it("supports explicit 2.0.0 initialization and the returned negotiated version", async () => {
    const versionCases = [
      { requested: "2.0.0", returned: "2.0.0" },
      { requested: "2.1.0", returned: "2.0.0" },
      { requested: "2.1.0", returned: "2.1.0" },
    ] as const;
    for (const versionCase of versionCases) {
      const c = capture();
      const client = SidecarClient.attach(c.io, {
        now: () => "2026-12-14T10:00:00.000Z",
        requestTimeoutMs: 2_000,
      });
      try {
        const initPromise = client.initialize({ contractVersion: versionCase.requested });
        const request = c.requests().at(-1);
        assert.equal(
          (request?.params as { contractVersion?: string }).contractVersion,
          versionCase.requested,
        );
        c.respond({
          jsonrpc: "2.0",
          id: request?.id,
          result: initializeResult(versionCase.returned),
        });
        const init = await initPromise;
        assert.equal(init.contractVersion, versionCase.returned);

        const startPromise = client.startTask({ objective: "o", message: "m" });
        const startRequest = c.requests().at(-1);
        const envelope = (
          startRequest?.params as { envelope: Record<string, unknown> }
        ).envelope;
        assert.equal(
          envelope["schemaVersion"],
          versionCase.returned,
          "commands use the negotiated version",
        );
        c.respond({
          jsonrpc: "2.0",
          id: startRequest?.id,
          result: { runId: "run-1", replayed: false, seq: 0 },
        });
        await startPromise;
      } finally {
        await client.close();
      }
    }
  });

  it("rejects an initialize result with an unsupported contract version", async () => {
    const c = capture();
    const client = SidecarClient.attach(c.io, { requestTimeoutMs: 2_000 });
    try {
      const initPromise = client.initialize();
      const request = c.requests().at(-1);
      c.respond({
        jsonrpc: "2.0",
        id: request?.id,
        result: initializeResult("9.9.9"),
      });
      await assert.rejects(initPromise, (error: unknown) => {
        assert.equal((error as { code?: string }).code, "SCHEMA_VERSION_UNSUPPORTED");
        return true;
      });
    } finally {
      await client.close();
    }
  });

  it("rejects a pending command as COMMAND_OUTCOME_UNKNOWN when the process dies", async () => {
    const c = capture();
    const client = SidecarClient.attach(c.io, { requestTimeoutMs: 5_000 });
    await assert.rejects(
      (async () => {
        const pending = client.request("violette/command", {});
        c.exit();
        return pending;
      })(),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "COMMAND_OUTCOME_UNKNOWN");
        return true;
      },
    );
    assert.equal(client.state, "disconnected");
  });

  it("resolves the run terminal state from observed durable events", async () => {
    const c = capture();
    const client = SidecarClient.attach(c.io, { requestTimeoutMs: 2_000 });
    try {
      const initPromise = client.initialize();
      c.respond({ jsonrpc: "2.0", id: c.requests().at(-1)?.id, result: initializeResult() });
      await initPromise;

      const subscribePromise = client.subscribe(-1);
      c.respond({
        jsonrpc: "2.0",
        id: c.requests().at(-1)?.id,
        result: { subscriptionId: "sub-term", afterSeq: -1 },
      });
      await subscribePromise;

      const base = {
        schemaVersion: "2.0.0",
        eventId: "00000000-0000-4000-8000-0000000000bb",
        commandId: null,
        seq: 0,
        projectId: "project-1",
        taskId: "task-1",
        runId: "run-1",
        causationId: null,
        correlationId: null,
        timestamp: "2026-12-14T10:00:00.000Z",
        canonRef: { branchId: "main", rowIndex: 0 },
      };
      c.respond({
        jsonrpc: "2.0",
        method: "violette/event",
        params: {
          subscriptionId: "sub-term",
          event: {
            ...base,
            type: "run.started",
            payload: {
              objective: "o",
              policy: { approvalMode: "mutations_only", maxOutputBytes: 1, maxToolIterations: 1 },
            },
          },
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(client.runId, "run-1");
      const terminalPromise = client.waitForRunTerminal();
      c.respond({
        jsonrpc: "2.0",
        method: "violette/event",
        params: {
          subscriptionId: "sub-term",
          event: {
            ...base,
            eventId: "00000000-0000-4000-8000-0000000000bc",
            seq: 1,
            type: "run.completed",
            payload: { turnsCompleted: 1 },
            canonRef: { branchId: "main", rowIndex: 1 },
          },
        },
      });
      const terminal = await terminalPromise;
      assert.equal(terminal.type, "run.completed");
      assert.equal(client.runId, null, "a terminal run is no longer the active run");
      assert.equal((await client.waitForRunTerminal("run-1")).type, "run.completed");
    } finally {
      await client.close();
    }
  });

  it("reconnects, re-initializes, and resubscribes from the last consumed seq", async () => {
    const first = capture();
    const client = SidecarClient.attach(first.io, { requestTimeoutMs: 2_000 });
    try {
      const initPromise = client.initialize();
      first.respond({ jsonrpc: "2.0", id: first.requests().at(-1)?.id, result: initializeResult() });
      await initPromise;

      const subscribePromise = client.subscribe(-1);
      const subscribeId = first.requests().at(-1)?.id;
      first.respond({
        jsonrpc: "2.0",
        id: subscribeId,
        result: { subscriptionId: "sub-1", afterSeq: -1 },
      });
      const subscription = await subscribePromise;

      const event = {
        schemaVersion: "2.0.0",
        eventId: "00000000-0000-4000-8000-0000000000aa",
        commandId: null,
        seq: 0,
        projectId: "project-1",
        taskId: "task-1",
        runId: null,
        causationId: null,
        correlationId: null,
        timestamp: "2026-12-14T10:00:00.000Z",
        type: "runtime.started",
        canonRef: { branchId: "main", rowIndex: 0 },
        payload: {},
      };
      first.respond({
        jsonrpc: "2.0",
        method: "violette/event",
        params: { subscriptionId: "sub-1", event },
      });
      const received = await subscription.next();
      assert.equal(received.value?.seq, 0);
      assert.equal(subscription.lastSeq, 0);

      first.exit();
      assert.equal(client.state, "disconnected");
      await assert.rejects(subscription.next(), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "INTERNAL_ERROR");
        return true;
      });

      const second = capture();
      const answered = new Set<string | number>();
      let subscribeAfter: number | null = null;
      const outcome: {
        result: Awaited<ReturnType<typeof client.reconnect>> | null;
        error: unknown;
      } = { result: null, error: null };
      const reconnectPromise = client
        .reconnect(second.io)
        .then((value) => {
          outcome.result = value;
        })
        .catch((error: unknown) => {
          outcome.error = error;
        });

      for (let step = 0; step < 200; step += 1) {
        if (outcome.result !== null || outcome.error !== null) break;
        await new Promise((resolve) => setImmediate(resolve));
        for (const request of second.requests()) {
          if (answered.has(request.id)) continue;
          answered.add(request.id);
          if (request.method === "violette/initialize") {
            second.respond({
              jsonrpc: "2.0",
              id: request.id,
              result: { ...initializeResult(), headSeq: 0, runState: "running", runId: "run-1" },
            });
          } else if (request.method === "violette/subscribe") {
            subscribeAfter = (request.params as { afterSeq: number }).afterSeq;
            second.respond({
              jsonrpc: "2.0",
              id: request.id,
              result: { subscriptionId: "sub-2", afterSeq: subscribeAfter },
            });
          } else {
            second.respond({ jsonrpc: "2.0", id: request.id, result: { ok: true } });
          }
        }
      }
      await reconnectPromise;
      assert.equal(outcome.error, null);
      assert.equal(subscribeAfter, 0, "resubscription starts after the last consumed event");
      assert.ok(outcome.result !== null);
      const replacement = outcome.result.resubscribed.get(subscription.id);
      assert.ok(replacement !== undefined);
      assert.equal(replacement.id, "sub-2");

      second.respond({
        jsonrpc: "2.0",
        method: "violette/event",
        params: {
          subscriptionId: "sub-2",
          event: { ...event, eventId: "00000000-0000-4000-8000-0000000000ab", seq: 1 },
        },
      });
      const next = await replacement.next();
      assert.equal(next.value?.seq, 1);
      assert.equal(client.state, "attached");
      await client.close();
    } finally {
      await client.close();
    }
  });
});
