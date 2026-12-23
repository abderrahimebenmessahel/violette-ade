/**
 * Fake Automation API server fixture for MCP adapter protocol, profile gating,
 * sanitization and failure tests. The backend snapshot contains secret-like
 * values and raw content so tests can prove that every tool passes through the
 * Automation API sanitization boundary without adding unsanitized fields.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  resolveAutomationPaths,
  type AutomationProfile,
} from "@violette/automation-api";
import {
  createAutomationServer,
  sanitizeCommandOutcome,
  type AutomationBackendSnapshot,
  type AutomationControlBinding,
  type AutomationReadBackend,
} from "@violette/automation-api/server";

export const MCP_FIXTURE_SECRETS = {
  user: `sk${"-"}user-1234567890`,
  provider: `sk${"-"}provider-1234567890`,
  review: `sk${"-"}review-1234567890`,
  error: `sk${"-"}error-1234567890`,
  settings: `sk${"-"}settings-1234567890`,
  control: `sk${"-"}control-1234567890`,
} as const;

export const MCP_FIXTURE_RAW = {
  userMessage: "RAW_USER_MESSAGE_SHOULD_NOT_LEAK_7731",
  providerBody: "RAW_PROVIDER_BODY_SHOULD_NOT_LEAK_9912",
  toolArgument: "RAW_TOOL_ARGUMENT_SHOULD_NOT_LEAK_4455",
  toolResult: "RAW_TOOL_RESULT_SHOULD_NOT_LEAK_8899",
  fileContent: "RAW_FILE_CONTENT_SHOULD_NOT_LEAK_6602",
  batchReason: "RAW_BATCH_REASON_SHOULD_NOT_LEAK_3177",
} as const;

export interface FakeAutomationState {
  dir: string;
  events: Record<string, unknown>[];
  listeners: Set<(event: unknown) => void>;
  token: string | null;
  providerSettings: Record<string, unknown>;
  review: Record<string, unknown>;
}

export interface FakeAutomationFixture {
  dir: string;
  stateDir: string;
  state: FakeAutomationState;
  token: string;
  controlCalls: string[];
  logs: string[];
  server: ReturnType<typeof createAutomationServer>;
  emit(event: Record<string, unknown>): void;
  stop(): Promise<void>;
  cleanup(): void;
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
    projectId: "proj-mcp",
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

export function createFakeAutomationState(): FakeAutomationState {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-mcp-fixture-"));
  const S = MCP_FIXTURE_SECRETS;
  const R = MCP_FIXTURE_RAW;
  const events: Record<string, unknown>[] = [
    makeEvent(
      "runtime.started",
      {
        runtimeId: "runtime-1",
        contractVersion: "2.0.0",
        platform: process.platform,
        nodeVersion: process.version,
        pid: process.pid,
      },
      0,
      { taskId: null },
    ),
    makeEvent(
      "run.started",
      {
        objective: `objective ${S.user}`,
        policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
      },
      1,
      { runId: "run-1" },
    ),
    makeEvent(
      "user.message",
      { text: `user message ${R.userMessage} ${S.user}`, textHash: "d".repeat(64), bytes: 42 },
      2,
      { runId: "run-1" },
    ),
    makeEvent(
      "provider.started",
      {
        providerId: "openai-compatible",
        model: "mock-model",
        requestHash: "e".repeat(64),
        promptBytes: 10,
        estimatedTokens: 4,
        messageCount: 1,
        toolsProvided: 3,
        iteration: 1,
        batchId: "batch-1",
        batchIndex: 0,
        batchCount: 1,
        toolCallCount: 1,
      },
      3,
      { runId: "run-1" },
    ),
    makeEvent(
      "provider.message_completed",
      {
        providerId: "openai-compatible",
        model: "mock-model",
        requestHash: "e".repeat(64),
        messageHash: "f".repeat(64),
        text: `provider body ${R.providerBody} ${S.provider} Bearer abcdefghijklmnop`,
        textBytes: 99,
        frameCount: 2,
        finishReason: "tool_call",
      },
      4,
      { runId: "run-1" },
    ),
    makeEvent(
      "tool.proposed",
      {
        toolCallId: "tool-1",
        providerToolCallId: "provider-tool-1",
        origin: "provider",
        toolName: "write",
        proposalHash: "b".repeat(64),
        proposalRef: "proposal-1",
        targetPath: "target.txt",
        baseContentHash: "a".repeat(64),
        argumentsBytes: 64,
        arguments: { path: "target.txt", content: `raw tool argument ${R.toolArgument} ${S.user}` },
        batchId: "batch-1",
        batchIndex: 0,
        batchCount: 1,
        toolCallCount: 1,
      },
      5,
      { runId: "run-1" },
    ),
    makeEvent(
      "tool.approval_requested",
      {
        toolCallId: "tool-1",
        proposalHash: "b".repeat(64),
        summary: `write target.txt ${S.user}`,
        expiresAt: null,
      },
      6,
      { runId: "run-1" },
    ),
    makeEvent(
      "tool.failed",
      {
        toolCallId: "tool-1",
        commandId: "cmd-2",
        toolName: "write",
        proposalHash: "b".repeat(64),
        error: {
          code: "TOOL_FAILED",
          message: `tool failure ${S.error} api_key=${S.error}`,
          retryable: false,
        },
        sideEffectPossible: false,
        stage: "apply",
      },
      7,
      { runId: "run-1" },
    ),
    makeEvent(
      "provider.failed",
      {
        requestHash: "e".repeat(64),
        error: {
          code: "PROVIDER_FAILED",
          message: `provider failure ${S.provider} Authorization: Bearer abcdefghijklmnop`,
          retryable: false,
          details: {
            reason: `rate limit ${S.error}`,
            status: 401,
            toolCallId: "tool-1",
            providerToolCallId: "provider-tool-1",
            toolName: "write",
            batchId: "batch-1",
            batchIndex: 0,
            batchCount: 1,
            toolCallCount: 1,
          },
        },
      },
      8,
      { runId: "run-1" },
    ),
    makeEvent(
      "run.failed",
      {
        error: {
          code: "PROVIDER_FAILED",
          message: `run failure ${S.error} https://user:${S.settings}@provider.test/v1?api_key=${S.settings}`,
          retryable: false,
          details: { reason: "failed", status: 500 },
        },
      },
      9,
      { runId: "run-1" },
    ),
    makeEvent(
      "tool.result_projected",
      {
        toolCallId: "tool-1",
        providerToolCallId: "provider-tool-1",
        toolName: "write",
        status: "ok",
        originalHash: "1".repeat(64),
        projectionHash: "2".repeat(64),
        originalBytes: 100,
        projectionBytes: 50,
        truncated: false,
        redactions: ["secret"],
        summary: `raw tool result ${R.toolResult}`,
      },
      10,
      { runId: "run-1" },
    ),
    makeEvent(
      "future.secret_event",
      { secret: S.user, raw: R.providerBody },
      11,
      { runId: null },
    ),
  ];
  return {
    dir,
    events,
    listeners: new Set(),
    token: null,
    providerSettings: {
      configured: true,
      saved: true,
      credentialStatus: "stored",
      keychainAvailable: true,
      provider: {
        label: `label ${S.settings}`,
        providerId: "openai-compatible",
        baseUrl: `https://user:${S.settings}@provider.test/v1?api_key=${S.settings}#frag`,
        model: "mock-model",
        networkEnabled: true,
        allowLoopbackHttp: false,
        allowPrivateNetwork: false,
      },
    },
    review: {
      toolCallId: "tool-1",
      runId: "run-1",
      toolName: "write",
      targetPath: "target.txt",
      baseContentHash: "a".repeat(64),
      postContentHash: "b".repeat(64),
      source: "runtime-host",
      note: `review note ${S.review}`,
      before: {
        text: `before ${R.fileContent} ${S.review}`,
        hash: "a".repeat(64),
        bytes: 128,
        missing: false,
      },
      after: {
        text: `after ${R.fileContent} ${S.review}`,
        hash: "b".repeat(64),
        bytes: 128,
        missing: false,
      },
      diff: {
        source: "recomputed",
        text: `-${R.fileContent}\n+${"x".repeat(70_000)}`,
        addedLines: 1,
        removedLines: 1,
        binary: false,
      },
    },
  };
}

function snapshotFor(state: FakeAutomationState): AutomationBackendSnapshot {
  let lastSeq = -1;
  for (const event of state.events) {
    const seq = event["seq"];
    if (typeof seq === "number" && seq > lastSeq) lastSeq = seq;
  }
  return {
    project: {
      root: state.dir,
      projectId: "proj-mcp",
      taskId: "main",
      branchId: "main",
      displayName: "mcp-fixture",
    },
    connection: {
      status: "ready",
      pid: process.pid,
      contractVersion: "2.0.0",
      protocolVersion: "2.0",
      headSeq: lastSeq,
      sessionId: "session-1",
      lastError: `connection note ${MCP_FIXTURE_SECRETS.error}`,
      lastExit: null,
      provider: {
        configured: true,
        providerId: "openai-compatible",
        model: "mock-model",
        transport: "http",
      },
    },
    backend: {
      backendPid: process.pid,
      backendBootId: "boot-1",
      startedAt: "2026-12-17T10:00:00.000Z",
      appVersion: "0.1.0",
      electronVersion: "45.4.1",
      nodeVersion: process.version,
    },
    task: {
      contractVersion: "2.0.0",
      projectId: "proj-mcp",
      taskId: "main",
      lastSeq,
      events: state.events,
      runs: [
        {
          runId: "run-1",
          objective: `objective ${MCP_FIXTURE_SECRETS.user}`,
          startedAt: "2026-12-17T10:00:00.000Z",
          phase: "failed",
          turnsCompleted: 2,
          cancelStage: null,
          error: {
            code: "PROVIDER_FAILED",
            message: `run failure ${MCP_FIXTURE_SECRETS.error}`,
            retryable: false,
          },
          lastSeq,
        },
      ],
      tools: {
        "tool-1": {
          toolCallId: "tool-1",
          providerToolCallId: "provider-tool-1",
          runId: "run-1",
          toolName: "write",
          targetPath: "target.txt",
          phase: "failed",
          proposalHash: "b".repeat(64),
          baseContentHash: "a".repeat(64),
          proposedSeq: 5,
          error: {
            code: "TOOL_FAILED",
            message: `tool failure ${MCP_FIXTURE_SECRETS.error}`,
            retryable: false,
          },
          projection: {
            toolCallId: "tool-1",
            providerToolCallId: "provider-tool-1",
            toolName: "write",
            status: "ok",
            originalHash: "1".repeat(64),
            projectionHash: "2".repeat(64),
            originalBytes: 100,
            projectionBytes: 50,
            truncated: false,
            redactions: ["secret"],
            summary: `raw tool result ${MCP_FIXTURE_RAW.toolResult}`,
          },
        },
      },
      pendingApprovals: [
        {
          toolCallId: "tool-pending",
          runId: "run-1",
          proposalHash: "c".repeat(64),
          summary: `approve ${MCP_FIXTURE_SECRETS.user}`,
          targetPath: "target.txt",
          toolName: "write",
          baseContentHash: "a".repeat(64),
          expiresAt: null,
          requestedSeq: 6,
        },
      ],
      unresolvedOutcomes: [],
      runtime: {
        runtimeId: "runtime-1",
        previousRuntimeId: null,
        restarted: false,
        recoveredTools: 0,
        unresolvedOutcomes: 0,
        platform: process.platform,
        nodeVersion: process.version,
        pid: process.pid,
      },
      duplicatesIgnored: 0,
      outOfOrderBuffered: 0,
      providerBatches: [
        {
          batchId: "batch-1",
          runId: "run-1",
          providerId: "openai-compatible",
          model: "mock-model",
          iteration: 1,
          requestHash: "e".repeat(64),
          callCount: 1,
          calls: [
            {
              order: 0,
              providerToolCallId: "provider-tool-1",
              toolName: "write",
              argumentsHash: "9".repeat(64),
              argumentsBytes: 64,
              runtimeToolCallId: "tool-1",
              status: "failed",
              resultStatus: null,
              errorCode: "TOOL_FAILED",
              errorReason: `batch reason ${MCP_FIXTURE_RAW.batchReason} ${MCP_FIXTURE_SECRETS.error}`,
            },
          ],
          status: "failed",
          failureCode: "TOOL_FAILED",
          failureReason: `batch failure ${MCP_FIXTURE_RAW.batchReason} ${MCP_FIXTURE_SECRETS.error}`,
        },
      ],
    },
  };
}

function createFakeBackend(state: FakeAutomationState): AutomationReadBackend {
  return {
    snapshot: () => snapshotFor(state),
    providerSettings: async () => state.providerSettings,
    getReview: async (toolCallId: string) => {
      if (toolCallId === "token-leak") {
        throw {
          code: "TOOL_NOT_FOUND",
          message: `review lookup failed token=${state.token ?? "none"} api_key=${MCP_FIXTURE_SECRETS.error}`,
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

function createFakeControl(controlCalls: string[]): AutomationControlBinding {
  const methods: AutomationControlBinding["methods"] = {};
  for (const name of [
    "startTask",
    "cancelRun",
    "decideTool",
    "executeTool",
    "reconcileTool",
    "restartSidecar",
  ]) {
    methods[name] = async () => {
      controlCalls.push(name);
      return sanitizeCommandOutcome({
        ok: true,
        commandId: "cmd-1",
        replayed: false,
        result: {
          runId: "run-1",
          status: "completed",
          secretField: MCP_FIXTURE_SECRETS.control,
        },
        error: null,
      });
    };
  }
  return { methods };
}

export interface StartFakeAutomationOptions {
  profile?: AutomationProfile;
  build?: { e2e: boolean };
  stateDir?: string;
  withControl?: boolean;
}

export async function startFakeAutomation(
  options: StartFakeAutomationOptions = {},
): Promise<FakeAutomationFixture> {
  const state = createFakeAutomationState();
  const stateDir = options.stateDir ?? path.join(state.dir, "state");
  const controlCalls: string[] = [];
  const logs: string[] = [];
  const profile = options.profile ?? "read-only";
  const server = createAutomationServer({
    stateDir,
    profile,
    build: options.build ?? { e2e: profile === "e2e" },
    adapter: "violette-automation-adapter-readonly",
    backend: createFakeBackend(state),
    control:
      profile === "e2e" || options.withControl === true
        ? createFakeControl(controlCalls)
        : null,
    log: line => logs.push(line),
  });
  await server.start();
  const paths = resolveAutomationPaths(stateDir);
  const token = fs.readFileSync(paths.tokenFile, "utf8").trim();
  state.token = token;
  return {
    dir: state.dir,
    stateDir,
    state,
    token,
    controlCalls,
    logs,
    server,
    emit: event => {
      state.events.push(event);
      for (const listener of [...state.listeners]) listener(event);
    },
    stop: async () => {
      await server.stop().catch(() => undefined);
    },
    cleanup: () => {
      fs.rmSync(state.dir, { recursive: true, force: true });
    },
  };
}
