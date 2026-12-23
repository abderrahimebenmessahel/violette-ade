import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  AdapterUsageError,
  CONTROL_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
  parseAdapterArgv,
} from "@violette/mcp-adapter";
import {
  adapterArgs,
  connectMcpAdapter,
  mcpAdapterBinPath,
  serializedToolOutput,
  toolError,
  toolStructured,
  toolText,
} from "../support/mcp-client.js";
import {
  MCP_FIXTURE_SECRETS,
  startFakeAutomation,
} from "../support/mcp-fixture.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeInvalidToken(stateDir: string): void {
  fs.mkdirSync(path.join(stateDir, "automation"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "automation", "capability-token"), "weak-token", "utf8");
}

test("MCP initialize and tools/list expose the default read-only tool set", async () => {
  const stateDir = tempDir("violette-mcp-empty-");
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    adapter = await connectMcpAdapter(adapterArgs({ stateDir }));
    const serverInfo = adapter.client.getServerVersion();
    assert.equal(serverInfo?.name, "violette-mcp");
    assert.equal(serverInfo?.version, "0.2.0");
    const capabilities = adapter.client.getServerCapabilities();
    assert.ok(capabilities !== undefined && capabilities.tools !== undefined);

    const listed = await adapter.client.listTools();
    const names = listed.tools.map(tool => tool.name);
    assert.deepEqual(names, [...READ_ONLY_TOOL_NAMES]);
    for (const controlName of CONTROL_TOOL_NAMES) {
      assert.equal(names.includes(controlName), false, `${controlName} must not be listed by default`);
    }
    const status = listed.tools.find(tool => tool.name === "violette_status");
    assert.ok(status !== undefined);
    assert.deepEqual(status.inputSchema, {
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    assert.equal(status.annotations?.readOnlyHint, true);
    const events = listed.tools.find(tool => tool.name === "violette_events");
    assert.ok(events !== undefined);
    assert.equal(events.inputSchema.type, "object");
    const eventProps = events.inputSchema.properties as Record<string, unknown>;
    assert.ok(
      "taskId" in eventProps &&
        "afterSeq" in eventProps &&
        "limit" in eventProps &&
        "types" in eventProps,
    );
    const listTasks = listed.tools.find(tool => tool.name === "violette_list_tasks");
    assert.ok(listTasks !== undefined);
    assert.equal(listTasks.annotations?.readOnlyHint, true);
    assert.deepEqual(listTasks.inputSchema, {
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    const review = listed.tools.find(tool => tool.name === "violette_review");
    assert.ok(review !== undefined);
    assert.deepEqual(review.inputSchema.required, ["toolCallId"]);
    const waitEvent = listed.tools.find(tool => tool.name === "violette_wait_event");
    assert.ok(waitEvent !== undefined);
    assert.ok("timeoutMs" in (waitEvent.inputSchema.properties as Record<string, unknown>));

    // Read-only tools never require the app to be running for tools/list.
    assert.equal(adapter.stderrText(), "");
  } finally {
    await adapter?.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("state directory discovery matches CLI conventions without a --token flag", async () => {
  const envStateDir = tempDir("violette-mcp-env-");
  const userDataDir = tempDir("violette-mcp-userdata-");
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    writeInvalidToken(envStateDir);
    adapter = await connectMcpAdapter([], { VIOLETTE_STATE_DIR: envStateDir });
    const viaEnv = await adapter.client.callTool({ name: "violette_status", arguments: {} });
    assert.equal(toolError(viaEnv).code, "AUTH_FAILED");
    await adapter.close();
    adapter = null;

    writeInvalidToken(path.join(userDataDir, "violette"));
    adapter = await connectMcpAdapter(adapterArgs({ userDataDir }));
    const viaUserData = await adapter.client.callTool({ name: "violette_status", arguments: {} });
    assert.equal(toolError(viaUserData).code, "AUTH_FAILED");
  } finally {
    await adapter?.close();
    fs.rmSync(envStateDir, { recursive: true, force: true });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  const fixtureStateDir = tempDir("violette-mcp-config-");
  try {
    const parsed = parseAdapterArgv(["--profile", "e2e", "--state-dir", fixtureStateDir], {});
    assert.deepEqual(parsed, {
      action: "serve",
      profile: "e2e",
      stateDir: path.resolve(fixtureStateDir),
    });
    const userDataParsed = parseAdapterArgv(
      ["--user-data-dir", path.join(fixtureStateDir, "ud")],
      {},
    );
    assert.equal(userDataParsed.action, "serve");
    if (userDataParsed.action === "serve") {
      assert.equal(userDataParsed.profile, "read-only");
      assert.equal(userDataParsed.stateDir, path.join(fixtureStateDir, "ud", "violette"));
    }
    assert.deepEqual(parseAdapterArgv(["--help"], {}), { action: "help" });
    assert.deepEqual(parseAdapterArgv(["--version"], {}), { action: "version" });
    assert.throws(
      () => parseAdapterArgv(["--token", "anything"], {}),
      (error: unknown) => error instanceof AdapterUsageError && /--token/.test(error.message),
    );
    assert.throws(
      () => parseAdapterArgv(["--profile", "admin"], {}),
      (error: unknown) => error instanceof AdapterUsageError,
    );
    assert.throws(
      () =>
        parseAdapterArgv(
          ["--state-dir", fixtureStateDir, "--user-data-dir", fixtureStateDir],
          {},
        ),
      (error: unknown) => error instanceof AdapterUsageError,
    );
    assert.throws(
      () => parseAdapterArgv(["--profile", "read-only", "--profile", "e2e"], {}),
      (error: unknown) => error instanceof AdapterUsageError,
    );
  } finally {
    fs.rmSync(fixtureStateDir, { recursive: true, force: true });
  }

  // The bin refuses --token without echoing its value.
  const spawn = spawnSync(
    process.execPath,
    [mcpAdapterBinPath, "--token", MCP_FIXTURE_SECRETS.settings],
    { encoding: "utf8" },
  );
  assert.equal(spawn.status, 2);
  assert.match(spawn.stderr, /INVALID_PARAMS/);
  assert.equal(spawn.stdout.includes(MCP_FIXTURE_SECRETS.settings), false);
  assert.equal(spawn.stderr.includes(MCP_FIXTURE_SECRETS.settings), false);
});

test("control tools require both adapter --profile e2e and an E2E automation server", async () => {
  const e2eFixture = await startFakeAutomation({ profile: "e2e" });
  const readOnlyFixture = await startFakeAutomation({
    profile: "read-only",
    build: { e2e: true },
    withControl: true,
  });
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    // Default read-only adapter against an E2E server lists no control tools
    // and refuses control calls locally without touching the server.
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: e2eFixture.stateDir }));
    let listed = await adapter.client.listTools();
    assert.deepEqual(
      listed.tools.map(tool => tool.name),
      [...READ_ONLY_TOOL_NAMES],
    );
    const refusedLocal = await adapter.client.callTool({
      name: "violette_start_task",
      arguments: { taskId: "main", message: "should be refused" },
    });
    assert.equal(refusedLocal.isError, true);
    const localError = toolError(refusedLocal);
    assert.equal(localError.code, "METHOD_FORBIDDEN");
    assert.match(localError.message, /--profile e2e/);
    assert.deepEqual(e2eFixture.controlCalls, []);
    await adapter.close();
    adapter = null;

    // Adapter --profile e2e against an E2E server exposes and runs control tools.
    adapter = await connectMcpAdapter(
      adapterArgs({ profile: "e2e", stateDir: e2eFixture.stateDir }),
    );
    listed = await adapter.client.listTools();
    const names = listed.tools.map(tool => tool.name);
    assert.deepEqual(names.slice(0, READ_ONLY_TOOL_NAMES.length), [...READ_ONLY_TOOL_NAMES]);
    assert.deepEqual(names.slice(READ_ONLY_TOOL_NAMES.length), [...CONTROL_TOOL_NAMES]);
    const started = await adapter.client.callTool({
      name: "violette_start_task",
      arguments: {
        taskId: "main",
        message: "start the deterministic flow",
        objective: "mcp control",
      },
    });
    assert.notEqual(started.isError, true);
    const outcome = toolStructured<Record<string, unknown>>(started);
    assert.equal(outcome["ok"], true);
    assert.equal(outcome["runId"], "run-1");
    assert.deepEqual(e2eFixture.controlCalls, ["startTask"]);
    assert.equal(
      serializedToolOutput(started).includes(MCP_FIXTURE_SECRETS.control),
      false,
    );
    await adapter.close();
    adapter = null;

    // Adapter --profile e2e against a read-only server exposes no control
    // tools, and a direct control call surfaces the server's typed refusal
    // unchanged.
    adapter = await connectMcpAdapter(
      adapterArgs({ profile: "e2e", stateDir: readOnlyFixture.stateDir }),
    );
    listed = await adapter.client.listTools();
    assert.deepEqual(
      listed.tools.map(tool => tool.name),
      [...READ_ONLY_TOOL_NAMES],
    );
    const refusedByServer = await adapter.client.callTool({
      name: "violette_start_task",
      arguments: { taskId: "main", message: "server should reject" },
    });
    assert.equal(refusedByServer.isError, true);
    assert.deepEqual(toolError(refusedByServer), {
      code: "METHOD_FORBIDDEN",
      message: "method is not available in the read-only diagnostics profile",
      retryable: false,
    });
    assert.deepEqual(readOnlyFixture.controlCalls, []);
  } finally {
    await adapter?.close();
    await e2eFixture.stop();
    e2eFixture.cleanup();
    await readOnlyFixture.stop();
    readOnlyFixture.cleanup();
  }
});

test("tools/call validates arguments, returns typed errors, and rejects unknown tools", async () => {
  const fixture = await startFakeAutomation({ profile: "read-only" });
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: fixture.stateDir }));

    const status = await adapter.client.callTool({ name: "violette_status", arguments: {} });
    assert.equal(status.isError, false);
    const statusData = toolStructured<Record<string, unknown>>(status);
    assert.equal(statusData["profile"], "read-only");
    assert.equal(statusData["adapter"], "violette-automation-adapter-readonly");
    assert.deepEqual(JSON.parse(toolText(status)), statusData);

    const invalidCases: Array<{
      name: string;
      args: Record<string, unknown>;
      expectMessage?: RegExp;
    }> = [
      { name: "violette_run", args: {}, expectMessage: /runId/ },
      { name: "violette_run", args: { runId: "" }, expectMessage: /runId/ },
      { name: "violette_events", args: { limit: 0 }, expectMessage: /limit/ },
      { name: "violette_events", args: { limit: 1001 }, expectMessage: /limit/ },
      { name: "violette_events", args: { afterSeq: -2 }, expectMessage: /afterSeq/ },
      {
        name: "violette_events",
        args: { types: "run.started" },
        expectMessage: /types/,
      },
      {
        name: "violette_events",
        args: { types: Array.from({ length: 65 }, () => "run.started") },
        expectMessage: /types/,
      },
      {
        name: "violette_events",
        args: { unexpected: MCP_FIXTURE_SECRETS.error },
        expectMessage: /Unknown argument/,
      },
      {
        name: "violette_review",
        args: { toolCallId: "tool-1", includeContent: "yes" },
        expectMessage: /includeContent/,
      },
      {
        name: "violette_review",
        args: { toolCallId: "x".repeat(257) },
        expectMessage: /toolCallId/,
      },
      { name: "violette_errors", args: { limit: 201 }, expectMessage: /limit/ },
      { name: "violette_wait_event", args: { timeoutMs: 300_001 }, expectMessage: /timeoutMs/ },
      { name: "violette_wait_event", args: { timeoutMs: -1 }, expectMessage: /timeoutMs/ },
      {
        name: "violette_start_task",
        args: { taskId: "main", message: "x" },
        expectMessage: undefined,
      },
      { name: "violette_task", args: { taskId: "" }, expectMessage: /taskId/ },
      {
        name: "violette_events",
        args: { taskId: "x".repeat(129) },
        expectMessage: /taskId/,
      },
      {
        name: "violette_events",
        args: { taskId: "main", unexpected: true },
        expectMessage: /Unknown argument/,
      },
    ];
    for (const invalid of invalidCases) {
      const result = await adapter.client.callTool({
        name: invalid.name,
        arguments: invalid.args,
      });
      assert.equal(result.isError, true, `${invalid.name} must return a tool error`);
      const error = toolError(result);
      if (invalid.name === "violette_start_task") {
        assert.equal(error.code, "METHOD_FORBIDDEN");
        continue;
      }
      assert.equal(error.code, "INVALID_PARAMS", `${invalid.name}: ${error.message}`);
      assert.equal(error.retryable, false);
      if (invalid.expectMessage !== undefined) {
        assert.match(error.message, invalid.expectMessage);
      }
      assert.equal(
        serializedToolOutput(result).includes(MCP_FIXTURE_SECRETS.error),
        false,
        "invalid arguments must not echo caller values",
      );
    }

    await assert.rejects(
      adapter.client.callTool({ name: "violette_not_a_tool", arguments: {} }),
      (error: unknown) => {
        const code = (error as { code?: unknown }).code;
        const message = error instanceof Error ? error.message : String(error);
        return code === -32602 && /Unknown tool: violette_not_a_tool/.test(message);
      },
    );

    // The adapter remains usable after protocol and validation errors.
    const after = await adapter.client.callTool({ name: "violette_task", arguments: {} });
    assert.equal(after.isError, false);
    assert.ok(toolStructured<Record<string, unknown>>(after)["task"] !== undefined);
  } finally {
    await adapter?.close();
    await fixture.stop();
    fixture.cleanup();
  }
});

test("violette_wait_event honors its server-push timeout and request abort", async () => {
  const fixture = await startFakeAutomation({ profile: "read-only" });
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: fixture.stateDir }));
    const startedAt = Date.now();
    const timedOut = await adapter.client.callTool({
      name: "violette_wait_event",
      arguments: {
        afterSeq: 11,
        types: ["never.happens"],
        timeoutMs: 60,
      },
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(timedOut.isError, true);
    assert.equal(toolError(timedOut).code, "TIMEOUT");
    assert.ok(elapsed < 3_000, `wait_event timeout took ${elapsed}ms`);

    const controller = new AbortController();
    const pending = adapter.client.callTool(
      {
        name: "violette_wait_event",
        arguments: { afterSeq: 11, types: ["never.happens"], timeoutMs: 10_000 },
      },
      undefined,
      { signal: controller.signal },
    );
    const abortTimer = setTimeout(() => controller.abort(), 100);
    try {
      await assert.rejects(pending);
    } finally {
      clearTimeout(abortTimer);
    }
    const afterAbort = await adapter.client.callTool({
      name: "violette_status",
      arguments: {},
    });
    assert.equal(afterAbort.isError, false);
  } finally {
    await adapter?.close();
    await fixture.stop();
    fixture.cleanup();
  }
});
