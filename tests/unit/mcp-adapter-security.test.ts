import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  adapterArgs,
  connectMcpAdapter,
  serializedToolOutput,
  toolError,
  toolStructured,
} from "../support/mcp-client.js";
import {
  MCP_FIXTURE_RAW,
  MCP_FIXTURE_SECRETS,
  startFakeAutomation,
} from "../support/mcp-fixture.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SECRET_VALUES: readonly string[] = Object.values(MCP_FIXTURE_SECRETS);

function assertSanitized(
  label: string,
  serialized: string,
  token: string,
  options: { allowFileContent?: boolean } = {},
): void {
  assert.equal(serialized.includes(token), false, `${label} leaked the capability token`);
  for (const secret of SECRET_VALUES) {
    assert.equal(serialized.includes(secret), false, `${label} leaked a secret-like value`);
  }
  assert.equal(
    serialized.includes(MCP_FIXTURE_RAW.userMessage),
    false,
    `${label} leaked raw user message content`,
  );
  assert.equal(
    serialized.includes(MCP_FIXTURE_RAW.providerBody),
    false,
    `${label} leaked raw provider body content`,
  );
  assert.equal(
    serialized.includes(MCP_FIXTURE_RAW.toolArgument),
    false,
    `${label} leaked raw tool arguments`,
  );
  assert.equal(
    serialized.includes(MCP_FIXTURE_RAW.toolResult),
    false,
    `${label} leaked raw tool result projections`,
  );
  if (options.allowFileContent !== true) {
    assert.equal(
      serialized.includes(MCP_FIXTURE_RAW.fileContent),
      false,
      `${label} leaked raw file content`,
    );
  }
}

test("every read-only tool output stays within the Automation API sanitization boundary", async () => {
  const fixture = await startFakeAutomation({ profile: "read-only" });
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: fixture.stateDir }));
    const calls: Array<{ label: string; name: string; args: Record<string, unknown> }> = [
      { label: "violette_status", name: "violette_status", args: {} },
      { label: "violette_provider_status", name: "violette_provider_status", args: {} },
      { label: "violette_task", name: "violette_task", args: {} },
      {
        label: "violette_run",
        name: "violette_run",
        args: { runId: "run-1", eventLimit: 1000 },
      },
      {
        label: "violette_events",
        name: "violette_events",
        args: { afterSeq: -1, limit: 1000 },
      },
      { label: "violette_errors", name: "violette_errors", args: { limit: 200 } },
      { label: "violette_processes", name: "violette_processes", args: {} },
      {
        label: "violette_review(metadata)",
        name: "violette_review",
        args: { toolCallId: "tool-1" },
      },
      {
        label: "violette_wait_event",
        name: "violette_wait_event",
        args: {
          afterSeq: 9,
          types: ["tool.result_projected"],
          timeoutMs: 1_000,
        },
      },
    ];
    for (const call of calls) {
      const result = await adapter.client.callTool({
        name: call.name,
        arguments: call.args,
      });
      assert.notEqual(result.isError, true, `${call.label} failed: ${serializedToolOutput(result)}`);
      assertSanitized(call.label, serializedToolOutput(result), fixture.token);
    }

    const metadata = await adapter.client.callTool({
      name: "violette_review",
      arguments: { toolCallId: "tool-1" },
    });
    const metadataDoc = toolStructured<Record<string, unknown>>(metadata);
    assert.equal(metadataDoc["contentAuthorized"], false);
    assert.equal(metadataDoc["contentLimitBytes"], 65_536);
    const before = metadataDoc["before"] as Record<string, unknown>;
    const after = metadataDoc["after"] as Record<string, unknown>;
    const diff = metadataDoc["diff"] as Record<string, unknown>;
    assert.equal(before["contentIncluded"], false);
    assert.equal(before["text"], null);
    assert.equal(after["text"], null);
    assert.equal(diff["contentIncluded"], false);
    assert.equal(diff["text"], null);

    const content = await adapter.client.callTool({
      name: "violette_review",
      arguments: { toolCallId: "tool-1", includeContent: true },
    });
    assert.equal(content.isError, false);
    const contentDoc = toolStructured<Record<string, unknown>>(content);
    assert.equal(contentDoc["contentAuthorized"], true);
    const contentBefore = contentDoc["before"] as Record<string, unknown>;
    const contentAfter = contentDoc["after"] as Record<string, unknown>;
    const contentDiff = contentDoc["diff"] as Record<string, unknown>;
    assert.equal(contentBefore["contentIncluded"], true);
    assert.equal(typeof contentBefore["text"], "string");
    assert.equal(typeof contentAfter["text"], "string");
    assert.equal(typeof contentDiff["text"], "string");
    assert.ok(Buffer.byteLength(contentBefore["text"] as string, "utf8") <= 65_536);
    assert.ok(Buffer.byteLength(contentAfter["text"] as string, "utf8") <= 65_536);
    assert.ok(Buffer.byteLength(contentDiff["text"] as string, "utf8") <= 65_536);
    assert.equal(contentDiff["contentTruncated"], true);
    // Explicitly authorized bounded content is the only tool output allowed to
    // contain file content; secret-like values are still redacted.
    assertSanitized("violette_review(includeContent)", serializedToolOutput(content), fixture.token, {
      allowFileContent: true,
    });

    const leak = await adapter.client.callTool({
      name: "violette_review",
      arguments: { toolCallId: "token-leak" },
    });
    assert.equal(leak.isError, true);
    const leakError = toolError(leak);
    assert.equal(leakError.code, "TOOL_NOT_FOUND");
    assert.equal(leakError.retryable, false);
    assertSanitized("review error", serializedToolOutput(leak), fixture.token);
    assert.equal(serializedToolOutput(leak).includes(fixture.token), false);

    // The server never logs the token; the adapter's stderr is empty in normal
    // operation (stdout is reserved for MCP frames).
    assert.equal(fixture.logs.join("\n").includes(fixture.token), false);
    assert.equal(adapter.stderrText(), "");
  } finally {
    await adapter?.close();
    await fixture.stop();
    fixture.cleanup();
  }
});

test("every control tool output is sanitized and never echoes MCP input arguments", async () => {
  const fixture = await startFakeAutomation({ profile: "e2e" });
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    adapter = await connectMcpAdapter(
      adapterArgs({ profile: "e2e", stateDir: fixture.stateDir }),
    );
    const inputMarker = "MCP_CONTROL_INPUT_MARKER_5521";
    const controlCalls: Array<{ name: string; args: Record<string, unknown> }> = [
      {
        name: "violette_start_task",
        args: {
          taskId: "main",
          message: `${inputMarker} ${MCP_FIXTURE_SECRETS.control}`,
          objective: `objective ${MCP_FIXTURE_SECRETS.control}`,
        },
      },
      {
        name: "violette_cancel_run",
        args: {
          taskId: "main",
          reason: `${inputMarker} ${MCP_FIXTURE_SECRETS.control}`,
        },
      },
      {
        name: "violette_decide_tool",
        args: {
          taskId: "main",
          toolCallId: "tool-1",
          proposalHash: "b".repeat(64),
          decision: "approve",
          reason: `${inputMarker} ${MCP_FIXTURE_SECRETS.control}`,
        },
      },
      {
        name: "violette_execute_tool",
        args: { taskId: "main", toolCallId: "tool-1", proposalHash: "b".repeat(64) },
      },
      {
        name: "violette_reconcile_tool",
        args: {
          taskId: "main",
          toolCallId: "tool-1",
          resolution: "applied",
          decisionId: "decision-1",
          note: `${inputMarker} ${MCP_FIXTURE_SECRETS.control}`,
        },
      },
      { name: "violette_restart_sidecar", args: { taskId: "main" } },
    ];
    for (const call of controlCalls) {
      const result = await adapter.client.callTool({
        name: call.name,
        arguments: call.args,
      });
      assert.notEqual(result.isError, true, `${call.name} failed`);
      const serialized = serializedToolOutput(result);
      assertSanitized(call.name, serialized, fixture.token);
      assert.equal(
        serialized.includes(inputMarker),
        false,
        `${call.name} echoed its MCP input arguments`,
      );
      assert.equal(
        serialized.includes(MCP_FIXTURE_SECRETS.control),
        false,
        `${call.name} leaked a control input secret`,
      );
    }
    assert.equal(fixture.controlCalls.length, controlCalls.length);
    assert.equal(adapter.stderrText(), "");
  } finally {
    await adapter?.close();
    await fixture.stop();
    fixture.cleanup();
  }
});

test("app-not-running and automation-disabled produce clear typed errors, not hangs", async () => {
  const stoppedStateDir = tempDir("violette-mcp-not-running-");
  const disabledStateDir = tempDir("violette-mcp-disabled-");
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    // Valid-looking capability token present, but no automation endpoint is
    // listening for this state directory (the app is not running).
    fs.mkdirSync(path.join(stoppedStateDir, "automation"), { recursive: true });
    fs.writeFileSync(
      path.join(stoppedStateDir, "automation", "capability-token"),
      randomBytes(32).toString("base64url"),
      "utf8",
    );
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: stoppedStateDir }));
    const listed = await adapter.client.listTools();
    assert.ok(listed.tools.length > 0);
    const startedAt = Date.now();
    const notRunning = await adapter.client.callTool({
      name: "violette_status",
      arguments: {},
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(notRunning.isError, true);
    const notRunningError = toolError(notRunning);
    assert.equal(notRunningError.code, "AUTOMATION_UNAVAILABLE");
    assert.equal(notRunningError.retryable, true);
    assert.match(notRunningError.message, /automation/i);
    assert.ok(elapsed < 8_000, `unavailable status call took ${elapsed}ms`);
    await adapter.close();
    adapter = null;

    // Fresh state directory with no automation area: automation was never
    // enabled / capability token is missing.
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: disabledStateDir }));
    const disabled = await adapter.client.callTool({
      name: "violette_status",
      arguments: {},
    });
    assert.equal(disabled.isError, true);
    const disabledError = toolError(disabled);
    assert.equal(disabledError.code, "AUTH_REQUIRED");
    assert.equal(disabledError.retryable, false);
    assert.match(disabledError.message, /disabled|missing/i);
    assert.equal(fs.existsSync(path.join(disabledStateDir, "automation")), false);
    assert.equal(adapter.stderrText(), "");
  } finally {
    await adapter?.close();
    fs.rmSync(stoppedStateDir, { recursive: true, force: true });
    fs.rmSync(disabledStateDir, { recursive: true, force: true });
  }
});

test("missing, malformed, and wrong capability tokens fail closed with typed errors", async () => {
  const fixture = await startFakeAutomation({ profile: "read-only" });
  const missingDir = tempDir("violette-mcp-token-missing-");
  const malformedDir = tempDir("violette-mcp-token-malformed-");
  const tokenFile = path.join(fixture.stateDir, "automation", "capability-token");
  let adapter: Awaited<ReturnType<typeof connectMcpAdapter>> | null = null;
  try {
    // Missing token file.
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: missingDir }));
    const missing = await adapter.client.callTool({ name: "violette_task", arguments: {} });
    assert.equal(missing.isError, true);
    assert.deepEqual(toolError(missing), {
      code: "AUTH_REQUIRED",
      message:
        "automation is disabled or its capability token is missing for this state directory",
      retryable: false,
    });
    await adapter.close();
    adapter = null;

    // Malformed token file.
    fs.mkdirSync(path.join(malformedDir, "automation"), { recursive: true });
    fs.writeFileSync(
      path.join(malformedDir, "automation", "capability-token"),
      "weak-token",
      "utf8",
    );
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: malformedDir }));
    const malformed = await adapter.client.callTool({ name: "violette_task", arguments: {} });
    assert.equal(malformed.isError, true);
    assert.deepEqual(toolError(malformed), {
      code: "AUTH_FAILED",
      message: "automation capability token is invalid",
      retryable: false,
    });
    assert.equal(serializedToolOutput(malformed).includes("weak-token"), false);
    await adapter.close();
    adapter = null;

    // Well-formed but wrong token for the running server in the same state
    // directory: the server rejects authentication and closes the connection.
    const wrongToken = randomBytes(32).toString("base64url");
    assert.notEqual(wrongToken, fixture.token);
    fs.writeFileSync(tokenFile, wrongToken, "utf8");
    adapter = await connectMcpAdapter(adapterArgs({ stateDir: fixture.stateDir }));
    const wrong = await adapter.client.callTool({ name: "violette_status", arguments: {} });
    assert.equal(wrong.isError, true);
    const wrongError = toolError(wrong);
    assert.equal(wrongError.code, "AUTH_FAILED");
    assert.equal(wrongError.retryable, false);
    const serialized = serializedToolOutput(wrong);
    assert.equal(serialized.includes(wrongToken), false);
    assert.equal(serialized.includes(fixture.token), false);
    assert.equal(adapter.stderrText().includes(fixture.token), false);
    assert.equal(adapter.stderrText().includes(wrongToken), false);
  } finally {
    await adapter?.close();
    await fixture.stop();
    fixture.cleanup();
    fs.rmSync(missingDir, { recursive: true, force: true });
    fs.rmSync(malformedDir, { recursive: true, force: true });
  }
});
