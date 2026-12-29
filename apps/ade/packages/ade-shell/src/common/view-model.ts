/**
 * Pure task/run/approval projection for the shell.
 *
 * This file has no Theia, Electron, filesystem or clock dependency. It is the
 * single place that turns frozen durable events into UI state, so the same
 * reducer is unit-tested and used by the backend session and the frontend.
 *
 * The shell never creates events and never allocates `seq`. It accepts events
 * in ascending, contiguous `seq` order from the runtime subscription, buffers
 * an out-of-order event until the gap fills, and ignores a duplicate seq.
 */
import {
  CONTRACT_VERSION,
  EVENT_TYPES,
  RUNTIME_SCOPED_EVENT_TYPES,
  errorMessage,
  isEventEnvelope,
  isSupportedContractVersion,
  type CommandResultSummary,
  type ContractVersion,
  type EventEnvelope,
  type EventType,
  type VioletteError,
  type ReconciliationEvidence,
  type StreamFrame,
  type ToolName,
  type ToolResultProjectedPayload,
} from "./contracts";

export type RunPhase =
  | "running"
  | "blocked"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "failed";

export interface RunView {
  runId: string;
  objective: string;
  startedAt: string;
  phase: RunPhase;
  turnsCompleted: number | null;
  cancelStage: string | null;
  error: VioletteError | null;
  /** Highest seq that belongs to this run. */
  lastSeq: number;
}

export type ToolPhase =
  | "proposed"
  | "awaiting_approval"
  | "approved"
  | "denied"
  | "cancelled"
  | "aborted"
  | "executing"
  | "succeeded"
  | "failed"
  | "outcome_unknown"
  | "reconciled";

/** Ephemeral live output geometry for an executing command (cleared on completion). */
export interface CommandLiveProgress {
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface ToolView {
  toolCallId: string;
  runId: string;
  toolName: ToolName;
  targetPath: string;
  proposalHash: string;
  /** Local proposal blob content address from tool.proposed (2.1.0). */
  proposalRef?: string;
  baseContentHash: string | null;
  phase: ToolPhase;
  proposedSeq: number;
  approvalRequestedSeq?: number;
  outcomeUnknownSeq?: number;
  targetPathFromStart?: string;
  plannedPostContentHash?: string | null;
  preImageRef?: string | null;
  tempFileName?: string | null;
  postContentHash?: string | null;
  directorySync?: string;
  verification?: string;
  error?: VioletteError;
  sideEffectPossible?: boolean;
  stage?: string;
  approvedBy?: "user" | "policy";
  approvalId?: string;
  summary?: string;
  unknownEvidence?: ReconciliationEvidence;
  unknownReason?: string;
  reconciled?: {
    mode: "hash_evidence" | "user_decision";
    resolution: "applied" | "not_applied";
    decidedBy: "runtime" | "user";
    decisionId: string | null;
    evidence: ReconciliationEvidence;
  };
  projection?: ToolResultProjectedPayload;
  /** Command result summary carried by tool.finished/tool.failed (2.1.0). */
  command?: CommandResultSummary | null;
  /** Ephemeral tool.progress text while the command is running; cleared on durable completion. */
  liveProgress?: CommandLiveProgress | null;
}

export interface ApprovalView {
  toolCallId: string;
  runId: string;
  proposalHash: string;
  summary: string;
  targetPath: string;
  toolName: ToolName;
  baseContentHash: string | null;
  expiresAt: null;
  requestedSeq: number;
  /** Local proposal blob ref for the trusted command proposal reader. */
  proposalRef?: string;
}

export interface UnresolvedOutcomeView {
  toolCallId: string;
  runId: string;
  proposalHash: string;
  reason: string;
  evidence: ReconciliationEvidence;
  unknownSeq: number;
}

export interface RunStreamView {
  runId: string;
  providerId: string;
  iteration: number;
  text: string;
  toolCalls: Array<{ providerToolCallId: string; toolName: ToolName; argumentsBytes: number }>;
}

export interface RuntimeView {
  runtimeId: string | null;
  previousRuntimeId: string | null;
  restarted: boolean;
  recoveredTools: number;
  unresolvedOutcomes: number;
  platform: string | null;
  nodeVersion: string | null;
  pid: number | null;
}

export interface TaskSnapshot {
  contractVersion: string;
  projectId: string;
  taskId: string;
  lastSeq: number;
  events: readonly EventEnvelope[];
  visibleEvents: readonly EventEnvelope[];
  runs: readonly RunView[];
  currentRunId: string | null;
  currentRun: RunView | null;
  tools: Readonly<Record<string, ToolView>>;
  pendingApprovals: readonly ApprovalView[];
  unresolvedOutcomes: readonly UnresolvedOutcomeView[];
  runtime: RuntimeView;
  streams: readonly RunStreamView[];
  duplicatesIgnored: number;
  outOfOrderBuffered: number;
  rejected: readonly string[];
}

export type ApplyEventResult =
  | "applied"
  | "duplicate"
  | "out-of-order"
  | "wrong-scope"
  | "unsupported-version"
  | "invalid";

const VISIBLE_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "runtime.started",
  "runtime.restarted",
  "user.message",
  "run.started",
  "run.blocked",
  "run.unblocked",
  "run.cancel_requested",
  "run.cancelled",
  "run.completed",
  "run.failed",
  "provider.started",
  "provider.message_completed",
  "provider.aborted",
  "provider.failed",
  "session.summary_appended",
  "tool.proposed",
  "tool.approval_requested",
  "tool.approved",
  "tool.denied",
  "tool.cancelled",
  "tool.aborted",
  "tool.started",
  "tool.finished",
  "tool.failed",
  "tool.outcome_unknown",
  "tool.reconciled",
  "tool.result_projected",
]);

const TERMINAL_RUN_PHASES: ReadonlySet<RunPhase> = new Set<RunPhase>([
  "completed",
  "cancelled",
  "failed",
]);

const TERMINAL_TOOL_PHASES: ReadonlySet<ToolPhase> = new Set<ToolPhase>([
  "denied",
  "cancelled",
  "aborted",
  "succeeded",
  "failed",
  "reconciled",
]);

/** Event types that the frozen contract requires to carry a runId. */
const RUN_SCOPED_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "user.message",
  "run.started",
  "run.blocked",
  "run.unblocked",
  "run.cancel_requested",
  "run.cancelled",
  "run.completed",
  "run.failed",
  "provider.started",
  "provider.message_completed",
  "provider.aborted",
  "provider.failed",
  "tool.proposed",
  "tool.approval_requested",
  "tool.approved",
  "tool.denied",
  "tool.cancelled",
  "tool.aborted",
  "tool.started",
  "tool.finished",
  "tool.failed",
  "tool.outcome_unknown",
  "tool.reconciled",
  "tool.result_projected",
]);

export class TaskStore {
  protected events: EventEnvelope[] = [];
  protected lastSeq = -1;
  protected readonly buffered = new Map<number, EventEnvelope>();
  protected duplicatesIgnored = 0;
  protected readonly rejected: string[] = [];
  protected readonly runs = new Map<string, RunView>();
  protected readonly tools = new Map<string, ToolView>();
  protected readonly streams = new Map<string, RunStreamView>();
  protected readonly streamFrameSeq = new Map<string, number>();
  /** False between provider turns, so early frames wait for provider.started. */
  protected readonly streamStarted = new Map<string, boolean>();
  protected readonly pendingStreamFrames = new Map<string, StreamFrame[]>();
  protected runtime: RuntimeView = {
    runtimeId: null,
    previousRuntimeId: null,
    restarted: false,
    recoveredTools: 0,
    unresolvedOutcomes: 0,
    platform: null,
    nodeVersion: null,
    pid: null,
  };
  protected streamDirty = false;
  /** Optional negotiated session version; when set, foreign versions fail closed. */
  protected contractVersionInternal: ContractVersion | null = null;
  protected readonly runVersions = new Map<string, ContractVersion>();
  protected readonly progressSeen = new Map<string, Set<string>>();
  protected readonly pendingToolProgress = new Map<
    string,
    Array<{ channel: "stdout" | "stderr"; chunkSeq: number | null; message: string }>
  >();

  constructor(
    readonly projectId: string,
    readonly taskId: string,
    contractVersion?: string | null,
  ) {
    if (isSupportedContractVersion(contractVersion)) {
      this.contractVersionInternal = contractVersion;
    }
  }

  /** Restrict/set the negotiated session contract version (mixed versions fail closed). */
  setContractVersion(version: string | null): void {
    this.contractVersionInternal = isSupportedContractVersion(version) ? version : null;
  }

  get contractVersion(): ContractVersion | null {
    return this.contractVersionInternal;
  }

  /** Contract version recorded by `run.started` for a run (null when unknown). */
  runContractVersion(runId: string): ContractVersion | null {
    return this.runVersions.get(runId) ?? null;
  }

  /**
   * Version acceptance is session-scoped: a 2.0.0 session fails closed on any
   * 2.1.0 row/frame (mixed-version subscriptions are out of contract); a
   * 2.1.0 session can read its own 2.1.0 runs plus historical 2.0.0 rows in a
   * pre-upgrade Canon, while a 2.0.0 run can never emit command rows.
   */
  protected acceptsSchemaVersion(version: string): boolean {
    if (!isSupportedContractVersion(version)) return false;
    if (this.contractVersionInternal === CONTRACT_VERSION) return version === CONTRACT_VERSION;
    return true;
  }

  /**
   * Establish the last applied position before a subscription starts. The
   * caller passes the last seq it already has (or -1 for a fresh view); the
   * next accepted event must be `afterSeq + 1`.
   */
  reset(afterSeq: number): void {
    this.events = [];
    this.lastSeq = afterSeq;
    this.buffered.clear();
    this.runs.clear();
    this.tools.clear();
    this.streams.clear();
    this.streamFrameSeq.clear();
    this.streamStarted.clear();
    this.pendingStreamFrames.clear();
    this.runVersions.clear();
    this.progressSeen.clear();
    this.pendingToolProgress.clear();
    this.duplicatesIgnored = 0;
    this.rejected.length = 0;
    this.runtime = createEmptyRuntime();
    this.streamDirty = false;
  }

  apply(event: EventEnvelope): ApplyEventResult {
    if (!isEventEnvelope(event)) return "invalid";
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) {
      this.reject(`invalid seq ${String(event.seq)}`);
      return "invalid";
    }
    if (event.canonRef.rowIndex !== event.seq) {
      this.reject(`seq ${event.seq} does not equal canonRef.rowIndex ${event.canonRef.rowIndex}`);
      return "invalid";
    }
    if (RUN_SCOPED_EVENT_TYPES.has(event.type) && event.runId === null) {
      this.reject(`${event.type} at seq ${event.seq} is missing runId`);
      return "invalid";
    }
    if (!this.acceptsSchemaVersion(event.schemaVersion)) {
      this.reject(`unsupported schemaVersion ${String(event.schemaVersion)} at seq ${String(event.seq)}`);
      return "unsupported-version";
    }
    if (event.runId !== null) {
      const runVersion = this.runVersions.get(event.runId);
      if (runVersion !== undefined && runVersion !== event.schemaVersion) {
        this.reject(
          `event ${event.type} at seq ${String(event.seq)} is stamped ${event.schemaVersion} but run ${event.runId} is a ${runVersion} run`,
        );
        return "invalid";
      }
    }
    // The command tool is admitted only in 2.1.0 runs: a 2.0.0 row naming it
    // is invalid, keeping explicit 2.0.0 runs command-free.
    if (event.schemaVersion === CONTRACT_VERSION && eventNamesCommandTool(event)) {
      this.reject(`2.0.0 event ${event.type} at seq ${String(event.seq)} names the 2.1.0 command tool`);
      return "invalid";
    }
    if (event.projectId !== this.projectId) return "wrong-scope";
    const taskScoped = !RUNTIME_SCOPED_EVENT_TYPES.has(event.type);
    // A branch carries one seq space. A window scoped to one task still
    // consumes foreign task rows to keep seq contiguous, but never displays
    // them. `visibleEvents` applies the route filter.
    if (taskScoped && event.taskId === null) return "invalid";

    if (event.seq <= this.lastSeq) {
      this.duplicatesIgnored += 1;
      return "duplicate";
    }
    if (event.seq > this.lastSeq + 1) {
      if (!this.buffered.has(event.seq)) this.buffered.set(event.seq, event);
      return "out-of-order";
    }

    this.commit(event);
    for (;;) {
      const next = this.buffered.get(this.lastSeq + 1);
      if (next === undefined) break;
      this.buffered.delete(next.seq);
      this.commit(next);
    }
    return "applied";
  }

  applyStream(frame: StreamFrame): boolean {
    if (!this.acceptsSchemaVersion(frame.schemaVersion)) return false;
    if (frame.projectId !== this.projectId || frame.taskId !== this.taskId) return false;
    const run = this.runs.get(frame.runId);
    if (run === undefined || TERMINAL_RUN_PHASES.has(run.phase)) return false;
    if (frame.type === "tool.progress") {
      return this.acceptToolProgressFrame(frame);
    }
    // A frame can overtake the durable provider.started row under transport
    // backpressure. Hold it briefly instead of dropping it; provider.started
    // establishes the turn's frame sequence and flushes the buffer.
    if (this.streamStarted.get(frame.runId) !== true) {
      const pending = this.pendingStreamFrames.get(frame.runId) ?? [];
      if (pending.length >= 256) return false;
      pending.push(frame);
      this.pendingStreamFrames.set(frame.runId, pending);
      return true;
    }
    return this.acceptStreamFrame(frame);
  }

  /**
   * Command progress is ephemeral output, independent of the provider turn
   * frame sequence: it may arrive after provider.message_completed and before
   * the next provider.started. Frames without a 2.1.0 toolCallId are ignored
   * (the frozen 2.0.0 shape carried no tool attribution).
   */
  protected acceptToolProgressFrame(
    frame: Extract<StreamFrame, { type: "tool.progress" }>,
  ): boolean {
    const payload = frame.payload as {
      message?: unknown;
      toolCallId?: unknown;
      channel?: unknown;
      chunkSeq?: unknown;
    };
    if (typeof payload.message !== "string" || payload.message.length === 0) return false;
    if (typeof payload.toolCallId !== "string" || payload.toolCallId.length === 0) return false;
    const channel: "stdout" | "stderr" = payload.channel === "stderr" ? "stderr" : "stdout";
    const chunkSeq =
      typeof payload.chunkSeq === "number" &&
      Number.isSafeInteger(payload.chunkSeq) &&
      payload.chunkSeq >= 0
        ? payload.chunkSeq
        : null;
    const toolCallId = payload.toolCallId;
    const tool = this.tools.get(toolCallId);
    if (tool === undefined) {
      return this.bufferToolProgress(frame.runId, toolCallId, channel, chunkSeq, payload.message);
    }
    if (tool.runId !== frame.runId || tool.toolName !== "command") return false;
    if (tool.phase === "executing") {
      return this.appendToolProgress(tool, channel, chunkSeq, payload.message);
    }
    if (
      tool.phase === "proposed" ||
      tool.phase === "awaiting_approval" ||
      tool.phase === "approved"
    ) {
      // Progress may overtake the durable tool.started row; hold it briefly.
      return this.bufferToolProgress(frame.runId, toolCallId, channel, chunkSeq, payload.message);
    }
    // Durable terminal/failed/reconciled: progress was cleared and late frames
    // must not recreate live output.
    return false;
  }

  protected bufferToolProgress(
    runId: string,
    toolCallId: string,
    channel: "stdout" | "stderr",
    chunkSeq: number | null,
    message: string,
  ): boolean {
    const key = `${runId}\u0000${toolCallId}`;
    const pending = this.pendingToolProgress.get(key) ?? [];
    if (pending.length >= 256) return false;
    pending.push({ channel, chunkSeq, message });
    this.pendingToolProgress.set(key, pending);
    return true;
  }

  protected drainToolProgress(runId: string, toolCallId: string): void {
    const key = `${runId}\u0000${toolCallId}`;
    const pending = this.pendingToolProgress.get(key);
    if (pending === undefined) return;
    this.pendingToolProgress.delete(key);
    const tool = this.tools.get(toolCallId);
    if (tool === undefined || tool.toolName !== "command" || tool.phase !== "executing") return;
    for (const chunk of pending) {
      this.appendToolProgress(tool, chunk.channel, chunk.chunkSeq, chunk.message);
    }
  }

  protected appendToolProgress(
    tool: ToolView,
    channel: "stdout" | "stderr",
    chunkSeq: number | null,
    message: string,
  ): boolean {
    if (chunkSeq !== null) {
      const key = `${tool.toolCallId}\u0000${channel}`;
      let seen = this.progressSeen.get(key);
      if (seen === undefined) {
        seen = new Set<string>();
        this.progressSeen.set(key, seen);
      }
      const marker = String(chunkSeq);
      if (seen.has(marker)) return false;
      if (seen.size >= 4096) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.add(marker);
    }
    const progress = tool.liveProgress ?? { stdout: "", stderr: "", truncated: false };
    const maxChars = 64 * 1024;
    const remaining = Math.max(0, maxChars - (progress.stdout.length + progress.stderr.length));
    if (remaining === 0) {
      if (!progress.truncated) {
        progress.truncated = true;
        tool.liveProgress = progress;
        return true;
      }
      return false;
    }
    let appended = message;
    let truncated = progress.truncated;
    if (appended.length > remaining) {
      appended = appended.slice(0, remaining);
      truncated = true;
    }
    if (channel === "stderr") progress.stderr += appended;
    else progress.stdout += appended;
    progress.truncated = truncated;
    tool.liveProgress = progress;
    return true;
  }

  protected clearToolProgress(toolCallId: string): void {
    const tool = this.tools.get(toolCallId);
    if (tool !== undefined) tool.liveProgress = null;
    for (const key of [...this.progressSeen.keys()]) {
      if (key.startsWith(`${toolCallId}\u0000`)) this.progressSeen.delete(key);
    }
    for (const key of [...this.pendingToolProgress.keys()]) {
      if (key.endsWith(`\u0000${toolCallId}`)) this.pendingToolProgress.delete(key);
    }
  }

  protected clearRunProgress(runId: string): void {
    for (const tool of this.tools.values()) {
      if (tool.runId === runId) tool.liveProgress = null;
    }
    for (const key of [...this.pendingToolProgress.keys()]) {
      if (key.startsWith(`${runId}\u0000`)) this.pendingToolProgress.delete(key);
    }
    this.progressSeen.clear();
  }

  private acceptStreamFrame(frame: StreamFrame): boolean {
    const run = this.runs.get(frame.runId);
    if (run === undefined || TERMINAL_RUN_PHASES.has(run.phase)) return false;
    const lastFrame = this.streamFrameSeq.get(frame.runId) ?? -1;
    // Ephemeral frames are not replayable. Accept only the next frame in this
    // stream; a late or out-of-order frame must not recreate a completed turn.
    if (frame.frameSeq !== lastFrame + 1) return false;
    this.streamFrameSeq.set(frame.runId, frame.frameSeq);
    let stream = this.streams.get(frame.runId);
    if (stream === undefined) {
      stream = {
        runId: frame.runId,
        providerId: "provider",
        iteration: 1,
        text: "",
        toolCalls: [],
      };
      this.streams.set(frame.runId, stream);
    }
    switch (frame.type) {
      case "provider.delta":
        stream.text += frame.payload.text;
        break;
      case "provider.tool_call":
        stream.toolCalls = [
          ...stream.toolCalls,
          {
            providerToolCallId: frame.payload.providerToolCallId,
            toolName: frame.payload.toolName,
            argumentsBytes: frame.payload.argumentsBytes,
          },
        ];
        break;
      case "tool.progress":
        break;
    }
    this.streamDirty = true;
    return true;
  }

  private clearStreamState(runId: string): void {
    this.streams.delete(runId);
    this.streamFrameSeq.delete(runId);
    this.streamStarted.delete(runId);
    this.pendingStreamFrames.delete(runId);
  }

  snapshot(): TaskSnapshot {
    const runs = Array.from(this.runs.values()).sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    const currentRun = selectCurrentRun(runs);
    const pendingApprovals: ApprovalView[] = [];
    const unresolvedOutcomes: UnresolvedOutcomeView[] = [];
    for (const tool of this.tools.values()) {
      const toolRun = this.runs.get(tool.runId);
      if (
        tool.phase === "awaiting_approval" &&
        toolRun !== undefined &&
        !TERMINAL_RUN_PHASES.has(toolRun.phase)
      ) {
        pendingApprovals.push({
          toolCallId: tool.toolCallId,
          runId: tool.runId,
          proposalHash: tool.proposalHash,
          summary: tool.summary ?? `${tool.toolName} ${tool.targetPath}`,
          targetPath: tool.targetPath,
          toolName: tool.toolName,
          baseContentHash: tool.baseContentHash,
          expiresAt: null,
          requestedSeq: tool.approvalRequestedSeq ?? tool.proposedSeq,
          ...(tool.proposalRef === undefined ? {} : { proposalRef: tool.proposalRef }),
        });
      }
      if (tool.phase === "outcome_unknown" && tool.unknownEvidence !== undefined) {
        unresolvedOutcomes.push({
          toolCallId: tool.toolCallId,
          runId: tool.runId,
          proposalHash: tool.proposalHash,
          reason: tool.unknownReason ?? "unknown",
          evidence: tool.unknownEvidence,
          unknownSeq: tool.outcomeUnknownSeq ?? tool.proposedSeq,
        });
      }
    }
    pendingApprovals.sort((left, right) => left.requestedSeq - right.requestedSeq);
    unresolvedOutcomes.sort((left, right) => left.unknownSeq - right.unknownSeq);
    const toolsObject: Record<string, ToolView> = {};
    for (const [id, tool] of this.tools) toolsObject[id] = tool;
    return {
      contractVersion: this.contractVersionInternal ?? CONTRACT_VERSION,
      projectId: this.projectId,
      taskId: this.taskId,
      lastSeq: this.lastSeq,
      events: this.events,
      visibleEvents: this.events.filter(
        event =>
          VISIBLE_TYPES.has(event.type) &&
          (RUNTIME_SCOPED_EVENT_TYPES.has(event.type) || event.taskId === this.taskId),
      ),
      runs,
      currentRunId: currentRun?.runId ?? null,
      currentRun,
      tools: toolsObject,
      pendingApprovals,
      unresolvedOutcomes,
      runtime: { ...this.runtime },
      streams: Array.from(this.streams.values()).map(stream => ({ ...stream })),
      duplicatesIgnored: this.duplicatesIgnored,
      outOfOrderBuffered: this.buffered.size,
      rejected: [...this.rejected],
    };
  }

  protected commit(event: EventEnvelope): void {
    this.lastSeq = event.seq;
    this.events.push(event);
    const foreignTask =
      !RUNTIME_SCOPED_EVENT_TYPES.has(event.type) &&
      event.taskId !== null &&
      event.taskId !== this.taskId;
    if (foreignTask) return;
    if (VISIBLE_TYPES.has(event.type)) {
      const runId = event.runId;
      if (runId !== null) {
        const run = this.runs.get(runId);
        if (run !== undefined) run.lastSeq = Math.max(run.lastSeq, event.seq);
      }
    }
    switch (event.type) {
      case "runtime.started":
        this.runtime = {
          ...this.runtime,
          runtimeId: event.payload.runtimeId,
          platform: event.payload.platform,
          nodeVersion: event.payload.nodeVersion,
          pid: event.payload.pid,
        };
        break;
      case "runtime.restarted":
        this.runtime = {
          ...this.runtime,
          runtimeId: event.payload.runtimeId,
          previousRuntimeId: event.payload.previousRuntimeId,
          restarted: true,
          recoveredTools: event.payload.recoveredTools,
          unresolvedOutcomes: event.payload.unresolvedOutcomes,
        };
        break;
      case "run.started": {
        const runId = requireRunId(event);
        if (this.runs.has(runId)) {
          this.reject(`duplicate run.started for ${runId} at seq ${event.seq}`);
          break;
        }
        const run: RunView = {
          runId,
          objective: event.payload.objective,
          startedAt: event.timestamp,
          phase: "running",
          turnsCompleted: null,
          cancelStage: null,
          error: null,
          lastSeq: event.seq,
        };
        if (isSupportedContractVersion(event.schemaVersion)) {
          this.runVersions.set(run.runId, event.schemaVersion);
        }
        this.runs.set(run.runId, run);
        this.streams.delete(run.runId);
        this.streamFrameSeq.delete(run.runId);
        break;
      }
      case "run.blocked":
        this.patchRun(event, run => {
          if (!TERMINAL_RUN_PHASES.has(run.phase)) run.phase = "blocked";
        });
        break;
      case "run.unblocked":
        this.patchRun(event, run => {
          if (!TERMINAL_RUN_PHASES.has(run.phase)) run.phase = "running";
        });
        break;
      case "run.cancel_requested":
        this.patchRun(event, run => {
          if (!TERMINAL_RUN_PHASES.has(run.phase)) run.phase = "cancelling";
        });
        break;
      case "run.cancelled":
        this.patchRun(event, run => {
          if (!TERMINAL_RUN_PHASES.has(run.phase)) {
            run.phase = "cancelled";
            run.cancelStage = event.payload.stage;
          }
        });
        this.clearStreamState(requireRunId(event));
        this.clearRunProgress(requireRunId(event));
        break;
      case "run.completed":
        this.patchRun(event, run => {
          if (!TERMINAL_RUN_PHASES.has(run.phase)) {
            run.phase = "completed";
            run.turnsCompleted = event.payload.turnsCompleted;
          }
        });
        this.clearStreamState(requireRunId(event));
        this.clearRunProgress(requireRunId(event));
        break;
      case "run.failed":
        this.patchRun(event, run => {
          if (!TERMINAL_RUN_PHASES.has(run.phase)) {
            run.phase = "failed";
            run.error = event.payload.error;
          }
        });
        this.clearStreamState(requireRunId(event));
        this.clearRunProgress(requireRunId(event));
        break;
      case "provider.started": {
        const runId = requireRunId(event);
        const run = this.runs.get(runId);
        if (run === undefined || TERMINAL_RUN_PHASES.has(run.phase)) break;
        this.streamFrameSeq.set(runId, -1);
        this.streamStarted.set(runId, true);
        this.streams.set(runId, {
          runId,
          providerId: event.payload.providerId,
          iteration: event.payload.iteration,
          text: "",
          toolCalls: [],
        });
        const pending = this.pendingStreamFrames.get(runId);
        if (pending !== undefined) {
          this.pendingStreamFrames.delete(runId);
          for (const frame of pending) this.acceptStreamFrame(frame);
        }
        break;
      }
      case "provider.message_completed":
        this.streams.delete(requireRunId(event));
        this.streamStarted.set(requireRunId(event), false);
        break;
      case "provider.aborted":
      case "provider.failed":
        this.streams.delete(requireRunId(event));
        break;
      case "tool.proposed": {
        const runId = requireRunId(event);
        const run = this.runs.get(runId);
        if (run === undefined || TERMINAL_RUN_PHASES.has(run.phase)) break;
        if (this.tools.has(event.payload.toolCallId)) {
          this.reject(`duplicate tool.proposed for ${event.payload.toolCallId}`);
          break;
        }
        this.tools.set(event.payload.toolCallId, {
          toolCallId: event.payload.toolCallId,
          runId,
          toolName: event.payload.toolName,
          targetPath: event.payload.targetPath,
          proposalHash: event.payload.proposalHash,
          proposalRef: event.payload.proposalRef,
          baseContentHash: event.payload.baseContentHash,
          phase: "proposed",
          proposedSeq: event.seq,
        });
        break;
      }
      case "tool.approval_requested": {
        const tool = this.tools.get(event.payload.toolCallId);
        const run = tool === undefined ? undefined : this.runs.get(tool.runId);
        if (
          tool !== undefined &&
          run !== undefined &&
          !TERMINAL_RUN_PHASES.has(run.phase) &&
          tool.phase === "proposed"
        ) {
          tool.phase = "awaiting_approval";
          tool.summary = event.payload.summary;
          tool.approvalRequestedSeq = event.seq;
        }
        break;
      }
      case "tool.approved": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined && tool.phase === "awaiting_approval") {
          tool.phase = "approved";
          tool.approvalId = event.payload.approvalId;
          tool.approvedBy = event.payload.approvedBy;
        }
        break;
      }
      case "tool.denied": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined && tool.phase === "awaiting_approval") tool.phase = "denied";
        this.clearToolProgress(event.payload.toolCallId);
        break;
      }
      case "tool.cancelled": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (
          tool !== undefined &&
          (tool.phase === "proposed" || tool.phase === "awaiting_approval" || tool.phase === "approved")
        ) {
          tool.phase = "cancelled";
        }
        this.clearToolProgress(event.payload.toolCallId);
        break;
      }
      case "tool.aborted": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined && tool.phase !== "succeeded" && tool.phase !== "reconciled") {
          tool.phase = "aborted";
        }
        this.clearToolProgress(event.payload.toolCallId);
        break;
      }
      case "tool.started": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined && tool.phase === "approved") {
          tool.phase = "executing";
          tool.targetPathFromStart = event.payload.targetPath;
          tool.plannedPostContentHash = event.payload.plannedPostContentHash;
          tool.preImageRef = event.payload.preImageRef;
          tool.tempFileName = event.payload.tempFileName;
          if (tool.toolName === "command") {
            this.drainToolProgress(requireRunId(event), tool.toolCallId);
          }
        }
        break;
      }
      case "tool.finished": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined && tool.phase === "executing") {
          tool.phase = "succeeded";
          tool.postContentHash = event.payload.postContentHash;
          tool.directorySync = event.payload.directorySync;
          tool.verification = event.payload.verification;
          tool.command = event.payload.command ?? null;
        }
        this.clearToolProgress(event.payload.toolCallId);
        break;
      }
      case "tool.failed": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined && tool.phase !== "succeeded" && tool.phase !== "reconciled") {
          tool.phase = "failed";
          tool.error = event.payload.error;
          tool.sideEffectPossible = event.payload.sideEffectPossible;
          tool.stage = event.payload.stage;
          tool.command = event.payload.command ?? null;
        }
        this.clearToolProgress(event.payload.toolCallId);
        break;
      }
      case "tool.outcome_unknown": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined && tool.phase === "executing") {
          tool.phase = "outcome_unknown";
          tool.unknownEvidence = event.payload.evidence;
          tool.unknownReason = event.payload.reason;
          tool.outcomeUnknownSeq = event.seq;
        }
        this.clearToolProgress(event.payload.toolCallId);
        break;
      }
      case "tool.reconciled": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined && tool.phase === "outcome_unknown") {
          tool.phase = "reconciled";
          tool.reconciled = {
            mode: event.payload.mode,
            resolution: event.payload.resolution,
            decidedBy: event.payload.decidedBy,
            decisionId: event.payload.decisionId,
            evidence: event.payload.evidence,
          };
        }
        this.clearToolProgress(event.payload.toolCallId);
        break;
      }
      case "tool.result_projected": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool !== undefined) tool.projection = event.payload;
        break;
      }
      default:
        break;
    }
  }

  protected patchRun(event: EventEnvelope, patch: (run: RunView) => void): void {
    const runId = event.runId;
    if (runId === null) return;
    const run = this.runs.get(runId);
    if (run === undefined) {
      this.reject(`run-scoped event ${event.type} at seq ${event.seq} has no run.started`);
      return;
    }
    patch(run);
    run.lastSeq = Math.max(run.lastSeq, event.seq);
  }

  protected reject(message: string): void {
    if (this.rejected.length < 20) this.rejected.push(message);
  }
}

export function createEmptyRuntime(): RuntimeView {
  return {
    runtimeId: null,
    previousRuntimeId: null,
    restarted: false,
    recoveredTools: 0,
    unresolvedOutcomes: 0,
    platform: null,
    nodeVersion: null,
    pid: null,
  };
}

function requireRunId(event: EventEnvelope): string {
  if (event.runId === null) {
    throw new Error(`${event.type} at seq ${event.seq} is missing runId`);
  }
  return event.runId;
}

/** True when a 2.0.0 tool event claims the 2.1.0 command tool. */
function eventNamesCommandTool(event: EventEnvelope): boolean {
  switch (event.type) {
    case "tool.proposed":
    case "tool.started":
    case "tool.finished":
    case "tool.failed":
    case "tool.result_projected": {
      const payload = event.payload as { toolName?: unknown };
      return payload.toolName === "command";
    }
    default:
      return false;
  }
}

function selectCurrentRun(runs: readonly RunView[]): RunView | null {
  const active = runs.filter(run => !TERMINAL_RUN_PHASES.has(run.phase));
  if (active.length > 0) return active[active.length - 1] ?? null;
  return runs[runs.length - 1] ?? null;
}

export function isTerminalTool(tool: ToolView): boolean {
  return TERMINAL_TOOL_PHASES.has(tool.phase);
}

export function describeToolPhase(tool: ToolView): string {
  switch (tool.phase) {
    case "outcome_unknown":
      return "Outcome unknown: this mutation may or may not have been applied";
    case "failed":
      return tool.error?.code === "STALE_BASE"
        ? "Stale base: the file changed after the proposal; nothing was written"
        : `Failed (${tool.error?.code ?? "unknown"})`;
    case "reconciled":
      return tool.reconciled?.resolution === "applied"
        ? "Reconciled: applied"
        : "Reconciled: not applied";
    default:
      return tool.phase;
  }
}

/**
 * Test/diagnostic helper: assert the immutable shape of a runtime event before
 * it is displayed. It never repairs, invents or truncates a payload.
 */
export function assertEventShape(event: unknown): asserts event is EventEnvelope {
  if (!isEventEnvelope(event)) throw new Error("not a frozen EventEnvelope");
  if (!(EVENT_TYPES as readonly string[]).includes(event.type)) {
    throw new Error(`unknown event type ${String(event.type)}`);
  }
}

export function formatError(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const candidate = error as { code?: unknown; message?: unknown };
    if (typeof candidate.code === "string") {
      return `${candidate.code}: ${typeof candidate.message === "string" ? candidate.message : ""}`.trim();
    }
  }
  return errorMessage(error);
}
