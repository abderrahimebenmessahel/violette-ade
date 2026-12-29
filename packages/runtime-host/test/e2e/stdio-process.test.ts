import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandEnvelope } from "@violette/contracts";
import { buildCommandEnvelope } from "@violette/contracts";
import { SidecarClient } from "../../../client-sdk/src/index.ts";
import { spawnSidecar, waitForExit, type SpawnedSidecar } from "../support/spawn-sidecar.ts";

async function projectDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "violette-a3-"));
  await mkdir(root, { recursive: true });
  return root;
}

function command<T extends CommandEnvelope["type"]>(
  type: T,
  payload: unknown,
  scope: { projectId: string; taskId: string; runId: string | null },
  commandId: string = randomUUID(),
): CommandEnvelope {
  return buildCommandEnvelope({
    type,
    payload: payload as never,
    commandId,
    projectId: scope.projectId,
    taskId: scope.taskId,
    runId: scope.runId,
    timestamp: new Date().toISOString(),
  }) as CommandEnvelope;
}

describe("real stdio child-process boundary", () => {
  it("validates, replays, streams, deduplicates, and restarts with seq continuity", async () => {
    const dir = await projectDir();
    let spawned: SpawnedSidecar | null = null;
    let client: SidecarClient | null = null;
    let firstRunId = "";
    let proposeCommandId = "";
    let proposal: { toolCallId: string; proposalHash: string } | null = null;
    let headAfterProposal = -1;

    try {
      spawned = spawnSidecar({ dir });
      client = SidecarClient.attach(spawned.io, { requestTimeoutMs: 20_000 });

      const init = await client.initialize({ contractVersion: "2.0.0" });
      assert.equal(init.contractVersion, "2.0.0");
      assert.equal(init.runState, "idle");
      assert.equal(init.runtime?.electron ?? null, null);

      const startEnvelope = command(
        "command.task.start",
        { objective: "rpc run", message: "make a change" },
        { projectId: init.projectId, taskId: init.taskId, runId: null },
      );
      const start = await client.command<{ runId: string; seq: number }>(startEnvelope);
      firstRunId = start.runId;
      assert.equal(typeof firstRunId, "string");

      const subscription = await client.subscribe(-1);
      const first = await subscription.next();
      assert.equal(first.value?.type, "runtime.started");

      proposeCommandId = randomUUID();
      const proposed = await client.command<{
        toolCallId: string;
        proposalHash: string;
        state: string;
      }>(
        command(
          "command.tool.propose",
          { toolName: "read", arguments: { path: "missing.txt" } },
          { projectId: init.projectId, taskId: init.taskId, runId: firstRunId },
          proposeCommandId,
        ),
      );
      proposal = { toolCallId: proposed.toolCallId, proposalHash: proposed.proposalHash };
      assert.equal(proposed.state, "approved", "read is policy-approved at the boundary");

      const executed = await client.command<{
        status: string;
        error: { code: string } | null;
      }>(
        command(
          "command.tool.execute",
          { toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash },
          { projectId: init.projectId, taskId: init.taskId, runId: firstRunId },
        ),
      );
      assert.equal(executed.status, "failed");
      assert.equal(executed.error?.code, "TARGET_NOT_FILE");

      let sawFinished = false;
      for (let index = 0; index < 40 && !sawFinished; index += 1) {
        const event = await subscription.next();
        if (event.value?.type === "tool.failed") sawFinished = true;
      }
      assert.equal(sawFinished, true, "live events cross the pipe");

      const secondSession = await client.initialize({ contractVersion: "2.0.0" });
      assert.notEqual(secondSession.sessionId, init.sessionId);

      // Duplicate delivery of the exact same commandId is absorbed by the
      // durable ledger and returns the recorded result.
      const duplicate = await client.command<{ runId: string; replayed: boolean }>(
        startEnvelope,
      );
      assert.equal(duplicate.runId, firstRunId);
      assert.equal(duplicate.replayed, true);

      // A malformed envelope is rejected at receipt with the typed code.
      await assert.rejects(
        client.command({
          ...command(
            "command.task.start",
            { objective: "x", message: "y" },
            { projectId: init.projectId, taskId: init.taskId, runId: null },
          ),
          schemaVersion: "1.0.0",
        }),
        (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
      );

      // Durable cancellation is the RPC cancellation path (RPC-4); there is
      // no $/cancelRequest.
      const terminalPromise = client.waitForRunTerminal(firstRunId);
      await client.cancelRun({ runId: firstRunId, reason: "user pressed stop" });
      const terminal = await terminalPromise;
      assert.equal(terminal.type, "run.cancelled");
      assert.equal(client.runId, null);

      const after = await client.initialize({ contractVersion: "2.0.0" });
      headAfterProposal = after.headSeq;
      assert.equal(after.runState, "cancelled");

      await client.shutdown();
      const code = await waitForExit(spawned.child);
      assert.equal(code, 0);
      assert.equal(client.stderrText(), "", "a clean run writes no diagnostics");
    } finally {
      await client?.close().catch(() => undefined);
      spawned?.child.kill();
    }

    // Clean restart over the same branch: seq continues and a duplicate
    // commandId still returns the recorded result.
    const restarted = spawnSidecar({ dir });
    const restartedClient = SidecarClient.attach(restarted.io, { requestTimeoutMs: 20_000 });
    try {
      const init = await restartedClient.initialize({ contractVersion: "2.0.0" });
      assert.ok(init.headSeq >= headAfterProposal, "no seq reuse after restart");
      const replay = await restartedClient.command<{ toolCallId: string; replayed: boolean }>(
        command(
          "command.tool.propose",
          { toolName: "read", arguments: { path: "missing.txt" } },
          { projectId: init.projectId, taskId: init.taskId, runId: firstRunId },
          proposeCommandId,
        ),
      );
      assert.equal(replay.replayed, true);
      assert.equal(replay.toolCallId, proposal?.toolCallId);
    } finally {
      await restartedClient.shutdown().catch(() => undefined);
      await waitForExit(restarted.child).catch(() => undefined);
      restarted.child.kill();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
