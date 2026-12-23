import {
  RACE_DOCTRINE,
  isMutatingTool,
  isToolName,
  violetteError,
  type VioletteError,
  type StoredProposal,
  type ToolFinishedPayload,
  type ToolStartedPayload,
} from "@violette/contracts";
import { protocolFailure, ToolProtocolFailure } from "./errors.ts";
import { FileMutator } from "./mutator.ts";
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
  audit?: ExecutionAuditSink;
  /** Diagnostic seam for tests; leave undefined in production. */
  hooks?: ProtocolHooks;
}

/**
 * Host-controlled execution boundary for the frozen `read`/`write`/`edit`
 * surface.
 *
 * The runtime kernel owns proposal/approval state. This gateway accepts an
 * execution only after the runtime has:
 *  - checked its own run/tool state (admission, `approved`, one outstanding tool);
 *  - loaded the stored proposal and supplied its approval record.
 *
 * The gateway then re-verifies the proposal hash from the proposal's own fields
 * (TOOL-2), re-checks that the approval is bound to the exact
 * `(toolCallId, proposalHash)` pair, enforces the frozen `mutations_only`
 * approver (`read` → policy, `write`/`edit` → user), performs the filesystem
 * protocol, and returns a structured outcome.
 *
 * It never decides whether a proposal is legal in the current run state, never
 * appends Canon itself, never retries, and never runs a shell or arbitrary
 * command.
 */
export class ExecutionGateway {
  readonly mutator: FileMutator;
  private readonly blobs: BlobStorePort;
  private readonly host: ToolExecutionHost;
  private readonly audit: ExecutionAuditSink | undefined;

  constructor(options: ExecutionGatewayOptions) {
    this.mutator = new FileMutator({
      projectRoot: options.projectRoot,
      blobs: options.blobs,
      ...(options.audit === undefined ? {} : { audit: options.audit }),
      ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    });
    this.blobs = options.blobs;
    this.host = options.host;
    this.audit = options.audit;
  }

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
    if (!isToolName(proposal.toolName)) {
      throw protocolFailure(
        "TOOL_NOT_ALLOWED",
        `tool ${String(proposal.toolName)} is not in the read/write/edit surface`,
        "preflight",
        false,
      );
    }

    // Recompute the proposal hash from the stored proposal. An approval or a
    // caller-supplied hash never authorizes bytes on its own.
    verifyStoredProposal({
      proposal,
      scope: request.scope,
      toolName: proposal.toolName,
      proposalHash: request.proposalHash,
    });
    this.assertApprovalBinding(request);

    if (proposal.toolName === "read") {
      return this.executeRead(request);
    }
    return this.executeMutation(request);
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

    // TOOL-9: mutations_only. A read is approved by durable policy; write/edit
    // require a durable user approval.
    if (isMutatingTool(proposal.toolName)) {
      if (approval.approvedBy !== "user") {
        throw protocolFailure(
          "TOOL_NOT_APPROVED",
          "write/edit require a durable user approval",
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
      result: { ref: blob.ref, bytes: blob.bytes, hash: read.hash },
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

function targetPathOf(proposal: StoredProposal): string {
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
