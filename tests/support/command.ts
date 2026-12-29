/**
 * Shared support for the C5 command-tool verification cases (INT-CMD-*).
 *
 * The harness opens the real A1-A4 composition (buildRuntimeComposition) over
 * an external project/canon/blob layout. Deterministic behaviour comes only
 * from an offline loopback HTTP provider (real OpenAI-compatible adapter) or
 * an injected deterministic CommandExecutorPort; no product runtime is
 * substituted and no network egress leaves loopback.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_2_1_0,
  LATEST_CONTRACT_VERSION,
  type AgentLoopOptions,
  type AgentLoopResult,
  type CommandResultSummary,
  type CommandStreamSummary,
  type ContractVersion,
  type DecisionResult,
  type EventEnvelope,
  type ProviderFrame,
  type ProviderPort,
  type ProviderRequest,
  type ProposalResult,
  type ReconcileResult,
  type StreamFrame,
  type ToolExecuteResult,
  type ToolName,
} from "@violette/contracts";

export const COMMAND_VERSION: ContractVersion = CONTRACT_VERSION_2_1_0;
export const LEGACY_VERSION: ContractVersion = CONTRACT_VERSION;
export const COMMAND_PROJECT_ID = "cmd-verification-project";
export const COMMAND_TASK_ID = "cmd-verification-task";
export const COMMAND_BRANCH_ID = "main";
export const COMMAND_TASK_ID_B = "cmd-verification-task-b";
export const COMMAND_BRANCH_ID_B = "main-b";

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The latest contract version negotiated by the app (2.1.0). */
export function latestContractVersion(): string {
  return LATEST_CONTRACT_VERSION;
}

export async function waitForCondition<T>(
  probe: () => Promise<T | null | undefined> | T | null | undefined,
  label: string,
  timeoutMs = 30_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value as T;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await delay(intervalMs);
  }
}

// ---------------------------------------------------------------------------
// Event helpers (loose projection: payload fields stay readable in assertions)
// ---------------------------------------------------------------------------

export interface LooseEvent {
  seq: number;
  eventId: string;
  type: string;
  runId: string | null;
  taskId: string | null;
  projectId: string;
  schemaVersion: string;
  payload: Record<string, any>;
  canonRef: { branchId: string; rowIndex: number };
  [key: string]: unknown;
}

export function asEvents(events: readonly unknown[]): LooseEvent[] {
  return events as unknown as LooseEvent[];
}

export function eventsOfType(
  events: readonly unknown[],
  type: string,
): LooseEvent[] {
  return asEvents(events).filter((event) => event.type === type);
}

export function eventIndexOf(
  events: readonly unknown[],
  predicate: (event: LooseEvent) => boolean,
): number {
  return asEvents(events).findIndex(predicate);
}

export function assertSeqContiguous(events: readonly LooseEvent[]): void {
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    assert.ok(event !== undefined, `event ${index} is missing`);
    assert.equal(event.seq, index, `event ${index} has a non-contiguous seq`);
    assert.equal(event.canonRef.rowIndex, index, `event ${index} seq/canonRef mismatch`);
  }
}

export function assertNoDuplicateEventIds(events: readonly LooseEvent[]): void {
  const ids = new Set<string>();
  for (const event of events) {
    assert.equal(ids.has(event.eventId), false, `duplicate eventId ${event.eventId}`);
    ids.add(event.eventId);
  }
}

/** A run-work event type is provider.*, tool.*, or run.*. */
export function isRunWorkEvent(type: string): boolean {
  return /^(provider|tool|run)\./.test(type);
}

// ---------------------------------------------------------------------------
// Project/canon/blob layout
// ---------------------------------------------------------------------------

export interface CommandCompositionDirs {
  root: string;
  projectRoot: string;
  storageRoot: string;
  canonDir: string;
  blobDir: string;
}

export async function commandDirsFor(
  root: string,
  projectRoot: string,
): Promise<CommandCompositionDirs> {
  const dirs: CommandCompositionDirs = {
    root,
    projectRoot,
    storageRoot: path.join(root, "storage"),
    canonDir: path.join(root, "canon"),
    blobDir: path.join(root, "blobs"),
  };
  await mkdir(dirs.projectRoot, { recursive: true });
  await mkdir(dirs.storageRoot, { recursive: true });
  await mkdir(dirs.canonDir, { recursive: true });
  await mkdir(dirs.blobDir, { recursive: true });
  return dirs;
}

export async function prepareCommandDirs(
  root: string,
  files: Record<string, string> = {},
): Promise<CommandCompositionDirs> {
  const dirs = await commandDirsFor(root, path.join(root, "project"));
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(dirs.projectRoot, ...relative.split("/"));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }
  return dirs;
}

// ---------------------------------------------------------------------------
// Deterministic loopback HTTP provider (real OpenAI-compatible adapter)
// ---------------------------------------------------------------------------

export interface ProviderToolCallSpec {
  id: string;
  name: string;
  arguments: unknown;
}

export interface ProviderTurnSpec {
  text?: string;
  chunkSize?: number;
  toolCalls?: ProviderToolCallSpec[];
}

export interface ProviderRequestInfo {
  callIndex: number;
  body: Record<string, unknown>;
  messages: Array<Record<string, any>>;
  userText: string;
  authorizationPresent: boolean;
}

export type ProviderResponseScript = (
  request: ProviderRequestInfo,
) => ProviderTurnSpec | Promise<ProviderTurnSpec>;

export interface LoopbackProviderServer {
  baseUrl: string;
  requests: ProviderRequestInfo[];
  waitForCallCount(count: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

function sseWrite(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function lastUserText(messages: Array<Record<string, any>>): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && message["role"] === "user" && typeof message["content"] === "string") {
      return message["content"] as string;
    }
  }
  return "";
}

/**
 * Starts an offline OpenAI-compatible SSE provider on 127.0.0.1. The handler
 * observes each request (including the real ephemeral tool projection) and
 * returns deterministic text and/or tool-call frames.
 */
export async function startLoopbackProvider(
  script: ProviderResponseScript | readonly ProviderTurnSpec[],
): Promise<LoopbackProviderServer> {
  const requests: ProviderRequestInfo[] = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      void (async () => {
        let body: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          body = {};
        }
        const rawMessages = Array.isArray(body["messages"]) ? body["messages"] : [];
        const messages = rawMessages.filter(
          (entry): entry is Record<string, any> =>
            typeof entry === "object" && entry !== null,
        );
        const info: ProviderRequestInfo = {
          callIndex: requests.length,
          body,
          messages,
          userText: lastUserText(messages),
          authorizationPresent:
            typeof req.headers.authorization === "string" &&
            req.headers.authorization.length > 0,
        };
        requests.push(info);
        let turn: ProviderTurnSpec;
        try {
          turn = Array.isArray(script)
            ? (script[Math.min(info.callIndex, script.length - 1)] ?? {})
            : await (script as ProviderResponseScript)(info);
        } catch {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("provider script failed");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        if (typeof turn.text === "string" && turn.text.length > 0) {
          const chunkSize = Math.max(1, Math.floor(turn.chunkSize ?? 7));
          const points = Array.from(turn.text);
          sseWrite(res, { choices: [{ index: 0, delta: { role: "assistant" } }] });
          for (let index = 0; index < points.length; index += chunkSize) {
            sseWrite(res, {
              choices: [
                {
                  index: 0,
                  delta: { content: points.slice(index, index + chunkSize).join("") },
                },
              ],
            });
          }
        }
        if (Array.isArray(turn.toolCalls) && turn.toolCalls.length > 0) {
          const wireCalls = turn.toolCalls.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.arguments ?? {}),
            },
          }));
          sseWrite(res, { choices: [{ index: 0, delta: { tool_calls: wireCalls } }] });
          sseWrite(res, {
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          });
        } else {
          sseWrite(res, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        }
        res.write("data: [DONE]\n\n");
        res.end();
      })().catch(() => {
        try {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("provider script failed");
        } catch {
          // response already ended
        }
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("loopback command provider did not bind a loopback port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async waitForCallCount(count: number, timeoutMs = 15_000): Promise<void> {
      await waitForCondition(
        () => (requests.length >= count ? true : null),
        `provider call ${count}`,
        timeoutMs,
      );
    },
    async close(): Promise<void> {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface HttpProviderHostConfig {
  config: {
    providerId: string;
    model: string;
    transport: "http";
    baseUrl: string;
    credential: { kind: "secret-ref"; handle: string };
    maxOutputBytes: number;
  };
  networkEnabled: true;
  allowLoopbackHttp: true;
  timeoutMs: number;
}

export function loopbackProviderConfig(baseUrl: string): HttpProviderHostConfig {
  return {
    config: {
      providerId: "cmd-verification-http",
      model: "deterministic-command",
      transport: "http",
      baseUrl,
      credential: { kind: "secret-ref", handle: "cmd-verification-provider" },
      maxOutputBytes: 65_536,
    },
    networkEnabled: true,
    allowLoopbackHttp: true,
    timeoutMs: 30_000,
  };
}

// ---------------------------------------------------------------------------
// Deterministic in-process scripted provider (explicit runAgentLoop calls)
// ---------------------------------------------------------------------------

export interface TestScriptedTurn {
  text?: string;
  toolCall?: { providerToolCallId: string; toolName: ToolName; arguments: unknown };
  toolCalls?: Array<{ providerToolCallId: string; toolName: ToolName; arguments: unknown }>;
  gateAfterDelta?: number;
}

export class TestScriptedProvider implements ProviderPort {
  readonly providerId = "cmd-verification-scripted";
  readonly model = "scripted-1";
  readonly calls: ProviderRequest[] = [];
  private readonly turns: readonly TestScriptedTurn[];
  private index = 0;
  private gate: { promise: Promise<void>; release: () => void } | null = null;

  constructor(turns: readonly TestScriptedTurn[]) {
    this.turns = turns;
  }

  get config() {
    return {
      providerId: this.providerId,
      model: this.model,
      transport: "fake" as const,
      maxOutputBytes: 65_536,
    };
  }

  releaseGate(): void {
    this.gate?.release();
    this.gate = null;
  }

  async *stream(
    request: ProviderRequest,
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrame> {
    this.calls.push(request);
    const turn = this.turns[Math.min(this.index, this.turns.length - 1)] ?? {};
    this.index += 1;
    if (options.signal.aborted) {
      throw new Error("provider aborted");
    }
    if (typeof turn.text === "string" && turn.text.length > 0) {
      const chunks = turn.text.match(/.{1,7}/gu) ?? [turn.text];
      if (turn.gateAfterDelta !== undefined) {
        let release!: () => void;
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        this.gate = { promise, release };
      }
      let emitted = 0;
      for (const chunk of chunks) {
        if (options.signal.aborted) throw new Error("provider aborted");
        emitted += 1;
        yield { type: "delta", text: chunk };
        if (turn.gateAfterDelta === emitted && this.gate !== null) {
          await this.gate.promise;
        }
        if (options.signal.aborted) throw new Error("provider aborted");
      }
      yield { type: "completed", message: turn.text, frameCount: emitted };
      return;
    }
    const calls = turn.toolCalls ?? (turn.toolCall === undefined ? [] : [turn.toolCall]);
    if (calls.length > 0) {
      for (const call of calls) {
        if (options.signal.aborted) throw new Error("provider aborted");
        yield {
          type: "tool_call",
          toolCall: {
            providerToolCallId: call.providerToolCallId,
            toolName: call.toolName,
            arguments: call.arguments,
          },
          frameCount: 0,
        };
      }
      return;
    }
    yield { type: "completed", message: "", frameCount: 0 };
  }
}

// ---------------------------------------------------------------------------
// Command summary / deterministic executor helpers
// ---------------------------------------------------------------------------

export function shellNameForPlatform(): "cmd.exe" | "sh" {
  return process.platform === "win32" ? "cmd.exe" : "sh";
}

export interface CommandStreamSpec {
  data?: string | Buffer;
  totalBytes?: number;
  truncated?: boolean;
}

export async function putCommandStream(
  request: any,
  spec: CommandStreamSpec | undefined,
): Promise<CommandStreamSummary> {
  const data = spec?.data;
  if (data === undefined) {
    return { blob: null, totalBytes: spec?.totalBytes ?? 0, truncated: spec?.truncated ?? false };
  }
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  const stored = await request.blobs.put(new Uint8Array(bytes));
  return {
    blob: {
      ref: String(stored.ref),
      bytes: typeof stored.bytes === "number" ? stored.bytes : bytes.length,
      hash: typeof stored.hash === "string" && stored.hash.length > 0 ? stored.hash : String(stored.ref),
    },
    totalBytes: spec?.totalBytes ?? bytes.length,
    truncated: spec?.truncated ?? false,
  };
}

export interface CommandSummarySpec {
  exitCode?: number | null;
  signal?: string | null;
  durationMs?: number;
  timeout?: boolean;
  termination?: CommandResultSummary["termination"];
  stdout?: CommandStreamSpec;
  stderr?: CommandStreamSpec;
  cwd?: string;
  timeoutMs?: number;
  shell?: "cmd.exe" | "sh";
}

export async function buildCommandSummary(
  request: any,
  spec: CommandSummarySpec = {},
): Promise<CommandResultSummary> {
  const termination = spec.termination ?? "exited";
  const stdout = await putCommandStream(request, spec.stdout);
  const stderr = await putCommandStream(request, spec.stderr);
  return {
    cwd: spec.cwd ?? request.arguments.cwd,
    timeoutMs: spec.timeoutMs ?? request.arguments.timeoutMs,
    shell: spec.shell ?? shellNameForPlatform(),
    exitCode: spec.exitCode === undefined ? (termination === "exited" ? 0 : null) : spec.exitCode,
    signal: spec.signal ?? null,
    durationMs: spec.durationMs ?? 7,
    timeout: spec.timeout ?? termination === "timed_out",
    termination,
    stdout,
    stderr,
  };
}

export function finishedOutcome(
  request: any,
  summary: CommandResultSummary,
): Record<string, unknown> {
  return {
    scope: request.scope,
    status: "finished",
    targetPath: request.arguments.cwd,
    command: summary,
    error: null,
    sideEffectPossible: true,
    stage: null,
    outcomeUnknownReason: null,
  };
}

export function failedOutcome(
  request: any,
  error: { code: string; message: string; retryable?: boolean },
  summary: CommandResultSummary | null,
  options: { stage?: "pre_start" | "post_start"; sideEffectPossible?: boolean } = {},
): Record<string, unknown> {
  return {
    scope: request.scope,
    status: "failed",
    targetPath: request.arguments.cwd,
    command: summary,
    error: { retryable: false, ...error },
    sideEffectPossible: options.sideEffectPossible ?? true,
    stage: options.stage ?? "post_start",
    outcomeUnknownReason: null,
  };
}

export function outcomeUnknownOutcome(
  request: any,
  reason: "kill_failed" = "kill_failed",
): Record<string, unknown> {
  return {
    scope: request.scope,
    status: "outcome_unknown",
    targetPath: request.arguments.cwd,
    command: null,
    error: null,
    sideEffectPossible: true,
    stage: null,
    outcomeUnknownReason: reason,
  };
}

export type DeterministicExecutorHandler = (
  request: any,
) => Promise<Record<string, unknown>>;

export interface DeterministicExecutorPort {
  execute(request: any): Promise<Record<string, unknown>>;
  calls: any[];
}

export function createDeterministicExecutor(
  handler: DeterministicExecutorHandler,
): DeterministicExecutorPort {
  const calls: any[] = [];
  return {
    calls,
    async execute(request: any): Promise<Record<string, unknown>> {
      calls.push(request);
      return await handler(request);
    },
  };
}

/** Waits until the request's AbortSignal aborts (timeout/cancel). */
export function afterAbort(request: any): Promise<void> {
  return new Promise<void>((resolve) => {
    if (request.signal.aborted) {
      resolve();
      return;
    }
    request.signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

// ---------------------------------------------------------------------------
// Real A1-A4 composition wrapper
// ---------------------------------------------------------------------------

export interface CommandCompositionFaults {
  crashAt?: string;
  crash(point: string): never;
  isCrash(error: unknown): boolean;
}

export interface CommandCancelResult {
  stage: "provider" | "approval" | "idle" | "tool";
  seq: number;
  replayed?: boolean;
}

export interface CommandRuntimeCore {
  startTask(input: {
    objective: string;
    message: string;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<{ runId: string; seq: number }>;
  propose(input: {
    toolName: ToolName;
    args: unknown;
    commandId?: string;
    providerToolCallId?: string | null;
    contractVersion?: ContractVersion;
  }): Promise<ProposalResult>;
  decide(input: {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId?: string | null;
    reason?: string | null;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<DecisionResult>;
  execute(input: {
    toolCallId: string;
    proposalHash: string;
    commandId?: string;
    contractVersion?: ContractVersion;
    signal?: AbortSignal;
  }): Promise<ToolExecuteResult>;
  cancel(input?: {
    reason?: string | null;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<CommandCancelResult>;
  reconcile(input: {
    toolCallId: string;
    resolution: "applied" | "not_applied";
    decisionId: string;
    note?: string | null;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<ReconcileResult>;
  appendSessionSummary(input: {
    summary: string;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<{ seq: number }>;
  completeRun(): Promise<{ seq: number }>;
  runAgentLoop(
    provider?: ProviderPort,
    options?: AgentLoopOptions,
  ): Promise<AgentLoopResult>;
  startTurn(
    provider: ProviderPort,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  events(): Promise<readonly EventEnvelope[]>;
  streamFrames(): readonly StreamFrame[];
  verifyCanon(): Promise<{ ok: boolean; rows?: number; [key: string]: unknown }>;
  toolState(toolCallId: string): string | null;
  runState(): string;
  runId(): string | null;
  unresolvedToolCallIds(): readonly string[];
  dispose(): Promise<void>;
}

export interface OpenedCommandRuntime {
  dirs: CommandCompositionDirs;
  core: CommandRuntimeCore;
  runtime: { dispose?: () => Promise<void>; [key: string]: unknown };
  provider: LoopbackProviderServer | null;
  projectId: string;
  taskId: string;
  branchId: string;
  events(): Promise<LooseEvent[]>;
  rawEvents(): Promise<readonly EventEnvelope[]>;
  frames(): readonly StreamFrame[];
  verifyCanon(): Promise<{ ok: boolean; rows?: number; [key: string]: unknown }>;
  readCanonText(): Promise<string>;
  readBlob(ref: string): Promise<Buffer>;
  dispose(): Promise<void>;
}

export interface OpenCommandRuntimeOptions {
  dir: string;
  dirs?: CommandCompositionDirs;
  files?: Record<string, string>;
  projectId?: string;
  taskId?: string;
  branchId?: string;
  providerScript?: ProviderResponseScript | readonly ProviderTurnSpec[] | null;
  commandExecutor?: DeterministicExecutorPort | Record<string, unknown> | null;
  faults?: CommandCompositionFaults | null;
  reconcilePolicy?: "hash_if_decisive" | "always_ask";
  interruptNonTerminalRunsOnInit?: boolean;
  retainFromSeq?: number;
  sizeWarningBytes?: number;
}

interface BuildRuntimeCompositionModule {
  buildRuntimeComposition(options?: Record<string, unknown>): {
    composition: {
      open(config: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    state?: unknown;
    streams?: unknown;
  };
}

let compositionModulePromise: Promise<BuildRuntimeCompositionModule> | null = null;

/**
 * Load the built real-composition bundle at runtime by path. A static package
 * import would require skeleton-composition's emitted declaration tree during
 * `npm run typecheck`, before `npm run build` has produced it.
 */
async function loadCompositionModule(): Promise<BuildRuntimeCompositionModule> {
  if (compositionModulePromise === null) {
    const candidate = path.resolve(
      process.cwd(),
      "packages",
      "skeleton-composition",
      "dist",
      "index.js",
    );
    if (!existsSync(candidate)) {
      throw new Error(
        `real composition bundle is missing at ${candidate}; run \`npm run build\` first`,
      );
    }
    compositionModulePromise = import(pathToFileURL(candidate).href) as Promise<BuildRuntimeCompositionModule>;
  }
  return await compositionModulePromise;
}

export async function openCommandRuntime(
  options: OpenCommandRuntimeOptions,
): Promise<OpenedCommandRuntime> {
  const dirs =
    options.dirs ?? (await prepareCommandDirs(options.dir, options.files ?? {}));
  const projectId = options.projectId ?? COMMAND_PROJECT_ID;
  const taskId = options.taskId ?? COMMAND_TASK_ID;
  const branchId = options.branchId ?? COMMAND_BRANCH_ID;

  let provider: LoopbackProviderServer | null = null;
  let providerConfig: HttpProviderHostConfig | null = null;
  let secrets: { resolve(ref: unknown): Promise<string> } | null = null;
  if (options.providerScript !== undefined && options.providerScript !== null) {
    provider = await startLoopbackProvider(options.providerScript);
    providerConfig = loopbackProviderConfig(provider.baseUrl);
    secrets = {
      resolve: async () => "offline-verification-provider-key",
    };
  }

  const buildOptions: Record<string, unknown> = {
    reconcilePolicy: options.reconcilePolicy ?? "hash_if_decisive",
  };
  if (options.commandExecutor !== undefined && options.commandExecutor !== null) {
    buildOptions["commandExecutor"] = options.commandExecutor;
  }
  if (options.faults !== undefined && options.faults !== null) {
    buildOptions["faults"] = options.faults;
  }
  if (options.interruptNonTerminalRunsOnInit !== undefined) {
    buildOptions["interruptNonTerminalRunsOnInit"] = options.interruptNonTerminalRunsOnInit;
  }
  if (options.retainFromSeq !== undefined) {
    buildOptions["retainFromSeq"] = options.retainFromSeq;
  }
  if (options.sizeWarningBytes !== undefined) {
    buildOptions["sizeWarningBytes"] = options.sizeWarningBytes;
  }
  if (secrets !== null) {
    buildOptions["secrets"] = secrets;
  }

  const { composition } = (await loadCompositionModule()).buildRuntimeComposition(buildOptions);
  let runtime: Record<string, unknown>;
  try {
    runtime = await composition.open({
      storageRoot: dirs.storageRoot,
      canonDir: dirs.canonDir,
      blobDir: dirs.blobDir,
      projectRoot: dirs.projectRoot,
      scope: { projectId, taskId, branchId },
      repair: null,
      leaseOverride: null,
      provider: providerConfig,
      maxFrameBytes: 1024 * 1024,
      subscriptionQueue: 512,
    });
  } catch (error) {
    await provider?.close().catch(() => undefined);
    throw error;
  }
  const core = runtime["core"] as unknown as CommandRuntimeCore;
  const opened: OpenedCommandRuntime = {
    dirs,
    core,
    runtime,
    provider,
    projectId,
    taskId,
    branchId,
    async events(): Promise<LooseEvent[]> {
      return asEvents(await core.events());
    },
    rawEvents(): Promise<readonly EventEnvelope[]> {
      return core.events();
    },
    frames(): readonly StreamFrame[] {
      return core.streamFrames();
    },
    verifyCanon(): Promise<{ ok: boolean; rows?: number; [key: string]: unknown }> {
      return core.verifyCanon();
    },
    async readCanonText(): Promise<string> {
      return await readAllTextFiles(dirs.canonDir);
    },
    async readBlob(ref: string): Promise<Buffer> {
      return await readFile(path.join(dirs.blobDir, ref));
    },
    async dispose(): Promise<void> {
      await core.dispose().catch(() => undefined);
      const dispose = runtime["dispose"];
      if (typeof dispose === "function") {
        await (dispose as () => Promise<void>).call(runtime).catch(() => undefined);
      }
      await provider?.close().catch(() => undefined);
    },
  };
  return opened;
}

async function readAllTextFiles(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true });
  let text = "";
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      text += await readAllTextFiles(absolute);
    } else if (entry.isFile()) {
      text += await readFile(absolute, "utf8");
      text += "\n";
    }
  }
  return text;
}

// ---------------------------------------------------------------------------
// Convenience operations bound to one 2.1.0 run
// ---------------------------------------------------------------------------

export async function startCommandRun(
  runtime: OpenedCommandRuntime,
  input: { message: string; objective?: string; contractVersion?: ContractVersion } = {
    message: "run the command",
  },
): Promise<{ runId: string; seq: number }> {
  return await runtime.core.startTask({
    objective: input.objective ?? "C5 command verification",
    message: input.message,
    contractVersion: input.contractVersion ?? COMMAND_VERSION,
  });
}

export async function proposeCommand(
  runtime: OpenedCommandRuntime,
  args: { command: string; cwd?: string; timeoutMs?: number },
  contractVersion: ContractVersion = COMMAND_VERSION,
): Promise<ProposalResult> {
  return await runtime.core.propose({
    toolName: "command",
    args,
    contractVersion,
  });
}

export async function approveTool(
  runtime: OpenedCommandRuntime,
  toolCallId: string,
  proposalHash: string,
  contractVersion: ContractVersion = COMMAND_VERSION,
): Promise<DecisionResult> {
  return await runtime.core.decide({
    toolCallId,
    proposalHash,
    decision: "approve",
    contractVersion,
  });
}

export async function denyTool(
  runtime: OpenedCommandRuntime,
  toolCallId: string,
  proposalHash: string,
  contractVersion: ContractVersion = COMMAND_VERSION,
): Promise<DecisionResult> {
  return await runtime.core.decide({
    toolCallId,
    proposalHash,
    decision: "deny",
    contractVersion,
  });
}

export async function executeTool(
  runtime: OpenedCommandRuntime,
  toolCallId: string,
  proposalHash: string,
  options: { commandId?: string; contractVersion?: ContractVersion; signal?: AbortSignal } = {},
): Promise<ToolExecuteResult> {
  return await runtime.core.execute({
    toolCallId,
    proposalHash,
    ...(options.commandId === undefined ? {} : { commandId: options.commandId }),
    contractVersion: options.contractVersion ?? COMMAND_VERSION,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

export async function proposeApproveCommand(
  runtime: OpenedCommandRuntime,
  args: { command: string; cwd?: string; timeoutMs?: number },
): Promise<{ toolCallId: string; proposalHash: string; proposal: ProposalResult }> {
  const proposal = await proposeCommand(runtime, args);
  assert.equal(proposal.state, "awaiting_approval");
  await approveTool(runtime, proposal.toolCallId, proposal.proposalHash);
  return {
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
  };
}

/**
 * Extract the text content of tool-role messages in one recorded provider
 * request. This is the ephemeral projection the model sees.
 */
export function toolMessageContents(request: ProviderRequestInfo): string[] {
  const contents: string[] = [];
  for (const message of request.messages) {
    if (message["role"] === "tool" && typeof message["content"] === "string") {
      contents.push(message["content"] as string);
    }
  }
  return contents;
}

export function toolCallNamesInRequest(request: ProviderRequestInfo): string[] {
  const names: string[] = [];
  for (const message of request.messages) {
    const toolCalls = message["tool_calls"];
    if (!Array.isArray(toolCalls)) continue;
    for (const call of toolCalls) {
      const fn = (call as Record<string, unknown>)["function"];
      if (typeof fn === "object" && fn !== null) {
        const name = (fn as Record<string, unknown>)["name"];
        if (typeof name === "string") names.push(name);
      }
    }
  }
  return names;
}
