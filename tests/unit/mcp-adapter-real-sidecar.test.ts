import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createAutomationServer } from "@violette/automation-api/server";
import { readStoredCanonRows } from "@violette/verification";
import {
  adapterArgs,
  connectMcpAdapter,
  toolError,
  toolStructured,
  toolText,
} from "../support/mcp-client.js";
import { RealSidecarTestBackend } from "../support/real-sidecar-backend.js";

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected a JSON object");
  }
  return value as Record<string, unknown>;
}

test(
  "MCP adapter drives a real E2E Automation API server backed by a real A3 sidecar",
  { timeout: 120_000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-mcp-real-sidecar-"));
    let backend: RealSidecarTestBackend | null = null;
    let server: ReturnType<typeof createAutomationServer> | null = null;
    let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
    try {
      backend = await RealSidecarTestBackend.start(dir);
      const stateDir = path.join(dir, "app-state");
      server = createAutomationServer({
        stateDir,
        profile: "e2e",
        build: { e2e: true },
        adapter: "violette-automation-adapter-readonly",
        backend: backend.readBackend(),
        control: backend.controlBinding(),
      });
      await server.start();
      const token = fs
        .readFileSync(path.join(stateDir, "automation", "capability-token"), "utf8")
        .trim();
      assert.match(token, /^[A-Za-z0-9_-]{43}$/);

      adapter = await connectMcpAdapter(
        adapterArgs({ profile: "e2e", stateDir }),
      );
      const listed = await adapter.client.listTools();
      assert.equal(listed.tools.length, 16, "10 read-only + 6 gated control tools");
      assert.equal(listed.tools.some(tool => tool.name === "violette_start_task"), true);
      assert.equal(listed.tools.some(tool => tool.name === "violette_restart_sidecar"), true);
      assert.equal(listed.tools.some(tool => tool.name === "violette_restart_backend"), false);
      assert.equal(listed.tools.some(tool => tool.name === "violette_arm_fault"), false);

      // status
      const statusResult = await adapter.client.callTool({
        name: "violette_status",
        arguments: {},
      });
      assert.notEqual(statusResult.isError, true, toolText(statusResult));
      const status = toolStructured<Record<string, unknown>>(statusResult);
      assert.equal(status["profile"], "e2e");
      assert.deepEqual(status["build"], { e2e: true });
      assert.equal(status["adapter"], "violette-automation-adapter-readonly");
      const runtime = asRecord(status["runtime"]);
      assert.equal(runtime["state"], "ready");
      assert.equal(runtime["contractVersion"], "2.0.0");
      assert.ok(typeof runtime["sidecarPid"] === "number" && runtime["sidecarPid"] > 0);
      assert.equal(Array.isArray(status["methods"]), true);
      assert.equal((status["methods"] as string[]).includes("startTask"), true);
      assert.equal(JSON.stringify(status).includes(token), false);

      // provider status (sanitized read-only surface)
      const providerResult = await adapter.client.callTool({
        name: "violette_provider_status",
        arguments: {},
      });
      assert.notEqual(providerResult.isError, true, toolText(providerResult));
      assert.equal(JSON.stringify(toolStructured(providerResult)).includes(token), false);

      // processes
      const processesResult = await adapter.client.callTool({
        name: "violette_processes",
        arguments: {},
      });
      assert.notEqual(processesResult.isError, true, toolText(processesResult));
      const processes = toolStructured<Record<string, unknown>>(processesResult);
      const sidecarInfo = asRecord(processes["sidecar"]);
      assert.equal(sidecarInfo["running"], true);
      assert.equal(sidecarInfo["state"], "ready");

      const target = path.join(backend.projectRoot, "review-target.txt");
      fs.writeFileSync(target, "alpha\nbeta\n", "utf8");
      const statusBeforeStart = toolStructured<Record<string, unknown>>(
        await adapter.client.callTool({ name: "violette_status", arguments: {} }),
      );
      const taskBeforeStart = asRecord(statusBeforeStart["task"]);
      const headBeforeStart = Number(taskBeforeStart["lastSeq"] ?? -1);

      // The one control flow: start_task -> wait_event (approval) -> decide_tool
      // -> execute_tool -> wait_event (run.completed).
      const startedResult = await adapter.client.callTool({
        name: "violette_start_task",
        arguments: {
          taskId: "main",
          message: "Update review-target.txt from its current content",
          objective: "mcp adapter real sidecar flow",
        },
      });
      assert.notEqual(startedResult.isError, true, toolText(startedResult));
      const started = toolStructured<Record<string, unknown>>(startedResult);
      assert.equal(started["ok"], true, JSON.stringify(started));
      const runId =
        typeof started["runId"] === "string"
          ? started["runId"]
          : typeof asRecord(started["result"] ?? {})["runId"] === "string"
            ? (asRecord(started["result"] ?? {})["runId"] as string)
            : null;
      assert.ok(runId !== null && runId.length > 0, "start_task must return runId");
      assert.equal(fs.readFileSync(target, "utf8"), "alpha\nbeta\n");

      const approvalEventResult = await adapter.client.callTool({
        name: "violette_wait_event",
        arguments: {
          afterSeq: headBeforeStart,
          runId,
          types: ["tool.approval_requested"],
          timeoutMs: 60_000,
        },
      });
      assert.notEqual(
        approvalEventResult.isError,
        true,
        toolText(approvalEventResult),
      );
      const approvalEvent = toolStructured<Record<string, unknown>>(approvalEventResult);
      assert.equal(approvalEvent["type"], "tool.approval_requested");
      assert.equal(approvalEvent["runId"], runId);
      const approvalPayload = asRecord(approvalEvent["payload"]);
      const toolCallId = approvalPayload["toolCallId"];
      const proposalHash = approvalPayload["proposalHash"];
      assert.equal(typeof toolCallId, "string");
      assert.equal(typeof proposalHash, "string");
      const safeToolCallId = toolCallId as string;
      const safeProposalHash = proposalHash as string;
      assert.equal(JSON.stringify(approvalEvent).includes("alpha\nbeta"), false);
      assert.equal(JSON.stringify(approvalEvent).includes(token), false);
      assert.equal(fs.readFileSync(target, "utf8"), "alpha\nbeta\n");

      const taskResult = await adapter.client.callTool({
        name: "violette_task",
        arguments: {},
      });
      assert.notEqual(taskResult.isError, true, toolText(taskResult));
      const taskData = toolStructured<Record<string, unknown>>(taskResult);
      const task = asRecord(taskData["task"]);
      assert.equal(task["currentRunId"], runId);
      const pending = task["pendingApprovals"];
      assert.equal(Array.isArray(pending), true);
      assert.equal(
        (pending as Record<string, unknown>[]).some(
          item => item["toolCallId"] === safeToolCallId,
        ),
        true,
      );
      assert.equal(JSON.stringify(taskData).includes("alpha\nbeta"), false);
      assert.equal(JSON.stringify(taskData).includes(token), false);

      const decidedResult = await adapter.client.callTool({
        name: "violette_decide_tool",
        arguments: {
          taskId: "main",
          toolCallId: safeToolCallId,
          proposalHash: safeProposalHash,
          decision: "approve",
        },
      });
      assert.notEqual(decidedResult.isError, true, toolText(decidedResult));
      assert.equal(toolStructured<Record<string, unknown>>(decidedResult)["ok"], true);
      assert.equal(
        fs.readFileSync(target, "utf8"),
        "alpha\nbeta\n",
        "decide_tool records a decision only and must not execute",
      );

      const statusBeforeExecute = toolStructured<Record<string, unknown>>(
        await adapter.client.callTool({ name: "violette_status", arguments: {} }),
      );
      const preExecuteSeq = Number(
        asRecord(statusBeforeExecute["task"])["lastSeq"] ?? -1,
      );

      const executedResult = await adapter.client.callTool({
        name: "violette_execute_tool",
        arguments: {
          taskId: "main",
          toolCallId: safeToolCallId,
          proposalHash: safeProposalHash,
        },
      });
      assert.notEqual(executedResult.isError, true, toolText(executedResult));
      assert.equal(toolStructured<Record<string, unknown>>(executedResult)["ok"], true);
      assert.equal(fs.readFileSync(target, "utf8"), "alpha\nBETA\ngamma\n");

      const completedEventResult = await adapter.client.callTool({
        name: "violette_wait_event",
        arguments: {
          afterSeq: preExecuteSeq,
          runId,
          types: ["run.completed"],
          timeoutMs: 60_000,
        },
      });
      assert.notEqual(
        completedEventResult.isError,
        true,
        toolText(completedEventResult),
      );
      const completedEvent = toolStructured<Record<string, unknown>>(completedEventResult);
      assert.equal(completedEvent["type"], "run.completed");
      assert.equal(completedEvent["runId"], runId);

      // run detail
      const runResult = await adapter.client.callTool({
        name: "violette_run",
        arguments: { runId, eventLimit: 1_000 },
      });
      assert.notEqual(runResult.isError, true, toolText(runResult));
      const runData = toolStructured<Record<string, unknown>>(runResult);
      const run = asRecord(runData["run"]);
      assert.equal(run["runId"], runId);
      assert.equal(run["phase"], "completed");
      const providerTurns = runData["providerTurns"];
      const tools = runData["tools"];
      assert.ok(Array.isArray(providerTurns) && providerTurns.length >= 3);
      assert.ok(
        Array.isArray(tools) &&
          tools.some(
            item => asRecord(item)["toolCallId"] === safeToolCallId && asRecord(item)["toolName"] === "write",
          ),
      );
      assert.deepEqual(runData["errors"], []);
      const runJson = JSON.stringify(runData);
      assert.equal(runJson.includes(token), false);
      assert.equal(runJson.includes("alpha\nbeta"), false);
      assert.equal(runJson.includes("Updated the review target."), false);
      for (const rawEvent of runData["events"] as Record<string, unknown>[]) {
        if (rawEvent["type"] === "provider.message_completed") {
          const payload = asRecord(rawEvent["payload"]);
          assert.equal("text" in payload, false);
          assert.equal(payload["textOmitted"], true);
        }
        if (rawEvent["type"] === "user.message") {
          assert.equal("text" in asRecord(rawEvent["payload"]), false);
        }
      }

      // events + durable Canon authority
      const eventsResult = await adapter.client.callTool({
        name: "violette_events",
        arguments: { afterSeq: -1, limit: 1_000 },
      });
      assert.notEqual(eventsResult.isError, true, toolText(eventsResult));
      const eventsData = toolStructured<Record<string, unknown>>(eventsResult);
      const listedEvents = eventsData["events"] as Record<string, unknown>[];
      const eventsJson = JSON.stringify(eventsData);
      assert.equal(eventsJson.includes(token), false);
      assert.equal(eventsJson.includes("alpha\nbeta"), false);
      assert.equal(eventsJson.includes("Updated the review target."), false);
      assert.equal(eventsJson.includes("Reading review-target.txt"), false);
      assert.equal(
        listedEvents.filter(
          event => event["type"] === "run.completed" && event["runId"] === runId,
        ).length,
        1,
      );
      const canonFile = path.join(backend.canonDir, `${backend.branchId}.branch`);
      const stored = readStoredCanonRows(canonFile);
      assert.equal(stored.unparsedLines, 0);
      assert.equal(stored.rows.length, listedEvents.length);
      for (let index = 0; index < stored.rows.length; index += 1) {
        const row = stored.rows[index];
        const event = listedEvents[index];
        assert.ok(row !== undefined && event !== undefined);
        assert.equal(event["seq"], row.seq);
        assert.equal(event["eventId"], row.eventId);
        assert.equal(event["type"], row.type);
      }

      // errors
      const errorsResult = await adapter.client.callTool({
        name: "violette_errors",
        arguments: { limit: 50 },
      });
      assert.notEqual(errorsResult.isError, true, toolText(errorsResult));
      const errorsData = toolStructured<Record<string, unknown>>(errorsResult);
      assert.deepEqual(errorsData["errors"], []);
      assert.equal(asRecord(errorsData["runtime"])["state"], "ready");
      assert.equal(JSON.stringify(errorsData).includes(token), false);

      // Sanity: the adapter surfaces a real server domain error unchanged.
      const missingRun = await adapter.client.callTool({
        name: "violette_run",
        arguments: { runId: "missing-run" },
      });
      assert.equal(missingRun.isError, true);
      assert.equal(toolError(missingRun).code, "RUN_NOT_FOUND");
      assert.equal(adapter.stderrText(), "");
    } finally {
      await adapter?.close();
      await server?.stop().catch(() => undefined);
      await backend?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
