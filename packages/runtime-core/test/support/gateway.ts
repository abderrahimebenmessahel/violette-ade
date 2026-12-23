import {
  RACE_DOCTRINE,
  buildEventDraft,
  canonicalJson,
  isSha256Hex,
  isToolName,
  normalizeProjectPath,
  violetteError,
  sha256Hex,
  type CanonPort,
  type DurableEventDraft,
  type EventEnvelope,
  type EventPayloads,
  type EventTransport,
  type EventType,
  type StoredProposal,
  type ToolArguments,
  type ToolExecuteResult,
  type ToolGateway,
  type ToolName,
  type ToolScope,
  type ToolStartedPayload,
} from "@violette/contracts";
import {
  BlobStore,
  SimulatedCrash,
  ToolFileMutator,
  ToolProtocolFailure,
  type CrashPoint,
} from "@violette/conformance";

/**
 * Test-only ToolGateway (A4 stand-in) used to exercise RuntimeCore offline.
 *
 * It deliberately lives under `test/` and is never exported from the package:
 * the production path composes A4's real gateway. It appends the tool events
 * the frozen contract assigns to the gateway through the SAME transport the
 * runtime uses, so the runtime's durable projection is exact.
 */
export interface TestGatewayOptions {
  projectId: string;
  taskId: string;
  canon: CanonPort;
  transport: EventTransport;
  blobs: BlobStore;
  mutator: ToolFileMutator;
  now: () => string;
  newId: () => string;
  crashAt?: CrashPoint;
}

export class TestToolGateway implements ToolGateway {
  private readonly options: TestGatewayOptions;

  constructor(options: TestGatewayOptions) {
    this.options = options;
  }

  // ---------------------------------------------------------------- propose

  async propose(
    input: ToolScope & {
      toolName: ToolName;
      args: unknown;
      providerToolCallId?: string | null;
      origin?: "provider" | "host";
    },
  ): Promise<{
    toolCallId: string;
    proposalHash: string;
    proposalRef: string;
    toolName: ToolName;
    targetPath: string;
    state: "awaiting_approval" | "approved";
    seq: number;
    replayed: boolean;
  }> {
    if (!isToolName(input.toolName)) {
      throw violetteError("TOOL_NOT_ALLOWED", "tool is not in the tool surface");
    }
    const normalized = normalizeArguments(input.toolName, input.args);
    const core = {
      kind: "violette.tool-proposal" as const,
      contractVersion: "2.0.0",
      projectId: this.options.projectId,
      taskId: this.options.taskId,
      runId: input.runId,
      toolName: input.toolName,
      arguments: normalized.arguments,
      baseContentHash: normalized.baseContentHash,
    };
    const proposalHash = sha256Hex(canonicalJson(core));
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
    const summary = `${input.toolName} ${normalized.arguments.path}`;

    await this.emit(
      "tool.proposed",
      {
        toolCallId,
        providerToolCallId: input.providerToolCallId ?? null,
        origin: input.origin ?? "host",
        toolName: input.toolName,
        proposalHash,
        proposalRef,
        targetPath: normalized.arguments.path,
        baseContentHash: normalized.baseContentHash,
        argumentsBytes: Buffer.byteLength(canonicalJson(normalized.arguments), "utf8"),
      },
      { commandId: input.commandId, runId: input.runId },
    );
    if (input.toolName === "read") {
      await this.emit(
        "tool.approved",
        {
          toolCallId,
          proposalHash,
          approvalId: this.options.newId(),
          approvedBy: "policy",
        },
        { commandId: input.commandId, runId: input.runId },
      );
      return {
        toolCallId,
        proposalHash,
        proposalRef,
        toolName: input.toolName,
        targetPath: normalized.arguments.path,
        state: "approved",
        seq: this.lastSeq,
        replayed: false,
      };
    }
    await this.emit(
      "tool.approval_requested",
      { toolCallId, proposalHash, summary, expiresAt: null },
      { commandId: input.commandId, runId: input.runId },
    );
    return {
      toolCallId,
      proposalHash,
      proposalRef,
      toolName: input.toolName,
      targetPath: normalized.arguments.path,
      state: "awaiting_approval",
      seq: this.lastSeq,
      replayed: false,
    };
  }

  async decide(
    input: ToolScope & {
      toolCallId: string;
      proposalHash: string;
      decision: "approve" | "deny";
      approvalId: string | null;
      reason: string | null;
    },
  ): Promise<{
    toolCallId: string;
    proposalHash: string;
    state: "approved" | "denied";
    seq: number;
    replayed: boolean;
  }> {
    if (input.decision === "approve") {
      await this.emit(
        "tool.approved",
        {
          toolCallId: input.toolCallId,
          proposalHash: input.proposalHash,
          approvalId: input.approvalId ?? this.options.newId(),
          approvedBy: "user",
        },
        { commandId: input.commandId, runId: input.runId },
      );
      return {
        toolCallId: input.toolCallId,
        proposalHash: input.proposalHash,
        state: "approved",
        seq: this.lastSeq,
        replayed: false,
      };
    }
    await this.emit(
      "tool.denied",
      {
        toolCallId: input.toolCallId,
        proposalHash: input.proposalHash,
        deniedBy: "user",
        reason: input.reason,
      },
      { commandId: input.commandId, runId: input.runId },
    );
    return {
      toolCallId: input.toolCallId,
      proposalHash: input.proposalHash,
      state: "denied",
      seq: this.lastSeq,
      replayed: false,
    };
  }

  // ---------------------------------------------------------------- execute

  async execute(
    input: ToolScope & { toolCallId: string; proposalHash: string },
  ): Promise<ToolExecuteResult> {
    this.maybeCrash("tool.after_receipt");
    const events = await this.options.canon.readAll();
    const proposed = events.find(
      (event) => event.type === "tool.proposed" && event.payload.toolCallId === input.toolCallId,
    );
    if (proposed === undefined || proposed.type !== "tool.proposed") {
      throw violetteError("TOOL_NOT_FOUND", "proposal is not durable");
    }
    const proposalText = await this.options.blobs.getText(proposed.payload.proposalRef);
    const proposal = JSON.parse(proposalText) as StoredProposal;
    if (proposal.proposalHash !== input.proposalHash) {
      throw violetteError("PROPOSAL_HASH_MISMATCH", "stored proposal does not match the request");
    }
    const targetPath = proposed.payload.targetPath;
    const toolName = proposed.payload.toolName;

    try {
      if (toolName === "read") {
        await this.emit(
          "tool.started",
          {
            toolCallId: input.toolCallId,
            commandId: input.commandId,
            toolName: "read",
            proposalHash: input.proposalHash,
            targetPath,
            baseContentHash: null,
            plannedPostContentHash: null,
            preImageRef: null,
            tempFileName: null,
            raceDoctrine: RACE_DOCTRINE,
          },
          { commandId: input.commandId, runId: input.runId },
        );
        this.maybeCrash("tool.read_after_started");
        const result = await this.options.mutator.read(proposal);
        const blob = await this.options.blobs.put(result.content);
        await this.emit(
          "tool.finished",
          {
            toolCallId: input.toolCallId,
            commandId: input.commandId,
            toolName: "read",
            proposalHash: input.proposalHash,
            targetPath,
            postContentHash: null,
            result: { ref: blob.ref, bytes: blob.bytes, hash: result.hash },
            read: result.summary,
            patch: null,
            directorySync: "not_applicable",
            verification: "read_completed",
          },
          { commandId: input.commandId, runId: input.runId },
        );
        return this.result(input, "read", targetPath, "succeeded", null, null);
      }

      const outcome = await this.options.mutator.apply(proposal, {
        toolCallId: input.toolCallId,
        commandId: input.commandId,
        onStarted: async (payload: ToolStartedPayload) => {
          await this.emit("tool.started", payload, {
            commandId: input.commandId,
            runId: input.runId,
          });
        },
      });
      this.maybeCrash("tool.before_finished_persist");
      await this.emit(
        "tool.finished",
        {
          toolCallId: input.toolCallId,
          commandId: input.commandId,
          toolName,
          proposalHash: input.proposalHash,
          targetPath,
          postContentHash: outcome.postContentHash,
          result: null,
          read: null,
          patch: outcome.patch,
          directorySync: outcome.directorySync,
          verification: "content_hash",
        },
        { commandId: input.commandId, runId: input.runId },
      );
      this.maybeCrash("tool.after_finished_persist");
      return this.result(input, toolName, targetPath, "succeeded", outcome.postContentHash, null);
    } catch (error) {
      if (error instanceof SimulatedCrash) {
        await this.releaseLease();
        throw error;
      }
      if (error instanceof ToolProtocolFailure) {
        if (!error.sideEffectPossible) {
          await this.emit(
            "tool.failed",
            {
              toolCallId: input.toolCallId,
              commandId: input.commandId,
              toolName,
              proposalHash: input.proposalHash,
              error: error.error,
              sideEffectPossible: false,
              stage: error.stage,
            },
            { commandId: input.commandId, runId: input.runId },
          );
          return this.result(input, toolName, targetPath, "failed", null, error.error);
        }
        const observed = await this.options.mutator.hashExisting(targetPath);
        await this.emitUnknown(input, proposal, observed);
        return this.result(input, toolName, targetPath, "outcome_unknown", null, error.error);
      }
      throw error;
    }
  }

  // -------------------------------------------------------------- reconcile

  async reconcile(
    input: ToolScope & {
      toolCallId: string;
      resolution: "applied" | "not_applied";
      decisionId: string;
      note: string | null;
    },
  ): Promise<{
    toolCallId: string;
    mode: "user_decision";
    resolution: "applied" | "not_applied";
    state: "reconciled_applied" | "reconciled_not_applied";
    seq: number;
    replayed: boolean;
  }> {
    const evidence = await this.evidenceFor(input.toolCallId);
    await this.emit(
      "tool.reconciled",
      {
        toolCallId: input.toolCallId,
        mode: "user_decision",
        resolution: input.resolution,
        evidence,
        decidedBy: "user",
        decisionId: input.decisionId,
      },
      { commandId: input.commandId, runId: input.runId },
    );
    if (input.resolution === "not_applied") {
      await this.options.mutator.cleanupTemp(evidence.targetPath, input.toolCallId);
    }
    return {
      toolCallId: input.toolCallId,
      mode: "user_decision",
      resolution: input.resolution,
      state:
        input.resolution === "applied" ? "reconciled_applied" : "reconciled_not_applied",
      seq: this.lastSeq,
      replayed: false,
    };
  }

  // ----------------------------------------------------------------- helpers

  private lastSeq = -1;

  private async emit<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    ctx: { commandId: string; runId: string },
  ): Promise<EventEnvelope> {
    const draft = buildEventDraft<T>({
      type,
      payload,
      eventId: this.options.newId(),
      projectId: this.options.projectId,
      taskId: this.options.taskId,
      runId: ctx.runId,
      timestamp: this.options.now(),
      commandId: ctx.commandId,
    });
    const envelope = await this.options.transport.append(draft as DurableEventDraft);
    this.lastSeq = envelope.seq;
    return envelope;
  }

  private async evidenceFor(
    toolCallId: string,
  ): Promise<EventPayloads["tool.outcome_unknown"]["evidence"]> {
    const events = await this.options.canon.readAll();
    let targetPath = "";
    let baseContentHash: string | null = null;
    let plannedPostContentHash: string | null = null;
    let preImageRef: string | null = null;
    let tempFileName: string | null = null;
    for (const event of events) {
      if (event.type === "tool.proposed" && event.payload.toolCallId === toolCallId) {
        targetPath = event.payload.targetPath;
        baseContentHash = event.payload.baseContentHash;
      }
      if (event.type === "tool.started" && event.payload.toolCallId === toolCallId) {
        targetPath = event.payload.targetPath;
        baseContentHash = event.payload.baseContentHash;
        plannedPostContentHash = event.payload.plannedPostContentHash;
        preImageRef = event.payload.preImageRef;
        tempFileName = event.payload.tempFileName;
      }
    }
    return {
      targetPath,
      baseContentHash,
      plannedPostContentHash,
      observedContentHash: await this.options.mutator.hashExisting(targetPath),
      tempPresent:
        tempFileName === null
          ? false
          : await this.options.mutator.tempPresent(targetPath, toolCallId),
      preImageRef,
    };
  }

  private async emitUnknown(
    input: ToolScope & { toolCallId: string; proposalHash: string },
    proposal: StoredProposal,
    observed: string | null,
  ): Promise<void> {
    const evidence = await this.evidenceFor(input.toolCallId);
    await this.emit(
      "tool.outcome_unknown",
      {
        toolCallId: input.toolCallId,
        commandId: input.commandId,
        proposalHash: input.proposalHash,
        reason: "post_verify_mismatch",
        evidence: { ...evidence, observedContentHash: observed },
      },
      { commandId: input.commandId, runId: proposal.runId },
    );
  }

  private result(
    input: ToolScope & { toolCallId: string; proposalHash: string },
    toolName: ToolName,
    targetPath: string,
    status: ToolExecuteResult["status"],
    postContentHash: string | null,
    error: ToolExecuteResult["error"],
  ): ToolExecuteResult {
    return {
      toolCallId: input.toolCallId,
      commandId: input.commandId,
      toolName,
      targetPath,
      status,
      postContentHash,
      error,
      seq: this.lastSeq,
      replayed: false,
    };
  }

  private maybeCrash(point: CrashPoint): void {
    if (this.options.crashAt === point) throw new SimulatedCrash(point);
  }

  private async releaseLease(): Promise<void> {
    const candidate = this.options.canon as unknown as {
      releaseForSimulatedCrash?: () => Promise<void>;
    };
    await candidate.releaseForSimulatedCrash?.();
  }
}

function normalizeArguments(
  toolName: ToolName,
  args: unknown,
): { arguments: ToolArguments; baseContentHash: string | null } {
  const record = args as Record<string, unknown>;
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
