import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTROL_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
} from "@violette/mcp-adapter";
import {
  adapterArgs,
  connectMcpAdapter,
  serializedToolOutput,
  toolError,
  toolStructured,
  toolText,
  type SpawnedMcpAdapter,
  type ToolCallResultShape,
} from "../support/mcp-client.js";
import {
  TASK_A_ID,
  TASK_A_MARKER,
  TASK_A_RUN_ID,
  TASK_A_SIDECAR_PID,
  TASK_A_TOOL_CALL_ID,
  TASK_B_ID,
  TASK_B_MARKER,
  TASK_B_RUN_ID,
  TASK_B_SIDECAR_PID,
  TASK_B_TOOL_CALL_ID,
  startTwoTaskFakeAutomation,
  type RecordedControlCall,
} from "../support/mcp-task-fixture.js";

const MISSING_TASK_ID = "task-" + "f".repeat(16);

async function callTool(
  adapter: SpawnedMcpAdapter,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResultShape> {
  return (await adapter.client.callTool({
    name,
    arguments: args,
  })) as unknown as ToolCallResultShape;
}

const CONTROL_CASES: ReadonlyArray<{
  tool: string;
  method: string;
  args: Record<string, unknown>;
}> = [
  {
    tool: "violette_start_task",
    method: "startTask",
    args: {
      taskId: TASK_A_ID,
      message: "update the target",
      objective: "task-scoped control",
    },
  },
  {
    tool: "violette_cancel_run",
    method: "cancelRun",
    args: { taskId: TASK_A_ID, reason: "cancel requested" },
  },
  {
    tool: "violette_decide_tool",
    method: "decideTool",
    args: {
      taskId: TASK_A_ID,
      toolCallId: TASK_A_TOOL_CALL_ID,
      proposalHash: "b".repeat(64),
      decision: "approve",
      reason: "looks good",
    },
  },
  {
    tool: "violette_execute_tool",
    method: "executeTool",
    args: {
      taskId: TASK_A_ID,
      toolCallId: TASK_A_TOOL_CALL_ID,
      proposalHash: "b".repeat(64),
    },
  },
  {
    tool: "violette_reconcile_tool",
    method: "reconcileTool",
    args: {
      taskId: TASK_A_ID,
      toolCallId: TASK_A_TOOL_CALL_ID,
      resolution: "applied",
      decisionId: "decision-1",
      note: "observed",
    },
  },
  {
    tool: "violette_restart_sidecar",
    method: "restartSidecar",
    args: { taskId: TASK_A_ID },
  },
];

function withoutTaskId(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key !== "taskId") rest[key] = value;
  }
  return rest;
}

function assertNoOtherTaskData(
  label: string,
  serialized: string,
  taskId: string,
  token: string,
): void {
  const isA = taskId === TASK_A_ID;
  const otherTaskId = isA ? TASK_B_ID : TASK_A_ID;
  const otherRunId = isA ? TASK_B_RUN_ID : TASK_A_RUN_ID;
  const otherToolCallId = isA ? TASK_B_TOOL_CALL_ID : TASK_A_TOOL_CALL_ID;
  const otherMarker = isA ? TASK_B_MARKER : TASK_A_MARKER;
  for (const forbidden of [
    otherTaskId,
    otherRunId,
    otherToolCallId,
    otherMarker,
    token,
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `${label} for ${taskId} leaked ${forbidden}`,
    );
  }
}

test("task-scoped read tools list, run, and page events per task with no cross-task data", async () => {
  const fixture = await startTwoTaskFakeAutomation({ profile: "read-only" });
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: fixture.stateDir }));

    const listedTools = await adapter.client.listTools();
    assert.deepEqual(
      listedTools.tools.map(tool => tool.name),
      [...READ_ONLY_TOOL_NAMES],
    );
    for (const name of [
      "violette_task",
      "violette_run",
      "violette_events",
      "violette_errors",
      "violette_review",
      "violette_wait_event",
      "violette_processes",
    ]) {
      const tool = listedTools.tools.find(candidate => candidate.name === name);
      assert.ok(tool !== undefined, `${name} must be listed`);
      const schema = tool.inputSchema as Record<string, unknown>;
      const properties = schema["properties"] as Record<string, unknown>;
      assert.ok("taskId" in properties, `${name} schema must expose taskId`);
      const required = schema["required"];
      assert.equal(
        Array.isArray(required) && required.includes("taskId"),
        false,
        `${name} taskId must be optional`,
      );
      assert.equal(schema["additionalProperties"], false);
      assert.equal(tool.annotations?.readOnlyHint, true);
    }
    const listTasksTool = listedTools.tools.find(
      tool => tool.name === "violette_list_tasks",
    );
    assert.ok(listTasksTool !== undefined);
    assert.deepEqual(listTasksTool.inputSchema, {
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    assert.equal(listTasksTool.annotations?.readOnlyHint, true);
    assert.equal(listTasksTool.annotations?.destructiveHint, false);
    assert.equal(listTasksTool.annotations?.idempotentHint, true);
    assert.equal(listTasksTool.annotations?.openWorldHint, false);

    // list_tasks returns sanitized summaries for both tasks without raw fields.
    const tasksResult = await callTool(adapter, "violette_list_tasks", {});
    assert.notEqual(tasksResult.isError, true, toolText(tasksResult));
    const tasksData = toolStructured<Record<string, unknown>>(tasksResult);
    assert.equal(tasksData["apiVersion"], "1.1");
    assert.deepEqual(tasksData["limits"], {
      maxLiveSidecars: 2,
      maxActiveTasks: 3,
      maxTotalTasks: 4,
    });
    const summaries = tasksData["tasks"] as Record<string, unknown>[];
    assert.equal(summaries.length, 2);
    const summaryA = summaries.find(item => item["taskId"] === TASK_A_ID);
    const summaryB = summaries.find(item => item["taskId"] === TASK_B_ID);
    assert.ok(summaryA !== undefined && summaryB !== undefined);
    assert.equal(summaryA["title"], "Task Alpha");
    assert.equal(summaryB["title"], "Task Beta");
    const summaryAJson = JSON.stringify(summaryA);
    const summaryBJson = JSON.stringify(summaryB);
    assert.equal(summaryAJson.includes(TASK_B_ID), false);
    assert.equal(summaryAJson.includes("Task Beta"), false);
    assert.equal(summaryBJson.includes(TASK_A_ID), false);
    assert.equal(summaryBJson.includes("Task Alpha"), false);
    for (const forbidden of [TASK_A_MARKER, TASK_B_MARKER, fixture.token]) {
      assert.equal(JSON.stringify(tasksData).includes(forbidden), false);
    }
    // list_tasks rejects unknown arguments (strict schema).
    const listTasksInvalid = await callTool(adapter, "violette_list_tasks", { taskId: TASK_A_ID });
    assert.equal(listTasksInvalid.isError, true);
    assert.equal(toolError(listTasksInvalid).code, "INVALID_PARAMS");

    // Task snapshot for each task.
    for (const [taskId, runId] of [
      [TASK_A_ID, TASK_A_RUN_ID],
      [TASK_B_ID, TASK_B_RUN_ID],
    ] as const) {
      const result = await callTool(adapter, "violette_task", { taskId });
      assert.notEqual(result.isError, true, toolText(result));
      const data = toolStructured<Record<string, unknown>>(result);
      const task = data["task"] as Record<string, unknown>;
      assert.equal(task["taskId"], taskId);
      const runs = task["runs"] as Record<string, unknown>[];
      assert.deepEqual(
        runs.map(run => run["runId"]),
        [runId],
      );
      assertNoOtherTaskData(
        "violette_task",
        serializedToolOutput(result),
        taskId,
        fixture.token,
      );
    }

    // Run detail per task, and cross-task run ids are not visible.
    for (const [taskId, runId, toolCallId] of [
      [TASK_A_ID, TASK_A_RUN_ID, TASK_A_TOOL_CALL_ID],
      [TASK_B_ID, TASK_B_RUN_ID, TASK_B_TOOL_CALL_ID],
    ] as const) {
      const result: ToolCallResultShape = await callTool(adapter, "violette_run", { taskId, runId, eventLimit: 100 });
      assert.notEqual(result.isError, true, toolText(result));
      const data = toolStructured<Record<string, unknown>>(result);
      assert.equal(data["taskId"], taskId);
      assert.equal((data["run"] as Record<string, unknown>)["runId"], runId);
      const tools = data["tools"] as Record<string, unknown>[];
      assert.deepEqual(
        tools.map(tool => tool["toolCallId"]),
        [toolCallId],
      );
      for (const event of data["events"] as Record<string, unknown>[]) {
        assert.equal(event["runId"], runId);
      }
      assertNoOtherTaskData(
        "violette_run",
        serializedToolOutput(result),
        taskId,
        fixture.token,
      );
    }
    for (const [taskId, foreignRunId] of [
      [TASK_A_ID, TASK_B_RUN_ID],
      [TASK_B_ID, TASK_A_RUN_ID],
    ] as const) {
      const cross = await callTool(adapter, "violette_run", { taskId, runId: foreignRunId });
      assert.equal(cross.isError, true);
      assert.equal(toolError(cross).code, "RUN_NOT_FOUND");
      assertNoOtherTaskData(
        "violette_run(cross-task)",
        serializedToolOutput(cross),
        taskId,
        fixture.token,
      );
    }

    // Events per task: branch-local seq, only the scoped task's events.
    for (const [taskId, runId] of [
      [TASK_A_ID, TASK_A_RUN_ID],
      [TASK_B_ID, TASK_B_RUN_ID],
    ] as const) {
      const result: ToolCallResultShape = await callTool(adapter, "violette_events", { taskId, afterSeq: -1, limit: 100 });
      assert.notEqual(result.isError, true, toolText(result));
      const data = toolStructured<Record<string, unknown>>(result);
      assert.equal(data["taskId"], taskId);
      const events = data["events"] as Record<string, unknown>[];
      assert.ok(events.length > 0);
      for (const event of events) {
        assert.equal(event["taskId"], taskId);
        assert.equal(event["runId"], runId);
        assert.deepEqual(event["canonRef"], {
          branchId: taskId,
          rowIndex: event["seq"],
        });
      }
      assertNoOtherTaskData(
        "violette_events",
        serializedToolOutput(result),
        taskId,
        fixture.token,
      );
    }
    const foreignRunEvents = await callTool(adapter, "violette_events", { taskId: TASK_A_ID, runId: TASK_B_RUN_ID, afterSeq: -1 });
    assert.notEqual(foreignRunEvents.isError, true);
    const foreignData = toolStructured<Record<string, unknown>>(foreignRunEvents);
    assert.deepEqual(foreignData["events"], []);
    assertNoOtherTaskData(
      "violette_events(foreign run filter)",
      serializedToolOutput(foreignRunEvents),
      TASK_A_ID,
      fixture.token,
    );

    // Recent errors, processes, review, and wait_event stay task-scoped.
    for (const [taskId, runId, toolCallId, sidecarPid] of [
      [TASK_A_ID, TASK_A_RUN_ID, TASK_A_TOOL_CALL_ID, TASK_A_SIDECAR_PID],
      [TASK_B_ID, TASK_B_RUN_ID, TASK_B_TOOL_CALL_ID, TASK_B_SIDECAR_PID],
    ] as const) {
      const errorsResult: ToolCallResultShape = await callTool(adapter, "violette_errors", { taskId, limit: 50 });
      assert.notEqual(errorsResult.isError, true, toolText(errorsResult));
      const errorsData = toolStructured<Record<string, unknown>>(errorsResult);
      assert.equal(errorsData["taskId"], taskId);
      const errors = errorsData["errors"] as Record<string, unknown>[];
      assert.ok(errors.length > 0);
      for (const entry of errors) {
        assert.equal(entry["taskId"], taskId);
        assert.equal(entry["runId"], runId);
      }
      assertNoOtherTaskData(
        "violette_errors",
        serializedToolOutput(errorsResult),
        taskId,
        fixture.token,
      );

      const processesResult: ToolCallResultShape = await callTool(adapter, "violette_processes", { taskId });
      assert.notEqual(processesResult.isError, true, toolText(processesResult));
      const processesData = toolStructured<Record<string, unknown>>(processesResult);
      assert.equal(
        (processesData["sidecar"] as Record<string, unknown>)["pid"],
        sidecarPid,
      );
      const processes = processesData["processes"] as Record<string, unknown>[];
      const sidecarProcess = processes.find(entry => entry["role"] === "sidecar");
      assert.equal(sidecarProcess?.["pid"], sidecarPid);
      const otherPid = taskId === TASK_A_ID ? TASK_B_SIDECAR_PID : TASK_A_SIDECAR_PID;
      assert.equal(serializedToolOutput(processesResult).includes(String(otherPid)), false);

      const reviewResult: ToolCallResultShape = await callTool(adapter, "violette_review", { taskId, toolCallId });
      assert.notEqual(reviewResult.isError, true, toolText(reviewResult));
      const reviewData = toolStructured<Record<string, unknown>>(reviewResult);
      assert.equal(reviewData["runId"], runId);
      assertNoOtherTaskData(
        "violette_review",
        serializedToolOutput(reviewResult),
        taskId,
        fixture.token,
      );

      const waitResult: ToolCallResultShape = await callTool(adapter, "violette_wait_event", {
          taskId,
          afterSeq: -1,
          types: ["run.started"],
          timeoutMs: 5_000,
        });
      assert.notEqual(waitResult.isError, true, toolText(waitResult));
      const waitData = toolStructured<Record<string, unknown>>(waitResult);
      assert.equal(waitData["taskId"], taskId);
      assert.equal(waitData["runId"], runId);
      assertNoOtherTaskData(
        "violette_wait_event",
        serializedToolOutput(waitResult),
        taskId,
        fixture.token,
      );
    }

    // Omitted taskId resolves to the focused/default task from getStatus.
    const statusA = toolStructured<Record<string, unknown>>(
      await callTool(adapter, "violette_status", {}),
    );
    assert.equal(
      (statusA["task"] as Record<string, unknown>)["taskId"],
      TASK_A_ID,
    );
    const defaultTaskA = await callTool(adapter, "violette_task", {});
    assert.equal(
      (toolStructured<Record<string, unknown>>(defaultTaskA)["task"] as Record<string, unknown>)[
        "taskId"
      ],
      TASK_A_ID,
    );
    const defaultEventsA = toolStructured<Record<string, unknown>>(
      await callTool(adapter, "violette_events", {}),
    );
    assert.equal(defaultEventsA["taskId"], TASK_A_ID);

    fixture.setFocusedTaskId(TASK_B_ID);
    const statusB = toolStructured<Record<string, unknown>>(
      await callTool(adapter, "violette_status", {}),
    );
    assert.equal(
      (statusB["task"] as Record<string, unknown>)["taskId"],
      TASK_B_ID,
    );
    const defaultTaskB = await callTool(adapter, "violette_task", {});
    assert.equal(
      (toolStructured<Record<string, unknown>>(defaultTaskB)["task"] as Record<string, unknown>)[
        "taskId"
      ],
      TASK_B_ID,
    );
    const defaultRunB = await callTool(adapter, "violette_run", { runId: TASK_B_RUN_ID });
    assert.notEqual(defaultRunB.isError, true, toolText(defaultRunB));
    assert.equal(toolStructured<Record<string, unknown>>(defaultRunB)["taskId"], TASK_B_ID);
    const defaultEventsB = await callTool(adapter, "violette_events", { afterSeq: -1 });
    assert.notEqual(defaultEventsB.isError, true, toolText(defaultEventsB));
    assert.equal(
      toolStructured<Record<string, unknown>>(defaultEventsB)["taskId"],
      TASK_B_ID,
    );
    const defaultErrorsB = toolStructured<Record<string, unknown>>(
      await callTool(adapter, "violette_errors", {}),
    );
    assert.equal(defaultErrorsB["taskId"], TASK_B_ID);
    const defaultProcessesB = toolStructured<Record<string, unknown>>(
      await callTool(adapter, "violette_processes", {}),
    );
    assert.equal(
      (defaultProcessesB["sidecar"] as Record<string, unknown>)["pid"],
      TASK_B_SIDECAR_PID,
    );
    const defaultReviewB = toolStructured<Record<string, unknown>>(
      await callTool(adapter, "violette_review", { toolCallId: TASK_B_TOOL_CALL_ID }),
    );
    assert.equal(defaultReviewB["runId"], TASK_B_RUN_ID);
    const defaultWaitB = await callTool(adapter, "violette_wait_event", { afterSeq: -1, types: ["run.started"], timeoutMs: 5_000 });
    assert.notEqual(defaultWaitB.isError, true, toolText(defaultWaitB));
    assert.equal(
      toolStructured<Record<string, unknown>>(defaultWaitB)["runId"],
      TASK_B_RUN_ID,
    );
    assertNoOtherTaskData(
      "default-scoped tools after focus B",
      JSON.stringify([
        toolStructured(defaultTaskB),
        toolStructured(defaultRunB),
        toolStructured(defaultEventsB),
        defaultErrorsB,
        defaultProcessesB,
        defaultReviewB,
        toolStructured(defaultWaitB),
      ]),
      TASK_B_ID,
      fixture.token,
    );

    // Wrong taskId returns a typed TASK_NOT_FOUND error for every task-scoped
    // read-only tool and never returns cross-task data.
    const wrongTaskCases: Array<{
      name: string;
      args: Record<string, unknown>;
    }> = [
      { name: "violette_task", args: { taskId: MISSING_TASK_ID } },
      {
        name: "violette_run",
        args: { taskId: MISSING_TASK_ID, runId: TASK_A_RUN_ID },
      },
      {
        name: "violette_events",
        args: { taskId: MISSING_TASK_ID, afterSeq: -1 },
      },
      { name: "violette_errors", args: { taskId: MISSING_TASK_ID } },
      {
        name: "violette_review",
        args: { taskId: MISSING_TASK_ID, toolCallId: TASK_A_TOOL_CALL_ID },
      },
      {
        name: "violette_wait_event",
        args: { taskId: MISSING_TASK_ID, afterSeq: -1, timeoutMs: 5_000 },
      },
      { name: "violette_processes", args: { taskId: MISSING_TASK_ID } },
    ];
    for (const wrong of wrongTaskCases) {
      const result = await callTool(adapter, wrong.name, wrong.args);
      assert.equal(result.isError, true, `${wrong.name} must return a tool error`);
      const error = toolError(result);
      assert.equal(error.code, "TASK_NOT_FOUND", `${wrong.name}: ${error.message}`);
      assert.equal(error.retryable, false);
      const serialized = serializedToolOutput(result);
      for (const forbidden of [
        TASK_A_ID,
        TASK_B_ID,
        TASK_A_RUN_ID,
        TASK_B_RUN_ID,
        TASK_A_MARKER,
        TASK_B_MARKER,
        fixture.token,
      ]) {
        assert.equal(
          serialized.includes(forbidden),
          false,
          `${wrong.name} wrong-task error leaked ${forbidden}`,
        );
      }
    }
    assert.equal(adapter.stderrText(), "");
  } finally {
    await adapter?.close();
    await fixture.stop();
    fixture.cleanup();
  }
});

test("read-only profile still rejects all control tools locally and at a read-only server", async () => {
  const e2eFixture = await startTwoTaskFakeAutomation({ profile: "e2e" });
  const readOnlyFixture = await startTwoTaskFakeAutomation({
    profile: "read-only",
    build: { e2e: true },
    withControl: true,
  });
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    // Default read-only adapter against an E2E server: control tools are not
    // listed and every control call is refused locally without touching the
    // server's control binding.
    adapter = await connectMcpAdapter(
      adapterArgs({ stateDir: e2eFixture.stateDir }),
    );
    const listed = await adapter.client.listTools();
    assert.deepEqual(
      listed.tools.map(tool => tool.name),
      [...READ_ONLY_TOOL_NAMES],
    );
    for (const control of CONTROL_CASES) {
      const result: ToolCallResultShape = await callTool(adapter, control.tool, control.args);
      assert.equal(result.isError, true, `${control.tool} must be refused`);
      const error = toolError(result);
      assert.equal(error.code, "METHOD_FORBIDDEN");
      assert.match(error.message, /--profile e2e/);
      assert.equal(error.retryable, false);
    }
    assert.equal(e2eFixture.controlCalls.length, 0);
    await adapter.close();
    adapter = null;

    // Adapter --profile e2e against a read-only server: no control tools are
    // listed, and direct control calls surface the server's typed refusal.
    adapter = await connectMcpAdapter(
      adapterArgs({ profile: "e2e", stateDir: readOnlyFixture.stateDir }),
    );
    const listedAgainstReadOnly = await adapter.client.listTools();
    assert.deepEqual(
      listedAgainstReadOnly.tools.map(tool => tool.name),
      [...READ_ONLY_TOOL_NAMES],
    );
    for (const control of CONTROL_CASES) {
      const result: ToolCallResultShape = await callTool(adapter, control.tool, control.args);
      assert.equal(result.isError, true, `${control.tool} must be refused by server`);
      assert.deepEqual(toolError(result), {
        code: "METHOD_FORBIDDEN",
        message: "method is not available in the read-only diagnostics profile",
        retryable: false,
      });
    }
    assert.equal(readOnlyFixture.controlCalls.length, 0);
    assert.equal(adapter.stderrText(), "");
  } finally {
    await adapter?.close();
    await e2eFixture.stop();
    e2eFixture.cleanup();
    await readOnlyFixture.stop();
    readOnlyFixture.cleanup();
  }
});

test("control tools require an explicit taskId and forward it to the backend", async () => {
  const fixture = await startTwoTaskFakeAutomation({ profile: "e2e" });
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    adapter = await connectMcpAdapter(
      adapterArgs({ profile: "e2e", stateDir: fixture.stateDir }),
    );
    const listed = await adapter.client.listTools();
    const names = listed.tools.map(tool => tool.name);
    assert.deepEqual(names.slice(0, READ_ONLY_TOOL_NAMES.length), [
      ...READ_ONLY_TOOL_NAMES,
    ]);
    assert.deepEqual(names.slice(READ_ONLY_TOOL_NAMES.length), [
      ...CONTROL_TOOL_NAMES,
    ]);
    for (const control of CONTROL_CASES) {
      const tool = listed.tools.find(candidate => candidate.name === control.tool);
      assert.ok(tool !== undefined, `${control.tool} must be listed`);
      const schema = tool.inputSchema as Record<string, unknown>;
      const properties = schema["properties"] as Record<string, unknown>;
      assert.ok("taskId" in properties, `${control.tool} must expose taskId`);
      const required = schema["required"];
      assert.ok(
        Array.isArray(required) && required.includes("taskId"),
        `${control.tool} must require taskId`,
      );
      assert.equal(schema["additionalProperties"], false);
      assert.equal(tool.annotations?.readOnlyHint, false);
      assert.equal(tool.annotations?.destructiveHint, true);
      assert.equal(tool.annotations?.openWorldHint, false);
    }

    // Missing taskId is rejected by strict schema validation before any
    // connection/control call.
    for (const control of CONTROL_CASES) {
      const missing = await callTool(adapter, control.tool, withoutTaskId(control.args));
      assert.equal(missing.isError, true, `${control.tool} must reject missing taskId`);
      const error = toolError(missing);
      assert.equal(error.code, "INVALID_PARAMS");
      assert.match(error.message, /taskId/);
      assert.equal(error.retryable, false);
    }
    assert.equal(fixture.controlCalls.length, 0);

    // Every control tool forwards the exact taskId and receives only that
    // task's result.
    for (const control of CONTROL_CASES) {
      const result: ToolCallResultShape = await callTool(adapter, control.tool, control.args);
      assert.notEqual(result.isError, true, `${control.tool}: ${toolText(result)}`);
      const outcome = toolStructured<Record<string, unknown>>(result);
      assert.equal(outcome["ok"], true, `${control.tool}: ${toolText(result)}`);
      const resultBody = outcome["result"] as Record<string, unknown>;
      assert.equal(resultBody["runId"], TASK_A_RUN_ID);
      const record: RecordedControlCall | undefined = fixture.controlCalls[fixture.controlCalls.length - 1];
      assert.ok(record !== undefined);
      assert.equal(record.method, control.method, `${control.tool} method mapping`);
      assert.equal(record.params["taskId"], TASK_A_ID);
      assert.equal(
        serializedToolOutput(result).includes(TASK_B_MARKER),
        false,
        `${control.tool} leaked another task's marker`,
      );
    }
    assert.equal(fixture.controlCalls.length, CONTROL_CASES.length);
    assert.deepEqual(
      fixture.controlCalls.map(call => call.method),
      CONTROL_CASES.map(control => control.method),
    );

    // A control call with an explicit unknown taskId surfaces the backend's
    // typed TASK_NOT_FOUND outcome without any cross-task result.
    const wrongTask = await callTool(adapter, "violette_start_task", {
        taskId: MISSING_TASK_ID,
        message: "must not reach another task",
      });
    assert.notEqual(wrongTask.isError, true);
    const wrongOutcome = toolStructured<Record<string, unknown>>(wrongTask);
    assert.equal(wrongOutcome["ok"], false);
    assert.equal(
      (wrongOutcome["error"] as Record<string, unknown>)["code"],
      "TASK_NOT_FOUND",
    );
    assert.equal(serializedToolOutput(wrongTask).includes(TASK_A_MARKER), false);
    assert.equal(serializedToolOutput(wrongTask).includes(TASK_B_MARKER), false);

    // Forwarding is task-specific: the same tool with taskId B gets B's result.
    const toTaskB = await callTool(adapter, "violette_restart_sidecar", { taskId: TASK_B_ID });
    assert.notEqual(toTaskB.isError, true, toolText(toTaskB));
    const outcomeB = toolStructured<Record<string, unknown>>(toTaskB);
    assert.equal(outcomeB["ok"], true);
    const resultB = outcomeB["result"] as Record<string, unknown>;
    assert.equal(resultB["runId"], TASK_B_RUN_ID);
    const recordB: RecordedControlCall | undefined = fixture.controlCalls[fixture.controlCalls.length - 1];
    assert.ok(recordB !== undefined);
    assert.equal(recordB.method, "restartSidecar");
    assert.equal(recordB.params["taskId"], TASK_B_ID);
    assert.equal(serializedToolOutput(toTaskB).includes(TASK_A_MARKER), false);
    assert.equal(adapter.stderrText(), "");
  } finally {
    await adapter?.close();
    await fixture.stop();
    fixture.cleanup();
  }
});
