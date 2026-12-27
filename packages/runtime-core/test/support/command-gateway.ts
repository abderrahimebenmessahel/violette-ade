import {
  RACE_DOCTRINE,
  buildEventDraft,
  canonicalJson,
  normalizeCommandCwd,
  normalizeProjectPath,
  sha256Hex,
  violetteError,
  type CommandResultSummary,
  type CommandStreamSummary,
  type ContractVersion,
  type DecisionResult,
  type DurableEventDraft,
  type EventEnvelope,
  type EventPayloads,
  type EventTransport,
  type EventType,
  type ProposalResult,
  type ReconcileResult,
  type StoredProposal2_1_0,
  type ToolArguments2_1_0,
  type ToolBeginInput,
  type ToolBeginResult,
  type ToolExecuteInput,
  type ToolExecuteResult,
  type ToolGateway,
  type ToolName,
  type ToolRunOutcome,
  type ToolTerminalEvent,
  type NormalizedCommandToolArguments,
} from "@violette/contracts";
import { BlobStore } from "@violette/conformance";

export interface CommandRunContext {
  input: ToolBeginInput;
  toolCallId: string;
  runId: string;
  commandId: string;
  contractVersion: ContractVersion;
  toolName: ToolName;
  proposalHash: string;
  args: unknown;
  targetPath: string;
  signal: AbortSignal;
  progress: import("@violette/contracts").CommandProgressSink | undefined;
  gateway: CommandTestGateway;
}

export type CommandRunHandler = (context: CommandRunContext) => Promise<ToolRunOutcome>;
export type BeginHandler = (
  input: ToolBeginInput,
  proposal: GatewayProposal,
) => Promise<ToolBeginResult | null> | ToolBeginResult | null;

export interface GatewayProposal {
  toolCallId: string;
  proposalHash: string;
  proposalRef: string;
  toolName: ToolName;
  targetPath: string;
  contractVersion: ContractVersion;
  runId: string;
  args: unknown;
  normalizedArguments: unknown;
  baseContentHash: string | null;
  state: "awaiting_approval" | "approved" | "denied";
}

export interface CommandTestGatewayOptions {
  projectId: string;
  taskId: string;
  transport: EventTransport;
  blobs: BlobStore;
  now: () => string;
  newId: () => string;
}

export function emptyStream(totalBytes = 0, truncated = false): CommandStreamSummary {
  return { blob: null, totalBytes, truncated };
}

export function commandSummary(
  overrides: Partial<CommandResultSummary> = {},
): CommandResultSummary {
  return {
    cwd: ".",
    timeoutMs: 120_000,
    shell: "sh",
    exitCode: 0,
    signal: null,
    durationMs: 5,
    timeout: false,
    termination: "exited",
    stdout: emptyStream(),
    stderr: emptyStream(),
    ...overrides,
  };
}

export function commandFinishedTerminal(input: {
  toolCallId: string;
  commandId: string;
  proposalHash: string;
  targetPath: string;
  summary: CommandResultSummary;
}): ToolTerminalEvent {
  return {
    type: "tool.finished",
    payload: {
      toolCallId: input.toolCallId,
      commandId: input.commandId,
      toolName: "command",
      proposalHash: input.proposalHash,
      targetPath: input.targetPath,
      postContentHash: null,
      result: null,
      read: null,
      patch: null,
      directorySync: "not_applicable",
      verification: "process_exit_observed",
      command: input.summary,
    },
  };
}

export function commandFailedTerminal(input: {
  toolCallId: string;
  commandId: string;
  proposalHash: string;
  targetPath: string;
  summary: CommandResultSummary | null;
  code?: "COMMAND_TIMEOUT" | "COMMAND_CANCELLED" | "COMMAND_SPAWN_FAILED" | "INTERNAL_ERROR";
  message?: string;
  stage?: "pre_start" | "post_start";
  sideEffectPossible?: boolean;
}): ToolTerminalEvent {
  const error = violetteError(
    input.code ?? "INTERNAL_ERROR",
    input.message ?? "command failed",
  );
  return {
    type: "tool.failed",
    payload: {
      toolCallId: input.toolCallId,
      commandId: input.commandId,
      toolName: "command",
      proposalHash: input.proposalHash,
      error,
      sideEffectPossible: input.sideEffectPossible ?? true,
      stage: input.stage ?? "post_start",
      command: input.summary,
    },
  };
}

export function commandOutcomeUnknownTerminal(input: {
  toolCallId: string;
  commandId: string;
  proposalHash: string;
  targetPath: string;
  reason?: "kill_failed" | "crash_after_started";
}): ToolTerminalEvent {
  return {
    type: "tool.outcome_unknown",
    payload: {
      toolCallId: input.toolCallId,
      commandId: input.commandId,
      proposalHash: input.proposalHash,
      reason: input.reason ?? "kill_failed",
      evidence: {
        targetPath: input.targetPath,
        baseContentHash: null,
        plannedPostContentHash: null,
        observedContentHash: null,
        tempPresent: false,
        preImageRef: null,
      },
    },
  };
}

export function commandSuccessOutcome(
  context: CommandRunContext,
  summary: CommandResultSummary = commandSummary(),
): ToolRunOutcome {
  return {
    terminal: commandFinishedTerminal({
      toolCallId: context.toolCallId,
      commandId: context.commandId,
      proposalHash: context.proposalHash,
      targetPath: context.targetPath,
      summary,
    }),
    result: {
      toolCallId: context.toolCallId,
      commandId: context.commandId,
      toolName: "command",
      targetPath: context.targetPath,
      status: "succeeded",
      postContentHash: null,
      error: null,
      command: summary,
    },
  };
}

export function commandFailureOutcome(
  context: CommandRunContext,
  options: {
    code: "COMMAND_TIMEOUT" | "COMMAND_CANCELLED" | "COMMAND_SPAWN_FAILED" | "INTERNAL_ERROR";
    message?: string;
    summary?: CommandResultSummary | null;
    termination?: CommandResultSummary["termination"];
    stage?: "pre_start" | "post_start";
    sideEffectPossible?: boolean;
  },
): ToolRunOutcome {
  const summary =
    options.summary === undefined
      ? commandSummary({
          exitCode: null,
          termination: options.termination ?? "cancelled",
          timeout: (options.termination ?? "cancelled") === "timed_out",
          durationMs: 10,
        })
      : options.summary;
  const error = violetteError(options.code, options.message ?? "command failed");
  return {
    terminal: commandFailedTerminal({
      toolCallId: context.toolCallId,
      commandId: context.commandId,
      proposalHash: context.proposalHash,
      targetPath: context.targetPath,
      summary,
      code: options.code,
      message: options.message,
      stage: options.stage,
      sideEffectPossible: options.sideEffectPossible,
    }),
    result: {
      toolCallId: context.toolCallId,
      commandId: context.commandId,
      toolName: "command",
      targetPath: context.targetPath,
      status: "failed",
      postContentHash: null,
      error,
      command: summary,
    },
  };
}

export function commandKillFailedOutcome(context: CommandRunContext): ToolRunOutcome {
  return {
    terminal: commandOutcomeUnknownTerminal({
      toolCallId: context.toolCallId,
      commandId: context.commandId,
      proposalHash: context.proposalHash,
      targetPath: context.targetPath,
      reason: "kill_failed",
    }),
    result: {
      toolCallId: context.toolCallId,
      commandId: context.commandId,
      toolName: "command",
      targetPath: context.targetPath,
      status: "outcome_unknown",
      postContentHash: null,
      error: null,
      command: null,
    },
  };
}

/**
 * Test-only 2.1.0 ToolGateway with the split-lock `begin` hook for every tool.
 * It appends proposal/approval/reconcile events through the same transport as
 * RuntimeCore; the runtime appends tool.started/terminal events itself in the
 * split-lock transaction.
 */
export class CommandTestGateway implements ToolGateway {
  private readonly options: CommandTestGatewayOptions;
  private readonly proposals = new Map<string, GatewayProposal>();
  private readonly proposalBlobs = new Map<string, unknown>();
  private lastSeq = -1;

  beginHandler: BeginHandler | null = null;
  commandRunHandler: CommandRunHandler | null = null;
  decideApprovedByOverride: ((proposal: GatewayProposal) => "user" | "policy") | null = null;
  policyApproveCommand = false;

  constructor(options: CommandTestGatewayOptions) {
    this.options = options;
  }

  getProposal(toolCallId: string): GatewayProposal | undefined {
    return this.proposals.get(toolCallId);
  }

  async propose(
    input: import("@violette/contracts").ToolScope & {
      toolName: ToolName;
      args: unknown;
      providerToolCallId?: string | null;
      origin?: "provider" | "host";
    },
  ): Promise<ProposalResult> {
    const contractVersion: ContractVersion = input.contractVersion ?? "2.0.0";
    const normalized = normalizeTestArguments(input.toolName, input.args);
    const core = {
      kind: "violette.tool-proposal" as const,
      contractVersion,
      projectId: this.options.projectId,
      taskId: this.options.taskId,
      runId: input.runId,
      toolName: input.toolName,
      arguments: normalized.arguments,
      baseContentHash: normalized.baseContentHash,
    };
    const proposalHash = sha256Hex(canonicalJson(core));
    const toolCallId = this.options.newId();
    const stored: StoredProposal2_1_0 = {
      ...core,
      proposalHash,
      toolCallId,
      createdAt: this.options.now(),
    };
    const blob = await this.options.blobs.put(
      Buffer.from(canonicalJson(stored), "utf8"),
    );
    const summary =
      input.toolName === "command"
        ? `command (cwd: ${normalized.targetPath}, timeoutMs: ${normalized.timeoutMs})`
        : `${input.toolName} ${normalized.targetPath}`;

    await this.emit(
      "tool.proposed",
      {
        toolCallId,
        providerToolCallId: input.providerToolCallId ?? null,
        origin: input.origin ?? "host",
        toolName: input.toolName,
        proposalHash,
        proposalRef: blob.ref,
        targetPath: normalized.targetPath,
        baseContentHash: normalized.baseContentHash,
        argumentsBytes: Buffer.byteLength(canonicalJson(normalized.arguments), "utf8"),
      },
      { commandId: input.commandId, runId: input.runId, contractVersion },
    );

    const proposal: GatewayProposal = {
      toolCallId,
      proposalHash,
      proposalRef: blob.ref,
      toolName: input.toolName,
      targetPath: normalized.targetPath,
      contractVersion,
      runId: input.runId,
      args: input.args,
      normalizedArguments: normalized.arguments,
      baseContentHash: normalized.baseContentHash,
      state: "awaiting_approval",
    };
    this.proposals.set(toolCallId, proposal);

    if (input.toolName === "read") {
      await this.emit(
        "tool.approved",
        {
          toolCallId,
          proposalHash,
          approvalId: this.options.newId(),
          approvedBy: "policy",
        },
        { commandId: input.commandId, runId: input.runId, contractVersion },
      );
      proposal.state = "approved";
      return {
        toolCallId,
        proposalHash,
        proposalRef: blob.ref,
        toolName: input.toolName,
        targetPath: normalized.targetPath,
        state: "approved",
        seq: this.lastSeq,
        replayed: false,
      };
    }
    if (input.toolName === "command" && this.policyApproveCommand) {
      await this.emit(
        "tool.approved",
        {
          toolCallId,
          proposalHash,
          approvalId: this.options.newId(),
          approvedBy: "policy",
        },
        { commandId: input.commandId, runId: input.runId, contractVersion },
      );
      proposal.state = "approved";
      return {
        toolCallId,
        proposalHash,
        proposalRef: blob.ref,
        toolName: input.toolName,
        targetPath: normalized.targetPath,
        state: "approved",
        seq: this.lastSeq,
        replayed: false,
      };
    }

    await this.emit(
      "tool.approval_requested",
      { toolCallId, proposalHash, summary, expiresAt: null },
      { commandId: input.commandId, runId: input.runId, contractVersion },
    );
    return {
      toolCallId,
      proposalHash,
      proposalRef: blob.ref,
      toolName: input.toolName,
      targetPath: normalized.targetPath,
      state: "awaiting_approval",
      seq: this.lastSeq,
      replayed: false,
    };
  }

  async decide(
    input: import("@violette/contracts").ToolScope & {
      toolCallId: string;
      proposalHash: string;
      decision: "approve" | "deny";
      approvalId: string | null;
      reason: string | null;
    },
  ): Promise<DecisionResult> {
    const proposal = this.proposals.get(input.toolCallId);
    const contractVersion: ContractVersion =
      input.contractVersion ?? proposal?.contractVersion ?? "2.0.0";
    if (input.decision === "approve") {
      const approvedBy =
        this.decideApprovedByOverride?.(proposal as GatewayProposal) ?? "user";
      await this.emit(
        "tool.approved",
        {
          toolCallId: input.toolCallId,
          proposalHash: input.proposalHash,
          approvalId: input.approvalId ?? this.options.newId(),
          approvedBy,
        },
        { commandId: input.commandId, runId: input.runId, contractVersion },
      );
      if (proposal !== undefined) proposal.state = "approved";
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
      { commandId: input.commandId, runId: input.runId, contractVersion },
    );
    if (proposal !== undefined) proposal.state = "denied";
    return {
      toolCallId: input.toolCallId,
      proposalHash: input.proposalHash,
      state: "denied",
      seq: this.lastSeq,
      replayed: false,
    };
  }

  async execute(_input: ToolExecuteInput): Promise<ToolExecuteResult> {
    throw violetteError(
      "INTERNAL_ERROR",
      "CommandTestGateway.execute is not used by the 2.1.0 split-lock runtime",
    );
  }

  async begin(input: ToolBeginInput): Promise<ToolBeginResult> {
    const proposal = this.proposals.get(input.toolCallId);
    if (proposal === undefined) {
      throw violetteError("TOOL_NOT_FOUND", "proposal is not durable");
    }
    if (this.beginHandler !== null) {
      const custom = await this.beginHandler(input, proposal);
      if (custom !== null) return custom;
    }
    const contractVersion = input.contractVersion ?? proposal.contractVersion;
    const gateway = this;
    return {
      status: "started",
      started: {
        toolCallId: input.toolCallId,
        commandId: input.commandId,
        toolName: proposal.toolName,
        proposalHash: input.proposalHash,
        targetPath: proposal.targetPath,
        baseContentHash: proposal.baseContentHash,
        plannedPostContentHash: null,
        preImageRef: null,
        tempFileName: null,
        raceDoctrine: RACE_DOCTRINE,
      },
      run: async (signal, progress) =>
        gateway.runFor(input, proposal, contractVersion, signal, progress),
    };
  }

  async reconcile(
    input: import("@violette/contracts").ToolScope & {
      toolCallId: string;
      resolution: "applied" | "not_applied";
      decisionId: string;
      note: string | null;
    },
  ): Promise<ReconcileResult> {
    const proposal = this.proposals.get(input.toolCallId);
    const contractVersion: ContractVersion =
      input.contractVersion ?? proposal?.contractVersion ?? "2.0.0";
    const targetPath = proposal?.targetPath ?? ".";
    await this.emit(
      "tool.reconciled",
      {
        toolCallId: input.toolCallId,
        mode: "user_decision",
        resolution: input.resolution,
        evidence: {
          targetPath,
          baseContentHash: null,
          plannedPostContentHash: null,
          observedContentHash: null,
          tempPresent: false,
          preImageRef: null,
        },
        decidedBy: "user",
        decisionId: input.decisionId,
      },
      { commandId: input.commandId, runId: input.runId, contractVersion },
    );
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

  private async runFor(
    input: ToolBeginInput,
    proposal: GatewayProposal,
    contractVersion: ContractVersion,
    signal: AbortSignal,
    progress: import("@violette/contracts").CommandProgressSink | undefined,
  ): Promise<ToolRunOutcome> {
    const context: CommandRunContext = {
      input,
      toolCallId: input.toolCallId,
      runId: input.runId,
      commandId: input.commandId,
      contractVersion,
      toolName: proposal.toolName,
      proposalHash: input.proposalHash,
      args: proposal.args,
      targetPath: proposal.targetPath,
      signal,
      progress,
      gateway: this,
    };
    if (proposal.toolName === "command") {
      if (this.commandRunHandler !== null) return this.commandRunHandler(context);
      return commandSuccessOutcome(context, commandSummary({ cwd: proposal.targetPath }));
    }
    if (proposal.toolName === "read") {
      return {
        terminal: {
          type: "tool.finished",
          payload: {
            toolCallId: input.toolCallId,
            commandId: input.commandId,
            toolName: "read",
            proposalHash: input.proposalHash,
            targetPath: proposal.targetPath,
            postContentHash: null,
            result: null,
            read: null,
            patch: null,
            directorySync: "not_applicable",
            verification: "read_completed",
          },
        },
        result: {
          toolCallId: input.toolCallId,
          commandId: input.commandId,
          toolName: "read",
          targetPath: proposal.targetPath,
          status: "succeeded",
          postContentHash: null,
          error: null,
        },
      };
    }
    const postContentHash = sha256Hex(Buffer.from("test-result", "utf8"));
    return {
      terminal: {
        type: "tool.finished",
        payload: {
          toolCallId: input.toolCallId,
          commandId: input.commandId,
          toolName: proposal.toolName,
          proposalHash: input.proposalHash,
          targetPath: proposal.targetPath,
          postContentHash,
          result: null,
          read: null,
          patch: null,
          directorySync: "not_applicable",
          verification: "content_hash",
        },
      },
      result: {
        toolCallId: input.toolCallId,
        commandId: input.commandId,
        toolName: proposal.toolName,
        targetPath: proposal.targetPath,
        status: "succeeded",
        postContentHash,
        error: null,
      },
    };
  }

  private async emit<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    context: { commandId: string; runId: string; contractVersion: ContractVersion },
  ): Promise<EventEnvelope> {
    const draft = buildEventDraft<T>({
      type,
      payload,
      eventId: this.options.newId(),
      projectId: this.options.projectId,
      taskId: this.options.taskId,
      runId: context.runId,
      timestamp: this.options.now(),
      commandId: context.commandId,
      schemaVersion: context.contractVersion,
    });
    const envelope = await this.options.transport.append(draft as DurableEventDraft);
    this.lastSeq = envelope.seq;
    return envelope;
  }
}

function normalizeTestArguments(
  toolName: ToolName,
  args: unknown,
): {
  arguments: ToolArguments2_1_0;
  baseContentHash: string | null;
  targetPath: string;
  timeoutMs: number;
} {
  const record =
    typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  if (toolName === "command") {
    const command = record["command"];
    if (typeof command !== "string" || command.length === 0) {
      throw violetteError("INVALID_PARAMS", "command must be a non-empty string");
    }
    const rawCwd = record["cwd"];
    const cwd =
      typeof rawCwd === "string" && rawCwd.length > 0 ? normalizeCommandCwd(rawCwd) : ".";
    const rawTimeout = record["timeoutMs"];
    const timeoutMs = typeof rawTimeout === "number" ? rawTimeout : 120_000;
    const normalized: NormalizedCommandToolArguments = { command, cwd, timeoutMs };
    return {
      arguments: normalized,
      baseContentHash: null,
      targetPath: cwd,
      timeoutMs,
    };
  }
  const path = normalizeProjectPath(
    typeof record["path"] === "string" ? record["path"] : "",
  );
  if (toolName === "read") {
    const normalized: Record<string, unknown> = { path };
    if (record["offset"] !== undefined) normalized["offset"] = record["offset"];
    if (record["limit"] !== undefined) normalized["limit"] = record["limit"];
    return {
      arguments: normalized as unknown as ToolArguments2_1_0,
      baseContentHash: null,
      targetPath: path,
      timeoutMs: 0,
    };
  }
  const baseContentHash = record["baseContentHash"];
  if (typeof baseContentHash !== "string" || baseContentHash.length !== 64) {
    throw violetteError("INVALID_PARAMS", "mutating tools require a sha256 baseContentHash");
  }
  if (toolName === "write") {
    return {
      arguments: {
        path,
        content: typeof record["content"] === "string" ? record["content"] : "",
        baseContentHash,
      },
      baseContentHash,
      targetPath: path,
      timeoutMs: 0,
    };
  }
  return {
    arguments: {
      path,
      oldText: typeof record["oldText"] === "string" ? record["oldText"] : "",
      newText: typeof record["newText"] === "string" ? record["newText"] : "",
      baseContentHash,
    },
    baseContentHash,
    targetPath: path,
    timeoutMs: 0,
  };
}
