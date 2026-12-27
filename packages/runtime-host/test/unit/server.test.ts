import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import type {
  CommandEnvelope,
  CommandPayloads,
  CommandType,
  EventEnvelope,
  JsonValue,
  RpcMessage,
} from "@violette/contracts";
import { buildCommandEnvelope } from "@violette/contracts";
import { SidecarClient } from "../../../client-sdk/src/index.ts";
import { SidecarServer } from "../../src/rpc/sidecar-server.ts";
import { createLoopback, type Loopback } from "../support/loopback.ts";
import { FakeRuntime } from "../support/fake-runtime.ts";

interface Harness {
  runtime: FakeRuntime;
  loopback: Loopback;
  server: SidecarServer;
  client: SidecarClient;
}

async function harness(): Promise<Harness> {
  const runtime = new FakeRuntime();
  const loopback = createLoopback();
  const server = new SidecarServer(runtime, loopback.serverInput, loopback.serverOutput, {
    maxFrameBytes: 64 * 1024,
    drainTimeoutMs: 1_000,
  });
  const client = SidecarClient.attach(loopback.clientIo, { requestTimeoutMs: 5_000 });
  await server.start();
  return { runtime, loopback, server, client };
}

function envelope<T extends CommandType>(
  type: T,
  payload: CommandPayloads[T],
  runId: string | null,
  overrides: Partial<CommandEnvelope<T>> = {},
): CommandEnvelope<T> {
  return {
    ...buildCommandEnvelope({
      type,
      payload,
      commandId: randomUUID(),
      projectId: "project-1",
      taskId: "task-1",
      runId,
      timestamp: new Date().toISOString(),
    }),
    ...overrides,
  };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("JSON-RPC sidecar server (in-process stdio)", () => {
  it("negotiates versions and reports the frozen contract", async () => {
    const { client, server } = await harness();
    try {
      const init = await client.initialize();
      assert.equal(init.contractVersion, "2.1.0");
      assert.equal(init.protocolVersion, "2.0");
      assert.equal(init.runState, "idle");
      assert.equal(init.runId, null);
      assert.equal(init.projectId, "project-1");
      assert.ok(init.methods.includes("violette/command"));
      assert.match(init.sessionId, /^[0-9a-f-]{36}$/);

      const legacyInit = await client.initialize({ contractVersion: "2.0.0" });
      assert.equal(legacyInit.contractVersion, "2.0.0");
      const latestInit = await client.initialize({ contractVersion: "2.1.0" });
      assert.equal(latestInit.contractVersion, "2.1.0");
      await assert.rejects(client.initialize({ contractVersion: "1.0.0" }), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "SCHEMA_VERSION_UNSUPPORTED");
        return true;
      });
      await assert.rejects(client.initialize({ protocolVersion: "1.0" }), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "SCHEMA_VERSION_UNSUPPORTED");
        return true;
      });
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("validates the command envelope at receipt and writes nothing on rejection", async () => {
    const { runtime, client, server } = await harness();
    try {
      await client.initialize();
      const invalid = envelope("command.task.start", { objective: "x", message: "y" }, null, {
        schemaVersion: "1.0.0",
      });
      await assert.rejects(client.command(invalid), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "SCHEMA_VERSION_UNSUPPORTED");
        return true;
      });
      assert.equal(runtime.calls.length, 0);
      assert.equal(runtime.events().length, 0);

      const malformed = {
        ...envelope("command.task.start", { objective: "x", message: "y" }, null),
        payload: "no",
      } as unknown as CommandEnvelope;
      await assert.rejects(client.command(malformed), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "ENVELOPE_INVALID");
        return true;
      });
      assert.equal(runtime.calls.length, 0);
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("rejects a cross-project or cross-task envelope before dispatch", async () => {
    const { runtime, client, server } = await harness();
    try {
      await client.initialize();
      await assert.rejects(
        client.command(envelope("command.task.start", { objective: "x", message: "y" }, null, {
          projectId: "someone-else",
        })),
        (error: unknown) => (error as { code?: string }).code === "INVALID_PARAMS",
      );
      await assert.rejects(
        client.command(envelope("command.task.start", { objective: "x", message: "y" }, null, {
          taskId: "other-task",
        })),
        (error: unknown) => (error as { code?: string }).code === "INVALID_PARAMS",
      );
      assert.equal(runtime.calls.length, 0);
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("rejects non-contract tool names at the boundary", async () => {
    const { runtime, client, server } = await harness();
    try {
      await client.initialize();
      const bash = envelope(
        "command.tool.propose",
        { toolName: "bash" as never, arguments: { command: "whoami" } as never },
        "run-1",
      );
      await assert.rejects(client.command(bash), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "TOOL_NOT_ALLOWED");
        return true;
      });
      assert.equal(runtime.calls.length, 0);
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("dispatches every frozen command to the runtime core", async () => {
    const { runtime, client, server } = await harness();
    try {
      const init = await client.initialize();
      assert.equal(init.runId, null);

      await client.command(envelope("command.task.start", { objective: "build", message: "hi" }, null));
      assert.equal(runtime.calls[0]?.method, "startTask");
      assert.equal((runtime.calls[0]?.input as { objective: string }).objective, "build");

      await client.command(envelope("command.run.cancel", { reason: "stop" }, "run-1"));
      await client.command(
        envelope("command.tool.propose", { toolName: "read", arguments: { path: "a.txt" } as never }, "run-1"),
      );
      await client.command(
        envelope(
          "command.tool.decide",
          {
            toolCallId: "tool-1",
            proposalHash: "a".repeat(64),
            decision: "approve",
            approvalId: "approval-1",
            reason: null,
          },
          "run-1",
        ),
      );
      await client.command(
        envelope(
          "command.tool.execute",
          { toolCallId: "tool-1", proposalHash: "a".repeat(64) },
          "run-1",
        ),
      );
      await client.command(
        envelope(
          "command.tool.reconcile",
          {
            toolCallId: "tool-1",
            resolution: "applied",
            decisionId: "dec-1",
            note: null,
          },
          "run-1",
        ),
      );
      await client.command(
        envelope(
          "command.session.note",
          { noteType: "session_summary", summary: "done" },
          "run-1",
        ),
      );

      assert.deepEqual(
        runtime.calls.map((call) => call.method),
        [
          "startTask",
          "cancel",
          "propose",
          "decide",
          "execute",
          "reconcile",
          "appendSessionSummary",
        ],
      );
      for (const call of runtime.calls) {
        assert.equal(
          (call.input as { contractVersion?: string }).contractVersion,
          "2.0.0",
          `${call.method} carries the envelope version`,
        );
      }
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("forwards envelope schemaVersion and gates commands against the addressed run version", async () => {
    const { runtime, client, server } = await harness();
    try {
      await client.initialize({ contractVersion: "2.1.0" });
      const start = await client.command(
        envelope("command.task.start", { objective: "v21", message: "go" }, null, {
          schemaVersion: "2.1.0",
        }),
      );
      assert.equal((start as { runId?: string }).runId, "run-1");
      assert.equal(
        (runtime.calls[0]?.input as { contractVersion?: string }).contractVersion,
        "2.1.0",
      );

      await client.command(
        envelope(
          "command.tool.propose",
          { toolName: "command", arguments: { command: "echo hi" } as never },
          "run-1",
          { schemaVersion: "2.1.0" },
        ),
      );
      const proposeCall = runtime.calls.at(-1);
      assert.equal(proposeCall?.method, "propose");
      assert.equal(
        (proposeCall?.input as { toolName?: string; contractVersion?: string }).toolName,
        "command",
      );
      assert.equal(
        (proposeCall?.input as { contractVersion?: string }).contractVersion,
        "2.1.0",
      );

      const callsBeforeMismatch = runtime.calls.length;
      await assert.rejects(
        client.command(
          envelope(
            "command.tool.propose",
            { toolName: "read", arguments: { path: "a.txt" } as never },
            "run-1",
            { schemaVersion: "2.0.0" },
          ),
        ),
        (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
      );
      assert.equal(runtime.calls.length, callsBeforeMismatch, "mismatched version never dispatches");

      await client.command(
        envelope("command.run.cancel", { reason: "stop" }, "run-1", { schemaVersion: "2.1.0" }),
      );
      assert.equal(
        (runtime.calls.at(-1)?.input as { contractVersion?: string }).contractVersion,
        "2.1.0",
      );
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("a 2.0.0 run rejects a command proposal at the sidecar boundary with no dispatch", async () => {
    const { runtime, client, server } = await harness();
    try {
      await client.initialize({ contractVersion: "2.0.0" });
      await client.command(
        envelope("command.task.start", { objective: "legacy", message: "go" }, null, {
          schemaVersion: "2.0.0",
        }),
      );
      const callsBefore = runtime.calls.length;
      await assert.rejects(
        client.command(
          envelope(
            "command.tool.propose",
            { toolName: "command", arguments: { command: "echo hi" } as never },
            "run-1",
            { schemaVersion: "2.0.0" },
          ),
        ),
        (error: unknown) => {
          const record = error as { code?: string; details?: Record<string, unknown> };
          return (
            record.code === "TOOL_NOT_ALLOWED" && record.details?.["contractVersion"] === "2.0.0"
          );
        },
      );
      assert.equal(runtime.calls.length, callsBefore, "2.0.0 command proposal never dispatches");
      await client.command(
        envelope(
          "command.tool.propose",
          { toolName: "read", arguments: { path: "a.txt" } as never },
          "run-1",
          { schemaVersion: "2.0.0" },
        ),
      );
      assert.equal(
        (runtime.calls.at(-1)?.input as { contractVersion?: string }).contractVersion,
        "2.0.0",
      );
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("replays from afterSeq, streams live events, and suppresses duplicates", async () => {
    const { runtime, client, server } = await harness();
    try {
      await client.initialize();
      await client.command(envelope("command.task.start", { objective: "x", message: "y" }, null));
      const subscription = await client.subscribe(-1);

      const first = await subscription.next();
      assert.equal(first.done, false);
      assert.equal(first.value?.type, "run.started");
      assert.equal(first.value?.seq, 0);

      const livePromise = subscription.next();
      await client.command(
        envelope("command.session.note", { noteType: "session_summary", summary: "s" }, "run-1"),
      );
      const live = await livePromise;
      assert.equal(live.value?.type, "session.summary_appended");
      assert.equal(live.value?.seq, 1);

      // A duplicate of an already delivered seq is dropped.
      runtime.injectLive(runtime.events()[1]!);
      const afterDuplicate = await Promise.race([
        subscription.next().then(() => "event" as const),
        tick().then(() => "none" as const),
      ]);
      assert.equal(afterDuplicate, "none");

      // A hole fails the subscription instead of silently skipping.
      const last = runtime.events()[1]!;
      runtime.injectLive({
        ...last,
        eventId: randomUUID(),
        seq: 3,
        canonRef: { branchId: "main", rowIndex: 3 },
      } as EventEnvelope);
      await assert.rejects(subscription.next(), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "EVENT_GAP");
        return true;
      });
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("unsubscribes and rejects an unknown subscription id", async () => {
    const { client, server } = await harness();
    try {
      await client.initialize();
      const subscription = await client.subscribe(-1);
      await client.unsubscribe(subscription);
      assert.equal(subscription.isEnded, true);
      await assert.rejects(
        client.request("violette/unsubscribe", { subscriptionId: "missing" }),
        (error: unknown) => (error as { code?: string }).code === "INVALID_PARAMS",
      );
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("drains on shutdown and rejects work afterwards", async () => {
    const { client, server } = await harness();
    await client.initialize();
    await client.shutdown();
    assert.equal(client.state, "closed");
    const stopped = server.stop();
    await stopped;
    await assert.rejects(
      client.request("violette/ping", {}),
      (error: unknown) => (error as { code?: string }).code === "INTERNAL_ERROR",
    );
  });
});

interface RawHarness {
  server: SidecarServer;
  runtime: FakeRuntime;
  write(text: string): void;
  end(): void;
  nextLine(timeoutMs?: number): Promise<RpcMessage>;
  pendingLines(): number;
  close(): Promise<void>;
}

async function rawHarness(options: { maxFrameBytes?: number } = {}): Promise<RawHarness> {
  const runtime = new FakeRuntime();
  const input = new PassThrough();
  const output = new PassThrough();
  const server = new SidecarServer(runtime, input, output, {
    ...options,
    drainTimeoutMs: 500,
  });
  const lines: RpcMessage[] = [];
  const waiters: Array<{
    resolve: (message: RpcMessage) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  let buffer = "";
  output.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) continue;
      const message = JSON.parse(line) as RpcMessage;
      const waiter = waiters.shift();
      if (waiter !== undefined) {
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        lines.push(message);
      }
    }
  });
  await server.start();
  return {
    server,
    runtime,
    write: (text) => {
      input.write(text);
    },
    end: () => input.end(),
    nextLine: (timeoutMs = 2_000) => {
      const queued = lines.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise<RpcMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("timed out waiting for an RPC frame"));
        }, timeoutMs);
        waiters.push({ resolve, reject, timer });
      });
    },
    pendingLines: () => lines.length,
    close: async () => {
      await server.stop();
    },
  };
}

function errorCode(message: RpcMessage): string | null {
  if (!("error" in message)) return null;
  const data = message.error.data as { code?: unknown } | undefined;
  return typeof data?.code === "string" ? data.code : null;
}

function idOf(message: RpcMessage): unknown {
  return (message as { id?: unknown }).id;
}

describe("stdio framing", () => {
  it("decodes split frames and multiple frames per chunk", async () => {
    const raw = await rawHarness();
    try {
      const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "violette/ping" });
      raw.write(ping.slice(0, 12));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(raw.pendingLines(), 0);
      raw.write(`${ping.slice(12)}\r\n`);
      const response = await raw.nextLine();
      assert.ok("result" in response);
      assert.equal(idOf(response), 1);

      raw.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "violette/ping" })}\n${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "violette/ping",
        })}\n`,
      );
      assert.equal(idOf(await raw.nextLine()), 2);
      assert.equal(idOf(await raw.nextLine()), 3);
    } finally {
      await raw.close();
    }
  });

  it("reports malformed and oversized frames without corrupting the decoder", async () => {
    const raw = await rawHarness({ maxFrameBytes: 1024 });
    try {
      raw.write("{not json}\n");
      const parseError = await raw.nextLine();
      assert.equal(errorCode(parseError), "PARSE_ERROR");
      assert.equal(idOf(parseError), null);

      raw.write(`${"x".repeat(2048)}\n`);
      const oversized = await raw.nextLine();
      assert.equal(errorCode(oversized), "FRAME_TOO_LARGE");

      // The connection is still usable.
      raw.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "violette/ping" })}\n`);
      const ping = await raw.nextLine();
      assert.ok("result" in ping);
      assert.equal(idOf(ping), 9);
    } finally {
      await raw.close();
    }
  });

  it("treats an unterminated final frame as an error, never a request", async () => {
    const raw = await rawHarness();
    raw.write('{"jsonrpc":"2.0","id":1,"method":"violette/ping"}');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(raw.pendingLines(), 0);
    raw.end();
    // End of stream drives a clean stop, not a response or a hang.
    await raw.server.stopped;
  });
});
