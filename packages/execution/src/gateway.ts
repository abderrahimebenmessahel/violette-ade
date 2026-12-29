import {
  RACE_DOCTRINE,
  isMutatingTool,
  isSupportedContractVersion,
  isToolNameForVersion,
  violetteError,
  type NormalizedCommandToolArguments,
  type StoredProposal,
  type ToolBeginResult,
  type ToolExecuteResult,
  type ToolFailedPayload,
  type ToolFinishedPayload,
  type ToolName,
  type ToolOutcomeUnknownPayload,
  type ToolRunOutcome,
  type ToolStartedPayload,
  type VioletteError,
} from "@violette/contracts";
import {
  preflightCommandExecution,
  type CommandExecutionOutcome,
  type CommandExecutionRequest,
  type CommandExecutorPort,
} from "@violette/command-exec";
import { protocolFailure, ToolProtocolFailure } from "./errors.ts";
import { FileMutator, type PreparedMutation } from "./mutator.ts";
import {
  collectReconciliationEvidence,
  type RecoverableMutation,
} from "./reconciliation.ts";
import { verifyStoredProposal } from "./proposal.ts";
import type {
  AuthorizedToolExecution,
  BlobStorePort,
  ExecutionAuditSink,
  ProtocolHooks,
  ToolEventScope,
  ToolExecutionHost,
  ToolExecutionOutcome,
} from "./types.ts";

export interface ExecutionGatewayOptions {
  projectRoot: string;
  blobs: BlobStorePort;
  /** Durable `tool.started` / `tool.finished` append callbacks (fsync inside). */
  host: ToolExecutionHost;
  /** 2.1.0 command tool primitive; required only when `begin` executes command. */
  commandExecutor?: CommandExecutorPort;
  /** Host platform for command preflight; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  audit?: ExecutionAuditSink;
  /** Diagnostic seam for tests; leave undefined in production. */
  hooks?: ProtocolHooks;
}

type BeginResult = ToolRunOutcome["result"];

/**
 * Host-controlled execution boundary for the frozen `read`/`write`/`edit`
 * surface plus the 2.1.0 `command` tool.
 *
 * The runtime kernel owns proposal/approval state. This gateway accepts an
 * execution only after the runtime has:
 *  - checked its own run/tool state (admission, `approved`, one outstanding tool);
 *  - loaded the stored proposal and supplied its approval record.
 *
 * The gateway then re-verifies the proposal hash from the proposal's own fields
 * (TOOL-2), re-checks that the approval is bound to the exact
 * `(toolCallId, proposalHash)` pair, enforces the frozen `mutations_only`
 * approver (`read` → policy, `write`/`edit`/`command` → user), performs the
 * filesystem protocol or delegates to the injected command executor, and
 * returns a structured outcome.
 *
 * It never decides whether a proposal is legal in the current run state, never
 * appends Canon itself, never retries, and never runs a shell outside the
 * fixed command-exec primitive.
 */
export class ExecutionGateway {
  readonly mutator: FileMutator;
  private readonly projectRoot: string;
  private readonly blobs: BlobStorePort;
  private readonly host: ToolExecutionHost;
  private readonly commandExecutor: CommandExecutorPort | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly audit: ExecutionAuditSink | undefined;

  constructor(options: ExecutionGatewayOptions) {
    this.mutator = new FileMutator({
      projectRoot: options.projectRoot,
      blobs: options.blobs,
      ...(options.audit === undefined ? {} : { audit: options.audit }),
      ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    });
    this.projectRoot = options.projectRoot;
    this.blobs = options.blobs;
    this.host = options.host;
    this.commandExecutor = options.commandExecutor;
    this.platform = options.platform ?? process.platform;
    this.audit = options.audit;
  }

  /**
   * Legacy 2.0.0 execution entry point (read/write/edit). `signal` is accepted
   * for host compatibility. 2.1.0 runs use `begin` for all tools.
   */
  async execute(request: AuthorizedToolExecution): Promise<ToolExecutionOutcome> {
    const proposal = request.proposal;
    assertSafeToolCallId(request.toolCallId);
    if (proposal.toolCallId !== request.toolCallId) {
      throw protocolFailure(
        "PROPOSAL_HASH_MISMATCH",
        "stored proposal belongs to a different tool call",
        "preflight",
        false,
      );
    }
    this.assertProposalVersion(proposal);
    // Recompute the proposal hash from the stored proposal. An approval or a
    // caller-supplied hash never authorizes bytes on its own.
    verifyStoredProposal({
      proposal,
      scope: request.scope,
      toolName: proposal.toolName,
      proposalHash: request.proposalHash,
    });
    this.assertApprovalBinding(request);

    if (proposal.toolName === "command") {
      throw protocolFailure(
        "INVALID_PARAMS",
        "command proposals require the 2.1.0 split-lock begin path",
        "preflight",
        false,
      );
    }
    if (proposal.toolName === "read") {
      return this.executeRead(request);
    }
    return this.executeMutation(request);
  }

  /**
   * 2.1.0 split-lock begin: validate the proposal/approval binding, complete
   * preflight, and return either a typed preflight rejection (no `tool.started`)
   * or the exact `tool.started` payload plus a `run(signal, progress)` that
   * executes OUTSIDE the runtime lock.
   */
  async begin(request: AuthorizedToolExecution): Promise<ToolBeginResult> {
    const proposal = request.proposal;
    assertSafeToolCallId(request.toolCallId);
    if (proposal.toolCallId !== request.toolCallId) {
      throw protocolFailure(
        "PROPOSAL_HASH_MISMATCH",
        "stored proposal belongs to a different tool call",
        "preflight",
        false,
      );
    }
    this.assertProposalVersion(proposal);
    verifyStoredProposal({
      proposal,
      scope: request.scope,
      toolName: proposal.toolName,
      proposalHash: request.proposalHash,
    });
    this.assertApprovalBinding(request);

    try {
      if (proposal.toolName === "command") {
        return await this.beginCommand(request);
      }
      if (proposal.toolName === "read") {
        return await this.beginRead(request);
      }
      return await this.beginMutation(request);
    } catch (error) {
      if (error instanceof ToolProtocolFailure && error.stage === "preflight") {
        return {
          status: "rejected",
          error: error.error,
          stage: "preflight",
          sideEffectPossible: false,
        };
      }
      if (
        !(error instanceof Error) &&
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code !== undefined
      ) {
        // A frozen-port VioletteError thrown during preflight maps to the
        // rejected path without a tool.started row.
        return {
          status: "rejected",
          error: error as VioletteError,
          stage: "preflight",
          sideEffectPossible: false,
        };
      }
      throw error;
    }
  }

  private assertProposalVersion(
    proposal: StoredProposal<import("@violette/contracts").ToolArguments | NormalizedCommandToolArguments>,
  ): void {
    if (!isSupportedContractVersion(proposal.contractVersion)) {
      throw protocolFailure(
        "SCHEMA_VERSION_UNSUPPORTED",
        "stored proposal was created under an unsupported contract version",
        "preflight",
        false,
        { received: String(proposal.contractVersion) },
      );
    }
    if (!isToolNameForVersion(proposal.contractVersion, proposal.toolName)) {
      throw protocolFailure(
        "TOOL_NOT_ALLOWED",
        `tool ${String(proposal.toolName)} is not in the ${proposal.contractVersion} tool surface`,
        "preflight",
        false,
        {
          toolName: String(proposal.toolName),
          contractVersion: String(proposal.contractVersion),
        },
      );
    }
  }

  private assertApprovalBinding(request: AuthorizedToolExecution): void {
    const { approval, proposal } = request;
    if (
      approval.toolCallId !== request.toolCallId ||
      approval.toolCallId !== proposal.toolCallId
    ) {
      throw protocolFailure(
        "APPROVAL_MISMATCH",
        "approval is not bound to this tool call",
        "preflight",
        false,
      );
    }
    if (
      approval.proposalHash !== request.proposalHash ||
      approval.proposalHash !== proposal.proposalHash
    ) {
      throw protocolFailure(
        "APPROVAL_MISMATCH",
        "approval is not bound to this exact proposal hash",
        "preflight",
        false,
      );
    }
    if (typeof approval.approvalId !== "string" || approval.approvalId.length === 0) {
      throw protocolFailure(
        "TOOL_NOT_APPROVED",
        "approval has no approvalId",
        "preflight",
        false,
      );
    }

    // TOOL-9: mutations_only. A read is approved by durable policy; write/edit/
    // command require a durable user approval.
    if (isMutatingTool(proposal.toolName)) {
      if (approval.approvedBy !== "user") {
        throw protocolFailure(
          "TOOL_NOT_APPROVED",
          "write/edit/command require a durable user approval",
          "preflight",
          false,
        );
      }
    } else if (approval.approvedBy !== "policy") {
      throw protocolFailure(
        "TOOL_NOT_APPROVED",
        "read is approved by durable policy, not by a user decision",
        "preflight",
        false,
      );
    }
  }

  // ---------------------------------------------------------------- begin 2.1

  private async beginRead(request: AuthorizedToolExecution): Promise<ToolBeginResult> {
    const proposal = request.proposal;
    await this.mutator.preflightRead(proposal);
    const targetPath = targetPathOf(proposal);
    const started: ToolStartedPayload = {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      toolName: "read",
      proposalHash: proposal.proposalHash,
      targetPath,
      baseContentHash: null,
      plannedPostContentHash: null,
      preImageRef: null,
      tempFileName: null,
      raceDoctrine: RACE_DOCTRINE,
    };
    return {
      status: "started",
      started,
      run: async (signal) => this.runRead(request, started, signal),
    };
  }

  private async runRead(
    request: AuthorizedToolExecution,
    started: ToolStartedPayload,
    _signal: AbortSignal,
  ): Promise<ToolRunOutcome> {
    const proposal = request.proposal;
    const targetPath = started.targetPath;

    let read;
    try {
      read = await this.mutator.read(proposal);
    } catch (error) {
      if (error instanceof ToolProtocolFailure) {
        return beginFailed(request, error.error, "pre_start", false);
      }
      return beginFailed(
        request,
        violetteError("INTERNAL_ERROR", error instanceof Error ? error.message : String(error)),
        "pre_start",
        false,
        targetPath,
      );
    }

    let blob;
    try {
      blob = await this.blobs.put(read.content);
    } catch (error) {
      return beginFailed(
        request,
        violetteError(
          "INTERNAL_ERROR",
          `read result persistence failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
        "pre_start",
        false,
        targetPath,
      );
    }

    const blobHash = blob.hash ?? blob.ref;
    const finished: ToolFinishedPayload = {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      toolName: "read",
      proposalHash: proposal.proposalHash,
      targetPath,
      postContentHash: null,
      result: { ref: blob.ref, bytes: blob.bytes, hash: blobHash },
      read: read.summary,
      patch: null,
      directorySync: "not_applicable",
      verification: "read_completed",
    };
    return {
      terminal: { type: "tool.finished", payload: finished },
      result: {
        toolCallId: request.toolCallId,
        commandId: request.scope.commandId,
        toolName: "read",
        targetPath,
        status: "succeeded",
        postContentHash: null,
        error: null,
      },
    };
  }

  private async beginMutation(request: AuthorizedToolExecution): Promise<ToolBeginResult> {
    const proposal = request.proposal;
    const prepared = await this.mutator.prepareMutation(proposal, {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
    });
    return {
      status: "started",
      started: prepared.started,
      run: async (signal) => this.runMutation(request, prepared, signal),
    };
  }

  private async runMutation(
    request: AuthorizedToolExecution,
    prepared: PreparedMutation,
    _signal: AbortSignal,
  ): Promise<ToolRunOutcome> {
    const proposal = request.proposal;
    let outcome;
    try {
      outcome = await this.mutator.runPrepared(proposal, prepared);
    } catch (error) {
      if (!(error instanceof ToolProtocolFailure)) {
        // Process-death injection or an unexpected host error: the runtime's
        // crash path or error mapping owns it; never retry.
        throw error;
      }
      if (!error.sideEffectPossible) {
        return beginFailed(
          request,
          error.error,
          error.stage === "post_start" ? "post_start" : "pre_start",
          false,
          prepared.path,
        );
      }
      const mutation: RecoverableMutation = {
        toolCallId: request.toolCallId,
        targetPath: prepared.path,
        baseContentHash: prepared.started.baseContentHash,
        plannedPostContentHash: prepared.started.plannedPostContentHash,
        preImageRef: prepared.started.preImageRef,
        tempFileName: prepared.started.tempFileName,
      };
      const evidence = await collectReconciliationEvidence(this.mutator, mutation);
      const payload: ToolOutcomeUnknownPayload = {
        toolCallId: request.toolCallId,
        commandId: request.scope.commandId,
        proposalHash: proposal.proposalHash,
        reason: "post_verify_mismatch",
        evidence,
      };
      return {
        terminal: { type: "tool.outcome_unknown", payload },
        result: {
          toolCallId: request.toolCallId,
          commandId: request.scope.commandId,
          toolName: proposal.toolName,
          targetPath: prepared.path,
          status: "outcome_unknown",
          postContentHash: null,
          error: error.error,
        },
      };
    }

    const finished: ToolFinishedPayload = {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      toolName: proposal.toolName,
      proposalHash: proposal.proposalHash,
      targetPath: prepared.path,
      postContentHash: outcome.postContentHash,
      result: null,
      read: null,
      patch: outcome.patch,
      directorySync: outcome.directorySync,
      verification: "content_hash",
    };
    return {
      terminal: { type: "tool.finished", payload: finished },
      result: {
        toolCallId: request.toolCallId,
        commandId: request.scope.commandId,
        toolName: proposal.toolName,
        targetPath: prepared.path,
        status: "succeeded",
        postContentHash: outcome.postContentHash,
        error: null,
      },
    };
  }

  private async beginCommand(request: AuthorizedToolExecution): Promise<ToolBeginResult> {
    const proposal = request.proposal;
    if (proposal.contractVersion !== "2.1.0") {
      throw protocolFailure(
        "TOOL_NOT_ALLOWED",
        "command is admitted only for contract 2.1.0",
        "preflight",
        false,
      );
    }
    const normalized = proposal.arguments as NormalizedCommandToolArguments;
    if (this.commandExecutor === undefined) {
      throw violetteError(
        "INTERNAL_ERROR",
        "command executor is not configured for this execution gateway",
      );
    }
    const preflight = await preflightCommandExecution({
      worktreeRoot: this.projectRoot,
      arguments: normalized,
      platform: this.platform,
    });
    if (!preflight.ok) {
      return {
        status: "rejected",
        error: preflight.error,
        stage: "preflight",
        sideEffectPossible: false,
      };
    }
    const started: ToolStartedPayload = {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      toolName: "command",
      proposalHash: proposal.proposalHash,
      targetPath: preflight.targetPath,
      baseContentHash: null,
      plannedPostContentHash: null,
      preImageRef: null,
      tempFileName: null,
      raceDoctrine: RACE_DOCTRINE,
    };
    const worktreeRoot = preflight.worktreeRootReal;
    const normalizedArgs = preflight.arguments;
    return {
      status: "started",
      started,
      run: async (signal, progress) => {
        const commandRequest: CommandExecutionRequest = {
          scope: {
            projectId: request.scope.projectId,
            taskId: request.scope.taskId,
            runId: request.scope.runId,
            commandId: request.scope.commandId,
            toolCallId: request.toolCallId,
          },
          worktreeRoot,
          arguments: normalizedArgs,
          signal,
          blobs: {
            put: async (bytes: Uint8Array) => {
              const stored = await this.blobs.put(bytes);
              return {
                ref: stored.ref,
                bytes: stored.bytes,
                hash: stored.hash ?? stored.ref,
              };
            },
          },
          ...(progress === undefined
            ? {}
            : {
                onProgress: (chunk: import("@violette/contracts").CommandProgressChunk) =>
                  progress.publish(chunk),
              }),
        };
        const outcome = await this.commandExecutor!.execute(commandRequest);
        return mapCommandOutcome(request, started.targetPath, outcome);
      },
    };
  }

  // ------------------------------------------------------------- legacy 2.0

  private async executeRead(
    request: AuthorizedToolExecution,
  ): Promise<ToolExecutionOutcome> {
    const proposal = request.proposal;
    const targetPath = targetPathOf(proposal);
    const started: ToolStartedPayload = {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      toolName: "read",
      proposalHash: proposal.proposalHash,
      targetPath,
      baseContentHash: null,
      plannedPostContentHash: null,
      preImageRef: null,
      tempFileName: null,
      raceDoctrine: RACE_DOCTRINE,
    };

    // A durable tool.started before the read is what lets restart recovery
    // distinguish a crashed read (aborted, does not block) from work that never
    // began (REC-1).
    await this.persistStarted(started, request.scope);

    let read;
    try {
      read = await this.mutator.read(proposal);
    } catch (error) {
      if (error instanceof ToolProtocolFailure) {
        // tool.started is already durable: a read rejection is a pre-start
        // failure, even though it has no external side effect.
        return failedOutcome(request, error.error, "pre_start", false);
      }
      return failedOutcome(
        request,
        violetteError("INTERNAL_ERROR", error instanceof Error ? error.message : String(error)),
        "pre_start",
        false,
      );
    }

    let blob;
    try {
      blob = await this.blobs.put(read.content);
    } catch (error) {
      return failedOutcome(
        request,
        violetteError(
          "INTERNAL_ERROR",
          `read result persistence failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
        "pre_start",
        false,
      );
    }

    const finished: ToolFinishedPayload = {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      toolName: "read",
      proposalHash: proposal.proposalHash,
      targetPath,
      postContentHash: null,
      result: { ref: blob.ref, bytes: blob.bytes, hash: blob.hash ?? read.hash },
      read: read.summary,
      patch: null,
      directorySync: "not_applicable",
      verification: "read_completed",
    };
    await this.persistFinished(finished, request.scope);

    return {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      toolName: "read",
      targetPath,
      status: "succeeded",
      postContentHash: null,
      error: null,
      sideEffectPossible: false,
      stage: null,
      read: read.summary,
      patch: null,
      directorySync: "not_applicable",
      outcomeUnknown: null,
    };
  }

  private async executeMutation(
    request: AuthorizedToolExecution,
  ): Promise<ToolExecutionOutcome> {
    const proposal = request.proposal;
    const targetPath = targetPathOf(proposal);
    const captured: { current: ToolStartedPayload | null } = { current: null };

    let outcome;
    try {
      outcome = await this.mutator.apply(proposal, {
        toolCallId: request.toolCallId,
        commandId: request.scope.commandId,
        onStarted: async (payload) => {
          captured.current = payload;
          await this.persistStarted(payload, request.scope);
        },
      });
    } catch (error) {
      if (!(error instanceof ToolProtocolFailure)) {
        // Not a typed protocol rejection: process-death injection or a host
        // persistence failure. The runtime's crash path owns it; never retry.
        throw error;
      }
      if (!error.sideEffectPossible) {
        return failedOutcome(request, error.error, error.stage, false);
      }

      // The rename happened but post-verification does not match the planned
      // post hash. Record evidence; the run becomes blocked until a
      // reconciliation decision (REC-1/REC-3). It is never re-executed.
      const mutation: RecoverableMutation = {
        toolCallId: request.toolCallId,
        targetPath,
        baseContentHash: captured.current?.baseContentHash ?? proposal.baseContentHash,
        plannedPostContentHash: captured.current?.plannedPostContentHash ?? null,
        preImageRef: captured.current?.preImageRef ?? null,
        tempFileName: captured.current?.tempFileName ?? null,
      };
      const evidence = await collectReconciliationEvidence(this.mutator, mutation);
      return {
        toolCallId: request.toolCallId,
        commandId: request.scope.commandId,
        toolName: proposal.toolName,
        targetPath,
        status: "outcome_unknown",
        postContentHash: null,
        error: error.error,
        sideEffectPossible: true,
        stage: error.stage,
        read: null,
        patch: null,
        directorySync: null,
        outcomeUnknown: { reason: "post_verify_mismatch", evidence },
      };
    }

    const finished: ToolFinishedPayload = {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      toolName: proposal.toolName,
      proposalHash: proposal.proposalHash,
      targetPath,
      postContentHash: outcome.postContentHash,
      result: null,
      read: null,
      patch: outcome.patch,
      directorySync: outcome.directorySync,
      verification: "content_hash",
    };
    await this.persistFinished(finished, request.scope);

    return {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      toolName: proposal.toolName,
      targetPath,
      status: "succeeded",
      postContentHash: outcome.postContentHash,
      error: null,
      sideEffectPossible: false,
      stage: null,
      read: null,
      patch: outcome.patch,
      directorySync: outcome.directorySync,
      outcomeUnknown: null,
    };
  }

  private async persistStarted(payload: ToolStartedPayload, scope: ToolEventScope): Promise<void> {
    this.audit?.record("tool.started.requested", payload.targetPath, payload.toolName);
    await this.host.persistStarted(payload, scope);
    this.audit?.record("tool.started.persisted", payload.targetPath, payload.toolName);
  }

  private async persistFinished(
    payload: ToolFinishedPayload,
    scope: ToolEventScope,
  ): Promise<void> {
    this.audit?.record("tool.finished.requested", payload.targetPath, payload.toolName);
    await this.host.persistFinished(payload, scope);
    this.audit?.record("tool.finished.persisted", payload.targetPath, payload.toolName);
  }
}

function mapCommandOutcome(
  request: AuthorizedToolExecution,
  startedTargetPath: string,
  outcome: CommandExecutionOutcome,
): ToolRunOutcome {
  const proposal = request.proposal;
  const targetPath =
    typeof outcome.targetPath === "string" && outcome.targetPath.length > 0
      ? outcome.targetPath
      : startedTargetPath;
  const base = {
    toolCallId: request.toolCallId,
    commandId: request.scope.commandId,
    toolName: "command" as const,
    targetPath,
  };

  if (outcome.status === "finished" && outcome.command !== null) {
    const finished: ToolFinishedPayload = {
      ...base,
      proposalHash: proposal.proposalHash,
      postContentHash: null,
      result: null,
      read: null,
      patch: null,
      directorySync: "not_applicable",
      verification: "process_exit_observed",
      command: outcome.command,
    };
    return {
      terminal: { type: "tool.finished", payload: finished },
      result: {
        ...base,
        status: "succeeded",
        postContentHash: null,
        error: null,
        command: outcome.command,
      },
    };
  }

  if (outcome.status === "outcome_unknown") {
    const payload: ToolOutcomeUnknownPayload = {
      toolCallId: request.toolCallId,
      commandId: request.scope.commandId,
      proposalHash: proposal.proposalHash,
      reason: "kill_failed",
      evidence: {
        targetPath,
        baseContentHash: null,
        plannedPostContentHash: null,
        observedContentHash: null,
        tempPresent: false,
        preImageRef: null,
      },
    };
    return {
      terminal: { type: "tool.outcome_unknown", payload },
      result: {
        ...base,
        status: "outcome_unknown",
        postContentHash: null,
        error: outcome.error ?? null,
        command: null,
      },
    };
  }

  const error =
    outcome.status === "finished"
      ? violetteError("INTERNAL_ERROR", "command finished without a result summary")
      : (outcome.error ??
        violetteError("INTERNAL_ERROR", "command failed without a typed error"));
  const rawStage = outcome.stage;
  const stage =
    rawStage === "pre_start" || rawStage === "preflight"
      ? "pre_start"
      : "post_start";
  const sideEffectPossible =
    outcome.status === "finished" ? true : outcome.sideEffectPossible;
  const summary = outcome.command ?? null;
  const failed: ToolFailedPayload = {
    ...base,
    proposalHash: proposal.proposalHash,
    error,
    sideEffectPossible,
    stage,
    command: summary,
  };
  return {
    terminal: { type: "tool.failed", payload: failed },
    result: {
      ...base,
      status: "failed",
      postContentHash: null,
      error,
      command: summary,
    },
  };
}

function beginFailed(
  request: AuthorizedToolExecution,
  error: VioletteError,
  stage: "pre_start" | "post_start",
  sideEffectPossible: boolean,
  targetPathOverride?: string,
): ToolRunOutcome {
  const proposal = request.proposal;
  const targetPath = targetPathOverride ?? targetPathOf(proposal);
  const failed: ToolFailedPayload = {
    toolCallId: request.toolCallId,
    commandId: request.scope.commandId,
    toolName: proposal.toolName,
    proposalHash: proposal.proposalHash,
    error,
    sideEffectPossible,
    stage,
  };
  const result: BeginResult = {
    toolCallId: request.toolCallId,
    commandId: request.scope.commandId,
    toolName: proposal.toolName,
    targetPath,
    status: "failed",
    postContentHash: null,
    error,
  };
  return { terminal: { type: "tool.failed", payload: failed }, result };
}

function targetPathOf(
  proposal: StoredProposal<import("@violette/contracts").ToolArguments | NormalizedCommandToolArguments>,
): string {
  const args = proposal.arguments as { path?: unknown };
  if (typeof args.path !== "string") {
    throw protocolFailure("INVALID_PARAMS", "proposal is missing a path", "preflight", false);
  }
  return args.path;
}

/**
 * A toolCallId becomes part of a temp file name. The runtime issues UUIDs; this
 * rejects separators, leading dots, and other file-name hazards even if a host
 * proposal supplies the id.
 */
const SAFE_TOOL_CALL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeToolCallId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !SAFE_TOOL_CALL_ID.test(value)) {
    throw protocolFailure(
      "INVALID_PARAMS",
      "toolCallId is not a safe file-name component",
      "preflight",
      false,
    );
  }
}

function failedOutcome(
  request: AuthorizedToolExecution,
  error: VioletteError,
  stage: ToolExecutionOutcome["stage"],
  sideEffectPossible: boolean,
): ToolExecutionOutcome {
  return {
    toolCallId: request.toolCallId,
    commandId: request.scope.commandId,
    toolName: request.proposal.toolName,
    targetPath: targetPathOf(request.proposal),
    status: "failed",
    postContentHash: null,
    error,
    sideEffectPossible,
    stage,
    read: null,
    patch: null,
    directorySync: null,
    outcomeUnknown: null,
  };
}
