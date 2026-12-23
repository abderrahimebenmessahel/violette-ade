import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  AutomationClient,
  AutomationClientError,
} from "@violette/automation-api";
import { createAutomationServer } from "@violette/automation-api/server";
import { readStoredCanonRows } from "@violette/verification";
import { RealSidecarTestBackend } from "../support/real-sidecar-backend.js";

test(
  "E2E automation control reaches the real A3 sidecar and produces real durable Canon events",
  { timeout: 120_000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-automation-sidecar-"));
    let backend: RealSidecarTestBackend | null = null;
    let server: ReturnType<typeof createAutomationServer> | null = null;
    let client: AutomationClient | null = null;
    try {
      backend = await RealSidecarTestBackend.start(dir);
      const readBackend = backend.readBackend();
      const control = backend.controlBinding();
      server = createAutomationServer({
        stateDir: path.join(dir, "app-state"),
        profile: "e2e",
        build: { e2e: true },
        adapter: "violette-automation-adapter-readonly",
        backend: readBackend,
        control,
      });
      await server.start();
      const token = fs
        .readFileSync(path.join(dir, "app-state", "automation", "capability-token"), "utf8")
        .trim();
      client = await AutomationClient.connect({ stateDir: path.join(dir, "app-state") });
      const status = await client.getStatus();
      assert.equal(status.profile, "e2e");
      assert.equal(status.runtime.state, "ready");
      assert.equal(status.runtime.contractVersion, "2.0.0");
      assert.ok(status.runtime.sidecarPid !== null && status.runtime.sidecarPid > 0);
      assert.equal(client.methods.includes("startTask"), true);
      assert.equal(client.methods.includes("armNamedFault"), true);

      await client.waitForEvent({
        afterSeq: -1,
        timeoutMs: 10_000,
        predicate: event => event.type === "runtime.started",
      });

      const target = path.join(backend.projectRoot, "review-target.txt");
      fs.writeFileSync(target, "alpha\nbeta\n", "utf8");
      const headBefore = (await client.getStatus()).task?.lastSeq ?? -1;

      const started = await client.startTask({
        message: "Update review-target.txt from its current content",
        objective: "automation real sidecar flow",
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      const runId =
        started.runId ??
        (typeof started.result?.["runId"] === "string" ? started.result["runId"] : null);
      assert.ok(runId !== null && runId.length > 0);

      const proposal = await client.waitForEvent({
        afterSeq: headBefore,
        timeoutMs: 30_000,
        predicate: event =>
          event.type === "tool.proposed" &&
          event.runId === runId &&
          event.payload["toolName"] === "write",
      });
      const toolCallId = proposal.payload["toolCallId"];
      const proposalHash = proposal.payload["proposalHash"];
      assert.equal(typeof toolCallId, "string");
      assert.equal(typeof proposalHash, "string");
      assert.equal(proposal.payload["providerToolCallId"], "e2e-write-1");
      assert.equal(proposal.payload["argumentsOmitted"], true);
      assert.equal("arguments" in proposal.payload, false);
      assert.equal(fs.readFileSync(target, "utf8"), "alpha\nbeta\n");

      const decided = await client.decideTool({
        toolCallId: toolCallId as string,
        proposalHash: proposalHash as string,
        decision: "approve",
      });
      assert.equal(decided.ok, true, JSON.stringify(decided));
      assert.equal(fs.readFileSync(target, "utf8"), "alpha\nbeta\n", "decide alone must not mutate");
      const afterDecide = await client.listEvents(-1);
      const approvedRows = afterDecide.events.filter(
        event =>
          event.type === "tool.approved" && event.payload["toolCallId"] === toolCallId,
      );
      assert.equal(approvedRows.length, 1);
      assert.equal(
        afterDecide.events.some(
          event => event.type === "tool.started" && event.payload["toolCallId"] === toolCallId,
        ),
        false,
        "execute has not run yet",
      );

      const preExecuteSeq = (await client.getStatus()).task?.lastSeq ?? -1;
      const executed = await client.executeTool({
        toolCallId: toolCallId as string,
        proposalHash: proposalHash as string,
      });
      assert.equal(executed.ok, true, JSON.stringify(executed));
      await client.waitForEvent({
        afterSeq: preExecuteSeq,
        timeoutMs: 30_000,
        predicate: event => event.type === "run.completed" && event.runId === runId,
      });
      assert.equal(fs.readFileSync(target, "utf8"), "alpha\nBETA\ngamma\n");

      const run = await client.getRun(runId);
      assert.equal(run.run.phase, "completed");
      assert.ok(run.providerTurns.length >= 3, "three deterministic provider turns completed");
      assert.equal(run.errors.length, 0);
      assert.ok(run.tools.some(tool => tool.toolCallId === toolCallId && tool.toolName === "write"));
      assert.equal(JSON.stringify(run).includes(token), false);
      assert.equal(JSON.stringify(run).includes("alpha\nbeta"), false);
      assert.equal(JSON.stringify(run).includes("Updated the review target."), false);
      for (const event of run.events) {
        if (event.type === "provider.message_completed") {
          assert.equal("text" in event.payload, false);
          assert.equal(event.payload["textOmitted"], true);
        }
        if (event.type === "user.message") {
          assert.equal("text" in event.payload, false);
        }
      }

      const listed = await client.listEvents(-1);
      const serialized = JSON.stringify(listed);
      assert.equal(serialized.includes(token), false);
      assert.equal(serialized.includes("alpha\nbeta"), false);
      assert.equal(serialized.includes("Updated the review target."), false);
      assert.equal(serialized.includes("Reading review-target.txt"), false);

      // Durable authority: real Canon rows written by the sidecar match the
      // automation projection in seq/eventId/type order.
      const canonFile = path.join(backend.canonDir, `${backend.branchId}.branch`);
      assert.equal(fs.existsSync(canonFile), true, "the sidecar wrote the Canon branch file");
      const stored = readStoredCanonRows(canonFile);
      assert.equal(stored.unparsedLines, 0);
      assert.equal(stored.rows.length, listed.count);
      for (let index = 0; index < stored.rows.length; index += 1) {
        const row = stored.rows[index];
        const event = listed.events[index];
        assert.ok(row !== undefined && event !== undefined);
        assert.equal(row.seq, index, "Canon seq is contiguous from 0");
        assert.equal(event.seq, row.seq);
        assert.equal(event.eventId, row.eventId);
        assert.equal(event.type, row.type);
      }
      assert.equal(
        stored.rows.filter(row => row.type === "run.completed" && row.runId === runId).length,
        1,
      );
      assert.equal(fs.readFileSync(canonFile, "utf8").includes(token), false);

      const errors = await client.getRecentErrors();
      assert.equal(errors.errors.length, 0);
      assert.equal(errors.runtime.state, "ready");

      // A second execute is refused with a stable sanitized error outcome.
      const again = await client.executeTool({
        toolCallId: toolCallId as string,
        proposalHash: proposalHash as string,
      });
      assert.equal(again.ok, false);
      assert.ok(
        again.error?.code === "TOOL_ALREADY_FINISHED" || again.error?.code === "RUN_TERMINAL",
        `unexpected second execute error ${again.error?.code ?? "none"}`,
      );
      assert.equal(JSON.stringify(again).includes(token), false);

      // A read-only client is still limited to diagnostics against the same
      // server? The E2E profile server exposes control by design; the
      // read-only profile enforcement is covered by protocol + packaged tests.
      await assert.rejects(
        client.getRun("missing-run"),
        (error: unknown) =>
          error instanceof AutomationClientError && error.code === "RUN_NOT_FOUND",
      );
    } finally {
      client?.close();
      await server?.stop().catch(() => undefined);
      await backend?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
