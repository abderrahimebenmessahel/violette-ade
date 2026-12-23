import {
  CONTRACT_VERSION,
  buildEventDraft,
  canonicalJson,
  violetteError,
  type CanonPort,
  type DecisionResult,
  type DurableEventDraft,
  type EventEnvelope,
  type EventType,
  type EventPayloads,
  type EventTransport,
  type ProposalResult,
  type ReconcileResult,
  type StoredProposal,
  type ToolApprovedPayload,
  type ToolDeniedPayload,
  type ToolExecuteResult,
  type ToolFinishedPayload,
  type ToolGateway,
  type ToolName,
  type ToolOutcomeUnknownPayload,
  type ProposalCore,
  type ToolReconciledPayload,
  type ToolStartedPayload,
  type ToolState,
} from "@violette/contracts";
import {
  ExecutionGateway,
  computeProposalHash,
  collectReconciliationEvidence,
  cleanupTempForNotApplied,
  isToolProtocolFailure,
  normalizeArguments,
  type ApprovalBinding,
  type AuthorizedToolExecution,
  type ExecutionAuditSink,
  type RecoverableMutation,
  type ToolEventScope,
  type ToolExecutionHost,
  type ToolExecutionOutcome,
} from "@violette/execution";
import type { CompositionBlobs } from "./blobs.ts";
import { maybeCrash, type CompositionFaults } from "./faults.ts";

export interface ToolGatewayScope {
  projectId: string;
  taskId: string;
}

export interface RealToolGatewayOptions {
  scope: ToolGatewayScope;
  projectRoot: string;
  blobs: CompositionBlobs;
  canon: CanonPort;
  transport: EventTransport;
  now: () => string;
  newId: () => string;
  audit: ExecutionAuditSink;
  faults?: CompositionFaults | null;
  /** Extra observe hook used by the A6 target's stream evidence. */
  onToolEvent?: (event: EventEnvelope) => void;
}

/**
 * The real frozen `ToolGateway` over A1 and A4.
 *
 * Ownership, as frozen:
 *
 * - A1 retains the command ledger, run state, proposal/approval admission, the
 *   one-outstanding-tool rule, and task-scoped unresolved ownership. It calls
 *   these methods inside its own serialized section and absorbs duplicate
 *   `commandId`s before we are reached.
 * - A4 retains filesystem authorization, path safety, the durable mutation
 *   protocol, and reconciliation evidence. We call `ExecutionGateway.execute`
 *   exactly once per admitted execute.
 * - This adapter is the only writer of the tool lifecycle events assigned to
 *   the gateway: proposed, approval_requested, approved, denied, started,
 *   finished, failed, outcome_unknown, reconciled. A1 writes command receipts,
 *   run transitions, projections, `tool.cancelled`/`tool.aborted`, and
 *   `tool.result_projected`.
 *
 * Every append goes through the shared A3 transport, which persists and fsyncs
 * before publishing. A host callback therefore cannot resolve before the row
 * is durable.
 */
export class RealToolGateway implements ToolGateway {
  readonly mutator: ExecutionGateway["mutator"];
  private readonly execution: ExecutionGateway;
  private readonly proposals = new Map<string, StoredProposal>();
  private readonly approvals = new Map<string, ApprovalBinding>();
  private readonly options: RealToolGatewayOptions;
  private lastSeq = -1;

  constructor(options: RealToolGatewayOptions) {
    this.options = options;
    const host: ToolExecutionHost = {
      persistStarted: async (payload, scope) => {
        await this.emit("tool.started", payload, {
          commandId: scope.commandId,
          runId: scope.runId,
        });
        if (payload.toolName === "read") {
          maybeCrash(this.faults, "tool.read_after_started");
        }
      },
      persistFinished: async (payload, scope) => {
        maybeCrash(this.faults, "tool.before_finished_persist");
        await this.emit("tool.finished", payload, {
          commandId: scope.commandId,
          runId: scope.runId,
        });
        maybeCrash(this.faults, "tool.after_finished_persist");
      },
    };
    this.execution = new ExecutionGateway({
      projectRoot: options.projectRoot,
      blobs: options.blobs,
      host,
      audit: options.audit,
      hooks: {
        atBoundary: async (boundary) => {
          maybeCrash(this.faults, mapBoundary(boundary));
        },
      },
    });
    this.mutator = this.execution.mutator;
  }

  private get faults(): CompositionFaults | null {
    return this.options.faults ?? null;
  }

  /** A1's `ToolEvidenceSource`: A4's mutator is the evidence authority. */
  evidenceSource() {
    return {
      observedContentHash: (targetPath: string) => this.mutator.hashExisting(targetPath),
      tempPresent: (targetPath: string, toolCallId: string) =>
        this.mutator.tempPresent(targetPath, toolCallId),
      cleanupTemp: (targetPath: string, toolCallId: string) =>
        this.mutator.cleanupTemp(targetPath, toolCallId),
    };
  }

  async propose(
    input: ToolEventScope & {
      toolName: ToolName;
      args: unknown;
      providerToolCallId?: string | null;
      origin?: "provider" | "host";
    },
  ): Promise<ProposalResult> {
    let normalized: ReturnType<typeof normalizeArguments>;
    try {
      normalized = normalizeArguments(input.toolName, input.args);
    } catch (error) {
      // A proposal rejection before any durable row is a typed VioletteError, not
      // an internal wrapper error, and it emits no tool event.
      if (isToolProtocolFailure(error)) throw error.error;
      throw error;
    }
    const core = {
      kind: "violette.tool-proposal",
      contractVersion: CONTRACT_VERSION,
      projectId: input.projectId,
      taskId: input.taskId,
      runId: input.runId,
      toolName: input.toolName,
      arguments: normalized.arguments,
      baseContentHash: normalized.baseContentHash,
    } satisfies ProposalCore;
    const proposalHash = computeProposalHash(core as never);
    const toolCallId = this.options.newId();
    const stored: StoredProposal = {
      ...core,
      proposalHash,
      toolCallId,
      createdAt: this.options.now(),
    };
    const proposalRef = (
      await this.options.blobs.put(Buffer.from(canonicalJson(stored), "utf8"))
    ).ref;
    const providerToolCallId = input.providerToolCallId ?? null;
    const origin =
      input.origin ??
      (providerToolCallId === null ? ("host" as const) : ("provider" as const));

    this.proposals.set(toolCallId, stored);

    const proposed = await this.emit(
      "tool.proposed",
      {
        toolCallId,
        providerToolCallId,
        origin,
        toolName: input.toolName,
        proposalHash,
        proposalRef,
        targetPath: normalized.arguments.path,
        baseContentHash: normalized.baseContentHash,
        argumentsBytes: Buffer.byteLength(canonicalJson(normalized.arguments), "utf8"),
      },
      { commandId: input.commandId, runId: input.runId },
    );

    let state: ToolState;
    if (input.toolName === "read") {
      // TOOL-9: reads receive durable policy approval; a read has no side
      // effect, so it may execute inside the agent loop without a human gate.
      const approvalId = this.options.newId();
      await this.emit(
        "tool.approved",
        {
          toolCallId,
          proposalHash,
          approvalId,
          approvedBy: "policy",
        },
        { commandId: input.commandId, runId: input.runId },
      );
      this.approvals.set(toolCallId, {
        toolCallId,
        proposalHash,
        approvalId,
        approvedBy: "policy",
      });
      state = "approved";
    } else {
      await this.emit(
        "tool.approval_requested",
        {
          toolCallId,
          proposalHash,
          summary: `${input.toolName} ${normalized.arguments.path}`,
          expiresAt: null,
        },
        { commandId: input.commandId, runId: input.runId },
      );
      state = "awaiting_approval";
    }

    return {
      toolCallId,
      proposalHash,
      proposalRef,
      toolName: input.toolName,
      targetPath: normalized.arguments.path,
      state,
      seq: this.lastSeq >= 0 ? this.lastSeq : proposed.seq,
      replayed: false,
    };
  }

  async decide(
    input: ToolEventScope & {
      toolCallId: string;
      proposalHash: string;
      decision: "approve" | "deny";
      approvalId: string | null;
      reason: string | null;
    },
  ): Promise<DecisionResult> {
    const stored = await this.loadProposal(input.toolCallId);
    if (stored === null) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
    if (stored.proposalHash !== input.proposalHash) {
      throw violetteError("APPROVAL_MISMATCH", "approval does not match the exact proposal hash", {
        details: { expected: stored.proposalHash, received: input.proposalHash },
      });
    }

    if (input.decision === "approve") {
      const approvalId = input.approvalId ?? this.options.newId();
      await this.emit<ToolApprovedPayload>(
        "tool.approved",
        {
          toolCallId: stored.toolCallId,
          proposalHash: stored.proposalHash,
          approvalId,
          approvedBy: "user",
        },
        { commandId: input.commandId, runId: input.runId },
      );
      this.approvals.set(stored.toolCallId, {
        toolCallId: stored.toolCallId,
        proposalHash: stored.proposalHash,
        approvalId,
        approvedBy: "user",
      });
      return {
        toolCallId: stored.toolCallId,
        proposalHash: stored.proposalHash,
        state: "approved",
        seq: this.lastSeq,
        replayed: false,
      };
    }

    await this.emit<ToolDeniedPayload>(
      "tool.denied",
      {
        toolCallId: stored.toolCallId,
        proposalHash: stored.proposalHash,
        deniedBy: "user",
        reason: input.reason,
      },
      { commandId: input.commandId, runId: input.runId },
    );
    return {
      toolCallId: stored.toolCallId,
      proposalHash: stored.proposalHash,
      state: "denied",
      seq: this.lastSeq,
      replayed: false,
    };
  }

  async execute(
    input: ToolEventScope & { toolCallId: string; proposalHash: string },
  ): Promise<ToolExecuteResult> {
    const stored = await this.loadProposal(input.toolCallId);
    if (stored === null) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
    if (stored.proposalHash !== input.proposalHash) {
      throw violetteError("PROPOSAL_HASH_MISMATCH", "execute does not match the proposal hash");
    }
    const approval = await this.loadApproval(input.toolCallId);
    if (approval === null || approval.proposalHash !== stored.proposalHash) {
      throw violetteError("TOOL_NOT_APPROVED", "no durable approval matches this proposal");
    }

    // A1 has already absorbed a duplicate commandId before calling us. This
    // boundary is the last place a stale request could reach A4, so keep the
    // exact scope the command carried.
    const scope: ToolEventScope = {
      commandId: input.commandId,
      projectId: input.projectId,
      taskId: input.taskId,
      runId: input.runId,
    };

    maybeCrash(this.faults, "tool.after_receipt");

    const request: AuthorizedToolExecution = {
      scope,
      toolCallId: stored.toolCallId,
      proposalHash: stored.proposalHash,
      proposal: stored,
      approval,
    };

    let outcome: ToolExecutionOutcome;
    try {
      outcome = await this.execution.execute(request);
    } catch (error) {
      if (this.faults !== null && this.faults.isCrash(error)) throw error;
      // A thrown proposal/approval/scope rejection happened before execution
      // and emits no tool event. A returned filesystem failure is handled
      // below as `tool.failed`.
      if (isToolProtocolFailure(error) && !error.sideEffectPossible) throw error.error;
      throw error;
    }

    if (outcome.status === "succeeded") {
      return {
        toolCallId: stored.toolCallId,
        commandId: input.commandId,
        toolName: stored.toolName,
        targetPath: outcome.targetPath,
        status: "succeeded",
        postContentHash: outcome.postContentHash,
        error: null,
        seq: this.lastSeq,
        replayed: false,
      };
    }

    if (outcome.status === "failed") {
      const failure = outcome.error ?? {
        code: "INTERNAL_ERROR" as const,
        message: "tool execution failed without a typed error",
        retryable: false,
      };
      await this.emit("tool.failed", {
        toolCallId: stored.toolCallId,
        commandId: input.commandId,
        toolName: stored.toolName,
        proposalHash: stored.proposalHash,
        error: failure,
        sideEffectPossible: false,
        stage: outcome.stage ?? "preflight",
      }, { commandId: input.commandId, runId: input.runId });
      return {
        toolCallId: stored.toolCallId,
        commandId: input.commandId,
        toolName: stored.toolName,
        targetPath: outcome.targetPath,
        status: "failed",
        postContentHash: null,
        error: failure,
        seq: this.lastSeq,
        replayed: false,
      };
    }

    // Post-rename ambiguity: a possible side effect must never be downgraded
    // to a no-side-effect failure. Record `tool.outcome_unknown`; A1's
    // afterSync turns the run `blocked` and the task carries the unresolved id.
    const evidence =
      outcome.outcomeUnknown?.evidence ??
      (await collectReconciliationEvidence(this.mutator, {
        toolCallId: stored.toolCallId,
        targetPath: outcome.targetPath,
        baseContentHash: stored.baseContentHash,
        plannedPostContentHash: null,
        preImageRef: null,
        tempFileName: null,
      }));
    const reason = outcome.outcomeUnknown?.reason ?? "post_verify_mismatch";
    const failure = outcome.error ?? {
      code: "INTERNAL_ERROR" as const,
      message: "tool outcome is unknown",
      retryable: false,
    };
    await this.emit<ToolOutcomeUnknownPayload>("tool.outcome_unknown", {
      toolCallId: stored.toolCallId,
      commandId: input.commandId,
      proposalHash: stored.proposalHash,
      reason,
      evidence,
    }, { commandId: input.commandId, runId: input.runId });
    return {
      toolCallId: stored.toolCallId,
      commandId: input.commandId,
      toolName: stored.toolName,
      targetPath: outcome.targetPath,
      status: "outcome_unknown",
      postContentHash: null,
      error: failure,
      seq: this.lastSeq,
      replayed: false,
    };
  }

  async reconcile(
    input: ToolEventScope & {
      toolCallId: string;
      resolution: "applied" | "not_applied";
      decisionId: string;
      note: string | null;
    },
  ): Promise<ReconcileResult> {
    const stored = await this.loadProposal(input.toolCallId);
    if (stored === null) throw violetteError("TOOL_NOT_FOUND", "unknown toolCallId");
    if (typeof input.decisionId !== "string" || input.decisionId.length === 0) {
      throw violetteError("INVALID_PARAMS", "decisionId is required for user reconciliation");
    }

    const started = await this.loadStarted(input.toolCallId);
    const targetPath = started?.targetPath ?? stored.arguments.path;
    const recoverable: RecoverableMutation = {
      toolCallId: stored.toolCallId,
      targetPath,
      baseContentHash: started?.baseContentHash ?? stored.baseContentHash,
      plannedPostContentHash: started?.plannedPostContentHash ?? null,
      preImageRef: started?.preImageRef ?? null,
      tempFileName: started?.tempFileName ?? null,
    };
    const evidence = await collectReconciliationEvidence(this.mutator, recoverable);

    await this.emit<ToolReconciledPayload>(
      "tool.reconciled",
      {
        toolCallId: stored.toolCallId,
        mode: "user_decision",
        resolution: input.resolution,
        evidence,
        decidedBy: "user",
        decisionId: input.decisionId,
      },
      { commandId: input.commandId, runId: input.runId },
    );

    await cleanupTempForNotApplied(
      this.mutator,
      targetPath,
      stored.toolCallId,
      input.resolution,
    ).catch(() => undefined);

    return {
      toolCallId: stored.toolCallId,
      mode: "user_decision",
      resolution: input.resolution,
      state: input.resolution === "applied" ? "reconciled_applied" : "reconciled_not_applied",
      seq: this.lastSeq,
      replayed: false,
    };
  }

  /** Latest durable seq this gateway wrote, for result envelopes. */
  get seq(): number {
    return this.lastSeq;
  }

  // ----------------------------------------------------------------- private

  private async loadProposal(toolCallId: string): Promise<StoredProposal | null> {
    const remembered = this.proposals.get(toolCallId);
    if (remembered !== undefined) return remembered;
    for (const event of await this.options.canon.readAll()) {
      if (event.type !== "tool.proposed") continue;
      if (event.payload.toolCallId !== toolCallId) continue;
      const proposal = await this.readStoredProposal(event.payload.proposalRef);
      if (proposal !== null) {
        this.proposals.set(toolCallId, proposal);
        return proposal;
      }
    }
    return null;
  }

  private async readStoredProposal(ref: string): Promise<StoredProposal | null> {
    const bytes = await this.options.blobs.read(ref);
    if (bytes === null) return null;
    try {
      return JSON.parse(Buffer.from(bytes).toString("utf8")) as StoredProposal;
    } catch {
      return null;
    }
  }

  private async loadApproval(toolCallId: string): Promise<ApprovalBinding | null> {
    const remembered = this.approvals.get(toolCallId);
    if (remembered !== undefined) return remembered;
    let found: ApprovalBinding | null = null;
    for (const event of await this.options.canon.readAll()) {
      if (event.type !== "tool.approved") continue;
      if (event.payload.toolCallId !== toolCallId) continue;
      found = {
        toolCallId,
        proposalHash: event.payload.proposalHash,
        approvalId: event.payload.approvalId,
        approvedBy: event.payload.approvedBy,
      };
    }
    if (found !== null) this.approvals.set(toolCallId, found);
    return found;
  }

  private async loadStarted(toolCallId: string): Promise<ToolStartedPayload | null> {
    let found: ToolStartedPayload | null = null;
    for (const event of await this.options.canon.readAll()) {
      if (event.type !== "tool.started") continue;
      if (event.payload.toolCallId !== toolCallId) continue;
      found = event.payload;
    }
    return found;
  }

  private async emit<TPayload>(
    type: EventType,
    payload: TPayload,
    context: { commandId: string; runId: string },
  ): Promise<EventEnvelope> {
    const draft = buildEventDraft({
      type,
      payload: payload as EventPayloads[EventType],
      eventId: this.options.newId(),
      projectId: this.options.scope.projectId,
      taskId: this.options.scope.taskId,
      runId: context.runId,
      commandId: context.commandId,
      timestamp: this.options.now(),
    } as never) as DurableEventDraft;
    const envelope = await this.options.transport.append(draft);
    this.lastSeq = envelope.seq;
    this.options.onToolEvent?.(envelope);
    return envelope;
  }
}

function mapBoundary(
  boundary:
    | "after_preimage_persist"
    | "before_started_persist"
    | "after_started_persist"
    | "after_temp_written"
    | "after_temp_fsynced"
    | "before_revalidate"
    | "before_rename"
    | "after_rename"
    | "before_post_verify"
    | "after_post_verify",
):
  | "tool.after_preimage_persist"
  | "tool.before_started_persist"
  | "tool.after_started_persist"
  | "tool.after_temp_written"
  | "tool.after_temp_fsynced"
  | "tool.before_rename"
  | "tool.after_rename"
  | "tool.before_post_verify"
  | "tool.after_finished_persist" {
  switch (boundary) {
    case "after_preimage_persist":
      return "tool.after_preimage_persist";
    case "before_started_persist":
      return "tool.before_started_persist";
    case "after_started_persist":
      return "tool.after_started_persist";
    case "after_temp_written":
      return "tool.after_temp_written";
    case "after_temp_fsynced":
      return "tool.after_temp_fsynced";
    case "before_rename":
      return "tool.before_rename";
    case "after_rename":
      return "tool.after_rename";
    case "before_post_verify":
      return "tool.before_post_verify";
    case "before_revalidate":
      // No dedicated crash point exists in the frozen kit; the closest
      // observable boundary is before the rename. Revalidation itself is
      // covered by STALE_BASE scenarios.
      return "tool.before_rename";
    case "after_post_verify":
      return "tool.after_finished_persist";
  }
}

