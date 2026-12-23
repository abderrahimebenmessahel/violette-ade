import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { MAX_PROVIDER_BATCH_TOOL_CALLS } from "@violette/runtime-core";
import { SimulatedCrash } from "@violette/conformance";
import { buildRuntimeComposition } from "../dist/index.js";

const NL = String.fromCharCode(10);
const SEP = NL + NL;
const HANDLE = "provider-batch-test";

function sha256(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function sse(res, payload) {
  res.write("data: " + JSON.stringify(payload) + SEP);
}

function delta(content) {
  return { choices: [{ index: 0, delta: { content } }] };
}

function finish(reason) {
  return { choices: [{ index: 0, delta: {}, finish_reason: reason }] };
}

function batchDelta(toolCalls) {
  return {
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: toolCalls.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments:
                typeof call.arguments === "string"
                  ? call.arguments
                  : JSON.stringify(call.arguments),
            },
          })),
        },
      },
    ],
  };
}

/**
 * Local OpenAI-compatible mock server. `script` is an ordered list of turns:
 * { content?, toolCalls?, finish? }. A request beyond the script returns 500
 * so an unexpected extra provider turn is visible in `requests.length`.
 */
async function withScriptedServer(script, run) {
  const requests = [];
  const authHeaders = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400);
        res.end("{}");
        return;
      }
      requests.push(body);
      const auth = req.headers.authorization;
      authHeaders.push(typeof auth === "string" ? auth : "");
      const turn = script[requests.length - 1];
      if (turn === undefined) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unexpected extra provider turn" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (turn.content !== undefined) {
        const chunks = Array.isArray(turn.content) ? turn.content : [turn.content];
        for (const chunk of chunks) sse(res, delta(chunk));
      }
      if (turn.toolCalls !== undefined) sse(res, batchDelta(turn.toolCalls));
      sse(res, finish(turn.finish ?? (turn.toolCalls !== undefined ? "tool_calls" : "stop")));
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    return await run({ port, requests, authHeaders });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withWorkspace(files, run) {
  const root = await mkdtemp(path.join(tmpdir(), "violette-batch-"));
  const projectRoot = path.join(root, "project");
  const storageRoot = path.join(root, "storage");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(storageRoot, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(projectRoot, ...relative.split("/"));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }
  try {
    return await run({ root, projectRoot, storageRoot });
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

function runtimeConfig({ projectRoot, storageRoot }, port) {
  return {
    storageRoot,
    canonDir: path.join(storageRoot, "canon"),
    blobDir: path.join(storageRoot, "blobs"),
    projectRoot,
    scope: { projectId: "batch-project", taskId: "main", branchId: "main" },
    repair: null,
    leaseOverride: null,
    provider: {
      config: {
        providerId: "openai-compatible",
        model: "mock-model",
        transport: "http",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        credential: { kind: "secret-ref", handle: HANDLE },
        maxOutputBytes: 65_536,
      },
      networkEnabled: true,
      allowLoopbackHttp: true,
      timeoutMs: 10_000,
    },
    maxFrameBytes: 1024 * 1024,
    subscriptionQueue: 512,
  };
}

async function openRuntime(ws, port, options = {}) {
  const secret =
    options.secret ?? ["sk", "batch", randomUUID().replace(/-/g, "")].join("-");
  const resolvedRefs = [];
  const { composition, state } = buildRuntimeComposition({
    faults: options.faults ?? null,
    ...(options.reconcilePolicy === undefined
      ? {}
      : { reconcilePolicy: options.reconcilePolicy }),
    // In-process crash-recovery fixture (matches createRealSystem): keep the
    // frozen tool/receipt recovery state machine instead of production
    // app-close run interruption on reopen.
    interruptNonTerminalRunsOnInit: false,
    secrets: {
      resolve: async (ref) => {
        if (ref.handle !== HANDLE) throw new Error("unexpected credential handle");
        resolvedRefs.push(ref.handle);
        return secret;
      },
    },
  });
  const runtime = await composition.open(runtimeConfig(ws, port));
  const events = [];
  const pump = (async () => {
    for await (const event of runtime.transport.subscribe(0)) events.push(event);
  })().catch(() => undefined);
  return { runtime, events, pump, secret, resolvedRefs, state };
}

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function disposeRuntime(rt) {
  await rt.runtime.dispose().catch(() => undefined);
  await rt.pump;
}

async function approveAndExecute(runtime, proposal, expect = "succeeded") {
  const decided = await runtime.core.decide({
    toolCallId: proposal.payload.toolCallId,
    proposalHash: proposal.payload.proposalHash,
    decision: "approve",
    approvalId: null,
    reason: null,
  });
  assert.equal(decided.state, "approved");
  const executed = await runtime.core.execute({
    toolCallId: proposal.payload.toolCallId,
    proposalHash: proposal.payload.proposalHash,
  });
  assert.equal(executed.status, expect);
  return executed;
}

function proposedWithProviderId(events, providerToolCallId) {
  return events.find(
    (event) =>
      event.type === "tool.proposed" &&
      event.payload.providerToolCallId === providerToolCallId,
  );
}

function messageByRole(messages, role, index = 0) {
  return messages.filter((message) => message.role === role)[index];
}

test("two read calls in one assistant turn execute sequentially and return ordered tools", async () => {
  await withWorkspace({ "a.txt": "alpha\n", "b.txt": "beta\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          content: "Reading both files.",
          toolCalls: [
            { id: "read-a", name: "read", arguments: { path: "a.txt" } },
            { id: "read-b", name: "read", arguments: { path: "b.txt" } },
          ],
        },
        { content: "READ_BATCH_DONE" },
      ],
      async ({ port, requests }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "read two files",
            message: "read a.txt and b.txt",
          });
          const completed = await waitFor(() =>
            rt.events.find((event) => event.type === "run.completed"),
          );
          assert.notEqual(completed, null, "batch run did not complete");
          assert.equal(rt.runtime.core.runState(), "completed");
          assert.equal(requests.length, 2);

          const proposed = rt.events.filter((event) => event.type === "tool.proposed");
          assert.deepEqual(
            proposed.map((event) => event.payload.providerToolCallId),
            ["read-a", "read-b"],
          );
          assert.notEqual(proposed[0].payload.toolCallId, proposed[1].payload.toolCallId);

          // First read reaches its finished result before the second is proposed.
          const finishedA = rt.events.find(
            (event) =>
              event.type === "tool.finished" &&
              event.payload.toolCallId === proposed[0].payload.toolCallId,
          );
          const proposedB = rt.events.find(
            (event) =>
              event.type === "tool.proposed" &&
              event.payload.providerToolCallId === "read-b",
          );
          assert.ok(finishedA !== undefined && proposedB !== undefined);
          assert.ok(finishedA.seq < proposedB.seq, "reads were not serialized");

          assert.equal(
            rt.events.filter((event) => event.type === "provider.message_completed").length,
            2,
          );
          assert.equal(
            rt.events.filter((event) => event.type === "run.completed").length,
            1,
          );

          const secondRequest = requests[1];
          const assistant = messageByRole(secondRequest.messages, "assistant", 0);
          assert.equal(assistant.role, "assistant");
          assert.equal(assistant.content, "Reading both files.");
          assert.deepEqual(
            assistant.tool_calls.map((call) => call.id),
            ["read-a", "read-b"],
          );
          assert.deepEqual(
            assistant.tool_calls.map((call) => call.function.name),
            ["read", "read"],
          );
          assert.deepEqual(
            assistant.tool_calls.map((call) => JSON.parse(call.function.arguments)),
            [{ path: "a.txt" }, { path: "b.txt" }],
          );
          const tools = secondRequest.messages.filter((message) => message.role === "tool");
          assert.deepEqual(
            tools.map((message) => message.tool_call_id),
            ["read-a", "read-b"],
          );
          assert.deepEqual(
            tools.map((message) => message.content),
            ["alpha\n", "beta\n"],
          );

          const diagnostics = rt.runtime.core.providerBatchDiagnostics();
          assert.equal(diagnostics.length, 1);
          assert.equal(diagnostics[0].status, "completed");
          assert.deepEqual(
            diagnostics[0].calls.map((call) => call.status),
            ["succeeded", "succeeded"],
          );
          assert.deepEqual(
            diagnostics[0].calls.map((call) => call.providerToolCallId),
            ["read-a", "read-b"],
          );
          assert.deepEqual(
            diagnostics[0].calls.map((call) => call.runtimeToolCallId),
            proposed.map((event) => event.payload.toolCallId),
          );
          assert.equal(
            diagnostics[0].calls[0].argumentsHash,
            sha256(JSON.stringify({ path: "a.txt" })),
          );
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});

test("read plus write pauses the whole batch for approval and resumes in order", async () => {
  await withWorkspace({ "a.txt": "alpha\n", "out.txt": "old\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          content: "Reading then writing.",
          toolCalls: [
            { id: "read-a", name: "read", arguments: { path: "a.txt" } },
            {
              id: "write-out",
              name: "write",
              arguments: {
                path: "out.txt",
                content: "new\n",
                baseContentHash: sha256("old\n"),
              },
            },
          ],
        },
        { content: "BATCH_APPROVED_DONE" },
      ],
      async ({ port, requests }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "read then write",
            message: "read a.txt then write out.txt",
          });
          const writeProposal = await waitFor(() =>
            rt.events.find(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-out",
            ),
          );
          assert.notEqual(writeProposal, null, "write was not proposed");
          assert.equal(requests.length, 1, "next provider turn started before approval");
          assert.equal(await readFile(path.join(ws.projectRoot, "out.txt"), "utf8"), "old\n");
          assert.equal(
            rt.events.filter((event) => event.type === "tool.finished").length,
            1,
            "the read completed before the write approval pause",
          );
          await new Promise((resolve) => setTimeout(resolve, 100));
          assert.equal(requests.length, 1, "pause leaked a provider request");
          assert.equal(
            rt.events.some(
              (event) =>
                event.type === "tool.started" &&
                event.payload.toolCallId === writeProposal.payload.toolCallId,
            ),
            false,
            "write executed before approval",
          );

          await approveAndExecute(rt.runtime, writeProposal);
          const completed = await waitFor(() =>
            rt.events.find((event) => event.type === "run.completed"),
          );
          assert.notEqual(completed, null);
          assert.equal(requests.length, 2);
          assert.equal(await readFile(path.join(ws.projectRoot, "out.txt"), "utf8"), "new\n");

          const secondRequest = requests[1];
          const assistant = messageByRole(secondRequest.messages, "assistant", 0);
          assert.deepEqual(
            assistant.tool_calls.map((call) => call.id),
            ["read-a", "write-out"],
          );
          const tools = secondRequest.messages.filter((message) => message.role === "tool");
          assert.deepEqual(
            tools.map((message) => message.tool_call_id),
            ["read-a", "write-out"],
          );
          assert.equal(tools[0].content, "alpha\n");
          assert.match(tools[1].content, /"toolName":"write"/);
          assert.match(tools[1].content, /"status":"succeeded"/);

          const approvals = rt.events.filter((event) => event.type === "tool.approved");
          assert.equal(
            approvals.filter((event) => event.payload.approvedBy === "policy").length,
            1,
          );
          assert.equal(
            approvals.filter((event) => event.payload.approvedBy === "user").length,
            1,
          );
          assert.equal(
            rt.events.filter(
              (event) =>
                event.type === "command.received" &&
                event.payload.commandType === "command.tool.execute" &&
                event.payload.toolCallId === writeProposal.payload.toolCallId,
            ).length,
            1,
          );
          assert.equal(rt.events.filter((event) => event.type === "run.completed").length, 1);
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});

test("two writes to different files require separate approvals and execute once each", async () => {
  await withWorkspace({ "a.txt": "a0\n", "b.txt": "b0\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          content: "Updating two files.",
          toolCalls: [
            {
              id: "write-a",
              name: "write",
              arguments: { path: "a.txt", content: "a1\n", baseContentHash: sha256("a0\n") },
            },
            {
              id: "write-b",
              name: "write",
              arguments: { path: "b.txt", content: "b1\n", baseContentHash: sha256("b0\n") },
            },
          ],
        },
        { content: "TWO_WRITES_DONE" },
      ],
      async ({ port, requests }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "update two files",
            message: "write a then write b",
          });
          const first = await waitFor(() =>
            rt.events.find(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-a",
            ),
          );
          assert.notEqual(first, null);
          assert.equal(
            rt.events.filter((event) => event.type === "tool.proposed").length,
            1,
            "second write was proposed before first approval",
          );
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), "a0\n");
          assert.equal(await readFile(path.join(ws.projectRoot, "b.txt"), "utf8"), "b0\n");

          await approveAndExecute(rt.runtime, first);
          const second = await waitFor(() =>
            rt.events.find(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-b",
            ),
          );
          assert.notEqual(second, null);
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), "a1\n");
          assert.equal(await readFile(path.join(ws.projectRoot, "b.txt"), "utf8"), "b0\n");
          assert.equal(requests.length, 1, "next provider turn started mid-batch");
          assert.equal(
            rt.events.filter((event) => event.type === "tool.proposed").length,
            2,
          );

          await approveAndExecute(rt.runtime, second);
          const completed = await waitFor(() =>
            rt.events.find((event) => event.type === "run.completed"),
          );
          assert.notEqual(completed, null);
          assert.equal(requests.length, 2);
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), "a1\n");
          assert.equal(await readFile(path.join(ws.projectRoot, "b.txt"), "utf8"), "b1\n");

          assert.equal(
            rt.events.filter(
              (event) =>
                event.type === "tool.approved" && event.payload.approvedBy === "user",
            ).length,
            2,
          );
          assert.equal(
            rt.events.filter(
              (event) =>
                event.type === "command.received" &&
                event.payload.commandType === "command.tool.execute",
            ).length,
            2,
          );
          assert.equal(rt.events.filter((event) => event.type === "run.completed").length, 1);
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});

test("conflicting writes to one path are rejected before any proposal or mutation", async () => {
  await withWorkspace({}, async (ws) => {
    await withScriptedServer(
      [
        {
          toolCalls: [
            {
              id: "write-1",
              name: "write",
              arguments: {
                path: "same.txt",
                content: "one\n",
                baseContentHash: sha256(""),
              },
            },
            {
              id: "write-2",
              name: "write",
              arguments: {
                path: "./same.txt",
                content: "two\n",
                baseContentHash: sha256(""),
              },
            },
          ],
        },
      ],
      async ({ port, requests }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "conflicting writes",
            message: "write same path twice",
          });
          const failed = await waitFor(() =>
            rt.events.find((event) => event.type === "run.failed"),
          );
          assert.notEqual(failed, null);
          assert.equal(requests.length, 1);
          assert.equal(failed.payload.error.code, "PROVIDER_FAILED");
          assert.equal(failed.payload.error.details?.reason, "conflicting_batch_mutations");
          assert.equal(rt.events.filter((event) => event.type === "tool.proposed").length, 0);
          assert.equal(rt.events.filter((event) => event.type === "tool.started").length, 0);
          assert.equal(rt.events.filter((event) => event.type === "tool.finished").length, 0);
          await assert.rejects(readFile(path.join(ws.projectRoot, "same.txt"), "utf8"));
          const diagnostics = rt.runtime.core.providerBatchDiagnostics();
          assert.equal(diagnostics.length, 1);
          assert.equal(diagnostics[0].status, "failed");
          assert.equal(diagnostics[0].failureReason, "conflicting_batch_mutations");
          assert.deepEqual(
            diagnostics[0].calls.map((call) => call.status),
            ["not_executed", "not_executed"],
          );
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});

test("a provider batch beyond the maximum fails before any side effect", async () => {
  await withWorkspace({ "a.txt": "alpha\n" }, async (ws) => {
    const calls = Array.from({ length: MAX_PROVIDER_BATCH_TOOL_CALLS + 1 }, (_, index) => ({
      id: `read-${index}`,
      name: "read",
      arguments: { path: "a.txt" },
    }));
    await withScriptedServer([{ toolCalls: calls }], async ({ port, requests }) => {
      const rt = await openRuntime(ws, port);
      try {
        await rt.runtime.core.startTask({
          objective: "too many calls",
          message: "return too many reads",
        });
        const failed = await waitFor(() =>
          rt.events.find((event) => event.type === "run.failed"),
        );
        assert.notEqual(failed, null);
        assert.equal(requests.length, 1);
        assert.equal(failed.payload.error.code, "PROVIDER_FAILED");
        assert.equal(failed.payload.error.details?.reason, "batch_too_large");
        assert.equal(failed.payload.error.details?.maxCalls, MAX_PROVIDER_BATCH_TOOL_CALLS);
        assert.equal(rt.events.filter((event) => event.type === "tool.proposed").length, 0);
        assert.equal(rt.events.filter((event) => event.type === "tool.started").length, 0);
        assert.equal(rt.runtime.core.providerBatchDiagnostics().length, 0);
      } finally {
        await disposeRuntime(rt);
      }
    });
  });
});

test("cancellation during a batch stops later calls and starts no next provider turn", async () => {
  await withWorkspace({ "a.txt": "a0\n", "b.txt": "b0\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          toolCalls: [
            {
              id: "write-a",
              name: "write",
              arguments: { path: "a.txt", content: "a1\n", baseContentHash: sha256("a0\n") },
            },
            {
              id: "write-b",
              name: "write",
              arguments: { path: "b.txt", content: "b1\n", baseContentHash: sha256("b0\n") },
            },
          ],
        },
      ],
      async ({ port, requests }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "cancel batch",
            message: "write two files",
          });
          const first = await waitFor(() =>
            rt.events.find(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-a",
            ),
          );
          assert.notEqual(first, null);
          const cancelled = await rt.runtime.core.cancel({ reason: "stop the batch" });
          assert.equal(cancelled.stage, "approval");
          assert.equal(rt.runtime.core.runState(), "cancelled");
          await new Promise((resolve) => setTimeout(resolve, 100));
          assert.equal(requests.length, 1, "cancellation leaked a provider request");
          assert.equal(
            rt.events.filter(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-b",
            ).length,
            0,
            "later call was proposed after cancellation",
          );
          assert.equal(
            rt.events.filter((event) => event.type === "tool.finished").length,
            0,
          );
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), "a0\n");
          assert.equal(await readFile(path.join(ws.projectRoot, "b.txt"), "utf8"), "b0\n");
          const diagnostics = await waitFor(() => {
            const list = rt.runtime.core.providerBatchDiagnostics();
            return list.length === 1 && list[0].status === "cancelled" ? list : null;
          });
          assert.notEqual(diagnostics, null);
          assert.deepEqual(
            diagnostics[0].calls.map((call) => call.status),
            ["cancelled", "not_executed"],
          );
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});

test("denial during a batch produces no fake result or later execution", async () => {
  await withWorkspace({ "a.txt": "a0\n", "b.txt": "b0\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          toolCalls: [
            {
              id: "write-a",
              name: "write",
              arguments: { path: "a.txt", content: "a1\n", baseContentHash: sha256("a0\n") },
            },
            {
              id: "write-b",
              name: "write",
              arguments: { path: "b.txt", content: "b1\n", baseContentHash: sha256("b0\n") },
            },
          ],
        },
      ],
      async ({ port, requests }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "deny batch",
            message: "write two files",
          });
          const first = await waitFor(() =>
            rt.events.find(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-a",
            ),
          );
          assert.notEqual(first, null);
          const denied = await rt.runtime.core.decide({
            toolCallId: first.payload.toolCallId,
            proposalHash: first.payload.proposalHash,
            decision: "deny",
            approvalId: null,
            reason: "not now",
          });
          assert.equal(denied.state, "denied");
          await new Promise((resolve) => setTimeout(resolve, 150));
          assert.equal(requests.length, 1);
          assert.equal(rt.events.filter((event) => event.type === "tool.result_projected").length, 0);
          assert.equal(rt.events.filter((event) => event.type === "tool.started").length, 0);
          assert.equal(
            rt.events.filter(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-b",
            ).length,
            0,
          );
          assert.equal(rt.events.filter((event) => event.type === "run.completed").length, 0);
          assert.equal(rt.events.filter((event) => event.type === "run.failed").length, 0);
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), "a0\n");
          assert.equal(await readFile(path.join(ws.projectRoot, "b.txt"), "utf8"), "b0\n");
          const diagnostics = await waitFor(() => {
            const list = rt.runtime.core.providerBatchDiagnostics();
            return list.length === 1 && list[0].status === "denied" ? list : null;
          });
          assert.notEqual(diagnostics, null);
          assert.deepEqual(
            diagnostics[0].calls.map((call) => call.status),
            ["denied", "not_executed"],
          );
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});

test("a definitive tool failure stops the rest of the batch and fails the run", async () => {
  await withWorkspace({ "a.txt": "actual\n", "b.txt": "b0\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          toolCalls: [
            {
              id: "write-a",
              name: "write",
              arguments: {
                path: "a.txt",
                content: "a1\n",
                baseContentHash: sha256("stale-base\n"),
              },
            },
            {
              id: "write-b",
              name: "write",
              arguments: { path: "b.txt", content: "b1\n", baseContentHash: sha256("b0\n") },
            },
          ],
        },
      ],
      async ({ port, requests }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "fail a batch call",
            message: "write with a stale base",
          });
          const first = await waitFor(() =>
            rt.events.find(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-a",
            ),
          );
          assert.notEqual(first, null);
          const executed = await approveAndExecute(rt.runtime, first, "failed");
          assert.equal(executed.error?.code, "STALE_BASE");
          const failed = await waitFor(() =>
            rt.events.find((event) => event.type === "run.failed"),
          );
          assert.notEqual(failed, null);
          assert.equal(failed.payload.error.code, "STALE_BASE");
          assert.equal(requests.length, 1);
          assert.equal(
            rt.events.filter(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-b",
            ).length,
            0,
          );
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), "actual\n");
          assert.equal(await readFile(path.join(ws.projectRoot, "b.txt"), "utf8"), "b0\n");
          const diagnostics = await waitFor(() => {
            const list = rt.runtime.core.providerBatchDiagnostics();
            return list.length === 1 && list[0].status === "failed" ? list : null;
          });
          assert.notEqual(diagnostics, null);
          assert.equal(diagnostics[0].calls[0].errorCode, "STALE_BASE");
          assert.deepEqual(
            diagnostics[0].calls.map((call) => call.status),
            ["failed", "not_executed"],
          );
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});

function crashFaults(crashAt) {
  return {
    crashAt,
    crash: (point) => {
      throw new SimulatedCrash(point);
    },
    isCrash: (error) => error instanceof SimulatedCrash,
  };
}

test("outcome_unknown during a batch blocks the task and prevents later calls", async () => {
  await withWorkspace({ "a.txt": "a0\n", "b.txt": "b0\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          toolCalls: [
            {
              id: "write-a",
              name: "write",
              arguments: { path: "a.txt", content: "a1\n", baseContentHash: sha256("a0\n") },
            },
            {
              id: "write-b",
              name: "write",
              arguments: { path: "b.txt", content: "b1\n", baseContentHash: sha256("b0\n") },
            },
          ],
        },
      ],
      async ({ port, requests }) => {
        const first = await openRuntime(ws, port, {
          faults: crashFaults("tool.after_temp_fsynced"),
          reconcilePolicy: "always_ask",
        });
        let proposal;
        try {
          await first.runtime.core.startTask({
            objective: "crash mid batch",
            message: "write two files",
          });
          proposal = await waitFor(() =>
            first.events.find(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-a",
            ),
          );
          assert.notEqual(proposal, null);
          await first.runtime.core.decide({
            toolCallId: proposal.payload.toolCallId,
            proposalHash: proposal.payload.proposalHash,
            decision: "approve",
            approvalId: null,
            reason: null,
          });
          await assert.rejects(
            first.runtime.core.execute({
              toolCallId: proposal.payload.toolCallId,
              proposalHash: proposal.payload.proposalHash,
            }),
            (error) => error instanceof SimulatedCrash,
          );
        } finally {
          await disposeRuntime(first);
        }

        const reopened = await openRuntime(ws, port, { reconcilePolicy: "always_ask" });
        try {
          assert.equal(reopened.runtime.core.runState(), "blocked");
          const unknown = await waitFor(() =>
            reopened.events.find((event) => event.type === "tool.outcome_unknown"),
          );
          assert.notEqual(unknown, null);
          const blocked = await waitFor(() =>
            reopened.events.find((event) => event.type === "run.blocked"),
          );
          assert.notEqual(blocked, null);
          assert.equal(
            reopened.events.some(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-b",
            ),
            false,
          );
          await new Promise((resolve) => setTimeout(resolve, 150));
          assert.equal(requests.length, 1, "restart started a next provider turn");
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), "a0\n");
          assert.equal(await readFile(path.join(ws.projectRoot, "b.txt"), "utf8"), "b0\n");
        } finally {
          await disposeRuntime(reopened);
        }
      },
    );
  });
});

test("a crash with unprocessed calls does not duplicate or blindly resume work", async () => {
  await withWorkspace({ "a.txt": "a0\n", "b.txt": "b0\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          toolCalls: [
            {
              id: "write-a",
              name: "write",
              arguments: { path: "a.txt", content: "a1\n", baseContentHash: sha256("a0\n") },
            },
            {
              id: "write-b",
              name: "write",
              arguments: { path: "b.txt", content: "b1\n", baseContentHash: sha256("b0\n") },
            },
          ],
        },
      ],
      async ({ port, requests }) => {
        const first = await openRuntime(ws, port, {
          faults: crashFaults("tool.after_rename"),
        });
        let proposal;
        try {
          await first.runtime.core.startTask({
            objective: "crash after rename",
            message: "write two files",
          });
          proposal = await waitFor(() =>
            first.events.find(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-a",
            ),
          );
          assert.notEqual(proposal, null);
          await first.runtime.core.decide({
            toolCallId: proposal.payload.toolCallId,
            proposalHash: proposal.payload.proposalHash,
            decision: "approve",
            approvalId: null,
            reason: null,
          });
          await assert.rejects(
            first.runtime.core.execute({
              toolCallId: proposal.payload.toolCallId,
              proposalHash: proposal.payload.proposalHash,
            }),
            (error) => error instanceof SimulatedCrash,
          );
        } finally {
          await disposeRuntime(first);
        }

        const reopened = await openRuntime(ws, port, { reconcilePolicy: "hash_if_decisive" });
        try {
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), "a1\n");
          assert.equal(await readFile(path.join(ws.projectRoot, "b.txt"), "utf8"), "b0\n");
          assert.equal(
            reopened.events.filter((event) => event.type === "tool.proposed").length,
            1,
          );
          assert.equal(
            reopened.events.filter(
              (event) =>
                event.type === "command.received" &&
                event.payload.commandType === "command.tool.execute",
            ).length,
            1,
          );
          await new Promise((resolve) => setTimeout(resolve, 200));
          assert.equal(requests.length, 1, "restart resumed or duplicated provider work");
          assert.equal(
            reopened.events.some(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-b",
            ),
            false,
          );
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), "a1\n");
          assert.equal(await readFile(path.join(ws.projectRoot, "b.txt"), "utf8"), "b0\n");
        } finally {
          await disposeRuntime(reopened);
        }
      },
    );
  });
});

test("batch diagnostics and durable evidence stay free of raw arguments and credentials", async () => {
  const marker = "RAW_ARGUMENT_CONTENT_MARKER_7f9c";
  await withWorkspace({ "a.txt": "alpha\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          toolCalls: [
            { id: "read-a", name: "read", arguments: { path: "a.txt" } },
            {
              id: "write-a",
              name: "write",
              arguments: {
                path: "a.txt",
                content: marker + "\n",
                baseContentHash: sha256("alpha\n"),
              },
            },
          ],
        },
        { content: "FINAL_TEXT" },
      ],
      async ({ port, requests, authHeaders }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "hygiene",
            message: "read then write",
          });
          const writeProposal = await waitFor(() =>
            rt.events.find(
              (event) =>
                event.type === "tool.proposed" &&
                event.payload.providerToolCallId === "write-a",
            ),
          );
          assert.notEqual(writeProposal, null);
          await approveAndExecute(rt.runtime, writeProposal);
          const completed = await waitFor(() =>
            rt.events.find((event) => event.type === "run.completed"),
          );
          assert.notEqual(completed, null);
          assert.equal(await readFile(path.join(ws.projectRoot, "a.txt"), "utf8"), marker + "\n");
          assert.equal(requests.length, 2);
          assert.equal(authHeaders.every((value) => value === `Bearer ${rt.secret}`), true);

          const serializedEvents = JSON.stringify(rt.events);
          const diagnostics = JSON.stringify(rt.runtime.core.providerBatchDiagnostics());
          const canonical = await readFile(
            path.join(ws.storageRoot, "canon", "main.branch"),
            "utf8",
          );
          assert.equal(serializedEvents.includes(rt.secret), false);
          assert.equal(serializedEvents.includes(marker), false);
          assert.equal(diagnostics.includes(rt.secret), false);
          assert.equal(diagnostics.includes(marker), false);
          assert.equal(canonical.includes(rt.secret), false);
          assert.equal(canonical.includes(marker), false);
          assert.equal(serializedEvents.includes("Bearer "), false);
          assert.equal(diagnostics.includes("Bearer "), false);
          assert.equal(rt.state.audit.entries.some((entry) => JSON.stringify(entry).includes(rt.secret)), false);
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});

test("final assistant text after a completed batch produces exactly one run.completed", async () => {
  await withWorkspace({ "a.txt": "alpha\n", "b.txt": "beta\n" }, async (ws) => {
    await withScriptedServer(
      [
        {
          toolCalls: [
            { id: "read-a", name: "read", arguments: { path: "a.txt" } },
            { id: "read-b", name: "read", arguments: { path: "b.txt" } },
          ],
        },
        { content: "FINAL_BATCH_TEXT" },
      ],
      async ({ port, requests }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "finish after batch",
            message: "read both then reply",
          });
          const completed = await waitFor(() =>
            rt.events.find((event) => event.type === "run.completed"),
          );
          assert.notEqual(completed, null);
          assert.equal(requests.length, 2);
          assert.equal(rt.events.filter((event) => event.type === "run.completed").length, 1);
          const finalMessages = rt.events.filter(
            (event) =>
              event.type === "provider.message_completed" &&
              event.payload.finishReason === "stop",
          );
          assert.equal(finalMessages.length, 1);
          assert.equal(finalMessages[0].payload.text, "FINAL_BATCH_TEXT");
          assert.equal(rt.runtime.core.runState(), "completed");
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});

test("existing single-call provider behavior is preserved", async () => {
  await withWorkspace({ "a.txt": "alpha\n" }, async (ws) => {
    await withScriptedServer(
      [
        { toolCalls: [{ id: "single-read", name: "read", arguments: { path: "a.txt" } }] },
        { content: "SINGLE_DONE" },
      ],
      async ({ port, requests }) => {
        const rt = await openRuntime(ws, port);
        try {
          await rt.runtime.core.startTask({
            objective: "single call",
            message: "read a.txt",
          });
          const completed = await waitFor(() =>
            rt.events.find((event) => event.type === "run.completed"),
          );
          assert.notEqual(completed, null);
          assert.equal(requests.length, 2);
          const proposed = rt.events.filter((event) => event.type === "tool.proposed");
          assert.equal(proposed.length, 1);
          assert.equal(proposed[0].payload.providerToolCallId, "single-read");
          assert.equal(
            rt.events.filter((event) => event.type === "tool.result_projected").length,
            1,
          );
          const assistant = messageByRole(requests[1].messages, "assistant", 0);
          assert.equal(assistant.tool_calls.length, 1);
          assert.equal(assistant.tool_calls[0].id, "single-read");
          const tool = messageByRole(requests[1].messages, "tool", 0);
          assert.equal(tool.tool_call_id, "single-read");
          assert.equal(tool.content, "alpha\n");
          assert.equal(rt.events.filter((event) => event.type === "run.completed").length, 1);
        } finally {
          await disposeRuntime(rt);
        }
      },
    );
  });
});
