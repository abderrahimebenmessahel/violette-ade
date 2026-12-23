import assert from "node:assert/strict";
import {
  eventsOfType,
  externalWrite,
  newFakeProvider,
  proposeWrite,
  startRun,
} from "@violette/conformance";
import type { VerificationCase } from "@violette/verification";
import {
  assertSeqContiguous,
  commandEnvelope,
  hashOf,
  readAtRoot,
  waitForStreamFrames,
  writeAtRoot,
} from "../support/common.js";

const FLOW_REQUIREMENT = "A6 objective 3 — model/tool/approval/diff/completion integration";

export const flowCases: VerificationCase[] = [
  {
    id: "INT-01",
    title: "Model -> read -> tool result -> write proposal -> approval -> diff -> completion",
    layer: "integration",
    requirement: FLOW_REQUIREMENT,
    invariants: ["AGENT-2", "AGENT-5", "PROV-6", "PROV-7", "TOOL-9", "TEX-9"],
    requires: { targetCapabilities: ["agentLoop"] },
    async run(ctx) {
      const system = await ctx.target.create({ dir: ctx.tempDir });
      try {
        await writeAtRoot(system.root, "readme.txt", "hello\n");
        const baseHash = await writeAtRoot(system.root, "write.txt", "base\n");
        await startRun(system);
        const provider = newFakeProvider([
          {
            toolCall: {
              providerToolCallId: "provider-read-1",
              toolName: "read",
              arguments: { path: "readme.txt" },
            },
          },
          {
            toolCall: {
              providerToolCallId: "provider-write-1",
              toolName: "write",
              arguments: {
                path: "write.txt",
                content: "approved\n",
                baseContentHash: baseHash,
              },
            },
          },
          { text: "done" },
        ]);
        const result = await system.runAgentLoop(provider, { approve: () => true });
        assert.equal(result.status, "completed");
        assert.equal(provider.calls.length, 3, "each turn reaches the provider");
        assert.equal(provider.calls[0]?.tools.length, 3, "the model receives tool definitions");
        const readFeedback = provider.calls[1]?.messages.at(-1);
        assert.equal(readFeedback?.role, "tool");
        assert.equal(readFeedback?.content, "hello\n");

        await system.completeRun();
        const events = await system.events();
        assertSeqContiguous(events);
        assert.equal(eventsOfType(events, "run.completed").length, 1);

        const finished = eventsOfType(events, "tool.finished");
        const readFinished = finished.find((event) => event.payload.toolName === "read");
        const writeFinished = finished.find((event) => event.payload.toolName === "write");
        assert.ok(readFinished?.payload.read !== undefined, "read result summary is durable");
        assert.ok(writeFinished?.payload.patch !== null, "diff metadata is durable");
        assert.equal(writeFinished?.payload.postContentHash, hashOf("approved\n"));
        assert.equal(await readAtRoot(system.root, "write.txt"), "approved\n");

        const toolNames = new Map(
          eventsOfType(events, "tool.proposed").map((event) => [
            event.payload.toolCallId,
            event.payload.toolName,
          ]),
        );
        const writeApprovals = eventsOfType(events, "tool.approved").filter(
          (event) => toolNames.get(event.payload.toolCallId) === "write",
        );
        assert.equal(writeApprovals.length, 1);
        assert.equal(writeApprovals[0]?.payload.approvedBy, "user");
        const readApprovals = eventsOfType(events, "tool.approved").filter(
          (event) => toolNames.get(event.payload.toolCallId) === "read",
        );
        assert.equal(readApprovals[0]?.payload.approvedBy, "policy");

        assert.ok(
          eventsOfType(events, "tool.result_projected").length >= 2,
          "both tool results are projected back to the model",
        );
        assert.equal(
          events.filter((event) => event.type === "tool.proposed").length,
          2,
        );
      } finally {
        await system.dispose();
      }
    },
  },

  {
    id: "INT-02",
    title: "A second sequential run after a terminal run keeps per-run state and seq continuity",
    layer: "integration",
    requirement: "A6 objective 3 — second sequential run (RUN-3a, TRANS-6)",
    invariants: ["RUN-3", "RUN-3a", "RUN-5", "TRANS-6", "ENV-8"],
    async run(ctx) {
      const system = await ctx.target.create({ dir: ctx.tempDir });
      try {
        const first = await startRun(system);
        await system.appendSessionSummary({ summary: "first run note" });
        await system.completeRun();
        assert.equal(system.runState(), "completed");

        const second = await system.startTask({
          objective: "second sequential run",
          message: "again",
        });
        assert.notEqual(second.runId, first, "a new run uses a new runId");
        assert.equal(system.runState(), "running");
        await system.completeRun();

        const events = await system.events();
        assertSeqContiguous(events);
        const started = eventsOfType(events, "run.started");
        const completed = eventsOfType(events, "run.completed");
        assert.equal(started.length, 2);
        assert.equal(completed.length, 2);
        assert.deepEqual(
          [...new Set(started.map((event) => event.runId))].length,
          2,
        );
        // Every run event stays in its own run scope.
        for (const event of events) {
          if (event.runId === null) continue;
          if (event.type === "run.started" || event.type === "run.completed") {
            assert.ok(
              event.runId === first || event.runId === second.runId,
              `unexpected run scope on ${event.type}`,
            );
          }
        }
      } finally {
        await system.dispose();
      }
    },
  },

  {
    id: "INT-03",
    title: "Two logical clients racing one approval produce exactly one tool.approved",
    layer: "integration",
    requirement: "A6 objective 3 — concurrent approvals from two clients (CMD-1..3, TOOL-5)",
    invariants: ["CMD-1", "CMD-3", "TOOL-4", "TOOL-5"],
    requires: { sidecar: true },
    async run(ctx) {
      const baseHash = await writeAtRoot(ctx.tempDir, "approval.txt", "base\n");
      const createSidecar = ctx.composition.createSidecar;
      assert.ok(createSidecar !== undefined, "composition must expose createSidecar");
      const spec = await createSidecar({
        dir: ctx.tempDir,
        projectId: "violette-project",
        taskId: "task-1",
      });
      const { PipeRpcClient } = await import("@violette/verification");
      const client = PipeRpcClient.spawn(spec);
      try {
        const firstSession = await client.initialize();
        const secondSession = await client.initialize();
        assert.notEqual(firstSession.sessionId, secondSession.sessionId);
        const started = await client.request<{ runId: string }>("violette/command", {
          envelope: commandDocument("command.task.start", {
            objective: "concurrent approval",
            message: "one file",
          }, firstSession.projectId, firstSession.taskId, null),
        });
        const proposal = await client.request<{
          toolCallId: string;
          proposalHash: string;
          state: string;
        }>("violette/command", {
          envelope: commandDocument(
            "command.tool.propose",
            {
              toolName: "write",
              arguments: {
                path: "approval.txt",
                content: "approved once\n",
                baseContentHash: baseHash,
              },
            },
            firstSession.projectId,
            firstSession.taskId,
            started.runId,
          ),
        });
        assert.equal(proposal.state, "awaiting_approval");

        const decisions = await Promise.allSettled([
          decide(client, firstSession, started.runId, proposal, "approve"),
          decide(client, secondSession, started.runId, proposal, "approve"),
        ]);
        const succeeded = decisions.filter((entry) => entry.status === "fulfilled");
        const failed = decisions.filter(
          (entry): entry is PromiseRejectedResult => entry.status === "rejected",
        );
        assert.equal(succeeded.length, 1, "exactly one decision wins");
        assert.equal(failed.length, 1);
        const loserCode = (failed[0]?.reason as { code?: string } | undefined)?.code;
        assert.equal(loserCode, "TOOL_NOT_APPROVED");

        const head = await client.initialize();
        const events = await collectFrom(client, head.headSeq);
        const approvals = events.filter(
          (event) =>
            event.type === "tool.approved" &&
            (event.payload as { toolCallId?: string }).toolCallId === proposal.toolCallId,
        );
        assert.equal(approvals.length, 1, "one approval row, not two");

        const executed = await client.request<{ status: string }>("violette/command", {
          envelope: commandDocument(
            "command.tool.execute",
            { toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash },
            firstSession.projectId,
            firstSession.taskId,
            started.runId,
          ),
        });
        assert.equal(executed.status, "succeeded");
        assert.equal(await readAtRoot(ctx.tempDir, "approval.txt"), "approved once\n");
      } finally {
        await client.close();
      }
    },
  },

  {
    id: "INT-04",
    title: "Cancellation racing provider completion yields one terminal run event and no INTERNAL_ERROR",
    layer: "integration",
    requirement: "A6 objective 3 — cancellation at provider completion (RUN-5, PROV-2)",
    invariants: ["RUN-5", "RUN-6", "PROV-2", "TRANS-11"],
    async run(ctx) {
      const system = await ctx.target.create({ dir: ctx.tempDir });
      try {
        await startRun(system);
        const provider = newFakeProvider({
          text: "streaming output",
          chunkSize: 2,
          gateAfterFrame: 1,
        });
        const turn = system.startTurn(provider);
        await waitForStreamFrames(system, 1);
        const cancel = system.cancel({ reason: "user pressed stop" });
        provider.releaseGate();
        await Promise.allSettled([turn, cancel]);
        assert.equal(system.runState(), "cancelled");
        const events = await system.events();
        assertSeqContiguous(events);
        const terminal = events.filter(
          (event) =>
            event.type === "run.completed" ||
            event.type === "run.cancelled" ||
            event.type === "run.failed",
        );
        assert.equal(terminal.length, 1, "exactly one terminal run event");
        assert.equal(terminal[0]?.type, "run.cancelled");
        assert.equal(
          events.some((event) => (event as { type: string }).type === "run.failed"),
          false,
          "pressing stop is not an internal failure",
        );
        assert.equal(eventsOfType(events, "tool.proposed").length, 0);
        assert.equal(eventsOfType(events, "tool.finished").length, 0);
        assert.equal(eventsOfType(events, "run.cancel_requested").length, 1);
        assert.equal(eventsOfType(events, "run.cancelled").length, 1);
        // Cancellation is idempotent: a new command ID against a terminal run is a no-op.
        await system.cancel({ reason: "again" });
        const afterSecondCancel = await system.events();
        assert.equal(
          afterSecondCancel.filter((event) => event.type === "run.cancel_requested").length,
          1,
          "a duplicate cancel does not append a second cancel request",
        );
        assert.equal(
          afterSecondCancel.filter((event) => event.type === "run.cancelled").length,
          1,
        );
      } finally {
        await system.dispose();
      }
    },
  },

  {
    id: "INT-05",
    title: "External file modification while awaiting approval yields STALE_BASE and no mutation",
    layer: "integration",
    requirement: "A6 objective 3 — external modification while awaiting approval (TEX-6, TEX-8)",
    invariants: ["TEX-6", "TEX-8", "FS-5", "SEC-5"],
    async run(ctx) {
      const system = await ctx.target.create({ dir: ctx.tempDir });
      try {
        const baseHash = await externalWrite(system, "doc.txt", "base\n");
        await startRun(system);
        const proposal = await proposeWrite(system, "doc.txt", "planned\n", baseHash);
        assert.equal(proposal.state, "awaiting_approval");
        await writeAtRoot(system.root, "doc.txt", "external change\n");
        await system.decide({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
          decision: "approve",
        });
        const result = await system.execute({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
        });
        assert.equal(result.status, "failed");
        assert.equal(result.error?.code, "STALE_BASE");
        assert.equal(await readAtRoot(system.root, "doc.txt"), "external change\n");
        const failed = eventsOfType(await system.events(), "tool.failed");
        assert.equal(failed.length, 1);
        assert.equal(failed[0]?.payload.error.code, "STALE_BASE");
        assert.equal(failed[0]?.payload.sideEffectPossible, false);
        assert.equal(failed[0]?.payload.stage, "preflight");
      } finally {
        await system.dispose();
      }
    },
  },
];

async function decide(
  client: import("@violette/verification").PipeRpcClient,
  session: { projectId: string; taskId: string },
  runId: string,
  proposal: { toolCallId: string; proposalHash: string },
  decision: "approve" | "deny",
): Promise<unknown> {
  return client.request("violette/command", {
    envelope: commandDocument(
      "command.tool.decide",
      {
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision,
      },
      session.projectId,
      session.taskId,
      runId,
    ),
  });
}

function commandDocument(
  type: "command.task.start" | "command.tool.propose" | "command.tool.decide" | "command.tool.execute",
  payload: unknown,
  projectId: string,
  taskId: string,
  runId: string | null,
): import("@violette/contracts").JsonValue {
  return commandEnvelope({
    type,
    payload: payload as never,
    projectId,
    taskId,
    runId,
  });
}

async function collectFrom(
  client: import("@violette/verification").PipeRpcClient,
  headSeq: number,
): Promise<import("@violette/contracts").EventEnvelope[]> {
  const { collectAll } = await import("../support/common.js");
  return collectAll(client, headSeq);
}
