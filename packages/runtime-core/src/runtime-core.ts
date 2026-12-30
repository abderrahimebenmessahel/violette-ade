import {
  CONTRACT_VERSION,
  RUNTIME_SCOPED_EVENT_TYPES,
  admitCommand,
  applyRunEvent,
  applyToolEvent,
  buildEventDraft,
  canonicalJson,
  estimateTokensFromBytes,
  isSupportedContractVersion,
  isVioletteError,
  isProviderAbortError,
  isTerminalRunState,
  isToolNameForVersion,
  toolDefinitionsForRun,
  violetteError,
  sha256Hex,
  type AgentLoopOptions,
  type AgentLoopResult,
  type CommandProgressSink,
  type CommandType,
  type CompileRequest,
  type CompileResult,
  type ContractVersion,
  type DecisionResult,
  type DurableEventDraft,
  type EventEnvelope,
  type EventPayloads,
  type EventType,
  type VioletteError,
  type ProposalResult,
  type ProviderMessage,
  type ProviderPort,
  type ProviderRequest,
  type ProviderToolCall,
  type ReconcileResult,
  type RunPolicy,
  type RunState,
  type StreamFrame,
  type ToolBeginStarted,
  type ToolDefinition,
  type ToolExecuteResult,
  type ToolName,
  type ToolRunOutcome,
  type ToolState,
  type TurnResult,
} from "@violette/contracts";
import { buildToolResultProjection } from "./provider/tool-result.ts";
import {
  MAX_PROVIDER_BATCH_DIAGNOSTICS,
  MAX_PROVIDER_BATCH_TOOL_CALLS,
  findConflictingBatchMutations,
  prepareProviderBatchToolCall,
  providerBatchDiagnosticFromCalls,
  serializeProviderArguments,
  type ProviderBatchCallResultStatus,
  type ProviderBatchCallStatus,
  type ProviderBatchDiagnostic,
  type ProviderBatchToolCall,
  type RuntimeProviderMessage,
} from "./provider/batch.ts";
import {
  createOpenAICompatibleProvider,
  type OpenAICompatibleOptions,
} from "./provider/openai-compatible.ts";
import {
  RuntimeProjection,
  type RunRecord,
  type ToolRecord,
  type TurnHandle,
} from "./state/projection.ts";
import {
  MAX_CONTEXT_MESSAGES_DEFAULT,
  MAX_STREAM_FRAMES_DEFAULT,
  assertRuntimeCoreOptions,
  buildRunPolicy,
  type RuntimeCoreInitResult,
  type RuntimeCoreOptions,
} from "./types.ts";

const CANCEL_TURN_WAIT_MS = 2_000;

export interface TaskStartResult {
  runId: string;
  seq: number;
  replayed: boolean;
}

export interface CancelResult {
  stage: "provider" | "approval" | "idle" | "tool";
  seq: number;
  replayed: boolean;
}

export interface CompleteRunResult {
  seq: number;
  replayed: boolean;
}

export interface SummaryResult {
  seq: number;
  replayed: boolean;
}

export interface CompileInput {
  compileId: string;
  userMessage: string;
  budget: CompileRequest["budget"];
  selection: CompileRequest["selection"];
}

interface EmitContext {
  commandId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  causationId?: string | null;
  correlationId?: string | null;
  /** Explicit run-scoped version for pre-run rows (task.start receipts, run.started). */
  schemaVersion?: ContractVersion;
}

interface CommandRun<T> {
  value: T;
  replayed: boolean;
}

interface DriverSignal {
  promise: Promise<void>;
  resolve(): void;
}

type DriverPendingState =
  | "awaiting_decision"
  | "approved"
  | "denied"
  | "executed"
  | "cancelled";

interface DriverPending {
  toolCallId: string;
  proposalHash: string;
  providerToolCallId: string | null;
  batchOrder: number | null;
  state: DriverPendingState;
  executed: ToolExecuteResult | null;
  signal: DriverSignal;
}

interface RunDriver {
  runId: string;
  turnsUsed: number;
  pending: DriverPending | null;
  stopped: boolean;
  done: Promise<void>;
}

/** Extended turn result: one provider turn may contain an ordered batch. */
export interface RuntimeTurnResult extends TurnResult {
  toolCalls: readonly ProviderBatchToolCall[];
  requestHash: string;
}

interface SessionBatchCall {
  order: number;
  call: ProviderBatchToolCall;
  runtimeToolCallId: string | null;
  proposalHash: string | null;
  status: ProviderBatchCallStatus;
  resultStatus: ProviderBatchCallResultStatus | null;
  toolMessage: RuntimeProviderMessage | null;
  errorCode: string | null;
  errorReason: string | null;
}

interface PendingBatchResume {
  order: number;
  executed: ToolExecuteResult;
  fromDriver: boolean;
}

interface ActiveProviderBatch {
  batchId: string;
  diagnostic: ProviderBatchDiagnostic;
  assistantText: string;
  calls: SessionBatchCall[];
  nextOrder: number;
  pendingResume: PendingBatchResume | null;
  awaitingOrder: number | null;
}

interface AgentLoopSession {
  conversation: RuntimeProviderMessage[];
  batch: ActiveProviderBatch | null;
  toolCallIds: string[];
  turnsUsed: number;
}

interface ActiveToolExecution {
  key: string;
  runId: string;
  toolCallId: string;
  commandId: string;
  contractVersion: ContractVersion;
  controller: AbortController;
  terminalDone: Promise<void>;
  resolveTerminal: () => void;
  terminalAppended: boolean;
}

interface ProgressSinkHandle extends CommandProgressSink {
  close(): void;
}

function createDriverSignal(): DriverSignal {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  let settled = false;
  return {
    promise,
    resolve(): void {
      if (settled) return;
      settled = true;
      resolve();
    },
  };
}

/**
 * Production RuntimeCore for the Violette ADE walking skeleton.
 *
 * Responsibilities:
 * - serialize every state-changing command (one actor lock);
 * - replay durable rows into run/tool/ledger projections and key run state by
 *   `runId` so sequential runs are exact;
 * - own the run lifecycle, cancellation, recovery and the task-scoped
 *   unresolved-outcome set;
 * - drive provider turns and the bounded model -> tool -> result loop;
 * - request an attested snapshot and call the pure CompilePort.
 *
 * It deliberately does NOT implement Canon framing/storage, file mutation,
 * JSON-RPC, Theia, or provider credentials: those arrive through the
 * injected host ports.
 */
export class RuntimeCore {
  private readonly options: RuntimeCoreOptions;
  private readonly projection = new RuntimeProjection();
  private readonly policy: RunPolicy;
  private readonly maxContextMessages: number;
  private readonly maxStreamFrames: number;
  private readonly streamFrameLog: StreamFrame[] = [];
  private readonly batchDiagnostics: ProviderBatchDiagnostic[] = [];
  private readonly cancellationRequested = new Set<string>();
  private readonly unrecoverable: (error: unknown) => boolean;
  /** Active split-lock tool executions keyed by `${runId}:${toolCallId}`. */
  private readonly toolExecutions = new Map<string, ActiveToolExecution>();
  /** Runs with a command.run.cancel currently waiting for its terminal boundary. */
  private readonly pendingCancelRuns = new Set<string>();

  private lockDepth = 0;
  private tail: Promise<void> = Promise.resolve();
  private initialized = false;
  private isDisposed = false;
  private lastCancelReason: string | null = null;
  private executing = false;
  /** Exactly one background driver per admitted run when a provider is configured. */
  private readonly drivers = new Map<string, RunDriver>();

  constructor(options: RuntimeCoreOptions) {
    assertRuntimeCoreOptions(options);
    this.options = options;
    this.policy = buildRunPolicy(options);
    this.maxContextMessages = options.maxContextMessages ?? MAX_CONTEXT_MESSAGES_DEFAULT;
    this.maxStreamFrames = options.maxStreamFrames ?? MAX_STREAM_FRAMES_DEFAULT;
    this.unrecoverable = options.isUnrecoverable ?? (() => false);
  }

  // ------------------------------------------------------------- lifecycle

  /**
   * Replays the verified branch, appends the Canon control rows produced by
   * the opener, appends `runtime.started`/`runtime.restarted`, and then runs
   * crash recovery. The host serves no command before this settles.
   */
  async init(): Promise<RuntimeCoreInitResult> {
    this.assertLive();
    if (this.initialized) {
      return this.initResult();
    }

    const existing = await this.options.canon.readAll();
    for (const event of existing) this.projection.apply(event);
    const isFirstRuntime = existing.length === 0;
    const previousRuntimeId = findPreviousRuntimeId(existing);

    if (this.options.controls.leaseBreak !== null) {
      await this.emit("canon.lease_broken", this.options.controls.leaseBreak, {
        taskId: null,
        runId: null,
      });
    }
    if (this.options.controls.repair !== null) {
      await this.emit("canon.repaired", this.options.controls.repair.payload, {
        taskId: null,
        runId: null,
      });
    }

    const recoveredTools = [...this.projection.tools.values()].filter(
      (tool) => tool.state === "executing",
    ).length;

    if (isFirstRuntime) {
      await this.emit(
        "runtime.started",
        {
          runtimeId: this.newId(),
          contractVersion: CONTRACT_VERSION,
          platform: this.options.platform,
          nodeVersion: this.options.nodeVersion,
          pid: this.options.pid,
        },
        { taskId: null, runId: null },
      );
    } else {
      await this.emit(
        "runtime.restarted",
        {
          runtimeId: this.newId(),
          previousRuntimeId,
          recoveredTools,
          unresolvedOutcomes: this.projection.taskUnresolved.size,
        },
        { taskId: null, runId: null },
      );
    }

    await this.recover();
    this.initialized = true;
    return this.initResult();
  }

  private initResult(): RuntimeCoreInitResult {
    const active = this.projection.activeRun();
    return {
      runState: this.projection.runState(),
      runId: active?.runId ?? null,
      recoveredTools: [...this.projection.tools.values()].filter(
        (tool) => tool.state === "executing",
      ).length,
      unresolvedOutcomeCount: this.projection.taskUnresolved.size,
    };
  }

  /**
   * Releases in-memory resources only. The host owns Canon and the transport
   * and closes them after this returns (A3 composition contract).
   */
  async dispose(): Promise<void> {
    if (this.isDisposed) return;
    for (const driver of this.drivers.values()) {
      driver.stopped = true;
      const pending = driver.pending;
      if (pending !== null) {
        if (pending.state !== "executed") pending.state = "cancelled";
        pending.signal.resolve();
      }
    }
    const active = this.projection.activeRun();
    active?.turn?.controller.abort();
    const turn = active?.turn;
    if (turn !== undefined && turn !== null) await waitForTurn(turn.done);
    for (const driver of [...this.drivers.values()]) {
      await Promise.race([
        driver.done,
        new Promise<void>(resolve => setTimeout(resolve, CANCEL_TURN_WAIT_MS)),
      ]);
    }
    this.drivers.clear();
    this.isDisposed = true;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  // ------------------------------------------------------------------- run

  async startTask(input: {
    objective: string;
    message: string;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<TaskStartResult> {
    await this.ensureReady();
    const contractVersion = resolveRequestedVersion(input.contractVersion);
    const commandId = input.commandId ?? this.newId();
    const result = await this.withLock(async () => {
      const cached = this.cached<TaskStartResult>(commandId);
      if (cached !== null) return { ...cached, replayed: true };

      const active = this.projection.activeRun();
      if (active !== null && !isTerminalRunState(active.state)) {
        throw violetteError("RUN_ALREADY_ACTIVE", "a run is already active for this task");
      }
      if (input.objective.length === 0 || input.message.length === 0) {
        throw violetteError("INVALID_PARAMS", "objective and message are required");
      }

      const runId = this.newId();
      const run = await this.executeCommand<TaskStartResult>({
        commandId,
        commandType: "command.task.start",
        toolCallId: null,
        runId: null,
        schemaVersion: contractVersion,
        handler: async () => {
          await this.emit(
            "run.started",
            { objective: input.objective, policy: this.policy },
            { runId, commandId, schemaVersion: contractVersion },
          );
          if (this.projection.taskUnresolved.size > 0) {
            await this.emit(
              "run.blocked",
              {
                reason: "unresolved_side_effect",
                toolCallIds: this.projection.unresolvedToolCallIds(),
              },
              { runId, commandId },
            );
          }
          await this.emit(
            "user.message",
            {
              text: input.message,
              textHash: sha256Hex(Buffer.from(input.message, "utf8")),
              bytes: Buffer.byteLength(input.message, "utf8"),
            },
            { runId, commandId },
          );
          return {
            result: { runId, seq: this.projection.lastSeq, replayed: false },
            outcome: "succeeded",
          };
        },
      });
      return { ...run.value, replayed: run.replayed };
    });
    // An explicit provider starts the background agent driver after the task
    // is admitted and this command has returned normally. Replays and blocked
    // runs never start a second driver.
    if (!result.replayed && this.options.provider !== null) {
      const record = this.projection.runs.get(result.runId);
      if (record !== undefined && record.state === "running") {
        this.beginDriver(result.runId);
      }
    }
    return result;
  }

  /**
   * Cancellation is a durable command, not an RPC control frame. The provider
   * signal is aborted before the first await so a completion race resolves to
   * exactly one terminal run event (RUN-5 / CAN-7): either this method writes
   * it, or the turn finalizer does.
   */
  async cancel(
    input: {
      reason?: string | null;
      commandId?: string;
      contractVersion?: ContractVersion;
    } = {},
  ): Promise<CancelResult> {
    this.assertLive();
    const requestedVersion = resolveRequestedVersion(input.contractVersion);
    const commandId = input.commandId ?? this.newId();
    const reason = input.reason ?? null;
    // A replay of an old cancel must never abort the current run's work.
    // Check the ledger synchronously before the first abort/await; the locked
    // checks below remain the authoritative race-free lookup.
    const earlyCached = this.cached<CancelResult>(commandId);
    const earlyRun = this.projection.activeRun();
    if (earlyRun !== null) this.assertRunVersion(requestedVersion, earlyRun);
    if (earlyCached !== null) return { ...earlyCached, replayed: true };

    const cancelling = this.projection.activeRun();
    if (cancelling !== null && !isTerminalRunState(cancelling.state)) {
      this.cancellationRequested.add(cancelling.runId);
    }
    // Abort the provider turn before the first await so a completion race
    // resolves to exactly one terminal run event (RUN-5 / CAN-7); the
    // registered tool controller is aborted under the lock after the durable
    // run.cancel_requested row.
    this.projection.activeRun()?.turn?.controller.abort();
    const wasExecuting = this.executing;
    await this.ensureReady();

    const plan = await this.withLock(async () => {
      const cached = this.cached<CancelResult>(commandId);
      if (cached !== null) {
        return { kind: "replay" as const, value: { ...cached, replayed: true } };
      }
      const active = this.projection.activeRun();
      if (active !== null) this.assertRunVersion(requestedVersion, active);
      if (active === null) throw violetteError("RUN_NOT_FOUND", "no run to cancel");
      if (isTerminalRunState(active.state)) {
        const value: CancelResult = {
          stage: terminalStage(active),
          seq: this.projection.lastSeq,
          replayed: true,
        };
        return { kind: "replay" as const, value };
      }

      const existing = this.projection.ledger.get(commandId);
      if (existing !== undefined && existing.state === "in_progress") {
        throw violetteError("COMMAND_IN_PROGRESS", "the same commandId is already in progress", {
          details: { commandId },
        });
      }
      this.lastCancelReason = reason;
      this.pendingCancelRuns.add(active.runId);
      this.reserveLedger(commandId, "command.run.cancel", null);
      await this.emit(
        "command.received",
        { commandId, commandType: "command.run.cancel", toolCallId: null },
        { commandId, runId: active.runId, schemaVersion: active.contractVersion },
      );
      await this.ensureCancelRequested(reason);
      const turn = active.turn;
      if (turn !== null) turn.controller.abort();
      const executions = this.toolExecutionsForRun(active.runId);
      for (const execution of executions) {
        execution.controller.abort();
      }
      return {
        kind: "abort" as const,
        turn,
        executions,
        hadToolExecution: executions.length > 0 || wasExecuting,
        runId: active.runId,
        runVersion: active.contractVersion,
      };
    });

    if (plan.kind === "replay") return plan.value;
    try {
      if (plan.turn !== null) await waitForTurn(plan.turn.done);
      for (const execution of plan.executions) {
        await execution.terminalDone;
      }

      const result = await this.withLock(async () => {
        const active = this.projection.activeRun();
        if (active === null) {
          const value: CancelResult = {
            stage: "idle",
            seq: this.projection.lastSeq,
            replayed: true,
          };
          await this.emit(
            "command.completed",
            { commandId, commandType: "command.run.cancel", outcome: "succeeded" },
            { commandId, runId: null, schemaVersion: plan.runVersion },
          );
          this.completeLedger(commandId, value, "succeeded");
          return value;
        }
        if (isTerminalRunState(active.state)) {
          const value: CancelResult = {
            stage: terminalStage(active),
            seq: this.projection.lastSeq,
            replayed: true,
          };
          await this.emit(
            "command.completed",
            { commandId, commandType: "command.run.cancel", outcome: "succeeded" },
            { commandId, runId: active.runId, schemaVersion: active.contractVersion },
          );
          this.completeLedger(commandId, value, "succeeded");
          return value;
        }

        const pending = [...this.projection.tools.values()].filter(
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

        const stage: CancelResult["stage"] = plan.hadToolExecution
          ? "tool"
          : plan.turn !== null
            ? "provider"
            : pending.length > 0
              ? "approval"
              : "idle";
        // The cancel command receipt precedes run.cancelled (2.1.0 ordering);
        // no command receipt is appended after the terminal run event.
        await this.emit(
          "command.completed",
          { commandId, commandType: "command.run.cancel", outcome: "succeeded" },
          { commandId, runId: active.runId, schemaVersion: active.contractVersion },
        );
        await this.emit(
          "run.cancelled",
          { reason, stage, framesEmitted: plan.turn?.framesEmitted ?? 0 },
          { commandId, runId: active.runId },
        );
        const result: CancelResult = {
          stage,
          seq: this.projection.lastSeq,
          replayed: false,
        };
        this.completeLedger(commandId, result, "succeeded");
        return result;
      });
      return result;
    } finally {
      this.pendingCancelRuns.delete(plan.runId);
      this.releaseTerminalDrivers();
    }
  }

  /**
   * Completes the active run. A blocked run cannot complete (RUN-2/RUN-8), and
   * a provider turn must not still be in flight (TRANS-11).
   */
  async completeRun(): Promise<CompleteRunResult> {
    await this.ensureReady();
    return this.withLock(async () => {
      const active = this.projection.activeRun();
      if (active === null) throw violetteError("RUN_NOT_FOUND", "no run to complete");
      if (this.projection.taskUnresolved.size > 0) {
        throw violetteError(
          "RUN_HAS_UNRESOLVED_OUTCOMES",
          "cannot complete a run while the task has unresolved side effects",
        );
      }
      if (active.turn !== null) {
        throw violetteError("TURN_IN_PROGRESS", "cannot complete a run with a provider turn in flight");
      }
      if (active.state !== "running") {
        throw violetteError("ILLEGAL_TRANSITION", `cannot complete a run in state ${active.state}`);
      }
      await this.emit(
        "run.completed",
        { turnsCompleted: active.turnsCompleted },
        { runId: active.runId },
      );
      return { seq: this.projection.lastSeq, replayed: false };
    });
  }

  // ----------------------------------------------------------------- tools

  /**
   * Routes a proposal through the frozen ToolGateway. The gateway appends the
   * tool events; this core enforces run admission and the single outstanding
   * tool rule, appends the command receipt, and re-projects from Canon.
   */
  async propose(input: {
    toolName: ToolName;
    args: unknown;
    commandId?: string;
    providerToolCallId?: string | null;
    contractVersion?: ContractVersion;
  }): Promise<ProposalResult> {
    await this.ensureReady();
    const requestedVersion = resolveRequestedVersion(input.contractVersion);
    const commandId = input.commandId ?? this.newId();
    return this.withLock(async () => {
      const active = this.projection.activeRun();
      if (active !== null) this.assertRunVersion(requestedVersion, active);

      const cached = this.cached<ProposalResult>(commandId);
      if (cached !== null) return { ...cached, replayed: true };

      const runVersion = active?.contractVersion ?? requestedVersion;
      if (!isToolNameForVersion(runVersion, input.toolName)) {
        throw violetteError("TOOL_NOT_ALLOWED", `tool ${String(input.toolName)} is not in the tool surface`);
      }
      this.assertAdmitted("command.tool.propose", input.toolName);

      if (active === null) throw violetteError("RUN_NOT_FOUND", "no active run");
      if (this.projection.outstandingTool(active.runId) !== null) {
        throw violetteError(
          "TOOL_IN_PROGRESS",
          "another tool call is outstanding for this run; exactly one is allowed",
        );
      }

      try {
        const run = await this.executeCommand<ProposalResult>({
          commandId,
          commandType: "command.tool.propose",
          toolCallId: null,
          runId: active.runId,
          schemaVersion: active.contractVersion,
          handler: async () => {
            // The frozen ToolGateway.propose input has no provider identifier,
            // yet TOOL-12/PROV-7 require tool.proposed to carry it. This is an
            // additive host-level extension A4 must honor; see the A1 report.
            const gatewayInput = {
              commandId,
              projectId: this.options.scope.projectId,
              taskId: this.options.scope.taskId,
              runId: active.runId,
              contractVersion: active.contractVersion,
              toolName: input.toolName,
              args: input.args,
              providerToolCallId: input.providerToolCallId ?? null,
              origin:
                input.providerToolCallId === undefined || input.providerToolCallId === null
                  ? ("host" as const)
                  : ("provider" as const),
            };
            const result = await this.options.tools.propose(gatewayInput);
            await this.syncDurable();
            if (this.projection.tools.get(result.toolCallId) === undefined) {
              throw violetteError(
                "CANON_INTEGRITY",
                "the tool gateway returned a proposal without a durable tool.proposed row",
                { details: { toolCallId: result.toolCallId } },
              );
            }
            if (input.toolName === "command") {
              // Policy approval is hard-forbidden for `command` (2.1.0):
              // command proposals must remain awaiting an explicit user decision.
              if (
                result.state !== "awaiting_approval" ||
                this.lastApprovalBy(result.toolCallId) !== null
              ) {
                throw violetteError(
                  "TOOL_NOT_APPROVED",
                  "command requires explicit user approval",
                  { details: { reason: "command_requires_user_approval" } },
                );
              }
            }
            return { result, outcome: "succeeded" };
          },
        });
        return { ...run.value, replayed: run.replayed };
      } finally {
        await this.syncDurable().catch(() => undefined);
        await this.afterSync().catch(() => undefined);
      }
    });
  }

  async decide(input: {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId?: string | null;
    reason?: string | null;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<DecisionResult> {
    await this.ensureReady();
    const requestedVersion = resolveRequestedVersion(input.contractVersion);
    const commandId = input.commandId ?? this.newId();
    const result = await this.withLock(async () => {
      const tool = this.projection.tools.get(input.toolCallId);
      const targetRun =
        tool !== undefined
          ? this.projection.runs.get(tool.runId) ?? null
          : this.projection.activeRun();
      if (targetRun !== null) this.assertRunVersion(requestedVersion, targetRun);

      const cached = this.cached<DecisionResult>(commandId);
      if (cached !== null) return { ...cached, replayed: true };

      if (tool === undefined) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
      if (tool.proposalHash !== input.proposalHash) {
        throw violetteError("APPROVAL_MISMATCH", "approval does not match the exact proposal hash", {
          details: { expected: tool.proposalHash, received: input.proposalHash },
        });
      }
      if (tool.state !== "awaiting_approval") {
        throw violetteError("TOOL_NOT_APPROVED", `tool is ${tool.state}, not awaiting approval`);
      }
      this.assertToolBelongsToActiveRun(tool);
      if (input.decision === "approve") {
        this.assertAdmitted("command.tool.decide", tool.toolName);
      } else {
        this.assertAdmitted("command.tool.decide");
      }
      const runVersion = targetRun?.contractVersion ?? requestedVersion;

      try {
        const run = await this.executeCommand<DecisionResult>({
          commandId,
          commandType: "command.tool.decide",
          toolCallId: tool.toolCallId,
          runId: tool.runId,
          schemaVersion: runVersion,
          handler: async () => {
            const result = await this.options.tools.decide({
              commandId,
              projectId: this.options.scope.projectId,
              taskId: this.options.scope.taskId,
              runId: tool.runId,
              contractVersion: runVersion,
              toolCallId: tool.toolCallId,
              proposalHash: tool.proposalHash,
              decision: input.decision,
              approvalId: input.approvalId ?? this.newId(),
              reason: input.reason ?? null,
            });
            await this.syncDurable();
            if (tool.toolName === "command" && input.decision === "approve") {
              if (this.lastApprovalBy(tool.toolCallId) !== "user") {
                throw violetteError(
                  "TOOL_NOT_APPROVED",
                  "command requires explicit user approval",
                  { details: { reason: "command_requires_user_approval" } },
                );
              }
            }
            return { result, outcome: "succeeded" };
          },
        });
        return { ...run.value, replayed: run.replayed };
      } finally {
        await this.syncDurable().catch(() => undefined);
        await this.afterSync().catch(() => undefined);
      }
    });
    // A denied tool ends the driver's model progress; an approval records the
    // decision only and waits for the separate execute command.
    this.notifyDriverDecision(input.toolCallId, input.decision);
    return result;
  }

  async execute(input: {
    toolCallId: string;
    proposalHash: string;
    commandId?: string;
    contractVersion?: ContractVersion;
    signal?: AbortSignal;
  }): Promise<ToolExecuteResult> {
    this.assertLive();
    this.executing = true;
    const requestedVersion = resolveRequestedVersion(input.contractVersion);
    const commandId = input.commandId ?? this.newId();
    try {
      await this.ensureReady();
      const mode = await this.withLock(async () => {
        const tool = this.projection.tools.get(input.toolCallId);
        const targetRun =
          tool !== undefined
            ? this.projection.runs.get(tool.runId) ?? null
            : this.projection.activeRun();
        if (targetRun !== null) this.assertRunVersion(requestedVersion, targetRun);
        if (targetRun !== null && targetRun.contractVersion === "2.1.0") {
          return { kind: "split" as const };
        }

        const cached = this.cached<ToolExecuteResult>(commandId);
        if (cached !== null) {
          return { kind: "result" as const, result: { ...cached, replayed: true } };
        }
        if (tool === undefined) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
        if (tool.proposalHash !== input.proposalHash) {
          throw violetteError("PROPOSAL_HASH_MISMATCH", "execute does not match the proposal hash");
        }
        this.assertToolBelongsToActiveRun(tool);
        this.assertAdmitted("command.tool.execute", tool.toolName);
        this.assertExecutableToolState(tool);
        if (tool.toolName === "command" && this.lastApprovalBy(tool.toolCallId) !== "user") {
          throw violetteError(
            "TOOL_NOT_APPROVED",
            "command requires explicit user approval",
            { details: { reason: "command_requires_user_approval" } },
          );
        }
        const runVersion = targetRun?.contractVersion ?? requestedVersion;
        try {
          const run = await this.executeCommand<ToolExecuteResult>({
            commandId,
            commandType: "command.tool.execute",
            toolCallId: tool.toolCallId,
            runId: tool.runId,
            schemaVersion: runVersion,
            handler: async () => {
              const result = await this.options.tools.execute({
                commandId,
                projectId: this.options.scope.projectId,
                taskId: this.options.scope.taskId,
                runId: tool.runId,
                contractVersion: runVersion,
                toolCallId: tool.toolCallId,
                proposalHash: tool.proposalHash,
                ...(input.signal === undefined ? {} : { signal: input.signal }),
              });
              await this.syncDurable();
              return {
                result,
                outcome:
                  result.status === "failed"
                    ? "failed"
                    : result.status === "outcome_unknown"
                      ? "unknown"
                      : "succeeded",
              };
            },
          });
          return { kind: "result" as const, result: { ...run.value, replayed: run.replayed } };
        } finally {
          await this.syncDurable().catch(() => undefined);
          await this.afterSync().catch(() => undefined);
        }
      });
      const result =
        mode.kind === "split"
          ? await this.executeSplitLock(input, commandId, requestedVersion)
          : mode.result;
      this.notifyDriverExecution(input.toolCallId, result);
      return result;
    } finally {
      this.executing = false;
    }
  }

  private assertExecutableToolState(tool: ToolRecord): void {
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
  }

  /**
   * 2.1.0 split-lock execution transaction: admission + begin + tool.started
   * under the runtime lock, `run(signal, progress)` outside it, then the
   * terminal tool event + run transition under the lock. The single registered
   * AbortController is aborted synchronously by command.run.cancel.
   */
  private async executeSplitLock(
    input: {
      toolCallId: string;
      proposalHash: string;
      commandId?: string;
      contractVersion?: ContractVersion;
      signal?: AbortSignal;
    },
    commandId: string,
    requestedVersion: ContractVersion,
  ): Promise<ToolExecuteResult> {
    type SplitPlan =
      | { kind: "replay"; result: ToolExecuteResult }
      | { kind: "result"; result: ToolExecuteResult }
      | {
          kind: "started";
          execution: ActiveToolExecution;
          run: ToolBeginStarted["run"];
          tool: ToolRecord;
        };

    const plan: SplitPlan = await this.withLock(async () => {
      const tool = this.projection.tools.get(input.toolCallId);
      const targetRun =
        tool !== undefined
          ? this.projection.runs.get(tool.runId) ?? null
          : this.projection.activeRun();
      if (targetRun !== null) this.assertRunVersion(requestedVersion, targetRun);
      const cached = this.cached<ToolExecuteResult>(commandId);
      if (cached !== null) {
        return { kind: "replay" as const, result: { ...cached, replayed: true } };
      }
      if (tool === undefined) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
      if (tool.proposalHash !== input.proposalHash) {
        throw violetteError("PROPOSAL_HASH_MISMATCH", "execute does not match the proposal hash");
      }
      this.assertToolBelongsToActiveRun(tool);
      this.assertAdmitted("command.tool.execute", tool.toolName);
      this.assertExecutableToolState(tool);
      if (tool.toolName === "command" && this.lastApprovalBy(tool.toolCallId) !== "user") {
        throw violetteError(
          "TOOL_NOT_APPROVED",
          "command requires explicit user approval",
          { details: { reason: "command_requires_user_approval" } },
        );
      }
      const runRecord = this.projection.runs.get(tool.runId);
      if (runRecord === undefined) {
        throw violetteError("RUN_NOT_FOUND", "execute requires an existing run");
      }
      if (typeof this.options.tools.begin !== "function") {
        throw violetteError(
          "INTERNAL_ERROR",
          "host gateway does not implement begin; the 2.1.0 split-lock transaction is required",
        );
      }

      const existing = this.projection.ledger.get(commandId);
      if (existing !== undefined) {
        if (existing.state === "in_progress") {
          throw violetteError("COMMAND_IN_PROGRESS", "the same commandId is already in progress", {
            details: { commandId },
          });
        }
        const recorded = this.cached<ToolExecuteResult>(commandId);
        if (recorded !== null) {
          return { kind: "replay" as const, result: { ...recorded, replayed: true } };
        }
      }
      this.reserveLedger(commandId, "command.tool.execute", tool.toolCallId);
      try {
        await this.emit(
          "command.received",
          {
            commandId,
            commandType: "command.tool.execute",
            toolCallId: tool.toolCallId,
          },
          { commandId, runId: tool.runId, schemaVersion: runRecord.contractVersion },
        );
      } catch (error) {
        this.projection.ledger.delete(commandId);
        throw error;
      }

      let beginResult;
      try {
        beginResult = await this.options.tools.begin({
          commandId,
          projectId: this.options.scope.projectId,
          taskId: this.options.scope.taskId,
          runId: tool.runId,
          contractVersion: runRecord.contractVersion,
          toolCallId: tool.toolCallId,
          proposalHash: tool.proposalHash,
        });
      } catch (error) {
        if (this.unrecoverable(error)) {
          this.projection.ledger.delete(commandId);
          throw error;
        }
        const normalized = toVioletteError(error);
        if (normalized.retryable) {
          this.projection.ledger.delete(commandId);
          throw normalized;
        }
        try {
          await this.emit(
            "command.completed",
            { commandId, commandType: "command.tool.execute", outcome: "failed" },
            { commandId, runId: tool.runId, schemaVersion: runRecord.contractVersion },
          );
        } catch {
          // The receipt is already durable; recovery completes it as unknown.
        }
        this.completeLedger(commandId, null, "failed", normalized);
        throw normalized;
      }

      if (beginResult.status === "rejected") {
        const error = beginResult.error;
        const commandNullable = tool.toolName === "command" ? { command: null } : {};
        await this.emit(
          "tool.failed",
          {
            toolCallId: tool.toolCallId,
            commandId,
            toolName: tool.toolName,
            proposalHash: tool.proposalHash,
            error,
            sideEffectPossible: false,
            stage: "preflight",
            ...commandNullable,
          },
          { commandId, runId: tool.runId },
        );
        const result: ToolExecuteResult = {
          toolCallId: tool.toolCallId,
          commandId,
          toolName: tool.toolName,
          targetPath: tool.targetPath,
          status: "failed",
          postContentHash: null,
          error,
          ...commandNullable,
          seq: this.projection.lastSeq,
          replayed: false,
        };
        await this.emit(
          "command.completed",
          { commandId, commandType: "command.tool.execute", outcome: "failed" },
          { commandId, runId: tool.runId, schemaVersion: runRecord.contractVersion },
        );
        this.completeLedger(commandId, result, "failed");
        return { kind: "result" as const, result };
      }

      const startedPayload: EventPayloads["tool.started"] = {
        ...beginResult.started,
        toolCallId: tool.toolCallId,
        commandId,
        toolName: tool.toolName,
        proposalHash: tool.proposalHash,
        targetPath: tool.targetPath,
      };
      await this.emit("tool.started", startedPayload, { commandId, runId: tool.runId });
      const key = `${tool.runId}:${tool.toolCallId}`;
      let resolveTerminal!: () => void;
      const terminalDone = new Promise<void>((resolve) => {
        resolveTerminal = resolve;
      });
      const controller = new AbortController();
      const execution: ActiveToolExecution = {
        key,
        runId: tool.runId,
        toolCallId: tool.toolCallId,
        commandId,
        contractVersion: runRecord.contractVersion,
        controller,
        terminalDone,
        resolveTerminal,
        terminalAppended: false,
      };
      this.toolExecutions.set(key, execution);
      return { kind: "started" as const, execution, run: beginResult.run, tool };
    });

    if (plan.kind === "replay") return plan.result;
    if (plan.kind === "result") return plan.result;

    const { execution, tool } = plan;
    const progressSink = this.createProgressSink(
      tool.runId,
      tool.toolCallId,
      execution.contractVersion,
    );
    let externalAbortListener: (() => void) | null = null;
    if (input.signal !== undefined) {
      if (input.signal.aborted) execution.controller.abort();
      else {
        externalAbortListener = () => execution.controller.abort();
        input.signal.addEventListener("abort", externalAbortListener, { once: true });
      }
    }

    let rawOutcome: ToolRunOutcome | null = null;
    let thrownError: unknown = null;
    try {
      rawOutcome = await plan.run(execution.controller.signal, progressSink);
    } catch (error) {
      thrownError = error;
    } finally {
      if (externalAbortListener !== null) {
        input.signal?.removeEventListener("abort", externalAbortListener);
      }
    }

    try {
      if (thrownError !== null && this.unrecoverable(thrownError)) {
        // Crash simulation: leave tool.started durable as executing so restart
        // recovery emits outcome_unknown(crash_after_started).
        this.toolExecutions.delete(execution.key);
        execution.resolveTerminal();
        progressSink.close();
        throw thrownError;
      }

      let outcome: ToolRunOutcome;
      if (rawOutcome !== null) {
        outcome = rawOutcome;
      } else {
        const raw = toVioletteError(thrownError);
        const error =
          raw.code === "INTERNAL_ERROR"
            ? raw
            : violetteError("INTERNAL_ERROR", raw.message);
        const commandNullable = tool.toolName === "command" ? { command: null } : {};
        outcome = {
          terminal: {
            type: "tool.failed",
            payload: {
              toolCallId: tool.toolCallId,
              commandId,
              toolName: tool.toolName,
              proposalHash: tool.proposalHash,
              error,
              sideEffectPossible: true,
              stage: "post_start",
              ...commandNullable,
            },
          },
          result: {
            toolCallId: tool.toolCallId,
            commandId,
            toolName: tool.toolName,
            targetPath: tool.targetPath,
            status: "failed",
            postContentHash: null,
            error,
            ...commandNullable,
          },
        };
      }

      const built = await this.withLock(async () => {
        await this.syncDurable();
        const current = this.projection.tools.get(tool.toolCallId);
        if (current === undefined) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
        // First durable terminal tool outcome wins.
        let terminalResult: ToolExecuteResult;
        if (current.state === "executing") {
          await this.emit(outcome.terminal.type, outcome.terminal.payload, {
            commandId,
            runId: tool.runId,
          });
          execution.terminalAppended = true;
          terminalResult = {
            ...outcome.result,
            seq: this.projection.lastSeq,
            replayed: false,
          };
        } else {
          terminalResult =
            this.resultFromDurableTerminal(tool, commandId) ?? {
              ...outcome.result,
              seq: this.projection.lastSeq,
              replayed: false,
            };
        }
        await this.afterSync();
        const receiptOutcome: "succeeded" | "failed" | "unknown" =
          terminalResult.status === "failed" || terminalResult.status === "cancelled"
            ? "failed"
            : terminalResult.status === "outcome_unknown"
              ? "unknown"
              : "succeeded";
        await this.emit(
          "command.completed",
          { commandId, commandType: "command.tool.execute", outcome: receiptOutcome },
          { commandId, runId: tool.runId, schemaVersion: execution.contractVersion },
        );
        this.completeLedger(commandId, terminalResult, receiptOutcome);
        this.toolExecutions.delete(execution.key);
        execution.resolveTerminal();
        return terminalResult;
      });
      return built;
    } finally {
      progressSink.close();
      this.toolExecutions.delete(execution.key);
      execution.resolveTerminal();
    }
  }

  private resultFromDurableTerminal(
    tool: ToolRecord,
    commandId: string,
  ): ToolExecuteResult | null {
    for (let index = this.projection.events.length - 1; index >= 0; index -= 1) {
      const event = this.projection.events[index];
      if (event === undefined) continue;
      if (
        (event.type !== "tool.finished" &&
          event.type !== "tool.failed" &&
          event.type !== "tool.outcome_unknown" &&
          event.type !== "tool.cancelled" &&
          event.type !== "tool.aborted") ||
        event.payload.toolCallId !== tool.toolCallId
      ) {
        continue;
      }
      const commandNullable = tool.toolName === "command" ? { command: null } : {};
      if (event.type === "tool.finished") {
        return {
          toolCallId: tool.toolCallId,
          commandId: event.payload.commandId,
          toolName: event.payload.toolName,
          targetPath: event.payload.targetPath,
          status: "succeeded",
          postContentHash: event.payload.postContentHash,
          error: null,
          ...(event.payload.command === undefined ? {} : { command: event.payload.command }),
          seq: event.seq,
          replayed: true,
        };
      }
      if (event.type === "tool.failed") {
        return {
          toolCallId: tool.toolCallId,
          commandId: event.payload.commandId ?? commandId,
          toolName: event.payload.toolName,
          targetPath: tool.targetPath,
          status: "failed",
          postContentHash: null,
          error: event.payload.error,
          ...(event.payload.command === undefined ? {} : { command: event.payload.command }),
          seq: event.seq,
          replayed: true,
        };
      }
      if (event.type === "tool.outcome_unknown") {
        return {
          toolCallId: tool.toolCallId,
          commandId: event.payload.commandId,
          toolName: tool.toolName,
          targetPath: event.payload.evidence.targetPath,
          status: "outcome_unknown",
          postContentHash: null,
          error: null,
          ...commandNullable,
          seq: event.seq,
          replayed: true,
        };
      }
      return {
        toolCallId: tool.toolCallId,
        commandId,
        toolName: tool.toolName,
        targetPath: tool.targetPath,
        status: "cancelled",
        postContentHash: null,
        error: null,
        ...commandNullable,
        seq: event.seq,
        replayed: true,
      };
    }
    return null;
  }

  /**
   * Reconciliation remains available while the task has unresolved outcomes,
   * including after the owning run became terminal (REC-14). It is therefore
   * not gated on the active run's state.
   */
  async reconcile(input: {
    toolCallId: string;
    resolution: "applied" | "not_applied";
    decisionId: string;
    note?: string | null;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<ReconcileResult> {
    await this.ensureReady();
    const requestedVersion = resolveRequestedVersion(input.contractVersion);
    const commandId = input.commandId ?? this.newId();
    return this.withLock(async () => {
      const tool = this.projection.tools.get(input.toolCallId);
      const targetRun =
        tool !== undefined
          ? this.projection.runs.get(tool.runId) ?? null
          : this.projection.activeRun();
      if (targetRun !== null) this.assertRunVersion(requestedVersion, targetRun);

      const cached = this.cached<ReconcileResult>(commandId);
      if (cached !== null) return { ...cached, replayed: true };

      if (tool === undefined) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
      if (tool.state !== "outcome_unknown") {
        throw violetteError("ILLEGAL_TRANSITION", `tool is ${tool.state}, not outcome_unknown`);
      }
      if (typeof input.decisionId !== "string" || input.decisionId.length === 0) {
        throw violetteError("INVALID_PARAMS", "decisionId is required for user reconciliation");
      }
      const runVersion = targetRun?.contractVersion ?? requestedVersion;

      try {
        const run = await this.executeCommand<ReconcileResult>({
          commandId,
          commandType: "command.tool.reconcile",
          toolCallId: tool.toolCallId,
          runId: tool.runId,
          schemaVersion: runVersion,
          handler: async () => {
            const result = await this.options.tools.reconcile({
              commandId,
              projectId: this.options.scope.projectId,
              taskId: this.options.scope.taskId,
              runId: tool.runId,
              contractVersion: runVersion,
              toolCallId: tool.toolCallId,
              resolution: input.resolution,
              decisionId: input.decisionId,
              note: input.note ?? null,
            });
            await this.syncDurable();
            if (tool.toolName === "command" && result.mode !== "user_decision") {
              throw violetteError(
                "ILLEGAL_TRANSITION",
                "command reconciliation accepts only user_decision",
                { details: { reason: "command_requires_user_decision" } },
              );
            }
            return { result, outcome: "succeeded" };
          },
        });
        return { ...run.value, replayed: run.replayed };
      } finally {
        await this.syncDurable().catch(() => undefined);
        await this.afterSync().catch(() => undefined);
      }
    });
  }

  /** Explicit Canon write; never a Compile side effect (CANON-7). */
  async appendSessionSummary(input: {
    summary: string;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<SummaryResult> {
    await this.ensureReady();
    const requestedVersion = resolveRequestedVersion(input.contractVersion);
    const commandId = input.commandId ?? this.newId();
    return this.withLock(async () => {
      const active = this.projection.activeRun();
      if (active !== null) this.assertRunVersion(requestedVersion, active);
      const cached = this.cached<SummaryResult>(commandId);
      if (cached !== null) return { ...cached, replayed: true };
      if (active === null) throw violetteError("RUN_NOT_FOUND", "no active run");
      if (input.summary.length === 0) throw violetteError("INVALID_PARAMS", "summary is empty");
      this.assertAdmitted("command.session.note");

      const run = await this.executeCommand<SummaryResult>({
        commandId,
        commandType: "command.session.note",
        toolCallId: null,
        runId: active.runId,
        schemaVersion: active.contractVersion,
        handler: async () => {
          await this.emit(
            "session.summary_appended",
            {
              summary: input.summary,
              summaryHash: sha256Hex(Buffer.from(input.summary, "utf8")),
              bytes: Buffer.byteLength(input.summary, "utf8"),
            },
            { commandId, runId: active.runId },
          );
          return {
            result: { seq: this.projection.lastSeq, replayed: false },
            outcome: "succeeded",
          };
        },
      });
      return { ...run.value, replayed: run.replayed };
    });
  }

  // --------------------------------------------------------------- compile

  /**
   * Runtime preparation is separate from the pure compiler (CMP-14): this
   * method asks the injected attestor for a verified snapshot, supplies every
   * task-scoped unresolved outcome, and never appends or initializes storage.
   */
  async compile(input: CompileInput): Promise<CompileResult> {
    this.assertLive();
    if (!this.initialized) {
      throw violetteError("RUN_NOT_FOUND", "runtime is not initialized; no active run to compile");
    }
    const source = this.options.snapshots;
    if (source === undefined) {
      throw violetteError(
        "COMPILE_UNVERIFIED_CANON",
        "no verified snapshot source is injected; RuntimeCore does not fabricate an attestation",
      );
    }
    return this.withLock(async () => {
      const active = this.projection.activeRun();
      if (active === null) throw violetteError("RUN_NOT_FOUND", "no active run");

      const snapshot = await source.attestVerifiedSnapshot();
      if (snapshot.verified !== true || snapshot.branchId !== this.options.scope.branchId) {
        throw violetteError("COMPILE_UNVERIFIED_CANON", "snapshot is not attested for this branch", {
          details: { branchId: snapshot.branchId, expectedBranch: this.options.scope.branchId },
        });
      }
      const unresolved = [...this.projection.taskUnresolved.values()].map((entry) => ({
        toolCallId: entry.toolCallId,
        unknownEventId: entry.unknownEventId,
        targetPath: entry.targetPath,
        baseContentHash: entry.baseContentHash,
        plannedPostContentHash: entry.plannedPostContentHash,
      }));
      const request: CompileRequest = {
        compileId: input.compileId,
        projectId: this.options.scope.projectId,
        taskId: this.options.scope.taskId,
        runId: active.runId,
        canon: snapshot,
        userMessage: input.userMessage,
        budget: input.budget,
        selection: input.selection,
        unresolvedSideEffects: unresolved,
      };
      return this.options.compile.compile(request);
    });
  }

  // -------------------------------------------------------------- provider

  /**
   * Builds the explicitly configured provider. There is no default endpoint
   * and no environment read; an unconfigured host fails with the frozen code.
   */
  createProvider(): ProviderPort {
    const configured = this.options.provider;
    if (configured === null) {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "no provider is configured");
    }
    const config = configured.config;
    if (config.transport === "http") {
      if (!configured.networkEnabled) {
        throw violetteError("PROVIDER_CONFIG_REQUIRED", "network access is not enabled");
      }
      if (config.baseUrl === undefined) {
        throw violetteError("PROVIDER_CONFIG_REQUIRED", "http provider requires an explicit baseUrl");
      }
      if (config.credential === undefined) {
        throw violetteError("PROVIDER_CONFIG_REQUIRED", "http provider requires a SecretRef credential");
      }
      if (this.options.secrets === null) {
        throw violetteError(
          "PROVIDER_CONFIG_REQUIRED",
          "http provider requires an injected credential boundary",
        );
      }
      const httpOptions: OpenAICompatibleOptions = {
        providerId: config.providerId,
        model: config.model,
        baseUrl: config.baseUrl,
        credential: config.credential,
        networkEnabled: true,
        maxOutputBytes: config.maxOutputBytes,
        temperature: 0,
        allowLoopbackHttp: configured.allowLoopbackHttp === true,
        allowPrivateNetwork: configured.allowPrivateNetwork === true,
        ...(configured.timeoutMs === undefined ? {} : { timeoutMs: configured.timeoutMs }),
      };
      return createOpenAICompatibleProvider(httpOptions, { secrets: this.options.secrets });
    }
    // The deterministic scripted provider needs an explicit script. A host
    // that selected `fake` must supply the instance or a provider factory.
    if (config.transport === "fake" && this.options.providerFactory !== undefined) {
      return this.options.providerFactory(configured);
    }
    throw violetteError(
      "PROVIDER_CONFIG_REQUIRED",
      "the fake provider must be supplied explicitly to runAgentLoop",
    );
  }

  // --------------------------------------------------------- agent driver

  /**
   * Starts the one background driver for an admitted run. The run is already
   * durable and `command.task.start` has returned; the driver drives the same
   * public `runAgentLoop`, pauses at a user approval, resumes with the bounded
   * tool-result projection after `decide` + `execute`, and completes through
   * the existing `completeRun` path on final provider completion.
   */
  private beginDriver(runId: string): void {
    if (this.drivers.has(runId)) return;
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => {
      resolveDone = resolve;
    });
    const driver: RunDriver = {
      runId,
      turnsUsed: 0,
      pending: null,
      stopped: false,
      done,
    };
    this.drivers.set(runId, driver);
    setImmediate(() => {
      void this.runDriver(driver)
        .catch(() => undefined)
        .finally(() => {
          if (this.drivers.get(runId) === driver) this.drivers.delete(runId);
          resolveDone();
        });
    });
  }

  private async runDriver(driver: RunDriver): Promise<void> {
    const runId = driver.runId;
    let provider: ProviderPort;
    try {
      provider = this.createProvider();
    } catch (error) {
      await this.failDrivenRun(runId, toVioletteError(error));
      return;
    }
    const session: AgentLoopSession = {
      conversation: this.buildMessages(runId),
      batch: null,
      toolCallIds: [],
      turnsUsed: 0,
    };
    try {
      for (;;) {
        if (driver.stopped) return;
        const record = this.projection.runs.get(runId);
        if (record === undefined || record.state !== "running") return;
        if (this.projection.activeRunIdOrNull() !== runId) return;
        if (session.batch === null && driver.turnsUsed >= this.policy.maxToolIterations) return;
        let result: AgentLoopResult;
        try {
          result = await this.runAgentLoopWithSession(
            provider,
            session,
            this.policy.maxToolIterations,
            {},
          );
        } catch (error) {
          await this.failDrivenRun(runId, toVioletteError(error));
          return;
        }
        driver.turnsUsed = session.turnsUsed;
        if (result.status === "completed") {
          await this.tryCompleteDrivenRun(runId);
          return;
        }
        if (result.status === "failed") {
          await this.failDrivenRun(runId, result.error);
          return;
        }
        if (result.status === "awaiting_approval") {
          const tool = this.projection.tools.get(result.toolCallId);
          const pending: DriverPending = {
            toolCallId: result.toolCallId,
            proposalHash: result.proposalHash,
            providerToolCallId: tool?.providerToolCallId ?? null,
            batchOrder: session.batch?.awaitingOrder ?? null,
            state: "awaiting_decision",
            executed: null,
            signal: createDriverSignal(),
          };
          driver.pending = pending;
          if (driver.stopped) {
            pending.state = "cancelled";
            pending.signal.resolve();
          }
          const shouldResume = await this.awaitPendingDriverApproval(driver, pending, session);
          driver.pending = null;
          if (!shouldResume) return;
          continue;
        }
        // cancelled, failed, iteration_limit: the run state machine owns the
        // outcome; never complete here.
        return;
      }
    } finally {
      if (driver.pending !== null) {
        driver.pending.signal.resolve();
      }
    }
  }

  private async awaitPendingDriverApproval(
    driver: RunDriver,
    pending: DriverPending,
    session: AgentLoopSession,
  ): Promise<boolean> {
    await pending.signal.promise;
    const batch = session.batch;
    if (driver.stopped || pending.state === "cancelled") {
      if (batch !== null) {
        const current =
          pending.batchOrder === null ? null : (batch.calls[pending.batchOrder] ?? null);
        if (current !== null) current.status = "cancelled";
        for (const call of batch.calls) {
          if (call.status === "pending") call.status = "not_executed";
        }
        batch.diagnostic.status = "cancelled";
        this.syncBatchDiagnostic(batch);
        session.batch = null;
      }
      return false;
    }
    if (pending.state === "denied") {
      if (batch !== null) {
        const current =
          pending.batchOrder === null ? null : (batch.calls[pending.batchOrder] ?? null);
        if (current !== null) current.status = "denied";
        for (const call of batch.calls) {
          if (current === null || call.order > current.order) call.status = "not_executed";
        }
        batch.diagnostic.status = "denied";
        batch.diagnostic.failureCode = null;
        batch.diagnostic.failureReason = null;
        this.syncBatchDiagnostic(batch);
        session.batch = null;
      }
      return false;
    }
    if (pending.state !== "executed" || pending.executed === null) return false;
    if (batch === null) return false;
    const order = pending.batchOrder ?? batch.awaitingOrder ?? batch.nextOrder;
    batch.awaitingOrder = null;
    batch.diagnostic.status = "in_progress";
    this.syncBatchDiagnostic(batch);
    batch.pendingResume = { order, executed: pending.executed, fromDriver: true };
    return true;
  }

  private async tryCompleteDrivenRun(runId: string): Promise<void> {
    if (!this.initialized || this.isDisposed) return;
    const record = this.projection.runs.get(runId);
    if (record === undefined || record.state !== "running") return;
    if (this.projection.activeRunIdOrNull() !== runId) return;
    if (this.projection.outstandingTool(runId) !== null) return;
    if (record.turn !== null) return;
    if (this.projection.taskUnresolved.size > 0) return;
    try {
      await this.completeRun();
    } catch {
      // completeRun refused (blocked, unresolved, turn in flight, or a
      // cancellation race): leave the frozen state machine's outcome intact.
    }
  }

  private async failDrivenRun(runId: string, error: VioletteError): Promise<void> {
    if (!this.initialized || this.isDisposed) return;
    try {
      await this.withLock(async () => {
        const record = this.projection.runs.get(runId);
        if (record === undefined || record.state !== "running") return;
        if (record.turn !== null) return;
        await this.emit("provider.failed", { requestHash: null, error }, { runId });
        await this.emit("run.failed", { error }, { runId });
      });
    } catch {
      // A failing driver never overwrites a durable terminal or blocked state.
    }
  }

  private notifyDriverDecision(toolCallId: string, decision: "approve" | "deny"): void {
    for (const driver of this.drivers.values()) {
      const pending = driver.pending;
      if (pending === null || pending.toolCallId !== toolCallId) continue;
      if (pending.state !== "awaiting_decision") continue;
      if (decision === "deny") {
        pending.state = "denied";
        pending.signal.resolve();
      } else {
        pending.state = "approved";
      }
    }
  }

  private notifyDriverExecution(toolCallId: string, result: ToolExecuteResult): void {
    for (const driver of this.drivers.values()) {
      const pending = driver.pending;
      if (pending === null || pending.toolCallId !== toolCallId) continue;
      if (pending.state !== "approved") continue;
      pending.executed = result;
      pending.state = "executed";
      pending.signal.resolve();
    }
  }

  /**
   * Release any driver waiting for a user approval once its run is terminal
   * (for example after cancellation). A terminal run never resumes or
   * completes on a later approval/execute.
   */
  private releaseTerminalDrivers(): void {
    for (const driver of this.drivers.values()) {
      const record = this.projection.runs.get(driver.runId);
      if (record === undefined || !isTerminalRunState(record.state)) continue;
      this.cancellationRequested.delete(driver.runId);
      driver.stopped = true;
      const pending = driver.pending;
      if (pending !== null) {
        pending.state = "cancelled";
        pending.signal.resolve();
      }
    }
  }

  /**
   * Minimal model-driven loop (CONTRACTS §14).
   *
   * Each iteration is exactly one provider turn. A turn may contain an ordered
   * batch of tool calls; the batch is proposed one call at a time with a fresh
   * runtime `toolCallId` per call (the provider id is metadata), policy-approved
   * for `read`, host-approved for `write`/`edit`, executed through the frozen
   * gateway, and fed back after the complete batch as ordered bounded/redacted
   * projections behind the original assistant tool-call message.
   */
  async runAgentLoop(
    provider?: ProviderPort,
    options: AgentLoopOptions = {},
  ): Promise<AgentLoopResult> {
    await this.ensureReady();
    const active = this.projection.activeRun();
    if (active === null) throw violetteError("RUN_NOT_FOUND", "no active run");
    if (active.state !== "running") {
      throw violetteError("RUN_BLOCKED", `cannot start a loop while run is ${active.state}`);
    }
    const selected = provider ?? this.createProvider();
    const maxIterations = Math.max(
      1,
      Math.min(
        options.maxToolIterations ?? active.policy.maxToolIterations,
        active.policy.maxToolIterations,
      ),
    );
    const session: AgentLoopSession = {
      conversation: [...(options.messages ?? this.buildMessages(active.runId))],
      batch: null,
      toolCallIds: [],
      turnsUsed: 0,
    };
    return this.runAgentLoopWithSession(selected, session, maxIterations, options);
  }

  private async runAgentLoopWithSession(
    provider: ProviderPort,
    session: AgentLoopSession,
    maxIterations: number,
    options: AgentLoopOptions,
  ): Promise<AgentLoopResult> {
    const runId = this.projection.activeRunIdOrNull();
    if (runId === null) throw violetteError("RUN_NOT_FOUND", "no active run");
    const runVersion = this.projection.runs.get(runId)?.contractVersion ?? CONTRACT_VERSION;
    const toolCallIds = (): string[] => [...session.toolCallIds];

    for (;;) {
      // Resume an externally executed approval exactly once, inside the same
      // in-memory batch. No provider turn starts while the batch is incomplete.
      if (session.batch !== null && session.batch.pendingResume !== null) {
        const batch = session.batch;
        const resume = batch.pendingResume;
        if (resume === null) continue;
        batch.pendingResume = null;
        const call = batch.calls[resume.order];
        if (call === undefined) {
          batch.diagnostic.status = "failed";
          batch.diagnostic.failureCode = "INTERNAL_ERROR";
          batch.diagnostic.failureReason = "unknown_batch_resume_order";
          this.syncBatchDiagnostic(batch);
          session.batch = null;
          return {
            status: "failed",
            iterations: session.turnsUsed,
            toolCallIds: toolCallIds(),
            error: violetteError("INTERNAL_ERROR", "batch resume referenced an unknown call order"),
          };
        }
        const stopped = await this.consumeBatchExecution(
          session,
          batch,
          call,
          resume.executed,
          resume.fromDriver,
        );
        if (stopped !== null) return stopped;
      }

      if (session.batch !== null) {
        const batch = session.batch;
        while (batch.nextOrder < batch.calls.length) {
          if (this.runStopped(runId)) {
            this.stopBatch(session, batch, "cancelled");
            return {
              status: "cancelled",
              iterations: session.turnsUsed,
              toolCallIds: toolCallIds(),
              stage: "tool",
            };
          }
          const call = batch.calls[batch.nextOrder]!;

          let proposal: ProposalResult;
          try {
            proposal = await this.propose({
              toolName: call.call.toolName,
              args: call.call.arguments,
              providerToolCallId: call.call.providerToolCallId,
              contractVersion: runVersion,
            });
          } catch (error) {
            const normalized = toVioletteError(error);
            const stopped =
              normalized.code === "RUN_BLOCKED" || normalized.code === "RUN_TERMINAL";
            call.status = stopped ? "cancelled" : "failed";
            call.errorCode = normalized.code;
            call.errorReason = violetteErrorReason(normalized);
            this.failBatch(session, batch, call.order, normalized);
            if (stopped) {
              return {
                status: "cancelled",
                iterations: session.turnsUsed,
                toolCallIds: toolCallIds(),
                stage: "approval",
              };
            }
            return {
              status: "failed",
              iterations: session.turnsUsed,
              toolCallIds: toolCallIds(),
              error: normalized,
            };
          }
          call.runtimeToolCallId = proposal.toolCallId;
          call.proposalHash = proposal.proposalHash;
          session.toolCallIds.push(proposal.toolCallId);

          if (proposal.state === "awaiting_approval") {
            let approved = false;
            const isCommandProposal = proposal.toolName === "command";
            // AgentLoopOptions.approve/oracle applies only to write/edit and
            // is never invoked for `command`; commands always pause for an
            // explicit durable user decision (2.1.0 TOOL-9).
            if (!isCommandProposal && options.approve !== undefined) {
              approved = await options.approve({
                toolCallId: proposal.toolCallId,
                toolName: proposal.toolName,
                proposalHash: proposal.proposalHash,
                targetPath: proposal.targetPath,
              });
            }
            if (!approved) {
              if (isCommandProposal || options.approve === undefined) {
                call.status = "awaiting_approval";
                batch.awaitingOrder = call.order;
                batch.diagnostic.status = "awaiting_approval";
                this.syncBatchDiagnostic(batch);
                return {
                  status: "awaiting_approval",
                  iterations: session.turnsUsed,
                  toolCallIds: toolCallIds(),
                  toolCallId: proposal.toolCallId,
                  toolName: proposal.toolName,
                  proposalHash: proposal.proposalHash,
                  state: proposal.state,
                };
              }
              // Host oracle declined: do not execute later calls or fabricate
              // a tool result for this denied call.
              call.status = "denied";
              for (const later of batch.calls) {
                if (later.order > call.order) later.status = "not_executed";
              }
              batch.diagnostic.status = "denied";
              this.syncBatchDiagnostic(batch);
              session.batch = null;
              return {
                status: "awaiting_approval",
                iterations: session.turnsUsed,
                toolCallIds: toolCallIds(),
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
              approvalId: this.newId(),
              contractVersion: runVersion,
            });
            call.status = "approved";
            this.syncBatchDiagnostic(batch);
          } else {
            call.status = "approved";
            this.syncBatchDiagnostic(batch);
          }

          call.status = "executing";
          this.syncBatchDiagnostic(batch);
          let executed: ToolExecuteResult;
          try {
            executed = await this.execute({
              toolCallId: proposal.toolCallId,
              proposalHash: proposal.proposalHash,
              contractVersion: runVersion,
            });
          } catch (error) {
            const normalized = toVioletteError(error);
            if (normalized.code === "RUN_BLOCKED" || normalized.code === "RUN_TERMINAL") {
              call.status = "cancelled";
              call.errorCode = normalized.code;
              call.errorReason = violetteErrorReason(normalized);
              this.stopBatch(session, batch, "cancelled");
              return {
                status: "cancelled",
                iterations: session.turnsUsed,
                toolCallIds: toolCallIds(),
                stage: "tool",
              };
            }
            call.status = "failed";
            call.errorCode = normalized.code;
            call.errorReason = violetteErrorReason(normalized);
            this.failBatch(session, batch, call.order, normalized);
            return {
              status: "failed",
              iterations: session.turnsUsed,
              toolCallIds: toolCallIds(),
              error: normalized,
            };
          }

          const stopped = await this.consumeBatchExecution(
            session,
            batch,
            call,
            executed,
            false,
          );
          if (stopped !== null) return stopped;
          batch.awaitingOrder = null;
        }

        if (session.batch !== batch) continue;
        if (this.runStopped(runId)) {
          this.stopBatch(session, batch, "cancelled");
          return {
            status: "cancelled",
            iterations: session.turnsUsed,
            toolCallIds: toolCallIds(),
            stage: "tool",
          };
        }
        const missing = batch.calls.find((call) => call.toolMessage === null);
        if (missing !== undefined) {
          const error = violetteError(
            "INTERNAL_ERROR",
            "completed provider batch is missing a tool result",
          );
          this.failBatch(session, batch, missing.order, error);
          return {
            status: "failed",
            iterations: session.turnsUsed,
            toolCallIds: toolCallIds(),
            error,
          };
        }
        const assistant: RuntimeProviderMessage = {
          role: "assistant",
          content: batch.assistantText,
          toolCalls: batch.calls.map((call) => ({
            providerToolCallId: call.call.providerToolCallId,
            toolName: call.call.toolName,
            arguments: call.call.arguments,
          })),
        };
        session.conversation.push(assistant);
        for (const call of batch.calls) {
          if (call.toolMessage !== null) session.conversation.push(call.toolMessage);
        }
        batch.diagnostic.status = "completed";
        batch.diagnostic.failureCode = null;
        batch.diagnostic.failureReason = null;
        this.syncBatchDiagnostic(batch);
        session.batch = null;
        continue;
      }

      if (session.turnsUsed >= maxIterations) {
        return {
          status: "iteration_limit",
          iterations: session.turnsUsed,
          toolCallIds: toolCallIds(),
          maxToolIterations: maxIterations,
        };
      }
      if (this.runStopped(runId)) {
        return {
          status: "cancelled",
          iterations: session.turnsUsed,
          toolCallIds: toolCallIds(),
          stage: this.projection.runState() === "cancelling" ? "provider" : "idle",
        };
      }
      const iteration = session.turnsUsed + 1;
      const turn = await this.startTurn(provider, {
        messages: session.conversation,
        tools: toolDefinitionsForRun(runVersion),
        iteration,
      });
      session.turnsUsed = iteration;
      if (turn.aborted) {
        return {
          status: "cancelled",
          iterations: session.turnsUsed,
          toolCallIds: toolCallIds(),
          stage: "provider",
        };
      }
      if (turn.error !== null) {
        return {
          status: "failed",
          iterations: session.turnsUsed,
          toolCallIds: toolCallIds(),
          error: turn.error,
        };
      }
      if (turn.toolCalls.length === 0) {
        return {
          status: "completed",
          iterations: session.turnsUsed,
          toolCallIds: toolCallIds(),
          message: turn.message ?? "",
        };
      }

      // An aborted/cancelled turn must not execute a tool call, even if the
      // provider delivered one in the same turn (AGENT-4).
      if (this.runStopped(runId)) {
        return {
          status: "cancelled",
          iterations: session.turnsUsed,
          toolCallIds: toolCallIds(),
          stage: "provider",
        };
      }

      const batchId = this.newId();
      const diagnostic = providerBatchDiagnosticFromCalls({
        batchId,
        runId,
        providerId: provider.providerId,
        model: provider.model,
        iteration,
        requestHash: turn.requestHash,
        calls: turn.toolCalls,
      });
      this.recordBatchDiagnostic(diagnostic);
      const conflict = findConflictingBatchMutations(turn.toolCalls, this.options.platform);
      if (conflict !== null) {
        diagnostic.status = "failed";
        diagnostic.failureCode = "PROVIDER_FAILED";
        diagnostic.failureReason = "conflicting_batch_mutations";
        for (const call of diagnostic.calls) call.status = "not_executed";
        return {
          status: "failed",
          iterations: session.turnsUsed,
          toolCallIds: toolCallIds(),
          error: violetteError(
            "PROVIDER_FAILED",
            "provider tool-call batch contains conflicting mutations for the same target path",
            {
              details: {
                reason: "conflicting_batch_mutations",
                firstOrder: conflict.firstOrder,
                secondOrder: conflict.secondOrder,
              },
            },
          ),
        };
      }
      session.batch = {
        batchId,
        diagnostic,
        assistantText: turn.message ?? "",
        calls: turn.toolCalls.map((call) => ({
          order: call.order,
          call,
          runtimeToolCallId: null,
          proposalHash: null,
          status: "pending",
          resultStatus: null,
          toolMessage: null,
          errorCode: null,
          errorReason: null,
        })),
        nextOrder: 0,
        pendingResume: null,
        awaitingOrder: null,
      };
    }
  }

  private async consumeBatchExecution(
    session: AgentLoopSession,
    batch: ActiveProviderBatch,
    call: SessionBatchCall,
    executed: ToolExecuteResult,
    fromDriver: boolean,
  ): Promise<AgentLoopResult | null> {
    call.status = executed.status;
    call.resultStatus = executed.status;
    call.errorCode = executed.error?.code ?? null;
    call.errorReason = violetteErrorReason(executed.error);
    this.syncBatchDiagnostic(batch);
    const buildMessage = async (): Promise<void> => {
      const projection = await this.projectToolResult(executed, call.call.providerToolCallId);
      call.toolMessage = {
        role: "tool",
        content: projection.content,
        toolCallId: projection.toolCallId,
        ...(projection.providerToolCallId === null
          ? {}
          : { providerToolCallId: projection.providerToolCallId }),
      };
    };

    if (executed.status === "succeeded") {
      await buildMessage();
      batch.nextOrder = call.order + 1;
      this.syncBatchDiagnostic(batch);
      return null;
    }
    if (executed.status === "failed") {
      if (batch.calls.length === 1) {
        // Preserve single-call behavior: a definitive failed result is
        // projected and the loop may continue to the next provider turn.
        await buildMessage();
        batch.nextOrder = call.order + 1;
        this.syncBatchDiagnostic(batch);
        return null;
      }
      await buildMessage();
      const error =
        executed.error ??
        violetteError("PROVIDER_FAILED", "tool execution failed in provider batch", {
          details: { reason: "batch_tool_failed" },
        });
      this.failBatch(session, batch, call.order, error);
      return {
        status: "failed",
        iterations: session.turnsUsed,
        toolCallIds: [...session.toolCallIds],
        error,
      };
    }
    if (executed.status === "outcome_unknown") {
      if (!fromDriver) await buildMessage();
      for (const later of batch.calls) {
        if (later.order > call.order) later.status = "not_executed";
      }
      batch.diagnostic.status = "blocked";
      batch.diagnostic.failureCode = executed.error?.code ?? null;
      batch.diagnostic.failureReason = violetteErrorReason(executed.error) ?? "outcome_unknown";
      this.syncBatchDiagnostic(batch);
      session.batch = null;
      return {
        status: "cancelled",
        iterations: session.turnsUsed,
        toolCallIds: [...session.toolCallIds],
        stage: "idle",
      };
    }
    for (const later of batch.calls) {
      if (later.order > call.order) later.status = "not_executed";
    }
    batch.diagnostic.status = "cancelled";
    batch.diagnostic.failureCode = executed.error?.code ?? null;
    batch.diagnostic.failureReason = violetteErrorReason(executed.error);
    this.syncBatchDiagnostic(batch);
    session.batch = null;
    return {
      status: "cancelled",
      iterations: session.turnsUsed,
      toolCallIds: [...session.toolCallIds],
      stage: "tool",
    };
  }

  private runStopped(runId: string): boolean {
    const record = this.projection.runs.get(runId);
    return (
      record === undefined ||
      record.state !== "running" ||
      this.cancellationRequested.has(runId)
    );
  }

  private stopBatch(
    session: AgentLoopSession,
    batch: ActiveProviderBatch,
    status: "cancelled" | "blocked" | "denied" | "failed",
  ): void {
    for (const call of batch.calls) {
      if (call.status === "pending") {
        call.status = "not_executed";
      } else if (call.status === "awaiting_approval" || call.status === "approved") {
        call.status = status === "cancelled" ? "cancelled" : "not_executed";
      }
    }
    batch.diagnostic.status = status;
    this.syncBatchDiagnostic(batch);
    session.batch = null;
  }

  private failBatch(
    session: AgentLoopSession,
    batch: ActiveProviderBatch,
    failedOrder: number,
    error: VioletteError,
  ): void {
    for (const call of batch.calls) {
      if (call.order > failedOrder && call.status === "pending") call.status = "not_executed";
    }
    batch.diagnostic.status = "failed";
    batch.diagnostic.failureCode = error.code;
    batch.diagnostic.failureReason = violetteErrorReason(error) ?? "batch_failed";
    this.syncBatchDiagnostic(batch);
    session.batch = null;
  }

  private syncBatchDiagnostic(batch: ActiveProviderBatch): void {
    batch.diagnostic.calls = batch.calls.map((call) => ({
      order: call.call.order,
      providerToolCallId: call.call.providerToolCallId,
      toolName: call.call.toolName,
      argumentsHash: call.call.argumentsHash,
      argumentsBytes: call.call.argumentsBytes,
      runtimeToolCallId: call.runtimeToolCallId,
      status: call.status,
      resultStatus: call.resultStatus,
      errorCode: call.errorCode,
      errorReason: call.errorReason,
    }));
  }

  private recordBatchDiagnostic(diagnostic: ProviderBatchDiagnostic): void {
    this.batchDiagnostics.push(diagnostic);
    const overflow = this.batchDiagnostics.length - MAX_PROVIDER_BATCH_DIAGNOSTICS;
    if (overflow > 0) this.batchDiagnostics.splice(0, overflow);
  }

  /**
   * Runs exactly one provider turn. At most one turn may be in flight per run
   * (RUN-10). Events are appended before the provider is contacted
   * (`provider.started`) and after the stream resolves; partial output is
   * never converted into a completed message (PROV-2/PROV-5).
   */
  async startTurn(
    provider: ProviderPort,
    options: {
      messages?: readonly ProviderMessage[];
      tools?: readonly ToolDefinition[];
      iteration?: number;
    } = {},
  ): Promise<RuntimeTurnResult> {
    await this.ensureReady();

    const plan = await this.withLock(async () => {
      const active = this.projection.activeRun();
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
        options.messages === undefined ? this.buildMessages(active.runId) : [...options.messages];
      if (messages.length === 0) {
        throw violetteError("INVALID_PARAMS", "no messages for provider");
      }
      const runVersion = active.contractVersion;
      const tools = options.tools ?? toolDefinitionsForRun(runVersion);
      const iteration = options.iteration ?? 1;
      const request: ProviderRequest = {
        requestId: this.newId(),
        model: provider.model,
        messages,
        tools,
        maxOutputBytes: active.policy.maxOutputBytes,
        temperature: 0,
        iteration,
      };
      const requestHash = this.hashProviderRequest(request);
      const promptBytes = messages.reduce(
        (total, message) => total + Buffer.byteLength(message.content, "utf8"),
        0,
      );
      await this.emit(
        "provider.started",
        {
          providerId: provider.providerId,
          model: request.model,
          requestHash,
          promptBytes,
          estimatedTokens: estimateTokensFromBytes(promptBytes),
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
      return { runId: active.runId, request, controller, turn, runVersion };
    });

    const { runId, request, controller, turn, runVersion } = plan;
    const streamId = this.newId();
    const frames: StreamFrame[] = [];
    let frameSeq = 0;
    let accumulated = "";
    const rawToolCalls: ProviderToolCall[] = [];
    let toolCalls: ProviderBatchToolCall[] = [];
    let completed: { message: string; frameCount: number } | null = null;
    let failure: VioletteError | null = null;
    let aborted = false;

    try {
      for await (const frame of provider.stream(request, { signal: controller.signal })) {
        if (frame.type === "delta") {
          accumulated += frame.text;
          if (Buffer.byteLength(accumulated, "utf8") > request.maxOutputBytes) {
            throw violetteError(
              "PROVIDER_OUTPUT_TOO_LARGE",
              "provider output exceeded the runtime cap",
            );
          }
          const streamFrame: StreamFrame = {
            schemaVersion: runVersion,
            frameId: this.newId(),
            streamId,
            frameSeq,
            projectId: this.options.scope.projectId,
            taskId: this.options.scope.taskId,
            runId,
            timestamp: this.now(),
            type: "provider.delta",
            durable: false,
            payload: { text: frame.text },
          };
          frameSeq += 1;
          frames.push(streamFrame);
          this.retainStreamFrame(streamFrame);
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
          const toolCall = frame.toolCall;
          // Raw provider names are validated against the addressed run's
          // allowed set BEFORE any provider.tool_call stream frame is emitted.
          if (!isToolNameForVersion(runVersion, toolCall.toolName)) {
            throw violetteError(
              "TOOL_NOT_ALLOWED",
              `tool ${String(toolCall.toolName)} is not in the tool surface`,
              { details: { toolName: String(toolCall.toolName), contractVersion: runVersion } },
            );
          }
          if (
            typeof toolCall.providerToolCallId !== "string" ||
            toolCall.providerToolCallId.length === 0
          ) {
            failure = violetteError("PROVIDER_FAILED", "provider returned a tool call without an id", {
              details: { reason: "missing_tool_call_id", callIndex: rawToolCalls.length },
            });
            break;
          }
          rawToolCalls.push(toolCall);
          if (rawToolCalls.length > MAX_PROVIDER_BATCH_TOOL_CALLS) {
            failure = violetteError(
              "PROVIDER_FAILED",
              "provider tool-call batch exceeded the maximum call count",
              {
                details: {
                  reason: "batch_too_large",
                  maxCalls: MAX_PROVIDER_BATCH_TOOL_CALLS,
                  observedCalls: rawToolCalls.length,
                },
              },
            );
            break;
          }
          const argumentsBytes = Buffer.byteLength(
            serializeProviderArguments(toolCall.arguments),
            "utf8",
          );
          const streamFrame: StreamFrame = {
            schemaVersion: runVersion,
            frameId: this.newId(),
            streamId,
            frameSeq,
            projectId: this.options.scope.projectId,
            taskId: this.options.scope.taskId,
            runId,
            timestamp: this.now(),
            type: "provider.tool_call",
            durable: false,
            payload: {
              providerToolCallId: toolCall.providerToolCallId,
              toolName: toolCall.toolName,
              argumentsBytes,
            },
          };
          frameSeq += 1;
          frames.push(streamFrame);
          this.retainStreamFrame(streamFrame);
          turn.framesEmitted = frames.length;
          continue;
        }
        if (rawToolCalls.length > 0) {
          failure = violetteError(
            "PROVIDER_FAILED",
            "provider mixed completion and tool-call frames in one turn",
            { details: { reason: "mixed_terminal_frames" } },
          );
          break;
        }
        if (frame.message !== accumulated) {
          throw violetteError(
            "PROVIDER_FAILED",
            "provider completion message does not match its streamed deltas",
          );
        }
        completed = { message: accumulated, frameCount: frame.frameCount };
        break;
      }
      // Cancellation wins over a terminal frame the provider produced after
      // the abort; partial output never becomes a completed message (PROV-2).
      if (controller.signal.aborted && failure === null) aborted = true;
      if (
        !aborted &&
        failure === null &&
        completed === null &&
        rawToolCalls.length === 0
      ) {
        throw violetteError("PROVIDER_FAILED", "provider stream ended without a terminal frame");
      }
    } catch (error) {
      if (this.unrecoverable(error)) {
        controller.abort();
        throw error;
      }
      if (isProviderAbortError(error) || controller.signal.aborted) {
        aborted = true;
      } else {
        failure = toVioletteError(error);
      }
    }

    if (failure === null && !aborted && rawToolCalls.length > 0) {
      const seen = new Set<string>();
      for (let order = 0; order < rawToolCalls.length; order += 1) {
        const call = rawToolCalls[order]!;
        if (seen.has(call.providerToolCallId)) {
          failure = violetteError(
            "PROVIDER_FAILED",
            "provider returned duplicate tool call ids",
            { details: { reason: "duplicate_provider_tool_call_id", callOrder: order } },
          );
          break;
        }
        seen.add(call.providerToolCallId);
        toolCalls.push(prepareProviderBatchToolCall(call, order));
      }
      if (failure !== null) toolCalls = [];
    }

    const outcome = await this.withLock(async () => {
      const record = this.projection.runs.get(runId);
      try {
        if (aborted) {
          await this.finishAbort(turn, runId);
          return {
            aborted: true,
            message: null,
            toolCall: null,
            toolCalls: [],
            frames,
            error: null,
            requestHash: turn.requestHash,
          };
        }
        if (failure !== null) {
          if (record !== undefined && !isTerminalRunState(record.state)) {
            await this.emit(
              "provider.failed",
              { requestHash: turn.requestHash, error: failure },
              { runId },
            );
            await this.emit("run.failed", { error: failure }, { runId });
          }
          return {
            aborted: false,
            message: null,
            toolCall: null,
            toolCalls: [],
            frames,
            error: failure,
            requestHash: turn.requestHash,
          };
        }
        if (record === undefined || isTerminalRunState(record.state)) {
          return {
            aborted: true,
            message: null,
            toolCall: null,
            toolCalls: [],
            frames,
            error: null,
            requestHash: turn.requestHash,
          };
        }
        if (record.state === "cancelling") {
          await this.finishAbort(turn, runId);
          return {
            aborted: true,
            message: null,
            toolCall: null,
            toolCalls: [],
            frames,
            error: null,
            requestHash: turn.requestHash,
          };
        }
        if (toolCalls.length > 0) {
          await this.emit(
            "provider.message_completed",
            {
              providerId: provider.providerId,
              model: provider.model,
              requestHash: turn.requestHash,
              messageHash: sha256Hex(Buffer.from(accumulated, "utf8")),
              text: accumulated,
              textBytes: Buffer.byteLength(accumulated, "utf8"),
              frameCount: frames.filter((frame) => frame.type === "provider.delta").length,
              finishReason: "tool_call",
            },
            { runId },
          );
          const first = toolCalls[0]!;
          return {
            aborted: false,
            message: accumulated.length === 0 ? null : accumulated,
            toolCall: {
              providerToolCallId: first.providerToolCallId,
              toolName: first.toolName,
              arguments: first.arguments,
              argumentsBytes: first.argumentsBytes,
            },
            toolCalls,
            frames,
            error: null,
            requestHash: turn.requestHash,
          };
        }
        if (completed === null) {
          const error = violetteError("PROVIDER_FAILED", "provider produced no terminal frame");
          await this.emit("provider.failed", { requestHash: turn.requestHash, error }, { runId });
          await this.emit("run.failed", { error }, { runId });
          return {
            aborted: false,
            message: null,
            toolCall: null,
            toolCalls: [],
            frames,
            error,
            requestHash: turn.requestHash,
          };
        }
        await this.emit(
          "provider.message_completed",
          {
            providerId: provider.providerId,
            model: provider.model,
            requestHash: turn.requestHash,
            messageHash: sha256Hex(Buffer.from(completed.message, "utf8")),
            text: completed.message,
            textBytes: Buffer.byteLength(completed.message, "utf8"),
            frameCount: completed.frameCount,
            finishReason: "stop",
          },
          { runId },
        );
        return {
          aborted: false,
          message: completed.message,
          toolCall: null,
          toolCalls: [],
          frames,
          error: null,
          requestHash: turn.requestHash,
        };
      } finally {
        if (record !== undefined && record.turn === turn) record.turn = null;
      }
    });

    turn.resolveDone();
    return outcome;
  }

  private async projectToolResult(
    executed: ToolExecuteResult,
    providerToolCallId: string | null,
  ) {
    const built = await buildToolResultProjection({
      executed,
      providerToolCallId,
      events: this.projection.events,
      blobs: this.options.blobs,
    });
    const tool = this.projection.tools.get(executed.toolCallId);
    await this.withLock(async () => {
      const runId = tool?.runId ?? this.projection.activeRunIdOrNull();
      const record = runId === null ? undefined : this.projection.runs.get(runId);
      // No run-work tool.* event may follow a terminal run event (2.1.0
      // post-terminal rule); the only exception is REC-14 tool.reconciled,
      // which is emitted by reconcile(), not here.
      if (record !== undefined && isTerminalRunState(record.state)) return;
      await this.emit(
        "tool.result_projected",
        {
          toolCallId: built.toolCallId,
          providerToolCallId,
          toolName: built.toolName,
          status: built.status,
          originalHash: built.originalHash,
          projectionHash: built.projectionHash,
          originalBytes: built.originalBytes,
          projectionBytes: built.projectionBytes,
          truncated: built.truncated,
          redactions: built.redactions,
          summary: built.summary,
        },
        { runId },
      );
    });
    return built;
  }

  private buildMessages(runId: string): ProviderMessage[] {
    const messages: ProviderMessage[] = [];
    const relevant = this.projection.events
      .filter(
        (event) =>
          event.runId === runId &&
          (event.type === "user.message" || event.type === "provider.message_completed"),
      )
      .slice(-this.maxContextMessages);
    for (const event of relevant) {
      if (event.type === "user.message") {
        messages.push({ role: "user", content: event.payload.text });
      } else if (event.type === "provider.message_completed") {
        messages.push({ role: "assistant", content: event.payload.text });
      }
    }
    return messages;
  }

  private hashProviderRequest(request: ProviderRequest): string {
    const messages = request.messages.map((message) => {
      const normalized: Record<string, unknown> = {
        role: message.role,
        content: message.content,
      };
      if (message.toolCallId !== undefined) normalized["toolCallId"] = message.toolCallId;
      if (message.providerToolCallId !== undefined) {
        normalized["providerToolCallId"] = message.providerToolCallId;
      }
      const toolCalls = (message as RuntimeProviderMessage).toolCalls;
      if (message.role === "assistant" && Array.isArray(toolCalls) && toolCalls.length > 0) {
        normalized["toolCalls"] = toolCalls.map((call) => ({
          providerToolCallId: call.providerToolCallId,
          toolName: call.toolName,
          arguments: serializeProviderArguments(call.arguments),
        }));
      }
      return normalized;
    });
    const tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
    return sha256Hex(
      canonicalJson({
        model: request.model,
        messages,
        tools,
        maxOutputBytes: request.maxOutputBytes,
        temperature: request.temperature,
        iteration: request.iteration,
      }),
    );
  }

  private retainStreamFrame(frame: StreamFrame): void {
    this.streamFrameLog.push(frame);
    const overflow = this.streamFrameLog.length - this.maxStreamFrames;
    if (overflow > 0) this.streamFrameLog.splice(0, overflow);
    try {
      this.options.streams?.publish(frame);
    } catch {
      // A stream sink cannot break the provider loop; durable delivery is the
      // completion authority.
    }
  }

  private async ensureCancelRequested(reason: string | null): Promise<void> {
    const active = this.projection.activeRun();
    if (active === null || active.cancelRequested) return;
    if (active.state !== "running" && active.state !== "blocked") return;
    await this.emit(
      "run.cancel_requested",
      { requestedBy: "user", reason },
      { runId: active.runId },
    );
  }

  private async finishAbort(turn: TurnHandle, runId: string): Promise<void> {
    const record = this.projection.runs.get(runId);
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
    // command.run.cancel owns the single terminal run.cancelled event and the
    // cancel receipt that must precede it; the aborted turn only emits
    // provider.aborted here.
    if (this.pendingCancelRuns.has(runId)) return;
    const current = this.projection.runs.get(runId);
    if (current !== undefined && !isTerminalRunState(current.state)) {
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

  // -------------------------------------------------------------- recovery

  /**
   * Crash recovery. All decisions come from durable rows plus the injected
   * evidence source; nothing here re-executes a mutation (REC-5).
   */
  private async recover(): Promise<void> {
    // 1. A durable tool.started without a terminal outcome.
    for (const tool of [...this.projection.tools.values()]) {
      if (tool.state !== "executing" || tool.started === null) continue;
      if (tool.toolName === "read") {
        await this.emit(
          "tool.aborted",
          { toolCallId: tool.toolCallId, reason: "crashed_during_read" },
          { commandId: tool.started.commandId, runId: tool.runId },
        );
        await this.completeInterruptedCommand(tool.started.commandId, "failed", tool.runId);
        continue;
      }
      // `command` has no temp file and no file hash evidence; recovery never
      // consults the filesystem evidence source or cleans the cwd.
      const evidence = await this.buildEvidence(tool);
      await this.emitUnknown(tool, "crash_after_started", evidence);
    }

    // 2. Receipts that never reached tool.started.
    for (const entry of [...this.projection.ledger.values()]) {
      if (entry.state !== "in_progress") continue;
      if (entry.commandType === "command.tool.execute" && entry.toolCallId !== null) {
        const tool = this.projection.tools.get(entry.toolCallId);
        if (tool !== undefined && tool.state === "approved") {
          await this.emit(
            "tool.aborted",
            { toolCallId: tool.toolCallId, reason: "crashed_before_start" },
            { commandId: entry.commandId, runId: tool.runId },
          );
          await this.completeInterruptedCommand(entry.commandId, "failed", tool.runId);
          continue;
        }
      }
      await this.completeInterruptedCommand(entry.commandId, "unknown");
    }

    // 3. Hash evidence is decisive only for an exact base/post match (REC-2).
    const reconcilePolicy = this.options.recovery?.reconcilePolicy ?? "hash_if_decisive";
    if (reconcilePolicy === "hash_if_decisive" && this.options.evidence !== undefined) {
      for (const unresolved of [...this.projection.taskUnresolved.values()]) {
        const tool = this.projection.tools.get(unresolved.toolCallId);
        // Command reconciliation is user_decision only: never resolve a
        // command from filesystem state (REC-16).
        if (tool === undefined || tool.toolName === "command") continue;
        const observed = await this.options.evidence.observedContentHash(
          unresolved.targetPath,
        );
        if (
          observed !== null &&
          unresolved.plannedPostContentHash !== null &&
          observed === unresolved.plannedPostContentHash
        ) {
          await this.reconcileByEvidence(tool, "applied", observed);
        } else if (
          observed !== null &&
          unresolved.baseContentHash !== null &&
          observed === unresolved.baseContentHash
        ) {
          await this.reconcileByEvidence(tool, "not_applied", observed);
        }
      }
    }

    // 4. Finish a cancellation that was durable but not terminal.
    const active = this.projection.activeRun();
    if (active !== null && active.state === "cancelling") {
      await this.emit(
        "run.cancelled",
        { reason: this.lastCancelReason, stage: "idle", framesEmitted: 0 },
        { runId: active.runId },
      );
    }

    // 4b. App-close interruption (ADR-0004 §4.3): a run that is still
    //     non-terminal after tool/receipt/evidence/cancellation recovery is
    //     terminalized with the existing run.failed event. If a durable
    //     provider.started has no terminal provider event, provider.failed is
    //     appended first, matching failed-turn ordering. Task-scoped
    //     unresolved outcomes are retained and the run is never resumed.
    if (this.options.recovery?.interruptNonTerminalRunsOnInit ?? true) {
      const current = this.projection.activeRun();
      if (current !== null && (current.state === "running" || current.state === "blocked")) {
        const error = violetteError(
          "INTERNAL_ERROR",
          "The run was interrupted because the application closed; it was not resumed.",
          { retryable: false, details: { reason: "app_closed" } },
        );
        const openTurn = this.openDurableProviderTurn(current.runId);
        if (openTurn !== null) {
          await this.emit(
            "provider.failed",
            { requestHash: openTurn.requestHash, error },
            { runId: current.runId },
          );
        }
        await this.emit("run.failed", { error }, { runId: current.runId });
      }
    }

    // 5. Re-entrant repair: a blocked run with zero unresolved outcomes must
    //    not stay blocked (REC-12).
    await this.afterSync();
  }

  /**
   * The durable provider turn left open for a run, if any: the last provider
   * lifecycle row is provider.started (no message_completed/aborted/failed).
   */
  private openDurableProviderTurn(runId: string): { requestHash: string } | null {
    for (let index = this.projection.events.length - 1; index >= 0; index -= 1) {
      const event = this.projection.events[index];
      if (event === undefined || event.runId !== runId) continue;
      if (
        event.type !== "provider.started" &&
        event.type !== "provider.message_completed" &&
        event.type !== "provider.aborted" &&
        event.type !== "provider.failed"
      ) {
        continue;
      }
      if (event.type !== "provider.started") return null;
      const requestHash = event.payload.requestHash;
      return { requestHash };
    }
    return null;
  }

  private async buildEvidence(
    tool: ToolRecord,
  ): Promise<EventPayloads["tool.outcome_unknown"]["evidence"]> {
    const targetPath = tool.started?.targetPath ?? tool.targetPath;
    if (tool.toolName === "command") {
      // No temp file and no file hash evidence apply to a command.
      return {
        targetPath,
        baseContentHash: null,
        plannedPostContentHash: null,
        observedContentHash: null,
        tempPresent: false,
        preImageRef: null,
      };
    }
    const observed =
      this.options.evidence === undefined
        ? null
        : await this.options.evidence.observedContentHash(targetPath);
    const tempPresent =
      this.options.evidence?.tempPresent !== undefined
        ? await this.options.evidence.tempPresent(targetPath, tool.toolCallId)
        : false;
    return {
      targetPath,
      baseContentHash: tool.started?.baseContentHash ?? tool.baseContentHash,
      plannedPostContentHash: tool.started?.plannedPostContentHash ?? null,
      observedContentHash: observed,
      tempPresent,
      preImageRef: tool.started?.preImageRef ?? null,
    };
  }

  private async emitUnknown(
    tool: ToolRecord,
    reason: "crash_after_started" | "post_verify_mismatch" | "external_race",
    evidence: EventPayloads["tool.outcome_unknown"]["evidence"],
  ): Promise<void> {
    if (tool.state === "outcome_unknown") return;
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
    // REC-10: the unknown outcome is durable before the blocked transition.
    const active = this.projection.activeRun();
    if (active !== null && active.state === "running") {
      await this.emit(
        "run.blocked",
        {
          reason: "unresolved_side_effect",
          toolCallIds: this.projection.unresolvedToolCallIds(),
        },
        { runId: active.runId },
      );
    }
  }

  private async reconcileByEvidence(
    tool: ToolRecord,
    resolution: "applied" | "not_applied",
    observed: string,
  ): Promise<void> {
    const base = await this.buildEvidence(tool);
    const evidence = { ...base, observedContentHash: observed };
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
    if (tool.toolName === "command") return;
    if (resolution === "not_applied" && this.options.evidence?.cleanupTemp !== undefined) {
      await this.options.evidence.cleanupTemp(tool.targetPath, tool.toolCallId);
    }
  }

  private async completeInterruptedCommand(
    commandId: string | null,
    outcome: "failed" | "unknown",
    runId?: string,
  ): Promise<void> {
    if (commandId === null) return;
    const entry = this.projection.ledger.get(commandId);
    if (entry === undefined || entry.state === "completed") return;
    // Recovery of an orphan command.received (no run.started yet) must use the
    // receipt row's run-scoped schemaVersion rather than the legacy constant.
    const receiptSchemaVersion = this.receiptSchemaVersion(commandId);
    await this.emit(
      "command.completed",
      { commandId, commandType: entry.commandType, outcome },
      {
        commandId,
        ...(runId === undefined ? {} : { runId }),
        ...(receiptSchemaVersion === undefined ? {} : { schemaVersion: receiptSchemaVersion }),
      },
    );
    entry.state = "completed";
    entry.outcome = outcome;
  }

  private receiptSchemaVersion(commandId: string): ContractVersion | undefined {
    for (const event of this.projection.events) {
      if (event.type === "command.received" && event.payload.commandId === commandId) {
        return isSupportedContractVersion(event.schemaVersion)
          ? event.schemaVersion
          : undefined;
      }
    }
    return undefined;
  }

  /**
   * Post-sync run-state repair. An unresolved mutating outcome blocks the
   * active running run; an empty task-scoped set unblocks a blocked run.
   * Resolution events are already durable when this runs (REC-10).
   */
  private async afterSync(): Promise<void> {
    const active = this.projection.activeRun();
    if (active === null) return;
    if (active.state === "running" && this.projection.taskUnresolved.size > 0) {
      await this.emit(
        "run.blocked",
        {
          reason: "unresolved_side_effect",
          toolCallIds: this.projection.unresolvedToolCallIds(),
        },
        { runId: active.runId },
      );
      return;
    }
    if (active.state === "blocked" && this.projection.taskUnresolved.size === 0) {
      await this.emit(
        "run.unblocked",
        { reconciledToolCallIds: [...active.reconciledSinceBlock] },
        { runId: active.runId },
      );
    }
  }

  // ------------------------------------------------------------- internals

  private now(): string {
    return this.options.now();
  }

  private newId(): string {
    return this.options.newId();
  }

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
    if (!this.initialized) {
      throw violetteError("INTERNAL_ERROR", "runtime core is not initialized; call init() first");
    }
  }

  private assertLive(): void {
    if (this.isDisposed) throw violetteError("INTERNAL_ERROR", "runtime core is disposed");
  }

  private async syncDurable(): Promise<void> {
    const events = await this.options.canon.readAfter(this.projection.lastSeq);
    for (const event of events) this.projection.apply(event);
  }

  private reserveLedger(
    commandId: string,
    commandType: CommandType,
    toolCallId: string | null,
  ): void {
    this.projection.ledger.set(commandId, {
      commandId,
      commandType,
      toolCallId,
      state: "in_progress",
      outcome: null,
      result: null,
      error: null,
      receivedSeq: null,
    });
  }

  private completeLedger(
    commandId: string,
    result: unknown,
    outcome: "succeeded" | "failed" | "unknown",
    error: VioletteError | null = null,
  ): void {
    const entry = this.projection.ledger.get(commandId);
    if (entry === undefined) return;
    entry.state = "completed";
    entry.outcome = outcome;
    entry.result = outcome === "succeeded" ? structuredClone(result) : null;
    entry.error = error;
  }

  private cached<T>(commandId: string): T | null {
    const entry = this.projection.ledger.get(commandId);
    if (entry === undefined || entry.state !== "completed") return null;
    if (entry.error !== null) throw entry.error;
    if (entry.result !== null) return entry.result as T;
    const reconstructed = this.projection.recorded(commandId);
    if (reconstructed === null) {
      throw violetteError(
        "COMMAND_OUTCOME_UNKNOWN",
        "command was received before restart and its result cannot be reconstructed",
        { details: { commandId } },
      );
    }
    return reconstructed as T;
  }

  private async executeCommand<T>(params: {
    commandId: string;
    commandType: CommandType;
    toolCallId: string | null;
    runId: string | null;
    schemaVersion?: ContractVersion;
    handler: () => Promise<{
      result: T;
      outcome: "succeeded" | "failed" | "unknown";
    }>;
  }): Promise<CommandRun<T>> {
    const existing = this.projection.ledger.get(params.commandId);
    if (existing !== undefined) {
      if (existing.state === "in_progress") {
        throw violetteError("COMMAND_IN_PROGRESS", "the same commandId is already in progress", {
          details: { commandId: params.commandId },
        });
      }
      const cached = this.cached<T>(params.commandId);
      if (cached === null) {
        throw violetteError("COMMAND_OUTCOME_UNKNOWN", "command has no recorded result");
      }
      return { value: cached, replayed: true };
    }

    this.reserveLedger(params.commandId, params.commandType, params.toolCallId);
    try {
      await this.emit(
        "command.received",
        {
          commandId: params.commandId,
          commandType: params.commandType,
          toolCallId: params.toolCallId,
        },
        {
          commandId: params.commandId,
          runId: params.runId,
          ...(params.schemaVersion === undefined ? {} : { schemaVersion: params.schemaVersion }),
        },
      );
    } catch (error) {
      this.projection.ledger.delete(params.commandId);
      throw error;
    }

    try {
      const { result, outcome } = await params.handler();
      const completionRunId = params.runId ?? this.projection.activeRunIdOrNull();
      await this.emit(
        "command.completed",
        { commandId: params.commandId, commandType: params.commandType, outcome },
        {
          commandId: params.commandId,
          runId: completionRunId,
          ...(params.schemaVersion === undefined ? {} : { schemaVersion: params.schemaVersion }),
        },
      );
      this.completeLedger(params.commandId, result, outcome);
      return { value: result, replayed: false };
    } catch (error) {
      if (this.unrecoverable(error)) {
        this.projection.ledger.delete(params.commandId);
        throw error;
      }
      const normalized = toVioletteError(error);
      if (normalized.retryable) {
        this.projection.ledger.delete(params.commandId);
        throw normalized;
      }
      const completionRunId = params.runId ?? this.projection.activeRunIdOrNull();
      try {
        await this.emit(
          "command.completed",
          { commandId: params.commandId, commandType: params.commandType, outcome: "failed" },
          {
            commandId: params.commandId,
            runId: completionRunId,
            ...(params.schemaVersion === undefined ? {} : { schemaVersion: params.schemaVersion }),
          },
        );
      } catch {
        // The receipt is already durable; recovery completes it as unknown.
      }
      this.completeLedger(params.commandId, null, "failed", normalized);
      throw normalized;
    }
  }

  /**
   * CMD-2: validates the run/tool transition before the durable append. A
   * rejected transition never reaches Canon.
   */
  private assertEmissionValid(
    type: EventType,
    payload: unknown,
    runId: string | null,
  ): void {
    if (type === "run.started") {
      if (runId === null) throw violetteError("INTERNAL_ERROR", "run.started requires a runId");
      if (this.projection.runs.has(runId)) {
        throw violetteError("RUN_TERMINAL", "runId already has a run record", {
          details: { runId },
        });
      }
      return;
    }
    if (type.startsWith("run.")) {
      if (runId === null) throw violetteError("RUN_NOT_FOUND", "run event requires a runId");
      const record = this.projection.runs.get(runId);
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
      if (this.projection.tools.has(toolCallId)) {
        throw violetteError("TOOL_IN_PROGRESS", "toolCallId already exists", {
          details: { toolCallId },
        });
      }
      return;
    }
    if (type === "tool.result_projected") return;
    if (type.startsWith("tool.")) {
      const toolCallId = (payload as { toolCallId?: unknown }).toolCallId;
      if (typeof toolCallId !== "string") {
        throw violetteError("INTERNAL_ERROR", `${type} requires a toolCallId`);
      }
      const tool = this.projection.tools.get(toolCallId);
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
      if (!result.ok) throw violetteError(result.code, result.message, { details: { toolCallId } });
    }
  }

  private async emit<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    ctx: EmitContext,
  ): Promise<EventEnvelope> {
    const taskId = "taskId" in ctx ? ctx.taskId ?? null : this.options.scope.taskId;
    const runId = "runId" in ctx ? ctx.runId ?? null : this.projection.activeRunIdOrNull();
    const schemaVersion = this.schemaVersionForEmit(type, runId, ctx.schemaVersion);
    const draft = buildEventDraft<T>({
      type,
      payload,
      eventId: this.newId(),
      projectId: this.options.scope.projectId,
      taskId,
      runId,
      timestamp: this.now(),
      commandId: ctx.commandId ?? null,
      causationId: ctx.causationId ?? null,
      correlationId: ctx.correlationId ?? null,
      schemaVersion,
    });
    this.assertEmissionValid(type, payload, runId);
    const envelope = await this.options.transport.append(draft as DurableEventDraft);
    this.projection.apply(envelope);
    return envelope;
  }

  private assertAdmitted(commandType: CommandType, toolName?: ToolName): void {
    const state = this.projection.runState();
    const effectiveState =
      state !== "idle" && isTerminalRunState(state) && commandType === "command.task.start"
        ? "idle"
        : state;
    const result = admitCommand({
      commandType,
      runState: effectiveState,
      unresolvedOutcomes: this.projection.taskUnresolved.size,
      ...(toolName === undefined ? {} : { toolName }),
    });
    if (!result.ok) throw result.error;
  }

  private schemaVersionForEmit(
    type: EventType,
    runId: string | null,
    explicit?: ContractVersion,
  ): ContractVersion {
    if (RUNTIME_SCOPED_EVENT_TYPES.has(type)) return CONTRACT_VERSION;
    if (explicit !== undefined) return explicit;
    if (runId !== null) {
      const record = this.projection.runs.get(runId);
      if (record !== undefined) return record.contractVersion;
    }
    const active = this.projection.activeRun();
    if (active !== null) return active.contractVersion;
    return CONTRACT_VERSION;
  }

  private assertRunVersion(
    requested: ContractVersion,
    run: RunRecord,
  ): void {
    if (requested !== run.contractVersion) {
      throw violetteError(
        "SCHEMA_VERSION_UNSUPPORTED",
        "command contract version does not match the addressed run",
        {
          details: {
            contractVersion: requested,
            runContractVersion: run.contractVersion,
            runId: run.runId,
          },
        },
      );
    }
  }

  private lastApprovalBy(toolCallId: string): "user" | "policy" | null {
    for (let index = this.projection.events.length - 1; index >= 0; index -= 1) {
      const event = this.projection.events[index];
      if (
        event !== undefined &&
        event.type === "tool.approved" &&
        event.payload.toolCallId === toolCallId
      ) {
        return event.payload.approvedBy;
      }
    }
    return null;
  }

  private toolExecutionsForRun(runId: string): ActiveToolExecution[] {
    return [...this.toolExecutions.values()].filter(
      (execution) => execution.runId === runId,
    );
  }

  private createProgressSink(
    runId: string,
    toolCallId: string,
    contractVersion: ContractVersion,
  ): ProgressSinkHandle {
    const streamId = this.newId();
    let frameSeq = 0;
    let closed = false;
    return {
      publish: (chunk): void => {
        if (closed) return;
        const frame: StreamFrame = {
          schemaVersion: contractVersion,
          frameId: this.newId(),
          streamId,
          frameSeq,
          projectId: this.options.scope.projectId,
          taskId: this.options.scope.taskId,
          runId,
          timestamp: this.now(),
          type: "tool.progress",
          durable: false,
          payload: {
            message: chunk.message,
            toolCallId,
            channel: chunk.channel,
            chunkSeq: chunk.chunkSeq,
          },
        };
        frameSeq += 1;
        this.retainStreamFrame(frame);
      },
      close: (): void => {
        closed = true;
      },
    };
  }

  /** An old run's approval/execution may never touch a later run (RUN-3a/RUN-9). */
  private assertToolBelongsToActiveRun(tool: ToolRecord): void {
    const activeRunId = this.projection.activeRunIdOrNull();
    if (activeRunId === null || tool.runId !== activeRunId) {
      throw violetteError(
        "RUN_TERMINAL",
        "tool belongs to a run that is no longer active",
        { details: { toolRunId: tool.runId, activeRunId } },
      );
    }
    if (isTerminalRunState(this.projection.runState())) {
      throw violetteError("RUN_TERMINAL", "the active run is already terminal");
    }
  }

  // --------------------------------------------------------------- queries

  runState(): RunState {
    return this.projection.runState();
  }

  runId(): string | null {
    return this.projection.activeRunIdOrNull();
  }

  toolState(toolCallId: string): ToolState | null {
    return this.projection.toolState(toolCallId);
  }

  unresolvedToolCallIds(): string[] {
    return this.projection.unresolvedToolCallIds();
  }

  streamFrames(): readonly StreamFrame[] {
    return [...this.streamFrameLog];
  }

  /** Sanitized in-memory diagnostics for provider tool-call batches. */
  providerBatchDiagnostics(): readonly ProviderBatchDiagnostic[] {
    return this.batchDiagnostics.map((diagnostic) => ({
      ...diagnostic,
      calls: diagnostic.calls.map((call) => ({ ...call })),
    }));
  }

  async events(): Promise<readonly EventEnvelope[]> {
    await this.syncDurable();
    return [...this.projection.events];
  }

  verifyCanon(): Promise<import("@violette/contracts").CanonVerifyResult> {
    return this.options.canon.verify();
  }

  async headSeq(): Promise<number> {
    await this.syncDurable();
    return this.projection.lastSeq;
  }

  subscribe(afterSeq: number): AsyncIterable<EventEnvelope> {
    return this.options.transport.subscribe(afterSeq);
  }
}

function resolveRequestedVersion(value: ContractVersion | undefined): ContractVersion {
  const version = value ?? CONTRACT_VERSION;
  if (!isSupportedContractVersion(version)) {
    throw violetteError("SCHEMA_VERSION_UNSUPPORTED", "contract version is not supported", {
      details: { contractVersion: String(value) },
    });
  }
  return version;
}

function toVioletteError(error: unknown): VioletteError {
  if (isVioletteError(error)) return error;
  return violetteError(
    "INTERNAL_ERROR",
    error instanceof Error ? error.message : String(error),
  );
}

function violetteErrorReason(error: VioletteError | null | undefined): string | null {
  const reason = error?.details?.["reason"];
  return typeof reason === "string" ? reason : null;
}

function terminalStage(record: RunRecord): "provider" | "approval" | "idle" | "tool" {
  return record.lastTerminalStage;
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

async function waitForTurn(done: Promise<void>): Promise<void> {
  await Promise.race([
    done,
    new Promise<void>((resolve) => setTimeout(resolve, CANCEL_TURN_WAIT_MS)),
  ]);
}

export function createRuntimeCore(options: RuntimeCoreOptions): RuntimeCore {
  return new RuntimeCore(options);
}



