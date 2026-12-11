import type {
  CanonVerifyResult,
  CompileBudget,
  CompileRequest,
  CompileResult,
  DecisionResult,
  DurableEventDraft,
  EventEnvelope,
  EventPayloads,
  EventType,
  IdFactory,
  NovaError,
  ProposalCore,
  ProposalResult,
  ProviderMessage,
  ProviderPort,
  ProviderRequest,
  ReconcileResult,
  RunPolicy,
  RunState,
  SelectionInput,
  StreamFrame,
  ToolArguments,
  ToolExecuteResult,
  ToolFinishedPayload,
  ToolName,
  ToolOutcomeUnknownPayload,
  ToolStartedPayload,
  ToolState,
  UnresolvedSideEffect,
} from "@novaade/contracts";
import {
  CONTRACT_VERSION,
  RACE_DOCTRINE,
  admitCommand,
  applyRunEvent,
  applyToolEvent,
  buildEventDraft,
  canonicalJson,
  cryptoIdFactory,
  isMutatingTool,
  isNovaError,
  isProviderAbortError,
  isSha256Hex,
  isTerminalRunState,
  isToolName,
  normalizeProjectPath,
  novaError,
  sha256Hex,
  utf8ByteLength,
  type CommandType,
  type StoredProposal,
} from "@novaade/contracts";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  FsAudit,
  SimulatedCrash,
  maybeCrash,
  type CrashPoint,
} from "./fs-audit.ts";
import { JsonlCanon } from "./canon.ts";
import { DurableTransport } from "./transport.ts";
import { BlobStore } from "./blob-store.ts";
import { ToolFileMutator, ToolProtocolFailure } from "./file-mutator.ts";
import { ReferenceCompiler } from "./compiler.ts";
import type {
  CancelResult,
  CompileInput,
  CompleteRunResult,
  TaskResult,
  TurnResult,
} from "../kit/target.ts";

export type ReconcilePolicy = "hash_if_decisive" | "always_ask";

export interface ReferenceSystemOptions {
  dir: string;
  projectId: string;
  taskId: string;
  branchId?: string;
  audit?: FsAudit;
  clock?: () => string;
  ids?: IdFactory;
  crashAt?: CrashPoint;
  retainFromSeq?: number;
  reconcilePolicy?: ReconcilePolicy;
}

interface ToolRecord {
  toolCallId: string;
  toolName: ToolName;
  proposalHash: string;
  proposalRef: string;
  targetPath: string;
  baseContentHash: string | null;
  state: ToolState;
  seq: number;
  commandId: string | null;
  started: ToolStartedPayload | null;
  postContentHash: string | null;
  unknownEventId: string | null;
  approvalId: string | null;
  proposal: StoredProposal | null;
}

interface LedgerRecord {
  commandId: string;
  commandType: CommandType;
  toolCallId: string | null;
  state: "in_progress" | "completed";
  outcome: "succeeded" | "failed" | "unknown" | null;
  result: unknown;
  error: NovaError | null;
}

interface EmitContext {
  taskId?: string | null;
  runId?: string | null;
  commandId?: string | null;
  causationId?: string | null;
  correlationId?: string | null;
}

interface CommandRun<T> {
  value: T;
  replayed: boolean;
}

const DEFAULT_POLICY: RunPolicy = { approvalMode: "all", maxOutputBytes: 64 * 1024 };

/**
 * Reference runtime used by the conformance kit. It is intentionally small and
 * storage-backed, but it is NOT the production runtime: no Theia, no JSON-RPC
 * process, no real provider transport.
 */
export class ReferenceSystem {
  readonly root: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly branchId: string;

  private readonly audit: FsAudit;
  private readonly clock: () => string;
  private readonly ids: IdFactory;
  private readonly crashAt: CrashPoint | undefined;
  private readonly reconcilePolicy: ReconcilePolicy;
  private readonly canon: JsonlCanon;
  private readonly transport: DurableTransport;
  private readonly blobs: BlobStore;
  private readonly mutator: ToolFileMutator;
  private readonly compiler = new ReferenceCompiler();

  private readonly tools = new Map<string, ToolRecord>();
  private readonly ledger = new Map<string, LedgerRecord>();
  private readonly unresolved = new Map<string, UnresolvedSideEffect>();
  private rawEvents: EventEnvelope[] = [];

  private runId: string | null = null;
  private runLifecycle: RunState = "idle";
  private runPolicy: RunPolicy = DEFAULT_POLICY;
  private turnsCompleted = 0;
  private lastSeq = -1;
  private lastCancelReason: string | null = null;
  private cancelRequestedEmitted = false;
  private frames: StreamFrame[] = [];
  private activeTurn: { controller: AbortController; requestHash: string } | null = null;
  private executing: Promise<unknown> | null = null;
  private initialized = false;
  private crashed = false;
  private isDisposed = false;

  constructor(options: ReferenceSystemOptions) {
    this.root = resolve(options.dir);
    this.projectId = options.projectId;
    this.taskId = options.taskId;
    this.branchId = options.branchId ?? "main";
    this.audit = options.audit ?? new FsAudit();
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.ids = options.ids ?? cryptoIdFactory;
    this.crashAt = options.crashAt;
    this.reconcilePolicy = options.reconcilePolicy ?? "hash_if_decisive";

    this.canon = new JsonlCanon({
      dir: join(this.root, ".novaade", "canon"),
      branchId: this.branchId,
      audit: this.audit,
      clock: this.clock,
    });
    this.transport = new DurableTransport(this.canon, {
      retainFromSeq: options.retainFromSeq ?? 0,
    });
    this.blobs = new BlobStore(this.root, this.audit);
    this.mutator = new ToolFileMutator({
      projectRoot: this.root,
      blobs: this.blobs,
      audit: this.audit,
      crashAt: options.crashAt,
    });
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  canonFilePath(): string {
    return this.canon.filePath;
  }

  auditEntries(): readonly import("./fs-audit.ts").FsAuditEntry[] {
    return this.audit.entries;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.assertLive();
    await mkdir(this.root, { recursive: true });
    await mkdir(join(this.root, ".novaade", "canon"), { recursive: true });
    await this.blobs.init();
    await this.canon.init();

    const existing = await this.canon.readAll();
    for (const event of existing) this.applyEvent(event);

    const previousRuntimeId = findPreviousRuntimeId(existing);
    const recoveredTools = [...this.tools.values()].filter(
      (tool) => tool.state === "executing",
    ).length;

    if (existing.length === 0) {
      await this.emit(
        "runtime.started",
        {
          runtimeId: this.ids.next(),
          contractVersion: CONTRACT_VERSION,
          platform: platformName(),
          nodeVersion: process.version,
          pid: process.pid,
        },
        { taskId: null, runId: null },
      );
    } else {
      await this.emit(
        "runtime.restarted",
        {
          runtimeId: this.ids.next(),
          previousRuntimeId,
          recoveredTools,
          unresolvedOutcomes: this.unresolved.size,
        },
        { taskId: null, runId: null },
      );
    }

    await this.recover();
    this.initialized = true;
  }

  // ------------------------------------------------------------------ run

  async startTask(input: {
    objective: string;
    message: string;
    commandId?: string;
  }): Promise<TaskResult> {
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    const cached = this.completed<TaskResult>(commandId);
    if (cached !== null) return { ...cached, replayed: true };

    if (this.runId !== null && !isTerminalRunState(this.runLifecycle)) {
      throw novaError("RUN_ALREADY_ACTIVE", "a run is already active for this task");
    }
    if (input.objective.length === 0 || input.message.length === 0) {
      throw novaError("INVALID_PARAMS", "objective and message are required");
    }

    const runId = this.ids.next();
    const { value, replayed } = await this.runCommand<TaskResult>(
      {
        commandId,
        commandType: "command.task.start",
        toolCallId: null,
        handler: async () => {
          await this.emit(
            "run.started",
            { objective: input.objective, policy: DEFAULT_POLICY },
            { runId, commandId },
          );
          await this.emit(
            "user.message",
            {
              text: input.message,
              textHash: sha256Hex(Buffer.from(input.message, "utf8")),
              bytes: utf8ByteLength(input.message),
            },
            { runId, commandId },
          );
          return {
            result: { runId, seq: this.lastSeq, replayed: false },
            outcome: "succeeded",
          };
        },
      },
      { runId: null },
    );
    return { ...value, replayed };
  }

  async cancel(input: {
    reason?: string | null;
    commandId?: string;
  } = {}): Promise<CancelResult> {
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    const cached = this.completed<CancelResult>(commandId);
    if (cached !== null) return { ...cached, replayed: true };

    if (this.runId === null) {
      throw novaError("RUN_NOT_FOUND", "no run to cancel");
    }
    if (isTerminalRunState(this.runLifecycle)) {
      return { stage: "idle", seq: this.lastSeq, replayed: true };
    }
    this.assertAdmitted("command.run.cancel");

    const reason = input.reason ?? null;
    this.lastCancelReason = reason;

    const { value, replayed } = await this.runCommand<CancelResult>(
      {
        commandId,
        commandType: "command.run.cancel",
        toolCallId: null,
        handler: async () => {
          if (this.activeTurn !== null) {
            await this.ensureCancelRequested(reason);
            this.activeTurn.controller.abort();
            return {
              result: { stage: "provider", seq: this.lastSeq, replayed: false },
              outcome: "succeeded",
            };
          }

          const wasExecuting = this.executing !== null;
          if (this.executing !== null) {
            await this.executing.catch(() => undefined);
          }

          await this.ensureCancelRequested(reason);
          const pending = [...this.tools.values()].filter(
            (tool) => tool.state === "awaiting_approval" || tool.state === "approved",
          );
          for (const tool of pending) {
            await this.emit(
              "tool.cancelled",
              {
                toolCallId: tool.toolCallId,
                stage: tool.state === "approved" ? "approved" : "proposed",
              },
              { commandId },
            );
          }
          const stage: CancelResult["stage"] = wasExecuting
            ? "tool"
            : pending.length > 0
              ? "approval"
              : "idle";
          await this.emit(
            "run.cancelled",
            { reason, stage, framesEmitted: 0 },
            { commandId },
          );
          return {
            result: { stage, seq: this.lastSeq, replayed: false },
            outcome: "succeeded",
          };
        },
      },
      { commandId },
    );
    return { ...value, replayed };
  }

  async completeRun(): Promise<CompleteRunResult> {
    await this.ensureReady();
    if (this.runId === null) throw novaError("RUN_NOT_FOUND", "no run to complete");
    if (this.unresolved.size > 0) {
      throw novaError(
        "RUN_HAS_UNRESOLVED_OUTCOMES",
        "cannot complete a run with unresolved side effects",
      );
    }
    if (this.runLifecycle !== "running") {
      throw novaError("ILLEGAL_TRANSITION", `cannot complete a run in state ${this.runLifecycle}`);
    }
    await this.emit("run.completed", { turnsCompleted: this.turnsCompleted }, {});
    return { seq: this.lastSeq, replayed: false };
  }

  // ---------------------------------------------------------------- tools

  async propose(input: {
    toolName: ToolName;
    args: ToolArguments;
    commandId?: string;
  }): Promise<ProposalResult> {
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    const cached = this.completed<ProposalResult>(commandId);
    if (cached !== null) return { ...cached, replayed: true };

    const toolName = input.toolName;
    if (!isToolName(toolName)) {
      throw novaError("TOOL_NOT_ALLOWED", `tool ${String(toolName)} is not part of the v1 surface`);
    }
    this.assertAdmitted("command.tool.propose", toolName);

    if (this.runId === null) throw novaError("RUN_NOT_FOUND", "no active run");
    const normalized = normalizeArguments(toolName, input.args);
    const core: ProposalCore = {
      kind: "novaade.tool-proposal",
      contractVersion: CONTRACT_VERSION,
      projectId: this.projectId,
      taskId: this.taskId,
      runId: this.runId,
      toolName,
      arguments: normalized.arguments,
      baseContentHash: normalized.baseContentHash,
    };
    const proposalHash = sha256Hex(canonicalJson(core));

    const toolCallId = this.ids.next();
    const stored: StoredProposal = {
      ...core,
      proposalHash,
      toolCallId,
      createdAt: this.clock(),
    };
    const proposalRef = (
      await this.blobs.put(Buffer.from(canonicalJson(stored), "utf8"))
    ).ref;

    const summary = `${toolName} ${normalized.arguments.path}`;
    const { value, replayed } = await this.runCommand<ProposalResult>(
      {
        commandId,
        commandType: "command.tool.propose",
        toolCallId,
        handler: async () => {
          await this.emit(
            "tool.proposed",
            {
              toolCallId,
              toolName,
              proposalHash,
              proposalRef,
              targetPath: normalized.arguments.path,
              baseContentHash: normalized.baseContentHash,
              argumentsBytes: utf8ByteLength(canonicalJson(normalized.arguments)),
            },
            { commandId },
          );
          await this.emit(
            "tool.approval_requested",
            { toolCallId, proposalHash, summary, expiresAt: null },
            { commandId },
          );
          const record = this.tools.get(toolCallId);
          return {
            result: {
              toolCallId,
              proposalHash,
              proposalRef,
              toolName,
              targetPath: normalized.arguments.path,
              state: record?.state ?? "awaiting_approval",
              seq: this.lastSeq,
              replayed: false,
            },
            outcome: "succeeded",
          };
        },
      },
      { commandId },
    );
    return { ...value, replayed };
  }

  async decide(input: {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId?: string | null;
    reason?: string | null;
    commandId?: string;
  }): Promise<DecisionResult> {
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    const cached = this.completed<DecisionResult>(commandId);
    if (cached !== null) return { ...cached, replayed: true };

    const tool = this.tools.get(input.toolCallId);
    if (tool === undefined) throw novaError("TOOL_NOT_FOUND", "unknown toolCallId");
    if (tool.proposalHash !== input.proposalHash) {
      throw novaError(
        "APPROVAL_MISMATCH",
        "approval does not match the exact proposal hash",
        { details: { expected: tool.proposalHash, received: input.proposalHash } },
      );
    }
    if (tool.state !== "awaiting_approval") {
      throw novaError("TOOL_NOT_APPROVED", `tool is ${tool.state}, not awaiting approval`);
    }
    if (input.decision === "approve" && isMutatingTool(tool.toolName)) {
      this.assertAdmitted("command.tool.decide", tool.toolName);
    } else {
      this.assertAdmitted("command.tool.decide");
    }

    const approvalId = input.approvalId ?? this.ids.next();
    const { value, replayed } = await this.runCommand<DecisionResult>(
      {
        commandId,
        commandType: "command.tool.decide",
        toolCallId: tool.toolCallId,
        handler: async () => {
          if (input.decision === "approve") {
            await this.emit(
              "tool.approved",
              {
                toolCallId: tool.toolCallId,
                proposalHash: tool.proposalHash,
                approvalId,
                approvedBy: "user",
              },
              { commandId },
            );
          } else {
            await this.emit(
              "tool.denied",
              {
                toolCallId: tool.toolCallId,
                proposalHash: tool.proposalHash,
                deniedBy: "user",
                reason: input.reason ?? null,
              },
              { commandId },
            );
          }
          return {
            result: {
              toolCallId: tool.toolCallId,
              proposalHash: tool.proposalHash,
              state: tool.state,
              seq: this.lastSeq,
              replayed: false,
            },
            outcome: "succeeded",
          };
        },
      },
      { commandId },
    );
    return { ...value, replayed };
  }

  async execute(input: {
    toolCallId: string;
    proposalHash: string;
    commandId?: string;
  }): Promise<ToolExecuteResult> {
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    const cached = this.completed<ToolExecuteResult>(commandId);
    if (cached !== null) return { ...cached, replayed: true };
    if (this.executing !== null) {
      throw novaError(
        "TOOL_IN_PROGRESS",
        "another tool execution is in progress for this run",
      );
    }

    const tool = this.tools.get(input.toolCallId);
    if (tool === undefined) throw novaError("TOOL_NOT_FOUND", "unknown toolCallId");
    if (tool.proposalHash !== input.proposalHash) {
      throw novaError("PROPOSAL_HASH_MISMATCH", "execute does not match the proposal hash");
    }
    // Run-level admission takes precedence over tool-level state: a command
    // against a terminal or blocked run is rejected as such, not as a tool
    // state error. Duplicate commandIds returned above without reaching here.
    this.assertAdmitted("command.tool.execute", tool.toolName);

    if (tool.state === "outcome_unknown") {
      throw novaError(
        "TOOL_OUTCOME_UNKNOWN",
        "tool outcome is unknown; reconcile before any further execution",
      );
    }
    if (tool.state === "succeeded" || tool.state === "failed" || tool.state === "reconciled_applied" || tool.state === "reconciled_not_applied") {
      throw novaError("TOOL_ALREADY_FINISHED", `tool is already ${tool.state}`);
    }
    if (tool.state !== "approved") {
      throw novaError("TOOL_NOT_APPROVED", `tool is ${tool.state}, not approved`);
    }

    // Mark execution as in-progress before any await so a concurrent cancel
    // waits for the current durable step instead of racing the mutation.
    let resolveExecuting!: () => void;
    this.executing = new Promise<void>((resolve) => {
      resolveExecuting = resolve;
    });

    try {
      const proposal = await this.loadProposal(tool);
      const { value, replayed } = await this.runCommand<ToolExecuteResult>(
        {
          commandId,
          commandType: "command.tool.execute",
          toolCallId: tool.toolCallId,
          handler: async () => {
            try {
              maybeCrash(this.crashAt, "tool.after_receipt");

              if (tool.toolName === "read") {
                const started: ToolStartedPayload = {
                  toolCallId: tool.toolCallId,
                  commandId,
                  toolName: "read",
                  proposalHash: tool.proposalHash,
                  targetPath: tool.targetPath,
                  baseContentHash: null,
                  plannedPostContentHash: null,
                  preImageRef: null,
                  tempFileName: null,
                  raceDoctrine: RACE_DOCTRINE,
                };
                await this.emit("tool.started", started, { commandId });
                const result = await this.mutator.read(proposal);
                const blob = await this.blobs.put(result.content);
                const finished: ToolFinishedPayload = {
                  toolCallId: tool.toolCallId,
                  commandId,
                  toolName: "read",
                  proposalHash: tool.proposalHash,
                  targetPath: tool.targetPath,
                  postContentHash: null,
                  result: { ref: blob.ref, bytes: blob.bytes, hash: result.hash },
                  patch: null,
                  directorySync: "not_applicable",
                  verification: "read_completed",
                };
                await this.emit("tool.finished", finished, { commandId });
                return {
                  result: this.executeResult(tool, commandId, "succeeded", null, null),
                  outcome: "succeeded",
                };
              }

              const outcome = await this.mutator.apply(proposal, {
                toolCallId: tool.toolCallId,
                commandId,
                onStarted: async (payload) => {
                  await this.emit("tool.started", payload, { commandId });
                },
              });

              maybeCrash(this.crashAt, "tool.before_finished_persist");
              const finished: ToolFinishedPayload = {
                toolCallId: tool.toolCallId,
                commandId,
                toolName: tool.toolName,
                proposalHash: tool.proposalHash,
                targetPath: tool.targetPath,
                postContentHash: outcome.postContentHash,
                result: null,
                patch: outcome.patch,
                directorySync: outcome.directorySync,
                verification: "content_hash",
              };
              await this.emit("tool.finished", finished, { commandId });
              maybeCrash(this.crashAt, "tool.after_finished_persist");
              return {
                result: this.executeResult(
                  tool,
                  commandId,
                  "succeeded",
                  outcome.postContentHash,
                  null,
                ),
                outcome: "succeeded",
              };
            } catch (error) {
              if (error instanceof SimulatedCrash) throw error;
              if (error instanceof ToolProtocolFailure) {
                if (!error.sideEffectPossible) {
                  await this.emit(
                    "tool.failed",
                    {
                      toolCallId: tool.toolCallId,
                      commandId,
                      toolName: tool.toolName,
                      proposalHash: tool.proposalHash,
                      error: error.error,
                      sideEffectPossible: false,
                      stage: error.stage,
                    },
                    { commandId },
                  );
                  return {
                    result: this.executeResult(tool, commandId, "failed", null, error.error),
                    outcome: "failed",
                  };
                }

                const observed = await this.mutator.hashExisting(tool.targetPath);
                await this.emitUnknown(tool, commandId, "post_verify_mismatch", observed);
                return {
                  result: this.executeResult(
                    tool,
                    commandId,
                    "outcome_unknown",
                    null,
                    error.error,
                  ),
                  outcome: "unknown",
                };
              }
              throw error;
            }
          },
        },
        { commandId },
      );
      return { ...value, replayed };
    } catch (error) {
      if (error instanceof SimulatedCrash) {
        await this.handleSimulatedCrash();
      }
      throw error;
    } finally {
      resolveExecuting();
      this.executing = null;
    }
  }

  async reconcile(input: {
    toolCallId: string;
    resolution: "applied" | "not_applied";
    decisionId: string;
    note?: string | null;
    commandId?: string;
  }): Promise<ReconcileResult> {
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    const cached = this.completed<ReconcileResult>(commandId);
    if (cached !== null) return { ...cached, replayed: true };

    const tool = this.tools.get(input.toolCallId);
    if (tool === undefined) throw novaError("TOOL_NOT_FOUND", "unknown toolCallId");
    if (tool.state !== "outcome_unknown") {
      throw novaError("ILLEGAL_TRANSITION", `tool is ${tool.state}, not outcome_unknown`);
    }
    if (typeof input.decisionId !== "string" || input.decisionId.length === 0) {
      throw novaError("INVALID_PARAMS", "decisionId is required for user reconciliation");
    }
    this.assertAdmitted("command.tool.reconcile");

    const { value, replayed } = await this.runCommand<ReconcileResult>(
      {
        commandId,
        commandType: "command.tool.reconcile",
        toolCallId: tool.toolCallId,
        handler: async () => {
          const evidence = await this.buildEvidence(tool);
          await this.emit(
            "tool.reconciled",
            {
              toolCallId: tool.toolCallId,
              mode: "user_decision",
              resolution: input.resolution,
              evidence,
              decidedBy: "user",
              decisionId: input.decisionId,
            },
            { commandId },
          );
          await this.afterReconciliation(tool, input.resolution);
          return {
            result: {
              toolCallId: tool.toolCallId,
              mode: "user_decision",
              resolution: input.resolution,
              state: tool.state,
              seq: this.lastSeq,
              replayed: false,
            },
            outcome: "succeeded",
          };
        },
      },
      { commandId },
    );
    return { ...value, replayed };
  }

  // ------------------------------------------------------------- provider

  async startTurn(
    provider: ProviderPort,
    options: { messages?: readonly ProviderMessage[] } = {},
  ): Promise<TurnResult> {
    await this.ensureReady();
    if (this.runLifecycle !== "running") {
      throw novaError("RUN_BLOCKED", `cannot start a turn while run is ${this.runLifecycle}`);
    }

    const turnRunId = this.runId;
    if (turnRunId === null) throw novaError("RUN_NOT_FOUND", "no active run");
    const messages = options.messages ?? this.buildMessages();
    if (messages.length === 0) throw novaError("INVALID_PARAMS", "no messages for provider");
    const request: ProviderRequest = {
      requestId: this.ids.next(),
      model: provider.model,
      messages,
      maxOutputBytes: this.runPolicy.maxOutputBytes,
      temperature: 0,
    };
    const requestHash = sha256Hex(
      canonicalJson({
        model: request.model,
        messages: request.messages,
        maxOutputBytes: request.maxOutputBytes,
        temperature: request.temperature,
      }),
    );
    const promptBytes = request.messages.reduce(
      (total, message) => total + utf8ByteLength(message.content),
      0,
    );

    await this.emit(
      "provider.started",
      {
        providerId: provider.providerId,
        model: request.model,
        requestHash,
        promptBytes,
        estimatedTokens: Math.ceil(promptBytes / 4),
        messageCount: messages.length,
      },
      {},
    );

    const controller = new AbortController();
    this.activeTurn = { controller, requestHash };
    const streamId = this.ids.next();
    const frames: StreamFrame[] = [];
    let frameSeq = 0;
    let accumulated = "";

    try {
      for await (const frame of provider.stream(request, { signal: controller.signal })) {
        if (frame.type === "delta") {
          accumulated += frame.text;
          if (utf8ByteLength(accumulated) > request.maxOutputBytes) {
            throw novaError(
              "PROVIDER_OUTPUT_TOO_LARGE",
              "provider output exceeded the runtime cap",
            );
          }
          const streamFrame: StreamFrame = {
            schemaVersion: CONTRACT_VERSION,
            frameId: this.ids.next(),
            streamId,
            frameSeq,
            projectId: this.projectId,
            taskId: this.taskId,
            runId: turnRunId,
            timestamp: this.clock(),
            type: "provider.delta",
            durable: false,
            payload: { text: frame.text },
          };
          frameSeq += 1;
          frames.push(streamFrame);
          this.frames.push(streamFrame);
          continue;
        }

        if (frame.type === "error") {
          await this.emit("provider.failed", { requestHash, error: frame.error }, {});
          await this.emit("run.failed", { error: frame.error }, {});
          return { aborted: false, message: null, frames, error: frame.error };
        }

        if (frame.message !== accumulated) {
          throw novaError(
            "INTERNAL_ERROR",
            "provider completion message does not match streamed deltas",
          );
        }
        await this.emit(
          "provider.message_completed",
          {
            providerId: provider.providerId,
            model: provider.model,
            requestHash,
            messageHash: sha256Hex(Buffer.from(accumulated, "utf8")),
            text: accumulated,
            textBytes: utf8ByteLength(accumulated),
            frameCount: frame.frameCount,
            finishReason: "stop",
          },
          {},
        );
        return { aborted: false, message: accumulated, frames, error: null };
      }

      throw novaError("INTERNAL_ERROR", "provider stream ended without a completion frame");
    } catch (error) {
      if (error instanceof SimulatedCrash) {
        await this.handleSimulatedCrash();
        throw error;
      }
      if (isProviderAbortError(error) || controller.signal.aborted) {
        await this.emit(
          "provider.aborted",
          { requestHash, reason: "run_cancelled", framesEmitted: frames.length },
          {},
        );
        await this.ensureCancelRequested(this.lastCancelReason);
        if (!isTerminalRunState(this.runLifecycle)) {
          await this.emit(
            "run.cancelled",
            { reason: this.lastCancelReason, stage: "provider", framesEmitted: frames.length },
            {},
          );
        }
        return { aborted: true, message: null, frames, error: null };
      }
      const normalized = toNovaError(error);
      await this.emit("provider.failed", { requestHash, error: normalized }, {});
      await this.emit("run.failed", { error: normalized }, {});
      return { aborted: false, message: null, frames, error: normalized };
    } finally {
      this.activeTurn = null;
    }
  }

  // --------------------------------------------------------------- canon

  async appendSessionSummary(input: {
    summary: string;
    commandId?: string;
  }): Promise<{ seq: number; replayed: boolean }> {
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    const cached = this.completed<{ seq: number; replayed: boolean }>(commandId);
    if (cached !== null) return { ...cached, replayed: true };
    if (this.runId === null) throw novaError("RUN_NOT_FOUND", "no active run");
    if (input.summary.length === 0) throw novaError("INVALID_PARAMS", "summary is empty");
    if (this.runLifecycle === "cancelling") {
      throw novaError("ILLEGAL_TRANSITION", "run is cancelling; notes are not accepted");
    }
    if (isTerminalRunState(this.runLifecycle)) {
      throw novaError("RUN_TERMINAL", `run is ${this.runLifecycle}`);
    }

    const { value, replayed } = await this.runCommand<{ seq: number; replayed: boolean }>(
      {
        commandId,
        commandType: "command.session.note",
        toolCallId: null,
        handler: async () => {
          await this.emit(
            "session.summary_appended",
            {
              summary: input.summary,
              summaryHash: sha256Hex(Buffer.from(input.summary, "utf8")),
              bytes: utf8ByteLength(input.summary),
            },
            { commandId },
          );
          return {
            result: { seq: this.lastSeq, replayed: false },
            outcome: "succeeded",
          };
        },
      },
      { commandId },
    );
    return { ...value, replayed };
  }

  async compile(input: CompileInput): Promise<CompileResult> {
    await this.ensureReady();
    const compileRunId = this.runId;
    if (compileRunId === null) throw novaError("RUN_NOT_FOUND", "no active run");

    const verified = await this.canon.verify();
    if (!verified.ok) {
      throw novaError("COMPILE_UNVERIFIED_CANON", "Canon failed verification; refusing to compile", {
        details: { failures: verified.failures as unknown as Record<string, never> },
      });
    }
    const rows = await this.canon.readAll();
    const unresolved: UnresolvedSideEffect[] = [...this.unresolved.values()].map((entry) => ({
      toolCallId: entry.toolCallId,
      unknownEventId: entry.unknownEventId,
      targetPath: entry.targetPath,
      baseContentHash: entry.baseContentHash,
      plannedPostContentHash: entry.plannedPostContentHash,
    }));

    const request: CompileRequest = {
      compileId: input.compileId ?? this.ids.next(),
      projectId: this.projectId,
      taskId: this.taskId,
      runId: compileRunId,
      canon: {
        branchId: this.branchId,
        rows,
        verified: true,
        lastRowHash: verified.lastRowHash,
        rowCount: rows.length,
      },
      userMessage: input.userMessage,
      budget: input.budget,
      selection: input.selection,
      unresolvedSideEffects: unresolved,
    };
    return this.compiler.compile(request);
  }

  // -------------------------------------------------------------- queries

  async events(): Promise<readonly EventEnvelope[]> {
    return this.canon.readAll();
  }

  async verifyCanon(): Promise<CanonVerifyResult> {
    return this.canon.verify();
  }

  subscribe(afterSeq: number): AsyncIterable<EventEnvelope> {
    return this.transport.subscribe(afterSeq);
  }

  async readFile(path: string): Promise<string | null> {
    try {
      const normalized = normalizeProjectPath(path);
      return await readFile(join(this.root, normalized), "utf8");
    } catch {
      return null;
    }
  }

  streamFrames(): readonly StreamFrame[] {
    return this.frames;
  }

  toolState(toolCallId: string): ToolState | null {
    return this.tools.get(toolCallId)?.state ?? null;
  }

  runState(): RunState {
    return this.runLifecycle;
  }

  async dispose(): Promise<void> {
    if (this.isDisposed) return;
    this.activeTurn?.controller.abort();
    this.isDisposed = true;
    await this.transport.close();
    await this.canon.close();
  }

  // ------------------------------------------------------------ internals

  private async ensureReady(): Promise<void> {
    this.assertLive();
    if (!this.initialized) await this.init();
  }

  private assertLive(): void {
    if (this.crashed) {
      throw novaError("INTERNAL_ERROR", "this instance simulated a crash; create a new instance");
    }
    if (this.isDisposed) throw novaError("INTERNAL_ERROR", "system is disposed");
  }

  private assertAdmitted(commandType: CommandType, toolName?: ToolName): void {
    const result = admit(this.runLifecycle, this.unresolved.size, commandType, toolName);
    if (!result.ok) throw result.error;
  }

  private completed<T>(commandId: string): T | null {
    const entry = this.ledger.get(commandId);
    if (entry === undefined || entry.state !== "completed") return null;
    if (entry.outcome === "failed" && entry.error !== null && entry.result === null) {
      throw entry.error;
    }
    if (entry.result !== null) return entry.result as T;
    const reconstructed = this.reconstruct(entry.commandId);
    if (reconstructed === null) {
      throw novaError(
        "COMMAND_OUTCOME_UNKNOWN",
        "command was received before restart and its result cannot be reconstructed",
        { details: { commandId } },
      );
    }
    return reconstructed as T;
  }

  private reconstruct(commandId: string): unknown | null {
    for (const event of this.rawEvents) {
      if (event.commandId !== commandId) continue;
      switch (event.type) {
        case "run.started":
          return { runId: event.runId, seq: event.seq, replayed: true };
        case "tool.proposed":
          return {
            toolCallId: event.payload.toolCallId,
            proposalHash: event.payload.proposalHash,
            proposalRef: event.payload.proposalRef,
            toolName: event.payload.toolName,
            targetPath: event.payload.targetPath,
            state: "awaiting_approval",
            seq: event.seq,
            replayed: true,
          };
        case "tool.approved":
        case "tool.denied": {
          const tool = this.tools.get(event.payload.toolCallId);
          return {
            toolCallId: event.payload.toolCallId,
            proposalHash: event.payload.proposalHash,
            state: tool?.state ?? (event.type === "tool.approved" ? "approved" : "denied"),
            seq: event.seq,
            replayed: true,
          };
        }
        case "tool.finished": {
          return {
            toolCallId: event.payload.toolCallId,
            commandId: event.payload.commandId,
            toolName: event.payload.toolName,
            targetPath: event.payload.targetPath,
            status: "succeeded",
            postContentHash: event.payload.postContentHash,
            error: null,
            seq: event.seq,
            replayed: true,
          } satisfies ToolExecuteResult;
        }
        case "tool.failed": {
          const tool = this.tools.get(event.payload.toolCallId);
          return {
            toolCallId: event.payload.toolCallId,
            commandId: event.payload.commandId ?? commandId,
            toolName: event.payload.toolName,
            targetPath: tool?.targetPath ?? "",
            status: "failed",
            postContentHash: null,
            error: event.payload.error,
            seq: event.seq,
            replayed: true,
          } satisfies ToolExecuteResult;
        }
        case "tool.outcome_unknown":
          return {
            toolCallId: event.payload.toolCallId,
            commandId: event.payload.commandId,
            toolName: this.tools.get(event.payload.toolCallId)?.toolName ?? "write",
            targetPath: event.payload.evidence.targetPath,
            status: "outcome_unknown",
            postContentHash: null,
            error: null,
            seq: event.seq,
            replayed: true,
          } satisfies ToolExecuteResult;
        case "tool.reconciled": {
          const tool = this.tools.get(event.payload.toolCallId);
          return {
            toolCallId: event.payload.toolCallId,
            mode: event.payload.mode,
            resolution: event.payload.resolution,
            state: tool?.state ?? "reconciled_applied",
            seq: event.seq,
            replayed: true,
          };
        }
        case "run.cancelled":
          return {
            stage: event.payload.stage,
            seq: event.seq,
            replayed: true,
          };
        case "session.summary_appended":
          return { seq: event.seq, replayed: true };
        default:
          break;
      }
    }
    return null;
  }

  private async runCommand<T>(
    params: {
      commandId: string;
      commandType: CommandType;
      toolCallId: string | null;
      handler: () => Promise<{
        result: T;
        outcome: "succeeded" | "failed" | "unknown";
      }>;
    },
    ctx: EmitContext,
  ): Promise<CommandRun<T>> {
    const existing = this.ledger.get(params.commandId);
    if (existing !== undefined) {
      if (existing.state === "in_progress") {
        throw novaError("COMMAND_IN_PROGRESS", "the same commandId is already in progress", {
          details: { commandId: params.commandId },
        });
      }
      const cached = this.completed<T>(params.commandId);
      if (cached === null) {
        throw novaError("COMMAND_OUTCOME_UNKNOWN", "command has no recorded result");
      }
      return { value: cached, replayed: true };
    }

    // Reserve the commandId before awaiting the durable receipt so a
    // concurrent duplicate cannot slip through between receipt and ledger.
    this.ledger.set(params.commandId, {
      commandId: params.commandId,
      commandType: params.commandType,
      toolCallId: params.toolCallId,
      state: "in_progress",
      outcome: null,
      result: null,
      error: null,
    });
    try {
      await this.emit(
        "command.received",
        {
          commandId: params.commandId,
          commandType: params.commandType,
          toolCallId: params.toolCallId,
        },
        { ...ctx, commandId: params.commandId },
      );
    } catch (error) {
      this.ledger.delete(params.commandId);
      throw error;
    }

    try {
      const { result, outcome } = await params.handler();
      // The handler may have created the run (task.start), so resolve the
      // completion event's runId only after it returns.
      const completionRunId = ctx.runId ?? this.runId;
      await this.emit(
        "command.completed",
        {
          commandId: params.commandId,
          commandType: params.commandType,
          outcome,
        },
        { ...ctx, runId: completionRunId, commandId: params.commandId },
      );
      const entry = this.ledger.get(params.commandId);
      if (entry !== undefined) {
        entry.state = "completed";
        entry.outcome = outcome;
        entry.result = structuredClone(result);
      }
      return { value: result, replayed: false };
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      const normalized = toNovaError(error);
      if (normalized.retryable) {
        this.ledger.delete(params.commandId);
        throw normalized;
      }
      const completionRunId = ctx.runId ?? this.runId;
      await this.emit(
        "command.completed",
        {
          commandId: params.commandId,
          commandType: params.commandType,
          outcome: "failed",
        },
        { ...ctx, runId: completionRunId, commandId: params.commandId },
      );
      const entry = this.ledger.get(params.commandId);
      if (entry !== undefined) {
        entry.state = "completed";
        entry.outcome = "failed";
        entry.result = null;
        entry.error = normalized;
      }
      throw normalized;
    }
  }

  private async emit<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    ctx: EmitContext,
  ): Promise<EventEnvelope> {
    const taskId = "taskId" in ctx ? ctx.taskId ?? null : this.taskId;
    const runId = "runId" in ctx ? ctx.runId ?? null : this.runId;
    const draft = buildEventDraft<T>({
      type,
      payload,
      eventId: this.ids.next(),
      projectId: this.projectId,
      taskId,
      runId,
      timestamp: this.clock(),
      commandId: ctx.commandId ?? null,
      causationId: ctx.causationId ?? null,
      correlationId: ctx.correlationId ?? null,
    });
    const envelope = await this.transport.append(draft as DurableEventDraft);
    this.applyEvent(envelope);
    return envelope;
  }

  private applyEvent(event: EventEnvelope): void {
    this.rawEvents.push(event);
    this.lastSeq = Math.max(this.lastSeq, event.seq);

    switch (event.type) {
      case "command.received":
        this.ledger.set(event.payload.commandId, {
          commandId: event.payload.commandId,
          commandType: event.payload.commandType as CommandType,
          toolCallId: event.payload.toolCallId,
          state: "in_progress",
          outcome: null,
          result: null,
          error: null,
        });
        return;
      case "command.completed": {
        const existing = this.ledger.get(event.payload.commandId);
        if (existing !== undefined) {
          existing.state = "completed";
          existing.outcome = event.payload.outcome;
        }
        return;
      }
      case "run.started":
        this.runId = event.runId;
        this.runPolicy = event.payload.policy;
        this.transitionRun("run.started");
        return;
      case "run.blocked":
      case "run.unblocked":
      case "run.cancel_requested":
      case "run.cancelled":
      case "run.completed":
      case "run.failed":
        if (event.type === "run.cancel_requested") this.cancelRequestedEmitted = true;
        this.transitionRun(event.type);
        return;
      case "provider.message_completed":
        this.turnsCompleted += 1;
        return;
      case "session.summary_appended":
      case "user.message":
      case "provider.started":
      case "provider.aborted":
      case "provider.failed":
      case "runtime.started":
      case "runtime.restarted":
        return;
      case "tool.proposed": {
        const record: ToolRecord = {
          toolCallId: event.payload.toolCallId,
          toolName: event.payload.toolName,
          proposalHash: event.payload.proposalHash,
          proposalRef: event.payload.proposalRef,
          targetPath: event.payload.targetPath,
          baseContentHash: event.payload.baseContentHash,
          state: "proposed",
          seq: event.seq,
          commandId: null,
          started: null,
          postContentHash: null,
          unknownEventId: null,
          approvalId: null,
          proposal: null,
        };
        this.tools.set(record.toolCallId, record);
        return;
      }
      case "tool.approval_requested":
        this.transitionToolFor(event.payload.toolCallId, "tool.approval_requested", event.seq);
        return;
      case "tool.approved": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined) tool.approvalId = event.payload.approvalId;
        this.transitionToolFor(event.payload.toolCallId, "tool.approved", event.seq);
        return;
      }
      case "tool.denied":
        this.transitionToolFor(event.payload.toolCallId, "tool.denied", event.seq);
        return;
      case "tool.cancelled":
        this.transitionToolFor(event.payload.toolCallId, "tool.cancelled", event.seq);
        return;
      case "tool.aborted":
        this.transitionToolFor(event.payload.toolCallId, "tool.aborted", event.seq);
        return;
      case "tool.started": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined) {
          tool.started = event.payload;
          tool.commandId = event.payload.commandId;
        }
        this.transitionToolFor(event.payload.toolCallId, "tool.started", event.seq);
        return;
      }
      case "tool.finished": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined) tool.postContentHash = event.payload.postContentHash;
        this.transitionToolFor(event.payload.toolCallId, "tool.finished", event.seq);
        return;
      }
      case "tool.failed":
        this.transitionToolFor(event.payload.toolCallId, "tool.failed", event.seq);
        return;
      case "tool.outcome_unknown": {
        this.transitionToolFor(event.payload.toolCallId, "tool.outcome_unknown", event.seq);
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined) tool.unknownEventId = event.eventId;
        this.unresolved.set(event.payload.toolCallId, {
          toolCallId: event.payload.toolCallId,
          unknownEventId: event.eventId,
          targetPath: event.payload.evidence.targetPath,
          baseContentHash: event.payload.evidence.baseContentHash,
          plannedPostContentHash: event.payload.evidence.plannedPostContentHash,
        });
        return;
      }
      case "tool.reconciled": {
        const tool = this.tools.get(event.payload.toolCallId);
        this.transitionToolFor(
          event.payload.toolCallId,
          "tool.reconciled",
          event.seq,
          event.payload.resolution,
        );
        this.unresolved.delete(event.payload.toolCallId);
        if (tool !== undefined && event.payload.resolution === "applied") {
          tool.postContentHash = event.payload.evidence.observedContentHash;
        }
        return;
      }
      default:
        return;
    }
  }

  private transitionRun(type: Parameters<typeof applyRunEvent>[1]): void {
    const result = applyRunEvent(this.runLifecycle, type);
    if (!result.ok) {
      throw novaError("CANON_INTEGRITY", `illegal run transition during replay: ${result.message}`, {
        details: { code: result.code },
      });
    }
    this.runLifecycle = result.next;
  }

  private transitionToolFor(
    toolCallId: string,
    type: Parameters<typeof applyToolEvent>[1],
    seq: number,
    resolution?: "applied" | "not_applied",
  ): void {
    const tool = this.tools.get(toolCallId);
    if (tool === undefined) {
      throw novaError("CANON_INTEGRITY", `event references unknown tool ${toolCallId}`);
    }
    const result = applyToolEvent(
      tool.state,
      type,
      resolution === undefined ? undefined : { reconciliationResolution: resolution },
    );
    if (!result.ok) {
      throw novaError("CANON_INTEGRITY", `illegal tool transition during replay: ${result.message}`, {
        details: { toolCallId, code: result.code },
      });
    }
    tool.state = result.next;
    tool.seq = seq;
  }

  private async recover(): Promise<void> {
    // 1. Durable tool.started without a terminal event.
    for (const tool of [...this.tools.values()]) {
      if (tool.state === "executing" && tool.started !== null) {
        const observed = await this.mutator.hashExisting(tool.targetPath);
        await this.emitUnknown(tool, tool.started.commandId, "crash_after_started", observed);
      }
    }

    // 2. Execute receipts that never reached tool.started.
    for (const entry of [...this.ledger.values()]) {
      if (entry.state !== "in_progress") continue;
      if (entry.commandType === "command.tool.execute" && entry.toolCallId !== null) {
        const tool = this.tools.get(entry.toolCallId);
        if (tool !== undefined && tool.state === "approved") {
          await this.emit(
            "tool.aborted",
            { toolCallId: tool.toolCallId, reason: "crashed_before_start" },
            { commandId: entry.commandId },
          );
          await this.emit(
            "command.completed",
            {
              commandId: entry.commandId,
              commandType: entry.commandType,
              outcome: "failed",
            },
            { commandId: entry.commandId },
          );
          entry.state = "completed";
          entry.outcome = "failed";
          entry.result = null;
          entry.error = null;
          continue;
        }
      }
      await this.emit(
        "command.completed",
        {
          commandId: entry.commandId,
          commandType: entry.commandType,
          outcome: "unknown",
        },
        { commandId: entry.commandId },
      );
      entry.state = "completed";
      entry.outcome = "unknown";
      entry.result = null;
      entry.error = null;
    }

    // 3. Hash-evidence reconciliation when the observed content is decisive.
    if (this.reconcilePolicy === "hash_if_decisive") {
      for (const entry of [...this.unresolved.values()]) {
        const tool = this.tools.get(entry.toolCallId);
        if (tool === undefined) continue;
        const observed = await this.mutator.hashExisting(entry.targetPath);
        if (observed !== null && observed === entry.plannedPostContentHash) {
          await this.reconcileByEvidence(tool, "applied", observed);
        } else if (observed !== null && observed === entry.baseContentHash) {
          await this.reconcileByEvidence(tool, "not_applied", observed);
        }
      }
    }

    // 4. Finish a cancellation that was in flight at crash time.
    if (this.runLifecycle === "cancelling") {
      await this.emit(
        "run.cancelled",
        { reason: this.lastCancelReason, stage: "idle", framesEmitted: 0 },
        {},
      );
    }
  }

  private async emitUnknown(
    tool: ToolRecord,
    commandId: string,
    reason: "crash_after_started" | "post_verify_mismatch" | "external_race",
    observed: string | null,
  ): Promise<void> {
    if (tool.state === "outcome_unknown") return;
    const evidence = await this.buildEvidence(tool, observed);
    await this.emit(
      "tool.outcome_unknown",
      {
        toolCallId: tool.toolCallId,
        commandId,
        proposalHash: tool.proposalHash,
        reason,
        evidence,
      },
      { commandId },
    );
    if (this.runLifecycle === "running") {
      await this.emit(
        "run.blocked",
        { reason: "unresolved_side_effect", toolCallIds: [...this.unresolved.keys()] },
        {},
      );
    }
  }

  private async reconcileByEvidence(
    tool: ToolRecord,
    resolution: "applied" | "not_applied",
    observed: string,
  ): Promise<void> {
    const evidence = await this.buildEvidence(tool, observed);
    await this.emit(
      "tool.reconciled",
      {
        toolCallId: tool.toolCallId,
        mode: "hash_evidence",
        resolution,
        evidence,
        decidedBy: "runtime",
        decisionId: null,
      },
      {},
    );
    await this.afterReconciliation(tool, resolution);
  }

  private async afterReconciliation(
    tool: ToolRecord,
    resolution: "applied" | "not_applied",
  ): Promise<void> {
    if (resolution === "not_applied") {
      await this.mutator.cleanupTemp(tool.targetPath, tool.toolCallId);
    }
    if (this.unresolved.size === 0 && this.runLifecycle === "blocked") {
      await this.emit(
        "run.unblocked",
        { reconciledToolCallIds: [tool.toolCallId] },
        {},
      );
    }
  }

  private async buildEvidence(
    tool: ToolRecord,
    observedOverride?: string | null,
  ): Promise<ToolOutcomeUnknownPayload["evidence"]> {
    const observed =
      observedOverride !== undefined
        ? observedOverride
        : await this.mutator.hashExisting(tool.targetPath);
    const tempPresent =
      tool.started?.tempFileName == null
        ? false
        : await this.mutator.tempPresent(tool.targetPath, tool.toolCallId);
    return {
      targetPath: tool.targetPath,
      baseContentHash: tool.started?.baseContentHash ?? tool.baseContentHash,
      plannedPostContentHash: tool.started?.plannedPostContentHash ?? null,
      observedContentHash: observed,
      tempPresent,
      preImageRef: tool.started?.preImageRef ?? null,
    };
  }

  private async ensureCancelRequested(reason: string | null): Promise<void> {
    if (this.cancelRequestedEmitted) return;
    if (this.runLifecycle !== "running" && this.runLifecycle !== "blocked") return;
    await this.emit(
      "run.cancel_requested",
      { requestedBy: "user", reason },
      {},
    );
  }

  private async loadProposal(tool: ToolRecord): Promise<StoredProposal> {
    if (tool.proposal !== null) return tool.proposal;
    const text = await this.blobs.getText(tool.proposalRef);
    const proposal = JSON.parse(text) as StoredProposal;
    if (
      proposal.proposalHash !== tool.proposalHash ||
      proposal.projectId !== this.projectId ||
      proposal.taskId !== this.taskId ||
      proposal.runId !== (this.runId ?? "") ||
      proposal.toolName !== tool.toolName
    ) {
      throw novaError("PROPOSAL_HASH_MISMATCH", "stored proposal failed scope/hash verification");
    }
    tool.proposal = proposal;
    return proposal;
  }

  private executeResult(
    tool: ToolRecord,
    commandId: string,
    status: ToolExecuteResult["status"],
    postContentHash: string | null,
    error: NovaError | null,
  ): ToolExecuteResult {
    return {
      toolCallId: tool.toolCallId,
      commandId,
      toolName: tool.toolName,
      targetPath: tool.targetPath,
      status,
      postContentHash,
      error,
      seq: this.lastSeq,
      replayed: false,
    };
  }

  private buildMessages(): ProviderMessage[] {
    const messages: ProviderMessage[] = [];
    const relevant = this.rawEvents
      .filter(
        (event) =>
          event.runId === this.runId &&
          (event.type === "user.message" || event.type === "provider.message_completed"),
      )
      .slice(-20);
    for (const event of relevant) {
      if (event.type === "user.message") {
        messages.push({ role: "user", content: event.payload.text });
      } else if (event.type === "provider.message_completed") {
        messages.push({ role: "assistant", content: event.payload.text });
      }
    }
    return messages;
  }

  private async handleSimulatedCrash(): Promise<void> {
    this.crashed = true;
    await this.canon.releaseForSimulatedCrash();
  }
}

function normalizeArguments(
  toolName: ToolName,
  args: ToolArguments,
): { arguments: ToolArguments; baseContentHash: string | null } {
  const record = args as unknown as Record<string, unknown>;
  const path = normalizeProjectPath(typeof record["path"] === "string" ? record["path"] : "");
  if (toolName === "read") {
    return { arguments: { path }, baseContentHash: null };
  }
  const baseContentHash = record["baseContentHash"];
  if (!isSha256Hex(baseContentHash)) {
    throw novaError("INVALID_PARAMS", "mutating tools require a sha256 baseContentHash");
  }
  if (toolName === "write") {
    const content = record["content"];
    if (typeof content !== "string") {
      throw novaError("INVALID_PARAMS", "write requires string content");
    }
    return { arguments: { path, content, baseContentHash }, baseContentHash };
  }
  const oldText = record["oldText"];
  const newText = record["newText"];
  if (typeof oldText !== "string" || oldText.length === 0 || typeof newText !== "string") {
    throw novaError("INVALID_PARAMS", "edit requires non-empty oldText and string newText");
  }
  return { arguments: { path, oldText, newText, baseContentHash }, baseContentHash };
}

function admit(
  runState: RunState,
  unresolvedOutcomes: number,
  commandType: CommandType,
  toolName?: ToolName,
): { ok: true } | { ok: false; error: NovaError } {
  return admitCommand({
    commandType,
    runState,
    unresolvedOutcomes,
    ...(toolName === undefined ? {} : { toolName }),
  });
}

function toNovaError(error: unknown): NovaError {
  if (isNovaError(error)) return error;
  if (error instanceof ToolProtocolFailure) return error.error;
  return novaError(
    "INTERNAL_ERROR",
    error instanceof Error ? error.message : String(error),
  );
}

function platformName(): "win32" | "linux" | "darwin" | "other" {
  if (process.platform === "win32") return "win32";
  if (process.platform === "linux") return "linux";
  if (process.platform === "darwin") return "darwin";
  return "other";
}

function findPreviousRuntimeId(events: readonly EventEnvelope[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.type === "runtime.started" || event.type === "runtime.restarted") {
      return event.payload.runtimeId;
    }
  }
  return null;
}
