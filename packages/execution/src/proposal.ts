import {
  CONTRACT_VERSION,
  canonicalJson,
  isMutatingTool,
  isToolName,
  normalizeProjectPath,
  sha256Hex,
  type EditToolArguments,
  type ProposalCore,
  type ReadToolArguments,
  type StoredProposal,
  type ToolArguments,
  type ToolName,
  type WriteToolArguments,
} from "@violette/contracts";
import { protocolFailure, rethrowAsProtocolFailure } from "./errors.ts";
import type { ToolEventScope } from "./types.ts";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface NormalizedArguments {
  arguments: ToolArguments;
  /** null for `read`; the exact bytes hash for `write`/`edit`. */
  baseContentHash: string | null;
}

function invalid(message: string, details?: Record<string, string>): never {
  throw protocolFailure(
    "INVALID_PARAMS",
    message,
    "preflight",
    false,
    details === undefined ? undefined : details,
  );
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid("tool arguments must be an object");
  }
  return value as Record<string, unknown>;
}

/**
 * Validates and normalizes tool arguments into the exact shape hashed by
 * `proposalHash`.
 *
 * This is the propose-side rule set (TOOL-1/TOOL-3). It performs no I/O and
 * consults no state machine: the runtime decides whether a proposal is legal in
 * its current state; this function decides whether the arguments are well
 * formed and scope-safe.
 */
export function normalizeArguments(toolName: ToolName, rawArguments: unknown): NormalizedArguments {
  if (!isToolName(toolName)) {
    throw protocolFailure(
      "TOOL_NOT_ALLOWED",
      `tool ${String(toolName)} is not in the read/write/edit surface`,
      "preflight",
      false,
    );
  }
  const record = recordOf(rawArguments);
  const rawPath = record["path"];
  if (typeof rawPath !== "string") invalid("path must be a string");
  let path: string;
  try {
    path = normalizeProjectPath(rawPath);
  } catch (error) {
    rethrowAsProtocolFailure(error);
  }

  if (toolName === "read") {
    const normalized: ReadToolArguments = { path };
    const offset = record["offset"];
    const limit = record["limit"];
    if (offset !== undefined) {
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        invalid("read offset must be a non-negative integer");
      }
      normalized.offset = offset;
    }
    if (limit !== undefined) {
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
        invalid("read limit must be a positive integer");
      }
      normalized.limit = limit;
    }
    return { arguments: normalized, baseContentHash: null };
  }

  const baseContentHash = record["baseContentHash"];
  if (typeof baseContentHash !== "string" || !SHA256_HEX.test(baseContentHash)) {
    invalid("mutating tools require a sha256 baseContentHash");
  }

  if (toolName === "write") {
    const content = record["content"];
    if (typeof content !== "string") invalid("write requires string content");
    const normalized: WriteToolArguments = { path, content, baseContentHash };
    return { arguments: normalized, baseContentHash };
  }

  const oldText = record["oldText"];
  const newText = record["newText"];
  if (typeof oldText !== "string" || oldText.length === 0) {
    invalid("edit requires non-empty oldText");
  }
  if (typeof newText !== "string") invalid("edit requires string newText");
  const normalized: EditToolArguments = { path, oldText, newText, baseContentHash };
  return { arguments: normalized, baseContentHash };
}

/** The exact scope-aware value hashed for a proposal (TOOL-2). */
export function buildProposalCore(input: {
  scope: Pick<ToolEventScope, "projectId" | "taskId" | "runId">;
  toolName: ToolName;
  normalized: NormalizedArguments;
}): ProposalCore {
  return {
    kind: "violette.tool-proposal",
    contractVersion: CONTRACT_VERSION,
    projectId: input.scope.projectId,
    taskId: input.scope.taskId,
    runId: input.scope.runId,
    toolName: input.toolName,
    arguments: input.normalized.arguments,
    baseContentHash: input.normalized.baseContentHash,
  };
}

export function computeProposalHash(core: ProposalCore): string {
  return sha256Hex(canonicalJson(core));
}

export interface ProposalVerificationInput {
  proposal: StoredProposal;
  scope: Pick<ToolEventScope, "projectId" | "taskId" | "runId">;
  toolName: ToolName;
  proposalHash: string;
}

/**
 * Recomputes a stored proposal's hash from its own fields and checks its scope.
 *
 * A hash is never accepted from a caller as authoritative (TOOL-2). Execution
 * calls this immediately before touching the filesystem so a proposal blob that
 * was tampered with, or an approval replayed across scope, cannot authorize a
 * mutation.
 */
export function verifyStoredProposal(input: ProposalVerificationInput): ProposalCore {
  const { proposal, scope, toolName, proposalHash } = input;

  if (proposal.kind !== "violette.tool-proposal") {
    throw proposalMismatch("stored proposal has the wrong kind");
  }
  if (proposal.contractVersion !== CONTRACT_VERSION) {
    throw proposalMismatch("stored proposal was created under an unsupported contract version", {
      expected: CONTRACT_VERSION,
      received: String(proposal.contractVersion),
    });
  }
  if (proposal.toolName !== toolName) {
    throw proposalMismatch("stored proposal toolName does not match the execution request");
  }
  if (
    proposal.projectId !== scope.projectId ||
    proposal.taskId !== scope.taskId ||
    proposal.runId !== scope.runId
  ) {
    throw proposalMismatch("stored proposal scope does not match the execution request");
  }
  if (proposal.proposalHash !== proposalHash) {
    throw proposalMismatch("request proposalHash does not match the stored proposal");
  }
  if (!isToolName(proposal.toolName)) {
    throw proposalMismatch("stored proposal names a tool outside the frozen surface");
  }

  const normalized = normalizeArguments(proposal.toolName, proposal.arguments);
  const expectedArguments = canonicalJson(normalized.arguments);
  if (canonicalJson(proposal.arguments) !== expectedArguments) {
    throw proposalMismatch("stored proposal arguments are not normalized");
  }
  if (normalized.baseContentHash !== proposal.baseContentHash) {
    throw proposalMismatch("stored proposal baseContentHash is inconsistent with its arguments");
  }
  if (isMutatingTool(proposal.toolName) && proposal.baseContentHash === null) {
    throw proposalMismatch("mutating proposal is missing its baseContentHash");
  }

  const core: ProposalCore = {
    kind: proposal.kind,
    contractVersion: proposal.contractVersion,
    projectId: proposal.projectId,
    taskId: proposal.taskId,
    runId: proposal.runId,
    toolName: proposal.toolName,
    arguments: proposal.arguments,
    baseContentHash: proposal.baseContentHash,
  };
  const recomputed = computeProposalHash(core);
  if (recomputed !== proposal.proposalHash || recomputed !== proposalHash) {
    throw proposalMismatch("stored proposal failed hash recomputation", {
      expected: recomputed,
      received: proposal.proposalHash,
    });
  }
  return core;
}

function proposalMismatch(
  message: string,
  details?: Record<string, string>,
): ReturnType<typeof protocolFailure> {
  return protocolFailure(
    "PROPOSAL_HASH_MISMATCH",
    message,
    "preflight",
    false,
    details === undefined ? undefined : details,
  );
}

export { SHA256_HEX };
