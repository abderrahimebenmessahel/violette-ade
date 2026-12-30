import {
  COMMAND_DEFAULT_TIMEOUT_MS,
  COMMAND_MAX_COMMAND_BYTES,
  COMMAND_MAX_CWD_CHARS,
  COMMAND_MAX_TIMEOUT_MS,
  COMMAND_MIN_TIMEOUT_MS,
  COMMAND_SINGLE_LINE_PATTERN,
  canonicalJson,
  isSupportedContractVersion,
  isToolNameForVersion,
  normalizeCommandCwd,
  normalizeProjectPath,
  requiresBaseContentHash,
  sha256Hex,
  type CommandToolArguments,
  type ContractVersion,
  type EditToolArguments,
  type NormalizedCommandToolArguments,
  type ProposalCore,
  type ReadToolArguments,
  type StoredProposal,
  type ToolArguments,
  type ToolArguments2_1_0,
  type ToolName,
  type WriteToolArguments,
} from "@violette/contracts";
import { protocolFailure, rethrowAsProtocolFailure } from "./errors.ts";
import type { ToolEventScope } from "./types.ts";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const SINGLE_LINE_PATTERN = new RegExp(COMMAND_SINGLE_LINE_PATTERN, "u");

export interface NormalizedArguments {
  arguments: ToolArguments2_1_0;
  /** null for `read` and `command`; the exact bytes hash for `write`/`edit`. */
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

function assertVersion(value: unknown): asserts value is ContractVersion {
  if (!isSupportedContractVersion(value)) {
    throw protocolFailure(
      "SCHEMA_VERSION_UNSUPPORTED",
      "contract version is not supported",
      "preflight",
      false,
      { contractVersion: String(value) },
    );
  }
}

function normalizeCommandArguments(
  record: Record<string, unknown>,
): NormalizedCommandToolArguments {
  const allowed = new Set(["command", "cwd", "timeoutMs"]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      invalid(`unknown command argument: ${key}`);
    }
  }

  const command = record["command"];
  if (typeof command !== "string" || command.length === 0) {
    invalid("command must be a non-empty string");
  }
  if (Buffer.byteLength(command, "utf8") > COMMAND_MAX_COMMAND_BYTES) {
    invalid("command exceeds the 8192 UTF-8 byte limit");
  }
  if (!SINGLE_LINE_PATTERN.test(command)) {
    invalid("command must be single-line without control, separator, or bidi characters");
  }

  const rawCwd = record["cwd"];
  let cwd: string;
  if (rawCwd === undefined) {
    cwd = ".";
  } else {
    if (typeof rawCwd !== "string") invalid("cwd must be a string");
    if (rawCwd.length === 0 || rawCwd.length > COMMAND_MAX_CWD_CHARS) {
      invalid("cwd must be 1..1024 characters");
    }
    try {
      cwd = normalizeCommandCwd(rawCwd);
    } catch (error) {
      rethrowAsProtocolFailure(error);
    }
  }

  const rawTimeout = record["timeoutMs"];
  let timeoutMs: number;
  if (rawTimeout === undefined) {
    timeoutMs = COMMAND_DEFAULT_TIMEOUT_MS;
  } else if (
    typeof rawTimeout !== "number" ||
    !Number.isSafeInteger(rawTimeout) ||
    rawTimeout < COMMAND_MIN_TIMEOUT_MS ||
    rawTimeout > COMMAND_MAX_TIMEOUT_MS
  ) {
    invalid("timeoutMs must be an integer between 1000 and 600000");
  } else {
    timeoutMs = rawTimeout;
  }

  return { command, cwd, timeoutMs };
}

/**
 * Validates and normalizes tool arguments into the exact shape hashed by
 * `proposalHash`.
 *
 * This is the propose-side rule set (TOOL-1/TOOL-3). It performs no I/O and
 * consults no state machine: the runtime decides whether a proposal is legal in
 * its current state; this function decides whether the arguments are well
 * formed and scope-safe for the proposal's contract version.
 */
export function normalizeArguments(
  toolName: ToolName,
  rawArguments: unknown,
  contractVersion: ContractVersion = "2.0.0",
): NormalizedArguments {
  assertVersion(contractVersion);
  if (!isToolNameForVersion(contractVersion, toolName)) {
    throw protocolFailure(
      "TOOL_NOT_ALLOWED",
      `tool ${String(toolName)} is not in the ${contractVersion} tool surface`,
      "preflight",
      false,
      { toolName: String(toolName), contractVersion },
    );
  }
  const record = recordOf(rawArguments);

  if (toolName === "command") {
    return {
      arguments: normalizeCommandArguments(record),
      baseContentHash: null,
    };
  }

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
  if (
    requiresBaseContentHash(toolName) &&
    (typeof baseContentHash !== "string" || !SHA256_HEX.test(baseContentHash))
  ) {
    invalid("mutating tools require a sha256 baseContentHash");
  }

  if (toolName === "write") {
    const content = record["content"];
    if (typeof content !== "string") invalid("write requires string content");
    const normalized: WriteToolArguments = {
      path,
      content,
      baseContentHash: baseContentHash as string,
    };
    return { arguments: normalized, baseContentHash: normalized.baseContentHash };
  }

  const oldText = record["oldText"];
  const newText = record["newText"];
  if (typeof oldText !== "string" || oldText.length === 0) {
    invalid("edit requires non-empty oldText");
  }
  if (typeof newText !== "string") invalid("edit requires string newText");
  const normalized: EditToolArguments = {
    path,
    oldText,
    newText,
    baseContentHash: baseContentHash as string,
  };
  return { arguments: normalized, baseContentHash: normalized.baseContentHash };
}

/** The exact scope-aware value hashed for a proposal (TOOL-2). */
export function buildProposalCore(input: {
  scope: Pick<ToolEventScope, "projectId" | "taskId" | "runId"> & {
    contractVersion?: ContractVersion;
  };
  toolName: ToolName;
  normalized: NormalizedArguments;
  contractVersion?: ContractVersion;
}): ProposalCore {
  const contractVersion = input.contractVersion ?? input.scope.contractVersion ?? "2.0.0";
  assertVersion(contractVersion);
  if (!isToolNameForVersion(contractVersion, input.toolName)) {
    throw protocolFailure(
      "TOOL_NOT_ALLOWED",
      `tool ${String(input.toolName)} is not in the ${contractVersion} tool surface`,
      "preflight",
      false,
      { toolName: String(input.toolName), contractVersion },
    );
  }
  return {
    kind: "violette.tool-proposal",
    contractVersion,
    projectId: input.scope.projectId,
    taskId: input.scope.taskId,
    runId: input.scope.runId,
    toolName: input.toolName,
    arguments: input.normalized.arguments as ToolArguments,
    baseContentHash: input.normalized.baseContentHash,
  };
}

export function computeProposalHash(
  core: ProposalCore | ProposalCore<ToolArguments | NormalizedCommandToolArguments>,
): string {
  return sha256Hex(canonicalJson(core));
}

export interface ProposalVerificationInput {
  proposal: StoredProposal<ToolArguments | NormalizedCommandToolArguments>;
  scope: Pick<ToolEventScope, "projectId" | "taskId" | "runId"> & {
    contractVersion?: ContractVersion;
  };
  toolName: ToolName;
  proposalHash: string;
}

/**
 * Recomputes a stored proposal's hash from its own fields and checks its scope
 * and contract version.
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
  if (!isSupportedContractVersion(proposal.contractVersion)) {
    throw proposalMismatch("stored proposal was created under an unsupported contract version", {
      received: String(proposal.contractVersion),
    });
  }
  if (
    scope.contractVersion !== undefined &&
    scope.contractVersion !== proposal.contractVersion
  ) {
    throw proposalMismatch(
      "stored proposal contractVersion does not match the execution scope",
      {
        expected: String(scope.contractVersion),
        received: String(proposal.contractVersion),
      },
    );
  }
  if (proposal.toolName !== toolName) {
    throw proposalMismatch("stored proposal toolName does not match the execution request");
  }
  if (!isToolNameForVersion(proposal.contractVersion, proposal.toolName)) {
    throw proposalMismatch("stored proposal names a tool outside the run's tool surface", {
      toolName: String(proposal.toolName),
      contractVersion: String(proposal.contractVersion),
    });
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

  const normalized = normalizeArguments(
    proposal.toolName,
    proposal.arguments,
    proposal.contractVersion,
  );
  const expectedArguments = canonicalJson(normalized.arguments);
  if (canonicalJson(proposal.arguments) !== expectedArguments) {
    throw proposalMismatch("stored proposal arguments are not normalized");
  }
  if (normalized.baseContentHash !== proposal.baseContentHash) {
    throw proposalMismatch("stored proposal baseContentHash is inconsistent with its arguments");
  }
  if (requiresBaseContentHash(proposal.toolName) && proposal.baseContentHash === null) {
    throw proposalMismatch("mutating proposal is missing its baseContentHash");
  }

  const core: ProposalCore = {
    kind: proposal.kind,
    contractVersion: proposal.contractVersion,
    projectId: proposal.projectId,
    taskId: proposal.taskId,
    runId: proposal.runId,
    toolName: proposal.toolName,
    arguments: proposal.arguments as ToolArguments,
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

/** Normalized target path for a tool invocation (`cwd` for command). */
export function targetPathOfArguments(
  toolName: ToolName,
  args: ToolArguments2_1_0,
): string {
  if (toolName === "command") {
    return (args as NormalizedCommandToolArguments).cwd;
  }
  return (args as { path: string }).path;
}

export { SHA256_HEX };

export type { CommandToolArguments };
