import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createComposition } from "../dist/a6/index.js";

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { PipeRpcClient } = await import(
  pathToFileURL(path.join(WORKSPACE, "packages", "verification", "dist", "index.js")).href
);

const PROJECT_ID = "violette-project";
const TASK_ID = "task-1";

function envelope(type, payload, runId, schemaVersion, commandId = randomUUID()) {
  return {
    schemaVersion,
    commandId,
    eventId: null,
    seq: null,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    runId,
    causationId: null,
    correlationId: null,
    timestamp: new Date().toISOString(),
    canonRef: null,
    type,
    payload,
  };
}

async function waitFor(predicate, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function collectEvents(client, untilType, timeoutMs = 15_000) {
  const subscription = await client.subscribe(-1);
  const events = [];
  try {
    for (;;) {
      const event = await subscription.next(timeoutMs);
      events.push(event);
      if (untilType !== undefined && event.type === untilType) break;
      if (event.type === "run.cancelled" && untilType === undefined) break;
    }
  } finally {
    await client.unsubscribe(subscription.subscriptionId).catch(() => undefined);
  }
  return events;
}

async function withSidecar(dir, work) {
  const composition = createComposition({ workspaceRoot: WORKSPACE });
  const spec = await composition.createSidecar({ dir, projectId: PROJECT_ID, taskId: TASK_ID });
  const client = PipeRpcClient.spawn(spec);
  try {
    return await work({ client, spec, composition });
  } finally {
    await client.close().catch(() => undefined);
    client.child.kill();
  }
}

test("real stdio sidecar 2.1.0 command flow, cancel, version stamping, and restart replay", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-cmd-sidecar-"));
  const storage = `${dir}-storage`;
  const commandText = "node -e \"process.stdout.write('sidecar-ok')\"";
  let proposeEnvelope;
  let decideEnvelope;
  let executeEnvelope;
  let headAfterFlow = -1;
  let firstRunId = null;
  try {
    await withSidecar(dir, async ({ client }) => {
      const init = await client.request("violette/initialize", {
        contractVersion: "2.1.0",
        protocolVersion: "2.0",
      });
      assert.equal(init.contractVersion, "2.1.0");

      const start = await client.request("violette/command", {
        envelope: envelope(
          "command.task.start",
          { objective: "stdio command", message: "run it" },
          null,
          "2.1.0",
        ),
      });
      assert.equal(typeof start.runId, "string");
      const runId = start.runId;
      firstRunId = runId;

      proposeEnvelope = envelope(
        "command.tool.propose",
        { toolName: "command", arguments: { command: commandText, cwd: ".", timeoutMs: 30_000 } },
        runId,
        "2.1.0",
      );
      const proposal = await client.request("violette/command", { envelope: proposeEnvelope });
      assert.equal(proposal.state, "awaiting_approval");
      assert.equal(proposal.toolName, "command");
      assert.equal(proposal.targetPath, ".");

      decideEnvelope = envelope(
        "command.tool.decide",
        {
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
          decision: "approve",
          approvalId: randomUUID(),
          reason: null,
        },
        runId,
        "2.1.0",
      );
      const decided = await client.request("violette/command", { envelope: decideEnvelope });
      assert.equal(decided.state, "approved");

      executeEnvelope = envelope(
        "command.tool.execute",
        { toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash },
        runId,
        "2.1.0",
      );
      const executed = await client.request("violette/command", { envelope: executeEnvelope });
      assert.equal(executed.status, "succeeded");
      assert.equal(executed.command?.exitCode, 0);
      assert.equal(executed.command?.termination, "exited");
      assert.ok(executed.command?.stdout.blob?.ref);

      const cancelled = await client.request("violette/command", {
        envelope: envelope("command.run.cancel", { reason: "done" }, runId, "2.1.0"),
      });
      assert.equal(cancelled.stage, "idle");
      assert.equal(typeof cancelled.seq, "number");

      const events = await collectEvents(client, "run.cancelled");
      const runEvents = events.filter((event) => event.runId === runId);
      for (const event of runEvents) {
        assert.equal(event.schemaVersion, "2.1.0", event.type);
      }
      assert.equal(
        events.find((event) => event.type === "runtime.started")?.schemaVersion,
        "2.0.0",
      );
      const proposed = events.find((event) => event.type === "tool.proposed");
      assert.equal(proposed?.schemaVersion, "2.1.0");
      assert.equal(proposed?.payload.targetPath, ".");
      assert.equal(proposed?.payload.baseContentHash, null);
      const approvalRequested = events.find((event) => event.type === "tool.approval_requested");
      assert.equal(
        approvalRequested?.payload.summary,
        "command (cwd: ., timeoutMs: 30000)",
      );
      const started = events.find((event) => event.type === "tool.started");
      assert.equal(started?.schemaVersion, "2.1.0");
      assert.equal(started?.payload.toolName, "command");
      const finished = events.find((event) => event.type === "tool.finished");
      assert.equal(finished?.schemaVersion, "2.1.0");
      assert.equal(finished?.payload.verification, "process_exit_observed");
      assert.equal(finished?.payload.command?.exitCode, 0);
      assert.equal(events.filter((event) => event.type === "run.cancelled").length, 1);
      assert.equal(JSON.stringify(events).includes("sidecar-ok"), false);
      assert.equal(JSON.stringify(events).includes(commandText), false);

      const current = await client.request("violette/initialize", {
        contractVersion: "2.1.0",
      });
      headAfterFlow = current.headSeq;
    });

    // Restart over the same branch: seq continues, the run version resolves
    // from durable Canon, and a duplicate execute replays without new rows.
    await withSidecar(dir, async ({ client }) => {
      const init = await client.request("violette/initialize", {
        contractVersion: "2.1.0",
      });
      assert.equal(init.contractVersion, "2.1.0");
      assert.ok(init.headSeq >= headAfterFlow, "seq continues across restart");
      await assert.rejects(
        client.request("violette/command", {
          envelope: envelope(
            "command.tool.propose",
            { toolName: "read", arguments: { path: "x.txt" } },
            firstRunId,
            "2.0.0",
          ),
        }),
        (error) => error.code === "SCHEMA_VERSION_UNSUPPORTED",
      );
      const afterMismatch = await client.request("violette/initialize", {
        contractVersion: "2.1.0",
      });
      assert.equal(afterMismatch.headSeq, init.headSeq, "version mismatch writes no row");
      const replay = await client.request("violette/command", { envelope: executeEnvelope });
      assert.equal(replay.replayed, true);
      assert.equal(replay.status, "succeeded");
      assert.equal(replay.command?.exitCode, 0);
      const after = await client.request("violette/initialize", { contractVersion: "2.1.0" });
      assert.equal(after.headSeq, init.headSeq, "duplicate delivery writes no new rows");
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(storage, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("real stdio sidecar rejects a command proposal for an explicit 2.0.0 run with no row", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-cmd-sidecar-v2-"));
  const storage = `${dir}-storage`;
  try {
    await withSidecar(dir, async ({ client }) => {
      const init = await client.request("violette/initialize", {
        contractVersion: "2.0.0",
        protocolVersion: "2.0",
      });
      assert.equal(init.contractVersion, "2.0.0");
      const start = await client.request("violette/command", {
        envelope: envelope(
          "command.task.start",
          { objective: "legacy", message: "legacy run" },
          null,
          "2.0.0",
        ),
      });
      assert.equal(typeof start.runId, "string");
      const headBefore = (await client.request("violette/initialize", { contractVersion: "2.0.0" }))
        .headSeq;
      await assert.rejects(
        client.request("violette/command", {
          envelope: envelope(
            "command.tool.propose",
            {
              toolName: "command",
              arguments: { command: "echo nope", cwd: ".", timeoutMs: 30_000 },
            },
            start.runId,
            "2.0.0",
          ),
        }),
        (error) => {
          assert.equal(error.code, "TOOL_NOT_ALLOWED");
          assert.equal(error.details?.contractVersion, "2.0.0");
          return true;
        },
      );
      const after = await client.request("violette/initialize", { contractVersion: "2.0.0" });
      assert.equal(after.headSeq, headBefore, "rejected 2.0.0 command proposal writes no row");
      const events = await collectEvents(client, "run.started");
      assert.equal(
        events.find((event) => event.type === "run.started")?.schemaVersion,
        "2.0.0",
      );
      assert.equal(events.filter((event) => event.type === "tool.proposed").length, 0);
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(storage, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("real stdio sidecar cancel mid-command aborts and emits one terminal outcome", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-cmd-sidecar-cancel-"));
  const storage = `${dir}-storage`;
  const waitCommand =
    "node -e \"require('fs').writeFileSync('started.txt','1');setTimeout(function(){},30000)\"";
  try {
    await withSidecar(dir, async ({ client }) => {
      await client.request("violette/initialize", {
        contractVersion: "2.1.0",
        protocolVersion: "2.0",
      });
      const start = await client.request("violette/command", {
        envelope: envelope(
          "command.task.start",
          { objective: "cancel command", message: "run long" },
          null,
          "2.1.0",
        ),
      });
      const runId = start.runId;
      const proposal = await client.request("violette/command", {
        envelope: envelope(
          "command.tool.propose",
          { toolName: "command", arguments: { command: waitCommand, cwd: ".", timeoutMs: 30_000 } },
          runId,
          "2.1.0",
        ),
      });
      await client.request("violette/command", {
        envelope: envelope(
          "command.tool.decide",
          {
            toolCallId: proposal.toolCallId,
            proposalHash: proposal.proposalHash,
            decision: "approve",
            approvalId: randomUUID(),
            reason: null,
          },
          runId,
          "2.1.0",
        ),
      });
      const executePromise = client.request("violette/command", {
        envelope: envelope(
          "command.tool.execute",
          { toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash },
          runId,
          "2.1.0",
        ),
      });
      await waitFor(
        async () => {
          try {
            return (await readFile(path.join(dir, "started.txt"), "utf8")) === "1";
          } catch {
            return false;
          }
        },
        15_000,
        "command start marker",
      );
      const cancelled = await client.request("violette/command", {
        envelope: envelope("command.run.cancel", { reason: "stop" }, runId, "2.1.0"),
      });
      const executed = await executePromise;
      assert.equal(cancelled.stage, "tool");
      assert.equal(executed.status, "failed");
      assert.equal(executed.error?.code, "COMMAND_CANCELLED");
      assert.equal(executed.command?.termination, "cancelled");
      assert.equal(executed.command?.exitCode, null);

      const events = await collectEvents(client, "run.cancelled");
      const failed = events.find((event) => event.type === "tool.failed");
      assert.equal(failed?.schemaVersion, "2.1.0");
      assert.equal(failed?.payload.error.code, "COMMAND_CANCELLED");
      assert.equal(failed?.payload.stage, "post_start");
      assert.equal(failed?.payload.sideEffectPossible, true);
      assert.equal(events.filter((event) => event.type === "run.cancelled").length, 1);
      assert.equal(events.filter((event) => event.type === "run.cancel_requested").length, 1);
      const terminalIndex = events.findIndex((event) => event.type === "run.cancelled");
      assert.deepEqual(
        events
          .slice(terminalIndex + 1)
          .filter((event) => /^(provider|tool|run)\./.test(event.type)),
        [],
      );
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(storage, { recursive: true, force: true }).catch(() => undefined);
  }
});
