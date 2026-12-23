import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  AUTOMATION_CLI_EXIT,
  AutomationClient,
  AutomationClientError,
  READ_ONLY_METHODS,
  runCli,
  sanitizeUrl,
  type AutomationEvent,
  type AutomationHello,
} from "@violette/automation-api";
import {
  AutomationStartupError,
  createAutomationServer,
  resolveAutomationPaths,
  type AutomationBackendSnapshot,
  type AutomationControlBinding,
  type AutomationReadBackend,
} from "@violette/automation-api/server";

const fixtureSecret = (label: string): string => `sk${"-"}${label}${"-"}1234567890`;
const SECRET_USER = fixtureSecret("user");
const SECRET_PROVIDER = fixtureSecret("provider");
const SECRET_REVIEW = fixtureSecret("review");
const SECRET_ERROR = fixtureSecret("error");
const SECRET_SETTINGS = fixtureSecret("settings");

const CONTROL_METHODS = [
  "startTask",
  "cancelRun",
  "decideTool",
  "executeTool",
  "reconcileTool",
  "restartBackend",
  "restartSidecar",
  "armNamedFault",
] as const;

interface FakeState {
  dir: string;
  events: Record<string, unknown>[];
  listeners: Set<(event: unknown) => void>;
  lastError: string | null;
  providerSettings: Record<string, unknown>;
  review: Record<string, unknown>;
  token: string | null;
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "violette-automation-"));
}

function makeEvent(
  type: string,
  payload: Record<string, unknown>,
  seq: number,
  options: { runId?: string | null; taskId?: string | null } = {},
): Record<string, unknown> {
  return {
    schemaVersion: "2.0.0",
    eventId: `event-${seq}`,
    commandId: null,
    seq,
    projectId: "proj-1",
    taskId: options.taskId === undefined ? "main" : options.taskId,
    runId: options.runId ?? null,
    causationId: null,
    correlationId: null,
    timestamp: "2026-12-17T10:00:00.000Z",
    canonRef: { branchId: "main", rowIndex: seq },
    type,
    payload,
  };
}

function createFakeState(): FakeState {
  return {
    dir: tempDir(),
    events: [],
    listeners: new Set(),
    lastError: null,
    token: null,
    providerSettings: {
      configured: false,
      saved: false,
      credentialStatus: "not-configured",
      keychainAvailable: true,
      provider: null,
    },
    review: {
      toolCallId: "tool-1",
      runId: "run-1",
      toolName: "write",
      targetPath: "target.txt",
      baseContentHash: "a".repeat(64),
      postContentHash: "b".repeat(64),
      source: "runtime-host",
      note: "review available",
      before: { text: "before", hash: "a".repeat(64), bytes: 6, missing: false },
      after: { text: "after", hash: "b".repeat(64), bytes: 5, missing: false },
      diff: { source: "recomputed", text: "-before\n+after", addedLines: 1, removedLines: 1, binary: false },
    },
  };
}

function snapshotFor(state: FakeState): AutomationBackendSnapshot {
  const lastSeq = state.events.length === 0 ? -1 : Number(state.events[state.events.length - 1]?.["seq"] ?? -1);
  const rawRuns: Record<string, unknown>[] = [];
  const tools: Record<string, Record<string, unknown>> = {};
  const pendingApprovals: Record<string, unknown>[] = [];
  const unresolvedOutcomes: Record<string, unknown>[] = [];
  const runs = new Map<string, Record<string, unknown>>();
  for (const raw of state.events) {
    const type = raw["type"];
    const payload = raw["payload"] as Record<string, unknown>;
    const runId = typeof raw["runId"] === "string" ? raw["runId"] : null;
    if (type === "run.started" && runId !== null) {
      const run = {
        runId,
        objective: String(payload["objective"] ?? ""),
        startedAt: String(raw["timestamp"] ?? ""),
        phase: "running",
        turnsCompleted: null,
        cancelStage: null,
        error: null,
        lastSeq: raw["seq"],
      };
      runs.set(runId, run);
    }
    if (runId !== null && runs.has(runId)) {
      const run = runs.get(runId)!;
      run["lastSeq"] = raw["seq"];
      if (type === "run.completed") run["phase"] = "completed";
      if (type === "run.failed") {
        run["phase"] = "failed";
        run["error"] = payload["error"];
      }
      if (type === "run.cancelled") run["phase"] = "cancelled";
    }
    if (type === "tool.proposed" && typeof payload["toolCallId"] === "string") {
      tools[payload["toolCallId"]] = {
        toolCallId: payload["toolCallId"],
        providerToolCallId: payload["providerToolCallId"],
        runId: runId ?? "",
        toolName: payload["toolName"],
        targetPath: payload["targetPath"],
        phase: "awaiting_approval",
        proposalHash: payload["proposalHash"],
        baseContentHash: payload["baseContentHash"],
        proposedSeq: raw["seq"],
      };
      pendingApprovals.push({
        toolCallId: payload["toolCallId"],
        runId: runId ?? "",
        proposalHash: payload["proposalHash"],
        summary: `${String(payload["toolName"])} ${String(payload["targetPath"])}`,
        targetPath: payload["targetPath"],
        toolName: payload["toolName"],
        baseContentHash: payload["baseContentHash"],
        expiresAt: null,
        requestedSeq: raw["seq"],
      });
    }
  }
  for (const run of runs.values()) rawRuns.push(run);
  const connection: Record<string, unknown> = {
    status: "ready",
    pid: 4242,
    contractVersion: "2.0.0",
    protocolVersion: "2.0",
    headSeq: lastSeq,
    sessionId: "session-1",
    lastError: state.lastError,
    lastExit: null,
    provider: { configured: true, providerId: "openai-compatible", model: "mock-model", transport: "http" },
  };
  return {
    project: {
      root: state.dir,
      projectId: "proj-1",
      taskId: "main",
      branchId: "main",
      displayName: "automation-fixture",
    },
    connection,
    backend: {
      backendPid: process.pid,
      backendBootId: "boot-1",
      startedAt: 1_767_000_000_000,
      appVersion: "0.1.0",
      electronVersion: "45.4.1",
      nodeVersion: process.version,
      userDataPath: state.dir,
    },
    task: {
      contractVersion: "2.0.0",
      projectId: "proj-1",
      taskId: "main",
      lastSeq,
      events: state.events,
      runs: rawRuns,
      tools,
      pendingApprovals,
      unresolvedOutcomes,
      runtime: {
        runtimeId: "runtime-1",
        previousRuntimeId: null,
        restarted: false,
        recoveredTools: 0,
        unresolvedOutcomes: 0,
        platform: "win32",
        nodeVersion: process.version,
        pid: 4242,
      },
      duplicatesIgnored: 0,
      outOfOrderBuffered: 0,
    },
    e2e: { enabled: false, build: false, root: null },
  };
}

function fakeBackend(state: FakeState): AutomationReadBackend {
  return {
    snapshot: () => snapshotFor(state),
    providerSettings: async () => state.providerSettings,
    getReview: async (toolCallId: string) => {
      if (toolCallId === "token-leak") {
        throw {
          code: "TOOL_NOT_FOUND",
          message: `lookup failed with token ${state.token ?? "none"} and api_key=${SECRET_ERROR}`,
          retryable: false,
        };
      }
      return state.review;
    },
    onDurableEvent: listener => {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
  };
}

function emit(state: FakeState, event: Record<string, unknown>): void {
  state.events.push(event);
  for (const listener of [...state.listeners]) listener(event);
}

function readToken(state: FakeState): string {
  const paths = resolveAutomationPaths(state.dir);
  const token = fs.readFileSync(paths.tokenFile, "utf8").trim();
  state.token = token;
  return token;
}

async function startServer(
  state: FakeState,
  options: { profile?: "read-only" | "e2e"; build?: { e2e: boolean }; control?: AutomationControlBinding | null } = {},
): Promise<{ server: ReturnType<typeof createAutomationServer>; logs: string[] }> {
  const logs: string[] = [];
  const server = createAutomationServer({
    stateDir: state.dir,
    profile: options.profile ?? "read-only",
    build: options.build ?? { e2e: false },
    adapter: "violette-automation-adapter-readonly",
    backend: fakeBackend(state),
    control: options.control ?? null,
    log: line => logs.push(line),
  });
  await server.start();
  return { server, logs };
}

function controlBinding(calls: string[]): AutomationControlBinding {
  const methods: AutomationControlBinding["methods"] = {};
  for (const name of CONTROL_METHODS) {
    methods[name] = async params => {
      calls.push(name);
      if (name === "armNamedFault") return { armed: true, name: params["name"] };
      return {
        ok: true,
        commandId: "cmd-1",
        replayed: false,
        result: { runId: "run-1" },
        error: null,
        runId: "run-1",
      };
    };
  }
  return { methods };
}

test("automation fails closed without a token file or with a malformed token", async () => {
  const dir = tempDir();
  try {
    await assert.rejects(
      AutomationClient.connect({ stateDir: dir }),
      (error: unknown) =>
        error instanceof AutomationClientError && error.code === "AUTH_REQUIRED",
    );
    assert.equal(fs.existsSync(path.join(dir, "automation")), false);
    fs.mkdirSync(path.join(dir, "automation"), { recursive: true });
    fs.writeFileSync(path.join(dir, "automation", "capability-token"), "weak-token", "utf8");
    await assert.rejects(
      AutomationClient.connect({ stateDir: dir }),
      (error: unknown) =>
        error instanceof AutomationClientError && error.code === "AUTH_FAILED",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("server requires a high-entropy token, rejects wrong tokens, and never logs or echoes it", async () => {
  const state = createFakeState();
  const { server, logs } = await startServer(state);
  try {
    const token = readToken(state);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const paths = resolveAutomationPaths(state.dir);
    if (process.platform === "win32") {
      assert.equal(paths.endpoint.startsWith("\\\\.\\pipe\\"), true);
    }
    const endpointRecord = fs.readFileSync(paths.endpointFile, "utf8");
    assert.equal(endpointRecord.includes(token), false);
    const wrongToken = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    await assert.rejects(
      AutomationClient.connect({ stateDir: state.dir, token: wrongToken }),
      (error: unknown) =>
        error instanceof AutomationClientError &&
        error.code === "AUTH_FAILED" &&
        !error.message.includes(token),
    );
    // A request before authentication is rejected and the connection closes.
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection(paths.endpoint);
      let buffer = "";
      socket.on("connect", () => {
        socket.write(
          `${JSON.stringify({ v: "1.0", id: "raw-1", method: "getStatus", params: {} })}\n`,
        );
      });
      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        if (buffer.includes("\n")) {
          socket.destroy();
          resolve(buffer);
        }
      });
      socket.on("error", reject);
    });
    assert.match(rawResponse, /AUTH_REQUIRED/);
    assert.equal(rawResponse.includes(token), false);

    const client = await AutomationClient.connect({ stateDir: state.dir });
    try {
      const hello = client.hello as AutomationHello;
      assert.equal(hello.profile, "read-only");
      assert.equal(hello.adapter, "violette-automation-adapter-readonly");
      assert.equal(JSON.stringify(hello).includes(token), false);
    } finally {
      client.close();
    }
    assert.equal(logs.join("\n").includes(token), false);
  } finally {
    await server.stop();
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test("read-only profile exposes only diagnostics and rejects every mutating control method", async () => {
  const state = createFakeState();
  const controlCalls: string[] = [];
  const { server } = await startServer(state, {
    profile: "read-only",
    build: { e2e: true },
    control: controlBinding(controlCalls),
  });
  try {
    const client = await AutomationClient.connect({ stateDir: state.dir });
    try {
      const status = await client.getStatus();
      assert.equal(status.profile, "read-only");
      assert.deepEqual([...status.methods].sort(), [...READ_ONLY_METHODS].sort());
      for (const method of CONTROL_METHODS) {
        await assert.rejects(
          client.call(method, {}),
          (error: unknown) =>
            error instanceof AutomationClientError && error.code === "METHOD_FORBIDDEN",
          `method ${method} must be forbidden`,
        );
      }
      assert.deepEqual(controlCalls, [], "a read-only profile never invokes control handlers");
      const events = await client.listEvents(-1);
      assert.equal(events.count, 0);
    } finally {
      client.close();
    }
  } finally {
    await server.stop();
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test("e2e profile requires both build-time and explicit control binding gates", async () => {
  const state = createFakeState();
  assert.throws(
    () =>
      createAutomationServer({
        stateDir: state.dir,
        profile: "e2e",
        build: { e2e: false },
        adapter: "violette-automation-adapter-readonly",
        backend: fakeBackend(state),
        control: controlBinding([]),
      }),
    (error: unknown) =>
      error instanceof AutomationStartupError && error.code === "AUTOMATION_DISABLED",
  );
  assert.throws(
    () =>
      createAutomationServer({
        stateDir: state.dir,
        profile: "e2e",
        build: { e2e: true },
        adapter: "violette-automation-adapter-readonly",
        backend: fakeBackend(state),
        control: null,
      }),
    (error: unknown) =>
      error instanceof AutomationStartupError && error.code === "AUTOMATION_DISABLED",
  );
  try {
    const calls: string[] = [];
    const { server } = await startServer(state, {
      profile: "e2e",
      build: { e2e: true },
      control: controlBinding(calls),
    });
    try {
      const client = await AutomationClient.connect({ stateDir: state.dir });
      try {
        const hello = client.hello as AutomationHello;
        assert.equal(hello.profile, "e2e");
        assert.equal(hello.build.e2e, true);
        for (const method of CONTROL_METHODS) {
          assert.equal(hello.methods.includes(method), true, `missing control method ${method}`);
        }
        const outcome = await client.startTask({ message: "hello" });
        assert.equal(outcome.ok, true);
        assert.equal(outcome.runId, "run-1");
        assert.deepEqual(calls, ["startTask"]);
      } finally {
        client.close();
      }
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test("sanitizer strips secrets, raw text/arguments, URL credentials and bounds review content", async () => {
  const state = createFakeState();
  const tokenUserContent = `user prompt secret raw api_key=${SECRET_USER}`;
  const providerBody =
    `raw provider body Bearer abcdefghijklmnop https://user:pass@provider.test/v1?api_key=query-secret ${SECRET_PROVIDER}`;
  const toolContent = "raw file content that must not leave the review boundary";
  const reviewSecret = SECRET_REVIEW;
  state.events.push(
    makeEvent("runtime.started", {
      runtimeId: "runtime-1",
      contractVersion: "2.0.0",
      platform: "win32",
      nodeVersion: process.version,
      pid: 4242,
    }, 0, { taskId: null }),
    makeEvent("run.started", {
      objective: "objective token-free",
      policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
    }, 1, { runId: "run-1" }),
    makeEvent("user.message", { text: tokenUserContent, textHash: "c".repeat(64), bytes: 10 }, 2, { runId: "run-1" }),
    makeEvent("provider.started", {
      providerId: "openai-compatible",
      model: "mock-model",
      requestHash: "d".repeat(64),
      promptBytes: 10,
      estimatedTokens: 4,
      messageCount: 1,
      toolsProvided: 3,
      iteration: 1,
    }, 3, { runId: "run-1" }),
    makeEvent("provider.message_completed", {
      providerId: "openai-compatible",
      model: "mock-model",
      requestHash: "d".repeat(64),
      messageHash: "e".repeat(64),
      text: providerBody,
      textBytes: providerBody.length,
      frameCount: 2,
      finishReason: "tool_call",
    }, 4, { runId: "run-1" }),
    makeEvent("tool.proposed", {
      toolCallId: "tool-1",
      providerToolCallId: "provider-tool-1",
      origin: "provider",
      toolName: "write",
      proposalHash: "b".repeat(64),
      proposalRef: "proposal-1",
      targetPath: "target.txt",
      baseContentHash: "a".repeat(64),
      argumentsBytes: 42,
      arguments: { path: "target.txt", content: toolContent },
      batchId: "batch-1",
      batchIndex: 0,
      batchCount: 2,
    }, 5, { runId: "run-1" }),
    makeEvent("tool.result_projected", {
      toolCallId: "tool-1",
      providerToolCallId: "provider-tool-1",
      toolName: "write",
      status: "succeeded",
      originalHash: "a".repeat(64),
      projectionHash: "b".repeat(64),
      originalBytes: 10,
      projectionBytes: 10,
      truncated: false,
      redactions: [],
      summary: toolContent,
    }, 6, { runId: "run-1" }),
    makeEvent("session.summary_appended", {
      summary: "raw session summary secret",
      summaryHash: "f".repeat(64),
      bytes: 10,
    }, 7, { runId: "run-1" }),
    makeEvent("provider.failed", {
      requestHash: "d".repeat(64),
      error: {
        code: "PROVIDER_FAILED",
        message: `provider failed Bearer tok-1234567890 https://user:pass@provider.test/v1?api_key=leaked ${tokenUserContent}`,
        retryable: false,
        details: {
          reason: "authentication_failed",
          status: 401,
          batchId: "batch-1",
          batchIndex: 1,
          batchCount: 2,
          toolCallCount: 2,
          secretRef: "secret-ref-must-not-leak",
          headers: { authorization: "Bearer hidden" },
        },
      },
    }, 8, { runId: "run-1" }),
    makeEvent("tool.failed", {
      toolCallId: "tool-1",
      commandId: "cmd-9",
      toolName: "write",
      proposalHash: "b".repeat(64),
      error: {
        code: "STALE_BASE",
        message: "base content changed",
        retryable: false,
        details: { reason: "stale_base" },
      },
      sideEffectPossible: false,
      stage: "preflight",
    }, 9, { runId: "run-1" }),
  );
  state.lastError = `connection error Bearer conn-token-123456 ${reviewSecret}`;
  state.providerSettings = {
    configured: true,
    saved: true,
    credentialStatus: "configured",
    keychainAvailable: true,
    credentialHandle: "provider-handle-must-not-leak",
    secretRef: { kind: "secret-ref", handle: "handle-must-not-leak" },
    provider: {
      label: "Mock",
      providerId: "openai-compatible",
      baseUrl: "https://user:pass@provider.test/v1?api_key=query-secret#frag",
      model: "mock-model",
      networkEnabled: true,
      allowLoopbackHttp: false,
      allowPrivateNetwork: false,
      apiKey: SECRET_SETTINGS,
    },
  };
  state.token = "placeholder";
  let server: ReturnType<typeof createAutomationServer> | null = null;
  try {
    const started = await startServer(state);
    server = started.server;
    const token = readToken(state);
    const hugeBefore = `${reviewSecret}\n${"x".repeat(90_000)}`;
    state.review = {
      ...state.review,
      before: { text: hugeBefore, hash: "a".repeat(64), bytes: hugeBefore.length, missing: false },
      after: { text: "safe after", hash: "b".repeat(64), bytes: 10, missing: false },
      diff: { source: "recomputed", text: `-${reviewSecret}\n+after`, addedLines: 1, removedLines: 1, binary: false },
      note: `review note ${token} Bearer note-token-123456`,
    };
    const client = await AutomationClient.connect({ stateDir: state.dir });
    try {
      const status = await client.getStatus();
      const provider = await client.getProviderStatus();
      const task = await client.getTask();
      const run = await client.getRun("run-1");
      const events = await client.listEvents(-1);
      const errors = await client.getRecentErrors();
      const reviewMeta = await client.getReview("tool-1");
      const reviewContent = await client.getReview("tool-1", { includeContent: true });
      const serialized = JSON.stringify({
        status,
        provider,
        task,
        run,
        events,
        errors,
        reviewMeta,
        reviewContent,
      });
      for (const forbidden of [
        token,
        SECRET_USER,
        SECRET_PROVIDER,
        SECRET_REVIEW,
        SECRET_ERROR,
        SECRET_SETTINGS,
        "raw provider body",
        "raw file content",
        "raw session summary",
        "secret-ref-must-not-leak",
        "provider-handle-must-not-leak",
        "handle-must-not-leak",
        "query-secret",
        "user:pass",
        "Bearer",
        "tok-1234567890",
        "conn-token-123456",
        "note-token-123456",
        "provider.test/v1?api_key",
      ]) {
        assert.equal(
          serialized.includes(forbidden),
          false,
          `sanitized output must not contain ${forbidden}`,
        );
      }
      for (const event of events.events) {
        if (event.type === "user.message") {
          assert.deepEqual(Object.keys(event.payload).sort(), ["bytes", "textHash"]);
        }
        if (event.type === "provider.message_completed") {
          assert.equal("text" in event.payload, false);
          assert.equal(event.payload["textOmitted"], true);
        }
        if (event.type === "tool.proposed") {
          assert.equal("arguments" in event.payload, false);
          assert.equal(event.payload["argumentsOmitted"], true);
          const batch = event.payload["batch"] as Record<string, unknown> | undefined;
          assert.equal(batch?.["batchId"], "batch-1");
          assert.equal(batch?.["batchIndex"], 0);
          assert.equal(batch?.["batchCount"], 2);
        }
        if (event.type === "tool.result_projected") {
          assert.equal("summary" in event.payload, false);
        }
      }
      assert.equal(status.runtime.lastError?.includes("Bearer"), false);
      assert.equal(provider.provider?.baseUrl, "https://provider.test/v1");
      assert.equal("credentialHandle" in provider, false);
      assert.equal("secretRef" in provider, false);
      assert.equal(run.providerTurns.length, 1);
      assert.equal(run.providerTurns[0]?.status, "failed");
      assert.equal(run.providerTurns[0]?.providerErrorReason, "authentication_failed");
      assert.equal(run.errors.length, 2);
      const providerError = run.errors.find(entry => entry.type === "provider.failed");
      const toolError = run.errors.find(entry => entry.type === "tool.failed");
      assert.ok(providerError !== undefined);
      assert.ok(toolError !== undefined);
      assert.equal(providerError?.error.code, "PROVIDER_FAILED");
      assert.equal(providerError?.providerError?.reason, "authentication_failed");
      assert.equal(providerError?.providerError?.status, 401);
      assert.equal(providerError?.provider?.providerId, "openai-compatible");
      assert.equal(providerError?.provider?.model, "mock-model");
      assert.equal(providerError?.batch?.batchId, "batch-1");
      assert.equal(providerError?.batch?.batchIndex, 1);
      assert.equal(providerError?.batch?.batchCount, 2);
      assert.equal(toolError?.error.code, "STALE_BASE");
      assert.equal(toolError?.tool?.providerToolCallId, "provider-tool-1");
      assert.equal(toolError?.tool?.toolName, "write");
      assert.equal(toolError?.batch?.batchId, "batch-1");
      assert.equal(toolError?.batch?.batchCount, 2);
      assert.equal(run.errors[0]?.type, "tool.failed", "errors are newest first");
      assert.equal(errors.errors[0]?.type, "tool.failed");
      assert.equal(errors.runtime.lastError?.includes(reviewSecret), false);

      assert.equal(reviewMeta.contentAuthorized, false);
      assert.equal(reviewMeta.before.text, null);
      assert.equal(reviewMeta.diff?.text, null);
      assert.equal(reviewContent.contentAuthorized, true);
      assert.equal(reviewContent.before.contentTruncated, true);
      assert.ok((reviewContent.before.text ?? "").length <= 65_536);
      assert.equal((reviewContent.before.text ?? "").includes(reviewSecret), false);
      assert.equal((reviewContent.before.text ?? "").includes("[REDACTED]"), true);
      assert.equal(reviewContent.after.text, "safe after");
      assert.equal((reviewContent.diff?.text ?? "").includes(reviewSecret), false);

      // An error thrown by the backend that includes the live token is redacted.
      await assert.rejects(
        client.getReview("token-leak"),
        (error: unknown) =>
          error instanceof AutomationClientError &&
          error.code === "TOOL_NOT_FOUND" &&
          !error.message.includes(token) &&
          !error.message.includes(SECRET_ERROR),
      );
    } finally {
      client.close();
    }
  } finally {
    await server?.stop();
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test("waitForEvent is deterministic (server push), supports replay, timeout and AbortSignal", async () => {
  const state = createFakeState();
  const { server } = await startServer(state);
  try {
    const client = await AutomationClient.connect({ stateDir: state.dir });
    try {
      const startedEvent = makeEvent("runtime.started", {
        runtimeId: "runtime-1",
        contractVersion: "2.0.0",
        platform: "win32",
        nodeVersion: process.version,
        pid: 4242,
      }, 0, { taskId: null });
      emit(state, startedEvent);

      // Replay from history via subscription.
      const replayMatched = await client.waitForEvent({
        afterSeq: -1,
        timeoutMs: 1_000,
        predicate: event => event.type === "runtime.started",
      });
      assert.equal(replayMatched.seq, 0);

      // Live deterministic delivery: push only after the wait is armed.
      const waitPromise = client.waitForEvent({
        afterSeq: 0,
        timeoutMs: 2_000,
        predicate: event => event.type === "run.failed",
      });
      const ignored = makeEvent("run.started", {
        objective: "wait",
        policy: { approvalMode: "mutations_only", maxOutputBytes: 1024, maxToolIterations: 2 },
      }, 1, { runId: "run-9" });
      emit(state, ignored);
      const failed = makeEvent("run.failed", {
        error: { code: "PROVIDER_FAILED", message: "failed", retryable: false },
      }, 2, { runId: "run-9" });
      emit(state, failed);
      const matched = await waitPromise;
      assert.equal(matched.seq, 2);
      assert.equal(matched.runId, "run-9");
      assert.equal(matched.type, "run.failed");

      await assert.rejects(
        client.waitForEvent({
          afterSeq: 2,
          timeoutMs: 100,
          predicate: event => event.type === "run.completed",
        }),
        (error: unknown) =>
          error instanceof AutomationClientError && error.code === "TIMEOUT",
      );

      const controller = new AbortController();
      const abortedWait = client.waitForEvent({
        afterSeq: 2,
        timeoutMs: 5_000,
        signal: controller.signal,
        predicate: event => event.type === "run.completed",
      });
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(
        abortedWait,
        (error: unknown) =>
          error instanceof AutomationClientError && error.code === "ABORTED",
      );
      const all = await client.listEvents(-1);
      assert.equal(all.count, 3);
    } finally {
      client.close();
    }
  } finally {
    await server.stop();
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test("CLI emits machine-readable JSON on stdout and sanitized errors with stable exit codes", async () => {
  const state = createFakeState();
  const { server } = await startServer(state);
  try {
    const token = readToken(state);
    emit(
      state,
      makeEvent("runtime.started", {
        runtimeId: "runtime-1",
        contractVersion: "2.0.0",
        platform: "win32",
        nodeVersion: process.version,
        pid: 4242,
      }, 0, { taskId: null }),
    );
    const run = async (
      argv: readonly string[],
      env: NodeJS.ProcessEnv = {},
    ): Promise<{ code: number; stdout: string; stderr: string }> => {
      let stdout = "";
      let stderr = "";
      const code = await runCli(argv, {
        stdout: text => {
          stdout += text;
        },
        stderr: text => {
          stderr += text;
        },
        env: { ...process.env, ...env },
      });
      return { code, stdout, stderr };
    };
    const status = await run(["status", "--state-dir", state.dir, "--json"]);
    assert.equal(status.code, AUTOMATION_CLI_EXIT.OK);
    const parsed = JSON.parse(status.stdout) as { profile: string; methods: string[] };
    assert.equal(parsed.profile, "read-only");
    assert.equal(parsed.methods.includes("startTask"), false);
    assert.equal(status.stderr, "");
    assert.equal(status.stdout.includes(token), false);

    const events = await run(["events", "--state-dir", state.dir, "--after", "-1", "--json"]);
    assert.equal(events.code, AUTOMATION_CLI_EXIT.OK);
    const parsedEvents = JSON.parse(events.stdout) as { events: Array<{ seq: number }> };
    assert.equal(parsedEvents.events.length, 1);

    const runMissing = await run(["run", "missing", "--state-dir", state.dir, "--json"]);
    assert.equal(runMissing.code, AUTOMATION_CLI_EXIT.ERROR);
    assert.equal(runMissing.stdout, "");
    const parsedError = JSON.parse(runMissing.stderr) as { error: { code: string; message: string } };
    assert.equal(parsedError.error.code, "RUN_NOT_FOUND");
    assert.equal(runMissing.stderr.includes(token), false);

    const tokenOption = await run(["status", "--state-dir", state.dir, "--token", "x"]);
    assert.equal(tokenOption.code, AUTOMATION_CLI_EXIT.USAGE);
    assert.match(tokenOption.stderr, /not accepted/);

    // Usage validation runs before connecting: no server is needed to report
    // a missing required option.
    const usageOnly = await run(["decide-tool", "--state-dir", path.join(state.dir, "missing")]);
    assert.equal(usageOnly.code, AUTOMATION_CLI_EXIT.USAGE);
    assert.equal(
      (JSON.parse(usageOnly.stderr) as { error: { code: string } }).error.code,
      "INVALID_PARAMS",
    );

    const missingDir = tempDir();
    try {
      const missing = await run(["status", "--state-dir", missingDir, "--json"]);
      assert.equal(missing.code, AUTOMATION_CLI_EXIT.AUTH);
      const missingError = JSON.parse(missing.stderr) as { error: { code: string } };
      assert.equal(missingError.error.code, "AUTH_REQUIRED");
    } finally {
      fs.rmSync(missingDir, { recursive: true, force: true });
    }

    const timeout = await run([
      "wait-event",
      "--state-dir",
      state.dir,
      "--type",
      "run.failed",
      "--after",
      "0",
      "--timeout",
      "100",
      "--json",
    ]);
    assert.equal(timeout.code, AUTOMATION_CLI_EXIT.TIMEOUT);
    assert.equal((JSON.parse(timeout.stderr) as { error: { code: string } }).error.code, "TIMEOUT");
    assert.equal(timeout.stdout, "");
  } finally {
    await server.stop();
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test("URL sanitization strips credentials, query strings and fragments", () => {
  assert.equal(
    sanitizeUrl("https://user:pass@example.test:8443/v1/chat?api_key=secret#frag"),
    "https://example.test:8443/v1/chat",
  );
  assert.equal(sanitizeUrl("http://127.0.0.1:4567/v1"), "http://127.0.0.1:4567/v1");
});
