import type {
  AgentLoopOptions,
  AgentLoopResult,
  CanonVerifyResult,
  CompileRequest,
  CompileResult,
  DecisionResult,
  DurableEventDraft,
  EventEnvelope,
  EventPayloads,
  EventType,
  IdFactory,
  VioletteError,
  ProposalCore,
  ProposalResult,
  ProviderFrame,
  ProviderMessage,
  ProviderPort,
  ProviderRequest,
  ReconcileResult,
  RunPolicy,
  RunState,
  SelectionInput,
  StreamFrame,
  ToolArguments,
  ToolDefinition,
  ToolExecuteResult,
  ToolFinishedPayload,
  ToolName,
  ToolOutcomeUnknownPayload,
  ToolResultProjection,
  ToolStartedPayload,
  ToolState,
  TurnResult,
  UnresolvedSideEffect,
} from "@violette/contracts";
import {
  CONTRACT_VERSION,
  PROVIDER_TOOL_RESULT_MAX_BYTES,
  RACE_DOCTRINE,
  TOOL_DEFINITIONS,
  admitCommand,
  applyRunEvent,
  applyToolEvent,
  buildEventDraft,
  canonicalJson,
  computeSnapshotDigest,
  cryptoIdFactory,
  isMutatingTool,
  isVioletteError,
  isProviderAbortError,
  isSha256Hex,
  isTerminalRunState,
  isToolName,
  normalizeProjectPath,
  violetteError,
  sha256Hex,
  utf8ByteLength,
  type CommandType,
  type StoredProposal,
} from "@violette/contracts";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  FsAudit,
  SimulatedCrash,
  maybeCrash,
  type CrashPoint,
} from "./fs-audit.ts";
import { JsonlCanon, type LeaseOverride } from "./canon.ts";
import { DurableTransport } from "./transport.ts";
import { BlobStore } from "./blob-store.ts";
import { ToolFileMutator, ToolProtocolFailure, sliceUtf8Range } from "./file-mutator.ts";
import { ReferenceCompiler } from "./compiler.ts";
import { redactProjection } from "./redaction.ts";
import type {
  CancelResult,
  CompileInput,
  CompleteRunResult,
  TaskResult,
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
  leaseOverride?: LeaseOverride;
  repair?: { decisionId: string; confirmed: true };
  sizeWarningBytes?: number;
  maxQueuedEvents?: number;
}

interface ToolRecord {
  toolCallId: string;
  providerToolCallId: string | null;
  origin: "provider" | "host";
  runId: string;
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
  error: VioletteError | null;
}

interface TurnHandle {
  runId: string;
  controller: AbortController;
  requestHash: string;
  done: Promise<void>;
  resolveDone: () => void;
  abortedEmitted: boolean;
  framesEmitted: number;
}

interface RunRecord {
  runId: string;
  state: RunState;
  policy: RunPolicy;
  /** Per-run unresolved ids (RUN-14 visibility; admission uses the task set). */
  unresolved: Set<string>;
  reconciledSinceBlock: string[];
  cancelRequested: boolean;
  turnsCompleted: number;
  turn: TurnHandle | null;
  providerToolCallIds: Set<string>;
  lastTerminalStage: "provider" | "approval" | "idle" | "tool";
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

const DEFAULT_POLICY: RunPolicy = {
  approvalMode: "mutations_only",
  maxOutputBytes: 64 * 1024,
  maxToolIterations: 8,
};

const CANCEL_TURN_WAIT_MS = 2_000;

/**
 * Reference runtime used by the conformance kit.
 *
 * v2 invariants made executable here:
 * - every state-changing handler runs under one per-system mutex; state is
 *   re-read inside it and the transition is validated before the durable
 *   append (CMD-1/CMD-2);
 * - run state is keyed by runId, so sequential runs are supported (RUN-3a);
 * - exactly one terminal run event, including when cancel races completion
 *   (CAN-7);
 * - recovery is re-entrant for a blocked run with zero unresolved outcomes
 *   (REC-12) and a crashed read becomes `tool.aborted` (REC-1);
 * - one provider turn and one outstanding tool call per run (RUN-10).
 *
 * It is intentionally small and storage-backed, but it is NOT the production
 * runtime: no Theia, no real provider transport, no OS-level lock.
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
  private readonly runs = new Map<string, RunRecord>();
  /** Task-scoped unresolved *mutating* outcomes (F14/§3). */
  private readonly taskUnresolved = new Map<string, UnresolvedSideEffect>();
  private rawEvents: EventEnvelope[] = [];

  private activeRunId: string | null = null;
  private turnsCompleted = 0;
  private lastSeq = -1;
  private lastCancelReason: string | null = null;
  private frames: StreamFrame[] = [];
  private executing = false;
  private initialized = false;
  private crashed = false;
  private isDisposed = false;
  private lockDepth = 0;
  private tail: Promise<void> = Promise.resolve();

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
      dir: join(this.root, ".violette", "canon"),
      branchId: this.branchId,
      audit: this.audit,
      clock: this.clock,
      ...(options.leaseOverride === undefined ? {} : { leaseOverride: options.leaseOverride }),
      ...(options.repair === undefined ? {} : { repair: options.repair }),
      ...(options.sizeWarningBytes === undefined
        ? {}
        : { sizeWarningBytes: options.sizeWarningBytes }),
      ...(options.crashAt === undefined ? {} : { crashAt: options.crashAt }),
    });
    this.transport = new DurableTransport(this.canon, {
      retainFromSeq: options.retainFromSeq ?? 0,
      ...(options.maxQueuedEvents === undefined
        ? {}
        : { maxQueuedEvents: options.maxQueuedEvents }),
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
    await mkdir(join(this.root, ".violette", "canon"), { recursive: true });
    await this.blobs.init();
    await this.canon.init();

    const existing = await this.canon.readAll();
    for (const event of existing) this.applyEvent(event, true);

    // Control records are appended before normal operation resumes (§4/§12).
    const leaseBreak = this.canon.consumeLeaseBreak();
    if (leaseBreak !== null) {
      await this.emit(
        "canon.lease_broken",
        {
          decisionId: leaseBreak.decisionId,
          previous: leaseBreak.previous,
          newOwnerId: this.ids.next(),
          newFencingToken: this.ids.next(),
          reason: leaseBreak.reason,
        },
        { taskId: null, runId: null },
      );
    }
    const repair = this.canon.consumeRepairTicket();
    if (repair !== null) {
      await this.emit("canon.repaired", repair.payload, { taskId: null, runId: null });
    }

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
          unresolvedOutcomes: this.taskUnresolved.size,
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
    return this.withLock(async () => {
      const cached = this.completed<TaskResult>(commandId);
      if (cached !== null) return { ...cached, replayed: true };

      const active = this.activeRun();
      if (active !== null && !isTerminalRunState(active.state)) {
        throw violetteError("RUN_ALREADY_ACTIVE", "a run is already active for this task");
      }
      if (input.objective.length === 0 || input.message.length === 0) {
        throw violetteError("INVALID_PARAMS", "objective and message are required");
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
            if (this.taskUnresolved.size > 0) {
              // A new run starts blocked for mutations when the task still has
              // unresolved side effects. Reads/reconcile stay available.
              await this.emit(
                "run.blocked",
                {
                  reason: "unresolved_side_effect",
                  toolCallIds: [...this.taskUnresolved.keys()],
                },
                { runId, commandId },
              );
            }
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
    });
  }

  async cancel(input: { reason?: string | null; commandId?: string } = {}): Promise<CancelResult> {
    const wasExecutingAtEntry = this.executing;
    // Abort the in-memory provider stream synchronously, before any await, so
    // a cancellation is observed at the next provider frame. Durability of the
    // cancel request follows under the command lock (CAN-7).
    this.activeRun()?.turn?.controller.abort();
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    const reason = input.reason ?? null;

    const plan = await this.withLock(async () => {
      const cached = this.completed<CancelResult>(commandId);
      if (cached !== null) {
        return { kind: "replay" as const, value: { ...cached, replayed: true } };
      }

      const active = this.activeRun();
      if (active === null) throw violetteError("RUN_NOT_FOUND", "no run to cancel");
      if (isTerminalRunState(active.state)) {
        return {
          kind: "replay" as const,
          value: { stage: "idle" as const, seq: this.lastSeq, replayed: true },
        };
      }
      const wasExecuting = wasExecutingAtEntry;
      this.lastCancelReason = reason;
      this.reserveLedger(commandId, "command.run.cancel", null);
      await this.emit(
        "command.received",
        { commandId, commandType: "command.run.cancel", toolCallId: null },
        { commandId },
      );
      await this.ensureCancelRequested(reason);
      const turn = active.turn;
      if (turn !== null) turn.controller.abort();
      return { kind: "abort" as const, turn, wasExecuting };
    });

    if (plan.kind === "replay") return plan.value;
    if (plan.turn !== null) await waitForTurn(plan.turn.done);

    return this.withLock(async () => {
      const active = this.activeRun();
      const turn = plan.turn;
      if (active === null || isTerminalRunState(active.state)) {
        const stage = terminalStage(active);
        this.completeLedger(commandId, { stage, seq: this.lastSeq, replayed: true }, "succeeded");
        await this.emit(
          "command.completed",
          { commandId, commandType: "command.run.cancel", outcome: "succeeded" },
          { commandId, runId: active?.runId ?? null },
        );
        return { stage, seq: this.lastSeq, replayed: true };
      }

      const pending = [...this.tools.values()].filter(
        (tool) =>
          tool.runId === active.runId &&
          (tool.state === "awaiting_approval" || tool.state === "approved"),
      );
      for (const tool of pending) {
        await this.emit(
          "tool.cancelled",
          {
            toolCallId: tool.toolCallId,
            stage: tool.state === "approved" ? "approved" : "proposed",
          },
          { commandId, runId: active.runId },
        );
      }
      const stage: CancelResult["stage"] = plan.wasExecuting
        ? "tool"
        : turn !== null
          ? "provider"
          : pending.length > 0
            ? "approval"
            : "idle";
      await this.emit(
        "run.cancelled",
        { reason, stage, framesEmitted: turn?.framesEmitted ?? 0 },
        { commandId, runId: active.runId },
      );
      const result: CancelResult = { stage, seq: this.lastSeq, replayed: false };
      this.completeLedger(commandId, result, "succeeded");
      await this.emit(
        "command.completed",
        { commandId, commandType: "command.run.cancel", outcome: "succeeded" },
        { commandId, runId: active.runId },
      );
      return result;
    });
  }

  async completeRun(): Promise<CompleteRunResult> {
    await this.ensureReady();
    return this.withLock(async () => {
      const active = this.activeRun();
      if (active === null) throw violetteError("RUN_NOT_FOUND", "no run to complete");
      if (this.taskUnresolved.size > 0) {
        throw violetteError(
          "RUN_HAS_UNRESOLVED_OUTCOMES",
          "cannot complete a run while the task has unresolved side effects",
        );
      }
      if (active.state !== "running") {
        throw violetteError("ILLEGAL_TRANSITION", `cannot complete a run in state ${active.state}`);
      }
      await this.emit(
        "run.completed",
        { turnsCompleted: active.turnsCompleted },
        { runId: active.runId },
      );
      return { seq: this.lastSeq, replayed: false };
    });
  }

  // ---------------------------------------------------------------- tools

  async propose(input: {
    toolName: ToolName;
    args: ToolArguments;
    commandId?: string;
    /** Set by the agent loop when the proposal came from a provider tool call. */
    providerToolCallId?: string | null;
  }): Promise<ProposalResult> {
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    return this.withLock(async () => {
      const cached = this.completed<ProposalResult>(commandId);
      if (cached !== null) return { ...cached, replayed: true };

      const toolName = input.toolName;
      if (!isToolName(toolName)) {
        throw violetteError("TOOL_NOT_ALLOWED", `tool ${String(toolName)} is not in the tool surface`);
      }
      this.assertAdmitted("command.tool.propose", toolName);

      const active = this.activeRun();
      if (active === null) throw violetteError("RUN_NOT_FOUND", "no active run");
      if (this.outstandingTool(active.runId) !== null) {
        throw violetteError(
          "TOOL_IN_PROGRESS",
          "another tool call is outstanding for this run; exactly one is allowed",
        );
      }

      const normalized = normalizeArguments(toolName, input.args);
      const core: ProposalCore = {
        kind: "violette.tool-proposal",
        contractVersion: CONTRACT_VERSION,
        projectId: this.projectId,
        taskId: this.taskId,
        runId: active.runId,
        toolName,
        arguments: normalized.arguments,
        baseContentHash: normalized.baseContentHash,
      };
      const proposalHash = sha256Hex(canonicalJson(core));

      const toolCallId = this.ids.next();
      const providerToolCallId = input.providerToolCallId ?? null;
      const stored: StoredProposal = {
        ...core,
        proposalHash,
        toolCallId,
        createdAt: this.clock(),
      };
      const proposalRef = (await this.blobs.put(Buffer.from(canonicalJson(stored), "utf8"))).ref;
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
                providerToolCallId,
                origin: providerToolCallId === null ? "host" : "provider",
                toolName,
                proposalHash,
                proposalRef,
                targetPath: normalized.arguments.path,
                baseContentHash: normalized.baseContentHash,
                argumentsBytes: utf8ByteLength(canonicalJson(normalized.arguments)),
              },
              { commandId, runId: active.runId },
            );
            if (toolName === "read") {
              // TOOL-9: reads receive durable policy approval.
              await this.emit(
                "tool.approved",
                {
                  toolCallId,
                  proposalHash,
                  approvalId: this.ids.next(),
                  approvedBy: "policy",
                },
                { commandId, runId: active.runId },
              );
            } else {
              await this.emit(
                "tool.approval_requested",
                { toolCallId, proposalHash, summary, expiresAt: null },
                { commandId, runId: active.runId },
              );
            }
            const record = this.tools.get(toolCallId);
            return {
              result: {
                toolCallId,
                proposalHash,
                proposalRef,
                toolName,
                targetPath: normalized.arguments.path,
                state: record?.state ?? (toolName === "read" ? "approved" : "awaiting_approval"),
                seq: this.lastSeq,
                replayed: false,
              },
              outcome: "succeeded",
            };
          },
        },
        { commandId, runId: active.runId },
      );
      return { ...value, replayed };
    });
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
    return this.withLock(async () => {
      const cached = this.completed<DecisionResult>(commandId);
      if (cached !== null) return { ...cached, replayed: true };

      const tool = this.tools.get(input.toolCallId);
      if (tool === undefined) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
      if (tool.proposalHash !== input.proposalHash) {
        throw violetteError(
          "APPROVAL_MISMATCH",
          "approval does not match the exact proposal hash",
          { details: { expected: tool.proposalHash, received: input.proposalHash } },
        );
      }
      if (tool.state !== "awaiting_approval") {
        throw violetteError("TOOL_NOT_APPROVED", `tool is ${tool.state}, not awaiting approval`);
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
                { commandId, runId: tool.runId },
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
                { commandId, runId: tool.runId },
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
        { commandId, runId: tool.runId },
      );
      return { ...value, replayed };
    });
  }

  async execute(input: {
    toolCallId: string;
    proposalHash: string;
    commandId?: string;
  }): Promise<ToolExecuteResult> {
    // Set before the first await so a concurrent cancel observes that a tool
    // step is in flight and waits for the durable boundary (CAN-3).
    this.executing = true;
    const commandId = input.commandId ?? this.ids.next();
    try {
      await this.ensureReady();
      return await this.withLock(async () => {
        const cached = this.completed<ToolExecuteResult>(commandId);
        if (cached !== null) return { ...cached, replayed: true };

        const tool = this.tools.get(input.toolCallId);
        if (tool === undefined) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
        if (tool.proposalHash !== input.proposalHash) {
          throw violetteError("PROPOSAL_HASH_MISMATCH", "execute does not match the proposal hash");
        }
        this.assertAdmitted("command.tool.execute", tool.toolName);

        if (tool.state === "outcome_unknown") {
          throw violetteError(
            "TOOL_OUTCOME_UNKNOWN",
            "tool outcome is unknown; reconcile before any further execution",
          );
        }
        if (
          tool.state === "succeeded" ||
          tool.state === "failed" ||
          tool.state === "cancelled" ||
          tool.state === "denied" ||
          tool.state === "aborted" ||
          tool.state === "reconciled_applied" ||
          tool.state === "reconciled_not_applied"
        ) {
          throw violetteError("TOOL_ALREADY_FINISHED", `tool is already ${tool.state}`);
        }
        if (tool.state !== "approved") {
          throw violetteError("TOOL_NOT_APPROVED", `tool is ${tool.state}, not approved`);
        }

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
                  await this.emit("tool.started", started, { commandId, runId: tool.runId });
                  maybeCrash(this.crashAt, "tool.read_after_started");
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
                    read: result.summary,
                    patch: null,
                    directorySync: "not_applicable",
                    verification: "read_completed",
                  };
                  await this.emit("tool.finished", finished, { commandId, runId: tool.runId });
                  return {
                    result: this.executeResult(tool, commandId, "succeeded", null, null),
                    outcome: "succeeded",
                  };
                }

                const outcome = await this.mutator.apply(proposal, {
                  toolCallId: tool.toolCallId,
                  commandId,
                  onStarted: async (payload) => {
                    await this.emit("tool.started", payload, { commandId, runId: tool.runId });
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
                  read: null,
                  patch: outcome.patch,
                  directorySync: outcome.directorySync,
                  verification: "content_hash",
                };
                await this.emit("tool.finished", finished, { commandId, runId: tool.runId });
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
                      { commandId, runId: tool.runId },
                    );
                    return {
                      result: this.executeResult(tool, commandId, "failed", null, error.error),
                      outcome: "failed",
                    };
                  }

                  const observed = await this.mutator.hashExisting(tool.targetPath);
                  await this.emitUnknown(tool, "post_verify_mismatch", observed);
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
          { commandId, runId: tool.runId },
        );
        return { ...value, replayed };
      });
    } catch (error) {
      if (error instanceof SimulatedCrash) {
        await this.handleSimulatedCrash();
      }
      throw error;
    } finally {
      this.executing = false;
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
    return this.withLock(async () => {
      const cached = this.completed<ReconcileResult>(commandId);
      if (cached !== null) return { ...cached, replayed: true };

      const tool = this.tools.get(input.toolCallId);
      if (tool === undefined) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
      if (tool.state !== "outcome_unknown") {
        throw violetteError("ILLEGAL_TRANSITION", `tool is ${tool.state}, not outcome_unknown`);
      }
      if (typeof input.decisionId !== "string" || input.decisionId.length === 0) {
        throw violetteError("INVALID_PARAMS", "decisionId is required for user reconciliation");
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
              { commandId, runId: tool.runId },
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
        { commandId, runId: tool.runId },
      );
      return { ...value, replayed };
    });
  }

  // ------------------------------------------------------------- provider

  async startTurn(
    provider: ProviderPort,
    options: {
      messages?: readonly ProviderMessage[];
      tools?: readonly ToolDefinition[];
      iteration?: number;
    } = {},
  ): Promise<TurnResult> {
    await this.ensureReady();
    const plan = await this.withLock(async () => {
      const active = this.activeRun();
      if (active === null || active.state !== "running") {
        throw violetteError(
          "RUN_BLOCKED",
          `cannot start a turn while run is ${active?.state ?? "idle"}`,
        );
      }
      if (active.turn !== null) {
        throw violetteError("TURN_IN_PROGRESS", "a provider turn is already in flight for this run");
      }

      const messages =
        options.messages === undefined
          ? this.buildMessages(active.runId)
          : [...options.messages];
      if (messages.length === 0) throw violetteError("INVALID_PARAMS", "no messages for provider");
      const tools = options.tools ?? TOOL_DEFINITIONS;
      const iteration = options.iteration ?? 1;
      const request: ProviderRequest = {
        requestId: this.ids.next(),
        model: provider.model,
        messages,
        tools,
        maxOutputBytes: active.policy.maxOutputBytes,
        temperature: 0,
        iteration,
      };
      const requestHash = sha256Hex(
        canonicalJson({
          model: request.model,
          messages: request.messages,
          tools: request.tools as unknown as Parameters<typeof canonicalJson>[0],
          maxOutputBytes: request.maxOutputBytes,
          temperature: request.temperature,
          iteration: request.iteration,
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
          toolsProvided: tools.length,
          iteration,
        },
        { runId: active.runId },
      );

      const controller = new AbortController();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const turn: TurnHandle = {
        runId: active.runId,
        controller,
        requestHash,
        done,
        resolveDone,
        abortedEmitted: false,
        framesEmitted: 0,
      };
      active.turn = turn;
      return { active, request, controller, turn };
    });

    const { active, request, controller, turn } = plan;
    const streamId = this.ids.next();
    const frames: StreamFrame[] = [];
    let frameSeq = 0;
    let accumulated = "";
    let toolCall: { providerToolCallId: string; toolName: ToolName; arguments: unknown } | null =
      null;
    let completed: { message: string; frameCount: number } | null = null;
    let failure: VioletteError | null = null;
    let aborted = false;

    try {
      for await (const frame of provider.stream(request, { signal: controller.signal })) {
        if (frame.type === "delta") {
          accumulated += frame.text;
          if (utf8ByteLength(accumulated) > request.maxOutputBytes) {
            throw violetteError(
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
            runId: active.runId,
            timestamp: this.clock(),
            type: "provider.delta",
            durable: false,
            payload: { text: frame.text },
          };
          frameSeq += 1;
          frames.push(streamFrame);
          this.frames.push(streamFrame);
          turn.framesEmitted = frames.length;
          continue;
        }

        if (frame.type === "error") {
          failure = frame.error;
          break;
        }

        if (frame.type === "tool_call") {
          if (controller.signal.aborted) {
            aborted = true;
            break;
          }
          toolCall = frame.toolCall;
          const streamFrame: StreamFrame = {
            schemaVersion: CONTRACT_VERSION,
            frameId: this.ids.next(),
            streamId,
            frameSeq,
            projectId: this.projectId,
            taskId: this.taskId,
            runId: active.runId,
            timestamp: this.clock(),
            type: "provider.tool_call",
            durable: false,
            payload: {
              providerToolCallId: frame.toolCall.providerToolCallId,
              toolName: frame.toolCall.toolName,
              argumentsBytes: utf8ByteLength(
                JSON.stringify(frame.toolCall.arguments ?? null),
              ),
            },
          };
          frameSeq += 1;
          frames.push(streamFrame);
          this.frames.push(streamFrame);
          turn.framesEmitted = frames.length;
          break;
        }

        if (frame.message !== accumulated) {
          throw violetteError(
            "INTERNAL_ERROR",
            "provider completion message does not match streamed deltas",
          );
        }
        completed = { message: accumulated, frameCount: frame.frameCount };
        break;
      }
      if (!aborted && failure === null && completed === null && toolCall === null) {
        throw violetteError("INTERNAL_ERROR", "provider stream ended without a terminal frame");
      }
    } catch (error) {
      if (error instanceof SimulatedCrash) {
        await this.handleSimulatedCrash();
        throw error;
      }
      if (isProviderAbortError(error) || controller.signal.aborted) {
        aborted = true;
      } else {
        failure = toVioletteError(error);
      }
    }

    const outcome = await this.withLock(async () => {
      const record = this.runs.get(active.runId);
      const finish = async (): Promise<TurnResult> => {        if (aborted) {
          await this.finishAbort(turn, active.runId);
          return { aborted: true, message: null, toolCall: null, frames, error: null };
        }
        if (failure !== null) {
          if (record !== undefined && !isTerminalRunState(record.state)) {
            await this.emit("provider.failed", { requestHash: turn.requestHash, error: failure }, {
              runId: active.runId,
            });
            await this.emit("run.failed", { error: failure }, { runId: active.runId });
          }
          return { aborted: false, message: null, toolCall: null, frames, error: failure };
        }
        if (record === undefined || isTerminalRunState(record.state)) {
          return { aborted: true, message: null, toolCall: null, frames, error: null };
        }
        if (record.state === "cancelling") {
          await this.finishAbort(turn, active.runId);
          return { aborted: true, message: null, toolCall: null, frames, error: null };
        }
        if (toolCall !== null) {
          await this.emit(
            "provider.message_completed",
            {
              providerId: provider.providerId,
              model: provider.model,
              requestHash: turn.requestHash,
              messageHash: sha256Hex(Buffer.from(accumulated, "utf8")),
              text: accumulated,
              textBytes: utf8ByteLength(accumulated),
              frameCount: frames.filter((frame) => frame.type === "provider.delta").length,
              finishReason: "tool_call",
            },
            { runId: active.runId },
          );
          record.providerToolCallIds.add(toolCall.providerToolCallId);
          return {
            aborted: false,
            message: accumulated.length === 0 ? null : accumulated,
            toolCall: {
              providerToolCallId: toolCall.providerToolCallId,
              toolName: toolCall.toolName,
              arguments: toolCall.arguments,
              argumentsBytes: utf8ByteLength(JSON.stringify(toolCall.arguments ?? null)),
            },
            frames,
            error: null,
          };
        }
        if (completed === null) {
          const error = violetteError("INTERNAL_ERROR", "provider produced no terminal frame");
          await this.emit("provider.failed", { requestHash: turn.requestHash, error }, {
            runId: active.runId,
          });
          await this.emit("run.failed", { error }, { runId: active.runId });
          return { aborted: false, message: null, toolCall: null, frames, error };
        }
        await this.emit(
          "provider.message_completed",
          {
            providerId: provider.providerId,
            model: provider.model,
            requestHash: turn.requestHash,
            messageHash: sha256Hex(Buffer.from(completed.message, "utf8")),
            text: completed.message,
            textBytes: utf8ByteLength(completed.message),
            frameCount: completed.frameCount,
            finishReason: "stop",
          },
          { runId: active.runId },
        );
        return {
          aborted: false,
          message: completed.message,
          toolCall: null,
          frames,
          error: null,
        };
      };
      return finish();
    });

    await this.withLock(async () => {
      const record = this.runs.get(active.runId);
      if (record !== undefined && record.turn === turn) record.turn = null;
    });
    turn.resolveDone();
    return outcome;
  }

  /**
   * Minimal model-driven agent loop (CONTRACTS §5).
   *
   * Each iteration is exactly one provider turn. A returned tool call is
   * proposed with a runtime `toolCallId` (the provider id is metadata only),
   * read is approved by policy, mutating tools consult the host oracle, the
   * tool executes, and a bounded redacted projection is fed back. The loop ends
   * on provider completion, cancellation, a failure, an approval that the host
   * declined to give, or the iteration limit.
   */
  async runAgentLoop(provider: ProviderPort, options: AgentLoopOptions = {}): Promise<AgentLoopResult> {
    await this.ensureReady();
    const active = this.activeRun();
    if (active === null) throw violetteError("RUN_NOT_FOUND", "no active run");
    const maxIterations = Math.max(
      1,
      Math.min(
        options.maxToolIterations ?? active.policy.maxToolIterations,
        active.policy.maxToolIterations,
      ),
    );
    const conversation: ProviderMessage[] = [
      ...(options.messages ?? this.buildMessages(active.runId)),
    ];
    const toolCallIds: string[] = [];

    for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
      if (this.runState() !== "running") {
        return {
          status: "cancelled",
          iterations: iteration - 1,
          toolCallIds,
          stage: this.runState() === "cancelling" ? "provider" : "idle",
        };
      }
      const turn = await this.startTurn(provider, {
        messages: conversation,
        tools: TOOL_DEFINITIONS,
        iteration,
      });
      if (turn.aborted) {
        return { status: "cancelled", iterations: iteration, toolCallIds, stage: "provider" };
      }
      if (turn.error !== null) {
        return { status: "failed", iterations: iteration, toolCallIds, error: turn.error };
      }
      if (turn.toolCall === null) {
        return {
          status: "completed",
          iterations: iteration,
          toolCallIds,
          message: turn.message ?? "",
        };
      }

      // An aborted/cancelled turn must not execute a tool call, even if the
      // provider delivered both frames.
      if (this.runState() !== "running") {
        return { status: "cancelled", iterations: iteration, toolCallIds, stage: "provider" };
      }

      const rawArguments = turn.toolCall.arguments;
      let proposal: ProposalResult;
      try {
        proposal = await this.propose({
          toolName: turn.toolCall.toolName,
          args: rawArguments as ToolArguments,
          providerToolCallId: turn.toolCall.providerToolCallId,
        });
      } catch (error) {
        const normalized = toVioletteError(error);
        if (normalized.code === "RUN_BLOCKED" || normalized.code === "RUN_TERMINAL") {
          return { status: "cancelled", iterations: iteration, toolCallIds, stage: "approval" };
        }
        return { status: "failed", iterations: iteration, toolCallIds, error: normalized };
      }
      toolCallIds.push(proposal.toolCallId);

      if (proposal.state === "awaiting_approval") {
        const approve = options.approve;
        const approved = approve === undefined
          ? false
          : await approve({
              toolCallId: proposal.toolCallId,
              toolName: proposal.toolName,
              proposalHash: proposal.proposalHash,
              targetPath: proposal.targetPath,
            });
        if (!approved) {
          return {
            status: "awaiting_approval",
            iterations: iteration,
            toolCallIds,
            toolCallId: proposal.toolCallId,
            toolName: proposal.toolName,
            proposalHash: proposal.proposalHash,
            state: proposal.state,
          };
        }
        await this.decide({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
          decision: "approve",
          approvalId: `agent-approval-${proposal.toolCallId}`,
        });
      }

      let executed: ToolExecuteResult;
      try {
        executed = await this.execute({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
        });
      } catch (error) {
        const normalized = toVioletteError(error);
        if (normalized.code === "RUN_BLOCKED" || normalized.code === "RUN_TERMINAL") {
          return { status: "cancelled", iterations: iteration, toolCallIds, stage: "tool" };
        }
        return { status: "failed", iterations: iteration, toolCallIds, error: normalized };
      }

      const projection = await this.projectToolResult(executed, turn.toolCall.providerToolCallId);
      conversation.push({
        role: "tool",
        content: projection.content,
        toolCallId: projection.toolCallId,
        providerToolCallId: projection.providerToolCallId ?? undefined,
      });
    }

    return {
      status: "iteration_limit",
      iterations: maxIterations,
      toolCallIds,
      maxToolIterations: maxIterations,
    };
  }

  // --------------------------------------------------------------- canon

  async appendSessionSummary(input: {
    summary: string;
    commandId?: string;
  }): Promise<{ seq: number; replayed: boolean }> {
    await this.ensureReady();
    const commandId = input.commandId ?? this.ids.next();
    return this.withLock(async () => {
      const cached = this.completed<{ seq: number; replayed: boolean }>(commandId);
      if (cached !== null) return { ...cached, replayed: true };
      const active = this.activeRun();
      if (active === null) throw violetteError("RUN_NOT_FOUND", "no active run");
      if (input.summary.length === 0) throw violetteError("INVALID_PARAMS", "summary is empty");
      this.assertAdmitted("command.session.note");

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
              { commandId, runId: active.runId },
            );
            return { result: { seq: this.lastSeq, replayed: false }, outcome: "succeeded" };
          },
        },
        { commandId, runId: active.runId },
      );
      return { ...value, replayed };
    });
  }

  /**
   * Runtime attestation component (CMP-7a). Verifies the chain and produces an
   * immutable snapshot with a digest. This is deliberately separate from the
   * pure compiler: it reads the filesystem and is allowed to.
   */
  async attestCanonSnapshot(): Promise<{
    branchId: string;
    rows: readonly EventEnvelope[];
    verified: true;
    lastRowHash: string;
    rowCount: number;
    snapshotDigest: string;
  }> {
    const verified = await this.canon.verify();
    if (!verified.ok) {
      throw violetteError("COMPILE_UNVERIFIED_CANON", "Canon failed verification", {
        details: {
          failures: verified.failures as unknown as Record<string, never>,
          repairable: verified.repairable,
        },
      });
    }
    const rows = await this.canon.readAll();
    return {
      branchId: this.branchId,
      rows,
      verified: true,
      lastRowHash: verified.lastRowHash,
      rowCount: rows.length,
      snapshotDigest: computeSnapshotDigest(rows),
    };
  }

  async compile(input: CompileInput): Promise<CompileResult> {
    this.assertLive();
    if (!this.initialized) {
      // CMP-1: Compile never initializes storage or appends as a side effect.
      throw violetteError("RUN_NOT_FOUND", "runtime is not initialized; no active run to compile");
    }
    return this.withLock(async () => {
      const active = this.activeRun();
      if (active === null) throw violetteError("RUN_NOT_FOUND", "no active run");

      const snapshot = await this.attestCanonSnapshot();
      const unresolved: UnresolvedSideEffect[] = [...this.taskUnresolved.values()].map((entry) => ({
        toolCallId: entry.toolCallId,
        unknownEventId: entry.unknownEventId,
        targetPath: entry.targetPath,
        baseContentHash: entry.baseContentHash,
        plannedPostContentHash: entry.plannedPostContentHash,
      }));
      const request: CompileRequest = {
        compileId: input.compileId,
        projectId: this.projectId,
        taskId: this.taskId,
        runId: active.runId,
        canon: snapshot,
        userMessage: input.userMessage,
        budget: input.budget,
        selection: input.selection,
        unresolvedSideEffects: unresolved,
      };
      return this.compiler.compile(request);
    });
  }

  // -------------------------------------------------------------- queries

  async events(): Promise<readonly EventEnvelope[]> {
    return this.canon.readAll();
  }

  async verifyCanon(): Promise<CanonVerifyResult> {
    return this.canon.verify();
  }

  async headSeq(): Promise<number> {
    return this.canon.headSeq();
  }

  async sizeMetric(): Promise<import("@violette/contracts").CanonSizeMetric> {
    return this.canon.sizeMetric();
  }

  /**
   * Measures startup verification cost (CANON-12): a full frame/chain verify of
   * the branch. This is an observation, not a performance guarantee.
   */
  async verificationCost(): Promise<{ bytes: number; rows: number; durationMs: number }> {
    const started = Date.now();
    const verified = await this.canon.verify();
    const durationMs = Math.max(0, Date.now() - started);
    return {
      bytes: verified.fileBytes,
      rows: verified.ok ? verified.rows : verified.rowsRead,
      durationMs,
    };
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
    return this.activeRun()?.state ?? "idle";
  }

  runId(): string | null {
    return this.activeRunId;
  }

  unresolvedToolCallIds(): readonly string[] {
    return [...this.taskUnresolved.keys()];
  }

  async dispose(): Promise<void> {
    if (this.isDisposed) return;
    for (const record of this.runs.values()) record.turn?.controller.abort();
    this.isDisposed = true;
    await this.transport.close();
    await this.canon.close();
  }

  // ------------------------------------------------------------ internals

  private async withLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    this.lockDepth += 1;
    try {
      return await work();
    } finally {
      this.lockDepth -= 1;
      release();
    }
  }

  private async ensureReady(): Promise<void> {
    this.assertLive();
    if (!this.initialized) await this.init();
  }

  private assertLive(): void {
    if (this.crashed) {
      throw violetteError("INTERNAL_ERROR", "this instance simulated a crash; create a new instance");
    }
    if (this.isDisposed) throw violetteError("INTERNAL_ERROR", "system is disposed");
  }

  private activeRun(): RunRecord | null {
    return this.activeRunId === null ? null : (this.runs.get(this.activeRunId) ?? null);
  }

  private outstandingTool(runId: string): ToolRecord | null {
    for (const tool of this.tools.values()) {
      if (
        tool.runId === runId &&
        (tool.state === "awaiting_approval" ||
          tool.state === "approved" ||
          tool.state === "executing")
      ) {
        return tool;
      }
    }
    return null;
  }

  private assertAdmitted(commandType: CommandType, toolName?: ToolName): void {
    const runState = this.runState();
    const effectiveState =
      runState !== "idle" && isTerminalRunState(runState) && commandType === "command.task.start"
        ? "idle"
        : runState;
    const result = admitCommand({
      commandType,
      runState: effectiveState,
      unresolvedOutcomes: this.taskUnresolved.size,
      ...(toolName === undefined ? {} : { toolName }),
    });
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
      throw violetteError(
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
            state: this.tools.get(event.payload.toolCallId)?.state ?? "awaiting_approval",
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
          return { stage: event.payload.stage, seq: event.seq, replayed: true };
        case "session.summary_appended":
          return { seq: event.seq, replayed: true };
        default:
          break;
      }
    }
    return null;
  }

  private reserveLedger(
    commandId: string,
    commandType: CommandType,
    toolCallId: string | null,
  ): void {
    this.ledger.set(commandId, {
      commandId,
      commandType,
      toolCallId,
      state: "in_progress",
      outcome: null,
      result: null,
      error: null,
    });
  }

  private completeLedger(
    commandId: string,
    result: unknown,
    outcome: "succeeded" | "failed" | "unknown",
    error: VioletteError | null = null,
  ): void {
    const entry = this.ledger.get(commandId);
    if (entry === undefined) return;
    entry.state = "completed";
    entry.outcome = outcome;
    entry.result = outcome === "succeeded" ? structuredClone(result) : null;
    entry.error = error;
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
        throw violetteError("COMMAND_IN_PROGRESS", "the same commandId is already in progress", {
          details: { commandId: params.commandId },
        });
      }
      const cached = this.completed<T>(params.commandId);
      if (cached === null) {
        throw violetteError("COMMAND_OUTCOME_UNKNOWN", "command has no recorded result");
      }
      return { value: cached, replayed: true };
    }

    // Reserve the commandId before awaiting the durable receipt so a
    // concurrent duplicate cannot slip through between receipt and ledger.
    this.reserveLedger(params.commandId, params.commandType, params.toolCallId);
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
      const completionRunId = ctx.runId ?? this.activeRunId;
      await this.emit(
        "command.completed",
        {
          commandId: params.commandId,
          commandType: params.commandType,
          outcome,
        },
        { ...ctx, runId: completionRunId, commandId: params.commandId },
      );
      this.completeLedger(params.commandId, result, outcome);
      return { value: result, replayed: false };
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      const normalized = toVioletteError(error);
      if (normalized.retryable) {
        this.ledger.delete(params.commandId);
        throw normalized;
      }
      const completionRunId = ctx.runId ?? this.activeRunId;
      await this.emit(
        "command.completed",
        {
          commandId: params.commandId,
          commandType: params.commandType,
          outcome: "failed",
        },
        { ...ctx, runId: completionRunId, commandId: params.commandId },
      );
      this.completeLedger(params.commandId, null, "failed", normalized);
      throw normalized;
    }
  }

  private async emit<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    ctx: EmitContext,
  ): Promise<EventEnvelope> {
    const taskId = "taskId" in ctx ? ctx.taskId ?? null : this.taskId;
    const runId = "runId" in ctx ? ctx.runId ?? null : this.activeRunId;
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
    this.assertEmissionValid(type, payload, runId);
    const envelope = await this.transport.append(draft as DurableEventDraft);
    this.applyEvent(envelope, false);
    return envelope;
  }

  /**
   * CMD-2: the transition is validated against the current state before the
   * durable append. A rejected transition never reaches Canon.
   */
  private assertEmissionValid(type: EventType, payload: unknown, runId: string | null): void {
    if (type === "run.started") {
      if (runId === null) throw violetteError("INTERNAL_ERROR", "run.started requires a runId");
      if (this.runs.has(runId)) {
        throw violetteError("RUN_TERMINAL", "runId already has a run record", {
          details: { runId },
        });
      }
      return;
    }
    if (type.startsWith("run.")) {
      if (runId === null || !this.runs.has(runId)) {
        throw violetteError("RUN_NOT_FOUND", "run event requires an existing run");
      }
      const record = this.runs.get(runId);
      if (record === undefined) throw violetteError("RUN_NOT_FOUND", "run event requires an existing run");
      const result = applyRunEvent(record.state, type as Parameters<typeof applyRunEvent>[1]);
      if (!result.ok) throw violetteError(result.code, result.message, { details: { runId } });
      return;
    }
    if (type === "tool.proposed") {
      const toolCallId = (payload as { toolCallId?: unknown }).toolCallId;
      if (typeof toolCallId !== "string") {
        throw violetteError("INTERNAL_ERROR", "tool.proposed requires a toolCallId");
      }
      if (this.tools.has(toolCallId)) {
        throw violetteError("TOOL_IN_PROGRESS", "toolCallId already exists", {
          details: { toolCallId },
        });
      }
      return;
    }
    // Durable projection metadata is not a tool state transition.
    if (type === "tool.result_projected") return;
    if (type.startsWith("tool.")) {
      const toolCallId = (payload as { toolCallId?: unknown }).toolCallId;
      if (typeof toolCallId !== "string") {
        throw violetteError("INTERNAL_ERROR", `${type} requires a toolCallId`);
      }
      const tool = this.tools.get(toolCallId);
      if (tool === undefined) {
        throw violetteError("TOOL_NOT_FOUND", `${type} references an unknown tool`, {
          details: { toolCallId },
        });
      }
      const resolution =
        type === "tool.reconciled"
          ? ((payload as { resolution?: "applied" | "not_applied" }).resolution ?? undefined)
          : undefined;
      const result = applyToolEvent(
        tool.state,
        type as Parameters<typeof applyToolEvent>[1],
        resolution === undefined ? undefined : { reconciliationResolution: resolution },
      );
      if (!result.ok) {
        throw violetteError(result.code, result.message, { details: { toolCallId } });
      }
    }
  }

  private applyEvent(event: EventEnvelope, replay: boolean): void {
    void replay;
    function fail(message: string, details: Record<string, unknown>): never {
      throw violetteError("CANON_INTEGRITY", message, {
        details: details as Record<string, never>,
      });
    }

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
      case "run.started": {
        if (event.runId === null) fail("run.started without runId", { seq: event.seq });
        if (this.runs.has(event.runId)) {
          fail("duplicate run.started for one runId", { runId: event.runId, seq: event.seq });
        }
        this.runs.set(event.runId, {
          runId: event.runId,
          state: "running",
          policy: event.payload.policy,
          unresolved: new Set<string>(),
          reconciledSinceBlock: [],
          cancelRequested: false,
          turnsCompleted: 0,
          turn: null,
          providerToolCallIds: new Set<string>(),
          lastTerminalStage: "idle",
        });
        this.activeRunId = event.runId;
        return;
      }
      case "run.blocked":
      case "run.unblocked":
      case "run.cancel_requested":
      case "run.cancelled":
      case "run.completed":
      case "run.failed": {
        if (event.runId === null) fail("run event without runId", { seq: event.seq });
        const record = this.runs.get(event.runId);
        if (record === undefined) fail("run event for unknown run", { runId: event.runId });
        const result = applyRunEvent(record.state, event.type);
        if (!result.ok) {
          fail(`illegal run transition during replay: ${result.message}`, {
            runId: event.runId,
            code: result.code,
          });
        }
        record.state = result.next;
        if (event.type === "run.cancel_requested") record.cancelRequested = true;
        if (event.type === "run.blocked") record.reconciledSinceBlock = [];
        if (event.type === "run.unblocked") {
          record.reconciledSinceBlock = [...event.payload.reconciledToolCallIds];
        }
        if (event.type === "run.cancelled") record.lastTerminalStage = event.payload.stage;
        return;
      }
      case "provider.message_completed": {
        if (event.runId !== null) {
          const record = this.runs.get(event.runId);
          if (record !== undefined) {
            record.turnsCompleted += 1;
            this.turnsCompleted += 1;
          }
        }
        return;
      }
      case "session.summary_appended":
      case "user.message":
      case "provider.started":
      case "provider.aborted":
      case "provider.failed":
      case "runtime.started":
      case "runtime.restarted":
      case "canon.repaired":
      case "canon.lease_broken":
      case "tool.result_projected":
        return;
      case "tool.proposed": {
        if (event.runId === null) fail("tool.proposed without runId", { seq: event.seq });
        if (this.tools.has(event.payload.toolCallId)) {
          fail("duplicate tool.proposed", { toolCallId: event.payload.toolCallId });
        }
        const record: ToolRecord = {
          toolCallId: event.payload.toolCallId,
          providerToolCallId: event.payload.providerToolCallId,
          origin: event.payload.origin,
          runId: event.runId,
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
        this.transitionToolFor(event.payload.toolCallId, "tool.approval_requested", event.seq, { fail });
        return;
      case "tool.approved": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined) tool.approvalId = event.payload.approvalId;
        this.transitionToolFor(event.payload.toolCallId, "tool.approved", event.seq, { fail });
        return;
      }
      case "tool.denied":
        this.transitionToolFor(event.payload.toolCallId, "tool.denied", event.seq, { fail });
        return;
      case "tool.cancelled":
        this.transitionToolFor(event.payload.toolCallId, "tool.cancelled", event.seq, { fail });
        return;
      case "tool.aborted":
        this.transitionToolFor(event.payload.toolCallId, "tool.aborted", event.seq, { fail });
        return;
      case "tool.started": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined) {
          tool.started = event.payload;
          tool.commandId = event.payload.commandId;
        }
        this.transitionToolFor(event.payload.toolCallId, "tool.started", event.seq, { fail });
        return;
      }
      case "tool.finished": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined) tool.postContentHash = event.payload.postContentHash;
        this.transitionToolFor(event.payload.toolCallId, "tool.finished", event.seq, { fail });
        return;
      }
      case "tool.failed":
        this.transitionToolFor(event.payload.toolCallId, "tool.failed", event.seq, { fail });
        return;
      case "tool.outcome_unknown": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined) tool.unknownEventId = event.eventId;
        this.transitionToolFor(event.payload.toolCallId, "tool.outcome_unknown", event.seq, {
          fail,
        });
        this.taskUnresolved.set(event.payload.toolCallId, {
          toolCallId: event.payload.toolCallId,
          unknownEventId: event.eventId,
          targetPath: event.payload.evidence.targetPath,
          baseContentHash: event.payload.evidence.baseContentHash,
          plannedPostContentHash: event.payload.evidence.plannedPostContentHash,
        });
        if (event.runId !== null) this.runs.get(event.runId)?.unresolved.add(event.payload.toolCallId);
        return;
      }
      case "tool.reconciled": {
        const tool = this.tools.get(event.payload.toolCallId);
        this.transitionToolFor(
          event.payload.toolCallId,
          "tool.reconciled",
          event.seq,
          { fail },
          event.payload.resolution,
        );
        this.taskUnresolved.delete(event.payload.toolCallId);
        if (event.runId !== null) {
          const record = this.runs.get(event.runId);
          record?.unresolved.delete(event.payload.toolCallId);
          record?.reconciledSinceBlock.push(event.payload.toolCallId);
        }
        if (tool !== undefined && event.payload.resolution === "applied") {
          tool.postContentHash = event.payload.evidence.observedContentHash;
        }
        return;
      }
      default:
        return;
    }
  }

  private transitionToolFor(
    toolCallId: string,
    type: Parameters<typeof applyToolEvent>[1],
    seq: number,
    options: { fail: (message: string, details: Record<string, unknown>) => never },
    resolution?: "applied" | "not_applied",
  ): void {
    const tool = this.tools.get(toolCallId);
    if (tool === undefined) {
      options.fail("event references unknown tool", { toolCallId });
    }
    const result = applyToolEvent(
      tool.state,
      type,
      resolution === undefined ? undefined : { reconciliationResolution: resolution },
    );
    if (!result.ok) {
      options.fail(`illegal tool transition during replay: ${result.message}`, {
        toolCallId,
        code: result.code,
      });
    }
    tool.state = result.next;
    tool.seq = seq;
  }

  private async recover(): Promise<void> {
    // 1. Durable tool.started without a terminal event. A read has no external
    //    side effect: abort it instead of blocking the run (REC-1).
    for (const tool of [...this.tools.values()]) {
      if (tool.state !== "executing" || tool.started === null) continue;
      if (tool.toolName === "read") {
        await this.emit(
          "tool.aborted",
          { toolCallId: tool.toolCallId, reason: "crashed_during_read" },
          { commandId: tool.started.commandId, runId: tool.runId },
        );
        await this.completeInterruptedCommand(tool.started.commandId, "failed");
        continue;
      }
      const observed = await this.mutator.hashExisting(tool.targetPath);
      await this.emitUnknown(tool, "crash_after_started", observed);
    }

    // 2. Receipts that never reached tool.started.
    for (const entry of [...this.ledger.values()]) {
      if (entry.state !== "in_progress") continue;
      if (entry.commandType === "command.tool.execute" && entry.toolCallId !== null) {
        const tool = this.tools.get(entry.toolCallId);
        if (tool !== undefined && tool.state === "approved") {
          await this.emit(
            "tool.aborted",
            { toolCallId: tool.toolCallId, reason: "crashed_before_start" },
            { commandId: entry.commandId, runId: tool.runId },
          );
          await this.completeInterruptedCommand(entry.commandId, "failed");
          continue;
        }
      }
      await this.completeInterruptedCommand(entry.commandId, "unknown");
    }

    // 3. Hash-evidence reconciliation when the observed content is decisive.
    if (this.reconcilePolicy === "hash_if_decisive") {
      for (const entry of [...this.taskUnresolved.values()]) {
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
    const active = this.activeRun();
    if (active !== null && active.state === "cancelling") {
      await this.emit(
        "run.cancelled",
        { reason: this.lastCancelReason, stage: "idle", framesEmitted: 0 },
        { runId: active.runId },
      );
    }

    // 5. Re-entrant repair for a blocked run with zero unresolved outcomes
    //    (REC-12): a crash between tool.reconciled and run.unblocked must not
    //    strand the run.
    const current = this.activeRun();
    if (
      current !== null &&
      current.state === "blocked" &&
      this.taskUnresolved.size === 0
    ) {
      await this.emit(
        "run.unblocked",
        { reconciledToolCallIds: [...current.reconciledSinceBlock] },
        { runId: current.runId },
      );
    }
  }

  private async completeInterruptedCommand(
    commandId: string | null,
    outcome: "failed" | "unknown",
  ): Promise<void> {
    if (commandId === null) return;
    const entry = this.ledger.get(commandId);
    if (entry === undefined || entry.state === "completed") return;
    await this.emit(
      "command.completed",
      { commandId, commandType: entry.commandType, outcome },
      { commandId },
    );
    this.completeLedger(commandId, null, outcome);
  }

  private async finishAbort(turn: TurnHandle, runId: string): Promise<void> {
    const record = this.runs.get(runId);
    if (record === undefined || isTerminalRunState(record.state)) return;
    if (!turn.abortedEmitted) {
      turn.abortedEmitted = true;
      await this.emit(
        "provider.aborted",
        {
          requestHash: turn.requestHash,
          reason: "run_cancelled",
          framesEmitted: turn.framesEmitted,
        },
        { runId },
      );
    }
    await this.ensureCancelRequested(this.lastCancelReason);
    if (!isTerminalRunState(record.state)) {
      await this.emit(
        "run.cancelled",
        {
          reason: this.lastCancelReason,
          stage: "provider",
          framesEmitted: turn.framesEmitted,
        },
        { runId },
      );
    }
  }

  private async emitUnknown(
    tool: ToolRecord,
    reason: "crash_after_started" | "post_verify_mismatch" | "external_race",
    observed: string | null,
  ): Promise<void> {
    if (tool.state === "outcome_unknown") return;
    const evidence = await this.buildEvidence(tool, observed);
    await this.emit(
      "tool.outcome_unknown",
      {
        toolCallId: tool.toolCallId,
        commandId: tool.started?.commandId ?? tool.commandId ?? "",
        proposalHash: tool.proposalHash,
        reason,
        evidence,
      },
      { commandId: tool.started?.commandId ?? null, runId: tool.runId },
    );
    const active = this.activeRun();
    if (active !== null && active.state === "running") {
      await this.emit(
        "run.blocked",
        { reason: "unresolved_side_effect", toolCallIds: [...this.taskUnresolved.keys()] },
        { runId: active.runId },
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
      { runId: tool.runId },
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
    const active = this.activeRun();
    if (
      this.taskUnresolved.size === 0 &&
      active !== null &&
      active.state === "blocked"
    ) {
      await this.emit(
        "run.unblocked",
        { reconciledToolCallIds: [...active.reconciledSinceBlock] },
        { runId: active.runId },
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
    const active = this.activeRun();
    if (active === null || active.cancelRequested) return;
    if (active.state !== "running" && active.state !== "blocked") return;
    await this.emit(
      "run.cancel_requested",
      { requestedBy: "user", reason },
      { runId: active.runId },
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
      proposal.runId !== tool.runId ||
      proposal.toolName !== tool.toolName
    ) {
      throw violetteError("PROPOSAL_HASH_MISMATCH", "stored proposal failed scope/hash verification");
    }
    tool.proposal = proposal;
    return proposal;
  }

  private executeResult(
    tool: ToolRecord,
    commandId: string,
    status: ToolExecuteResult["status"],
    postContentHash: string | null,
    error: VioletteError | null,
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

  private buildMessages(runId: string): ProviderMessage[] {
    const messages: ProviderMessage[] = [];
    const relevant = this.rawEvents
      .filter(
        (event) =>
          event.runId === runId &&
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

  /**
   * Builds the bounded, redacted projection sent to the provider and records
   * its metadata in Canon. The projection content itself stays ephemeral.
   */
  private async projectToolResult(
    executed: ToolExecuteResult,
    providerToolCallId: string | null,
  ): Promise<ToolResultProjection> {
    const record = this.tools.get(executed.toolCallId);
    let original: string;
    if (executed.status === "succeeded" && record?.toolName === "read") {
      const finished = [...this.rawEvents]
        .reverse()
        .find(
          (event) =>
            event.type === "tool.finished" && event.payload.toolCallId === executed.toolCallId,
        );
      if (finished !== undefined && finished.type === "tool.finished" && finished.payload.result !== null) {
        original = (await this.blobs.get(finished.payload.result.ref)).toString("utf8");
      } else {
        original = "";
      }
    } else {
      original = JSON.stringify({
        toolCallId: executed.toolCallId,
        toolName: executed.toolName,
        targetPath: executed.targetPath,
        status: executed.status,
        postContentHash: executed.postContentHash,
        error: executed.error === null ? null : { code: executed.error.code, message: executed.error.message },
      });
    }

    const originalBytes = utf8ByteLength(original);
    const redacted = redactProjection(original);
    let content = redacted.text;
    let truncated = false;
    if (utf8ByteLength(content) > PROVIDER_TOOL_RESULT_MAX_BYTES) {
      const bytes = Buffer.from(content, "utf8");
      const sliced = sliceUtf8Range(bytes, 0, PROVIDER_TOOL_RESULT_MAX_BYTES);
      content = sliced.content.toString("utf8");
      truncated = true;
    }
    const projectionHash = sha256Hex(Buffer.from(content, "utf8"));
    const projectionBytes = utf8ByteLength(content);
    const status = executed.status === "cancelled" ? "cancelled" : executed.status;

    await this.withLock(async () => {
      await this.emit(
        "tool.result_projected",
        {
          toolCallId: executed.toolCallId,
          providerToolCallId,
          toolName: executed.toolName,
          status,
          originalHash: sha256Hex(Buffer.from(original, "utf8")),
          projectionHash,
          originalBytes,
          projectionBytes,
          truncated,
          redactions: redacted.redactions,
          summary: `${executed.toolName} ${status}: ${originalBytes} -> ${projectionBytes} bytes${truncated ? " (truncated)" : ""}`,
        },
        { runId: record?.runId ?? null },
      );
    });

    return {
      toolCallId: executed.toolCallId,
      providerToolCallId,
      toolName: executed.toolName,
      status,
      targetPath: executed.targetPath,
      content,
      originalHash: sha256Hex(Buffer.from(original, "utf8")),
      projectionHash,
      originalBytes,
      projectionBytes,
      truncated,
      redactions: redacted.redactions,
    };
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
    const normalized: ToolArguments = { path };
    const offset = record["offset"];
    const limit = record["limit"];
    if (offset !== undefined) {
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw violetteError("INVALID_PARAMS", "read offset must be a non-negative integer");
      }
      (normalized as { offset?: number }).offset = offset;
    }
    if (limit !== undefined) {
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
        throw violetteError("INVALID_PARAMS", "read limit must be a positive integer");
      }
      (normalized as { limit?: number }).limit = limit;
    }
    return { arguments: normalized, baseContentHash: null };
  }
  const baseContentHash = record["baseContentHash"];
  if (!isSha256Hex(baseContentHash)) {
    throw violetteError("INVALID_PARAMS", "mutating tools require a sha256 baseContentHash");
  }
  if (toolName === "write") {
    const content = record["content"];
    if (typeof content !== "string") {
      throw violetteError("INVALID_PARAMS", "write requires string content");
    }
    return { arguments: { path, content, baseContentHash }, baseContentHash };
  }
  const oldText = record["oldText"];
  const newText = record["newText"];
  if (typeof oldText !== "string" || oldText.length === 0 || typeof newText !== "string") {
    throw violetteError("INVALID_PARAMS", "edit requires non-empty oldText and string newText");
  }
  return { arguments: { path, oldText, newText, baseContentHash }, baseContentHash };
}

function toVioletteError(error: unknown): VioletteError {
  if (isVioletteError(error)) return error;
  if (error instanceof ToolProtocolFailure) return error.error;
  return violetteError(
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

function terminalStage(record: RunRecord | null): CancelResult["stage"] {
  if (record === null) return "idle";
  return record.lastTerminalStage;
}

async function waitForTurn(done: Promise<void>): Promise<void> {
  await Promise.race([done, new Promise<void>((resolve) => setTimeout(resolve, CANCEL_TURN_WAIT_MS))]);
}
