/**
 * Pure command-tool UI view models (contract 2.1.0).
 *
 * Mirrors `docs/integration/COMMAND_TOOL_INTERFACE.md` §5–§6. This module has
 * no Theia, Electron, filesystem or clock dependency. It never reads a blob or
 * a file: the trusted backend verifies the local proposal blob and reads,
 * redacts and bounds output excerpts; the renderer only receives the verified
 * detail / excerpt needed for display.
 */
import type {
  BlobResultRef,
  CommandResultSummary,
  NormalizedCommandToolArguments,
  ReconciliationEvidence,
  ToolName,
  ToolResultProjectedPayload,
  ToolState,
  VioletteError,
} from "./contracts";
import type { ToolPhase, ToolView } from "./view-model";

export type CommandShell = "cmd.exe" | "sh";

/** Exact risk notice required on every command approval card (ADR-0006 §1.3/§6). */
export const COMMAND_RISK_NOTICE =
  "Runs with your OS user privileges inside the task worktree. No sandbox: it can read, change, or delete files anywhere you can (including outside this worktree) and use your network. It has no TTY or stdin. No CPU/memory/disk/fork quotas: a command can exhaust machine resources until you stop it or the timeout fires. Only approve if you understand it.";

export const COMMAND_RECONCILIATION_WORDING =
  "Outcome unknown — the command may have run or may still be running; no automatic retry. Inspect the worktree, then record your decision.";

export const COMMAND_RECONCILIATION_HASH_WORDING =
  "Hash evidence is not applicable for command outcomes: there is no file hash or temp-file evidence. No automatic retry; record a user decision only.";

export const COMMAND_NO_AUTO_RETRY_WORDING =
  "No automatic retry. Another command requires a new model proposal and a new approval; reconciliation never re-executes the command.";

export const COMMAND_RECONCILIATION_ACTIONS = {
  applied: "Mark effects occurred",
  not_applied: "Mark no effects",
} as const;

/** Backend-only proposal presentation port result (interface §5). */
export interface CommandProposalDetail {
  taskId: string;
  toolCallId: string;
  proposalHash: string;
  toolName: "command";
  contractVersion: "2.1.0";
  normalizedArguments: NormalizedCommandToolArguments;
  baseContentHash: null;
  createdAt: string;
}

export type CommandProposalReadErrorCode =
  | "PROPOSAL_NOT_FOUND"
  | "PROPOSAL_HASH_MISMATCH"
  | "PATH_ESCAPE";

export interface CommandProposalReadError {
  code: CommandProposalReadErrorCode;
  message: string;
}

export type CommandProposalReadResult =
  | { ok: true; detail: CommandProposalDetail; proposalRef: string }
  | { ok: false; error: CommandProposalReadError };

export interface CommandProposalReader {
  /**
   * Backend-only; the trusted selected-task session supplies `sessionTaskId`.
   * Validates `proposalRef` as SHA-256, reads only that task's blob store,
   * recomputes the canonical hash and verifies scope/hash. Never searches
   * another task and is never exposed via runtime JSON-RPC or Automation.
   */
  readCommandProposal(input: {
    sessionTaskId: string;
    toolCallId: string;
    proposalRef: string;
    expectedProposalHash: string;
  }): Promise<CommandProposalReadResult>;
}

/** Local UI bridge request; a caller-supplied taskId is never accepted. */
export interface CommandProposalRequest {
  toolCallId: string;
  proposalRef: string;
  expectedProposalHash: string;
}

export type CommandOutputErrorCode =
  | "OUTPUT_NOT_FOUND"
  | "OUTPUT_HASH_MISMATCH"
  | "PATH_ESCAPE"
  | "TASK_NOT_FOUND"
  | "TOOL_NOT_FOUND";

export interface CommandOutputExcerpt {
  /** Bounded redacted text, <= COMMAND_UI_EXCERPT_MAX_BYTES UTF-8. */
  text: string;
  /** True when the stored output or the displayed excerpt was truncated. */
  truncated: boolean;
  /** True when the shared heuristic redaction changed the text. */
  redacted: boolean;
}

export type CommandOutputReadResult =
  | {
      ok: true;
      stdout: CommandOutputExcerpt | null;
      stderr: CommandOutputExcerpt | null;
    }
  | { ok: false; error: { code: CommandOutputErrorCode; message: string } };

export interface CommandOutputRequest {
  toolCallId: string;
}

/** E2E-only (designated E2E build) command proposal input; never a product shell. */
export interface ProposeCommandInput {
  taskId?: string | null;
  command: string;
  cwd?: string | null;
  timeoutMs?: number | null;
}

export interface CommandProposalState {
  status: "loading" | "verified" | "missing" | "hash_mismatch";
  detail?: CommandProposalDetail;
  error?: { code: string; message: string };
}

export interface CommandOutputState {
  stdout: CommandOutputExcerpt | null;
  stderr: CommandOutputExcerpt | null;
  loaded: boolean;
  error?: { code: string; message: string };
}

export interface CommandConsoleLookup {
  proposal?(
    taskId: string,
    toolCallId: string,
    proposalHash: string,
  ): CommandProposalState | undefined;
  output?(taskId: string, toolCallId: string): CommandOutputState | undefined;
}

export type CommandBadge =
  | "truncated"
  | "timed_out"
  | "cancelled"
  | "outcome_unknown"
  | "redacted"
  | "projection_truncated";

export interface CommandApprovalCardView {
  taskId: string;
  toolCallId: string;
  proposalHash: string;
  toolName: "command";
  /** Exact single-line string from the verified blob; no truncation. Empty on integrity failure. */
  command: string;
  /** "." or normalized project-relative cwd. */
  cwd: string;
  /** Absolute path inside the worktree, local display only. */
  resolvedCwd: string;
  shell: CommandShell;
  timeoutMs: number;
  riskNotice: string;
  expiresAt: null;
  baseContentHash: null;
  proposalIntegrity: "verified" | "missing" | "hash_mismatch";
  canDecide: boolean;
  disabledReason: string | null;
  /** Additive UI helpers (not part of the durable wire). */
  loading?: boolean;
  /** Deny stays possible when only the blob is missing/mismatched but binding is live. */
  canDeny?: boolean;
  integrityError?: { code: string; message: string } | null;
  proposalRef?: string | null;
  /** Content-free summary from the durable approval request. */
  summary?: string | null;
}

export interface CommandLiveProgressView {
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface CommandReconciliationView {
  required: true;
  toolCallId: string;
  proposalHash: string;
  cwd: string;
  reason: "crash_after_started" | "kill_failed" | "post_verify_mismatch" | "external_race";
  evidence: ReconciliationEvidence;
  hashEvidenceApplicable: false;
  resolution: "applied" | "not_applied" | null;
  decidedBy: "user" | null;
  decisionId: string | null;
  taskBlocked: boolean;
}

export interface CommandTranscriptView {
  taskId: string;
  toolCallId: string;
  runId: string;
  phase: ToolState;
  /** From the local verified proposal blob; null when unavailable. */
  command: string | null;
  cwd: string;
  timeoutMs: number | null;
  shell: CommandShell | null;
  exitCode: number | null;
  durationMs: number | null;
  timeout: boolean;
  termination: CommandResultSummary["termination"] | null;
  /** "Exited 0", "Exited 1", "Timed out", "Cancelled (COMMAND_CANCELLED)", "Outcome unknown". */
  statusLabel: string;
  badges: readonly CommandBadge[];
  /** Bounded redacted local excerpt, <= 8 KiB UTF-8; null when no output/loaded. */
  stdoutExcerpt: string | null;
  stderrExcerpt: string | null;
  outputTruncated: boolean;
  outputRedacted: boolean;
  projection: ToolResultProjectedPayload | null;
  approval: {
    proposalHash: string;
    approvalId: string | null;
    approvedBy: "user" | null;
  } | null;
  reconciliation: CommandReconciliationView | null;
  /** Additive UI helpers. */
  error?: VioletteError | null;
  liveProgress?: CommandLiveProgressView | null;
}

export interface BuildCommandApprovalCardInput {
  taskId: string;
  approval: {
    toolCallId: string;
    proposalHash: string;
    proposalRef?: string | null;
    summary?: string | null;
    targetPath?: string | null;
    baseContentHash?: string | null;
  };
  worktreePath: string;
  platform?: string | null;
  shell?: CommandShell;
  state?: CommandProposalState | null;
  busy?: boolean;
  archived?: boolean;
  bound?: boolean;
  bindingReason?: string | null;
  unresolvedOutcomeCount?: number;
}

export interface BuildCommandTranscriptInput {
  taskId: string;
  tool: ToolView;
  proposal?: CommandProposalState | null;
  output?: CommandOutputState | null;
  platform?: string | null;
  shell?: CommandShell | null;
  taskBlocked?: boolean;
}

export interface BuildCommandTranscriptsInput {
  taskId: string;
  tools: Readonly<Record<string, ToolView>>;
  lookup?: CommandConsoleLookup | null;
  platform?: string | null;
  shell?: CommandShell | null;
  taskBlocked?: boolean;
}

const TERMINAL_PHASES: ReadonlySet<ToolPhase> = new Set<ToolPhase>([
  "denied",
  "cancelled",
  "aborted",
  "succeeded",
  "failed",
  "reconciled",
]);

const UNKNOWN_REASONS = new Set<CommandReconciliationView["reason"]>([
  "crash_after_started",
  "kill_failed",
  "post_verify_mismatch",
  "external_race",
]);

/** Choose the fixed shell name for a platform id (runtime platform wins). */
export function commandShellForPlatform(platform?: string | null): CommandShell {
  if (typeof platform === "string" && platform.length > 0) {
    return /^win/i.test(platform) ? "cmd.exe" : "sh";
  }
  const nav = (globalThis as { navigator?: { platform?: string } }).navigator;
  if (typeof nav?.platform === "string" && nav.platform.length > 0) {
    return /win/i.test(nav.platform) ? "cmd.exe" : "sh";
  }
  const proc = (globalThis as { process?: { platform?: string } }).process;
  if (typeof proc?.platform === "string" && proc.platform.length > 0) {
    return proc.platform === "win32" ? "cmd.exe" : "sh";
  }
  return "sh";
}

/** Human label for the fixed shell invocation (ADR-0006 §1.3/§4.1). */
export function commandShellInvocation(shell: CommandShell): string {
  return shell === "cmd.exe" ? "cmd.exe /d /s /c" : "/bin/sh -c";
}

/**
 * Logical resolved path for the approval card: worktree root + normalized
 * project-relative cwd (local display only; the backend still realpath-checks
 * before spawn). No filesystem access happens in the renderer.
 */
export function resolveCommandCwd(worktreePath: string, cwd: string): string {
  const base = worktreePath.replace(/[\\/]+$/, "");
  if (cwd === "." || cwd.length === 0) return base;
  const separator = /^[A-Za-z]:/.test(base) || base.includes("\\") ? "\\" : "/";
  const parts = cwd.split("/").filter(part => part.length > 0 && part !== ".");
  return [base, ...parts].join(separator);
}

function parseCwdFromSummary(summary: string | null | undefined): string | null {
  if (typeof summary !== "string") return null;
  const match = /^command \(cwd: (.+), timeoutMs: \d+\)$/.exec(summary);
  return match === null ? null : match[1] ?? null;
}

function parseTimeoutFromSummary(summary: string | null | undefined): number | null {
  if (typeof summary !== "string") return null;
  const match = /^command \(cwd: .+, timeoutMs: (\d+)\)$/.exec(summary);
  if (match === null) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isValidDetail(
  detail: CommandProposalDetail | undefined,
  taskId: string,
  toolCallId: string,
  proposalHash: string,
): detail is CommandProposalDetail {
  if (detail === undefined || detail === null) return false;
  if (
    detail.taskId !== taskId ||
    detail.toolCallId !== toolCallId ||
    detail.proposalHash !== proposalHash ||
    detail.toolName !== "command" ||
    detail.contractVersion !== "2.1.0" ||
    detail.baseContentHash !== null ||
    typeof detail.createdAt !== "string"
  ) {
    return false;
  }
  const args = detail.normalizedArguments;
  return (
    typeof args === "object" &&
    args !== null &&
    typeof args.command === "string" &&
    args.command.length > 0 &&
    typeof args.cwd === "string" &&
    args.cwd.length > 0 &&
    typeof args.timeoutMs === "number" &&
    Number.isSafeInteger(args.timeoutMs) &&
    args.timeoutMs >= 1000 &&
    args.timeoutMs <= 600000
  );
}

/**
 * Build the command approval card view from a verified local proposal state.
 * An absent/loading/mismatched blob disables Approve and names
 * PROPOSAL_NOT_FOUND / PROPOSAL_HASH_MISMATCH; the exact command is never
 * guessed or shown from an unverified source.
 */
export function buildCommandApprovalCardView(
  input: BuildCommandApprovalCardInput,
): CommandApprovalCardView {
  const state = input.state ?? null;
  const shell = input.shell ?? commandShellForPlatform(input.platform ?? null);
  const approval = input.approval;
  const loading = state === null || state.status === "loading";
  let detail: CommandProposalDetail | null = null;
  let integrity: CommandApprovalCardView["proposalIntegrity"] = "missing";
  let integrityError: { code: string; message: string } | null = null;

  if (state !== null && state.status === "verified") {
    if (isValidDetail(state.detail, input.taskId, approval.toolCallId, approval.proposalHash)) {
      detail = state.detail;
      integrity = "verified";
    } else {
      integrity = "hash_mismatch";
      integrityError = {
        code: "PROPOSAL_HASH_MISMATCH",
        message: "The verified proposal detail does not match the displayed approval.",
      };
    }
  } else if (state !== null && state.status === "hash_mismatch") {
    integrity = "hash_mismatch";
    integrityError = {
      code: "PROPOSAL_HASH_MISMATCH",
      message:
        state.error?.message ??
        "The local proposal blob does not match the expected proposal hash.",
    };
  } else if (state !== null && state.status === "missing") {
    integrity = "missing";
    integrityError = {
      code: state.error?.code ?? "PROPOSAL_NOT_FOUND",
      message:
        state.error?.message ??
        "The verified local proposal blob for this task was not found.",
    };
  }

  const cwd =
    detail?.normalizedArguments.cwd ??
    (typeof approval.targetPath === "string" && approval.targetPath.length > 0
      ? approval.targetPath
      : null) ??
    parseCwdFromSummary(approval.summary) ??
    ".";
  const timeoutMs =
    detail?.normalizedArguments.timeoutMs ?? parseTimeoutFromSummary(approval.summary) ?? 0;
  const resolvedCwd = resolveCommandCwd(input.worktreePath, cwd);
  const bound = input.bound !== false;
  const unresolved = (input.unresolvedOutcomeCount ?? 0) > 0;

  let disabledReason: string | null = null;
  if (input.archived === true) {
    disabledReason = "Archived tasks are read-only.";
  } else if (input.busy === true) {
    disabledReason = "Another action is in progress.";
  } else if (!bound) {
    disabledReason =
      input.bindingReason ?? "This approval binding is stale; refresh and review the current proposal.";
  } else if (unresolved) {
    disabledReason =
      "This task has unresolved side effects. Reconcile them before new mutations.";
  } else if (loading) {
    disabledReason = "Verifying the local proposal blob before approval is possible.";
  } else if (integrityError !== null) {
    disabledReason = `${integrityError.code}: ${integrityError.message}`;
  }

  const baseAllowed = input.archived !== true && input.busy !== true && bound && !unresolved;
  const canDecide =
    baseAllowed && !loading && integrity === "verified" && disabledReason === null;
  const canDeny = baseAllowed;

  return {
    taskId: input.taskId,
    toolCallId: approval.toolCallId,
    proposalHash: approval.proposalHash,
    toolName: "command",
    command: detail?.normalizedArguments.command ?? "",
    cwd,
    resolvedCwd,
    shell,
    timeoutMs,
    riskNotice: COMMAND_RISK_NOTICE,
    expiresAt: null,
    baseContentHash: null,
    proposalIntegrity: integrity,
    canDecide,
    disabledReason,
    loading,
    canDeny,
    integrityError,
    proposalRef: approval.proposalRef ?? null,
    summary: approval.summary ?? null,
  };
}

function toContractToolState(tool: ToolView): ToolState {
  if (tool.phase === "reconciled") {
    return tool.reconciled?.resolution === "applied"
      ? "reconciled_applied"
      : "reconciled_not_applied";
  }
  return tool.phase;
}

export function commandTermination(
  tool: Pick<ToolView, "command" | "error">,
): CommandResultSummary["termination"] | null {
  const summary = tool.command ?? null;
  if (summary !== null && typeof summary.termination === "string") {
    return summary.termination;
  }
  switch (tool.error?.code) {
    case "COMMAND_TIMEOUT":
      return "timed_out";
    case "COMMAND_CANCELLED":
      return "cancelled";
    case "COMMAND_SPAWN_FAILED":
      return "spawn_failed";
    default:
      return null;
  }
}

export function commandStatusLabel(tool: ToolView): string {
  if (tool.phase === "outcome_unknown") return "Outcome unknown";
  if (tool.phase === "failed") {
    switch (tool.error?.code) {
      case "COMMAND_CANCELLED":
        return "Cancelled (COMMAND_CANCELLED)";
      case "COMMAND_TIMEOUT":
        return "Timed out";
      case "COMMAND_SPAWN_FAILED":
        return "Spawn failed (COMMAND_SPAWN_FAILED)";
      default:
        return `Failed (${tool.error?.code ?? "unknown"})`;
    }
  }
  if (tool.phase === "denied") return "Denied";
  if (tool.phase === "cancelled") return "Cancelled";
  if (tool.phase === "aborted") return "Aborted";
  if (tool.phase === "reconciled") {
    if (tool.reconciled?.resolution === "applied") return "Reconciled: effects occurred";
    if (tool.reconciled?.resolution === "not_applied") return "Reconciled: no effects";
    return "Reconciled";
  }
  const termination = commandTermination(tool);
  if (termination === "exited") {
    const code = tool.command?.exitCode;
    return typeof code === "number" ? `Exited ${code}` : "Exited (code unknown)";
  }
  if (termination === "timed_out") return "Timed out";
  if (termination === "cancelled") return "Cancelled";
  if (termination === "spawn_failed") return "Spawn failed";
  switch (tool.phase) {
    case "proposed":
      return "Proposed";
    case "awaiting_approval":
      return "Awaiting approval";
    case "approved":
      return "Approved";
    case "executing":
      return "Running";
    case "succeeded":
      return "Finished";
    default:
      return tool.phase;
  }
}

export function buildCommandBadges(input: {
  tool: ToolView;
  projection?: ToolResultProjectedPayload | null;
  outputTruncated?: boolean;
  outputRedacted?: boolean;
}): CommandBadge[] {
  const badges: CommandBadge[] = [];
  const summary = input.tool.command ?? null;
  const termination = commandTermination(input.tool);
  if (
    termination === "timed_out" ||
    summary?.timeout === true ||
    input.tool.error?.code === "COMMAND_TIMEOUT"
  ) {
    badges.push("timed_out");
  }
  if (termination === "cancelled" || input.tool.error?.code === "COMMAND_CANCELLED") {
    if (!badges.includes("cancelled")) badges.push("cancelled");
  }
  if (input.tool.phase === "outcome_unknown") badges.push("outcome_unknown");
  const truncated =
    input.outputTruncated === true ||
    (summary !== null && (summary.stdout.truncated || summary.stderr.truncated));
  if (truncated) badges.push("truncated");
  const redacted =
    input.outputRedacted === true ||
    (input.projection !== undefined &&
      input.projection !== null &&
      input.projection.redactions.length > 0);
  if (redacted) badges.push("redacted");
  if (input.projection !== undefined && input.projection !== null && input.projection.truncated) {
    badges.push("projection_truncated");
  }
  return badges;
}

function normalizeUnknownReason(
  reason: string | undefined,
): CommandReconciliationView["reason"] {
  if (reason !== undefined && UNKNOWN_REASONS.has(reason as CommandReconciliationView["reason"])) {
    return reason as CommandReconciliationView["reason"];
  }
  return "external_race";
}

export function buildCommandTranscriptView(
  input: BuildCommandTranscriptInput,
): CommandTranscriptView {
  const { tool } = input;
  const proposal = input.proposal ?? null;
  const detail =
    proposal !== null &&
    proposal.status === "verified" &&
    isValidDetail(proposal.detail, input.taskId, tool.toolCallId, tool.proposalHash)
      ? proposal.detail
      : null;
  const summary = tool.command ?? null;
  const termination = commandTermination(tool);
  const output = input.output ?? null;
  const stdout = output?.stdout ?? null;
  const stderr = output?.stderr ?? null;
  const projection = tool.projection ?? null;
  const outputTruncated =
    (summary !== null && (summary.stdout.truncated || summary.stderr.truncated)) ||
    stdout?.truncated === true ||
    stderr?.truncated === true;
  const outputRedacted =
    stdout?.redacted === true ||
    stderr?.redacted === true ||
    (projection !== null && projection.redactions.length > 0);
  const shell: CommandShell | null =
    summary?.shell ??
    (detail !== null
      ? input.shell ?? commandShellForPlatform(input.platform ?? null)
      : input.shell ?? null);
  const timeout =
    summary?.timeout === true ||
    termination === "timed_out" ||
    tool.error?.code === "COMMAND_TIMEOUT";
  const exitCode = summary?.exitCode ?? null;
  const liveProgress =
    !TERMINAL_PHASES.has(tool.phase) && tool.liveProgress !== undefined && tool.liveProgress !== null
      ? {
          stdout: tool.liveProgress.stdout,
          stderr: tool.liveProgress.stderr,
          truncated: tool.liveProgress.truncated,
        }
      : null;

  let reconciliation: CommandReconciliationView | null = null;
  if (
    tool.unknownEvidence !== undefined &&
    (tool.phase === "outcome_unknown" || tool.phase === "reconciled")
  ) {
    reconciliation = {
      required: true,
      toolCallId: tool.toolCallId,
      proposalHash: tool.proposalHash,
      cwd: tool.unknownEvidence.targetPath,
      reason: normalizeUnknownReason(tool.unknownReason),
      evidence: { ...tool.unknownEvidence },
      hashEvidenceApplicable: false,
      resolution: tool.reconciled?.resolution ?? null,
      decidedBy: tool.reconciled?.decidedBy === "user" ? "user" : null,
      decisionId: tool.reconciled?.decisionId ?? null,
      taskBlocked: input.taskBlocked === true && tool.phase === "outcome_unknown",
    };
  }

  const approval =
    tool.approvedBy !== "policy" &&
    (tool.approvedBy === "user" || typeof tool.approvalId === "string")
      ? {
          proposalHash: tool.proposalHash,
          approvalId: tool.approvalId ?? null,
          approvedBy: "user" as const,
        }
      : null;

  return {
    taskId: input.taskId,
    toolCallId: tool.toolCallId,
    runId: tool.runId,
    phase: toContractToolState(tool),
    command: detail?.normalizedArguments.command ?? null,
    cwd:
      summary?.cwd ??
      detail?.normalizedArguments.cwd ??
      (typeof tool.targetPath === "string" && tool.targetPath.length > 0
        ? tool.targetPath
        : "."),
    timeoutMs: summary?.timeoutMs ?? detail?.normalizedArguments.timeoutMs ?? null,
    shell,
    exitCode,
    durationMs: summary?.durationMs ?? null,
    timeout,
    termination,
    statusLabel: commandStatusLabel(tool),
    badges: buildCommandBadges({
      tool,
      projection,
      outputTruncated,
      outputRedacted,
    }),
    stdoutExcerpt: stdout?.text ?? null,
    stderrExcerpt: stderr?.text ?? null,
    outputTruncated,
    outputRedacted,
    projection,
    approval,
    reconciliation,
    error: tool.error ?? null,
    liveProgress,
  };
}

export function buildCommandTranscriptViews(
  input: BuildCommandTranscriptsInput,
): CommandTranscriptView[] {
  const tools = Object.values(input.tools)
    .filter(tool => tool.toolName === "command")
    .sort(
      (left, right) =>
        (left.proposedSeq ?? 0) - (right.proposedSeq ?? 0) ||
        left.toolCallId.localeCompare(right.toolCallId),
    );
  return tools.map(tool =>
    buildCommandTranscriptView({
      taskId: input.taskId,
      tool,
      proposal: input.lookup?.proposal?.(input.taskId, tool.toolCallId, tool.proposalHash) ?? null,
      output: input.lookup?.output?.(input.taskId, tool.toolCallId) ?? null,
      platform: input.platform ?? null,
      shell: input.shell ?? null,
      taskBlocked: input.taskBlocked === true,
    }),
  );
}

/** Type guard used by the controller to validate a backend detail response. */
export function isCommandProposalDetail(value: unknown): value is CommandProposalDetail {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<CommandProposalDetail>;
  if (
    typeof candidate.taskId !== "string" ||
    typeof candidate.toolCallId !== "string" ||
    typeof candidate.proposalHash !== "string" ||
    candidate.toolName !== "command" ||
    candidate.contractVersion !== "2.1.0" ||
    candidate.baseContentHash !== null ||
    typeof candidate.createdAt !== "string"
  ) {
    return false;
  }
  const args = candidate.normalizedArguments as
    | { command?: unknown; cwd?: unknown; timeoutMs?: unknown }
    | undefined;
  return (
    typeof args === "object" &&
    args !== null &&
    typeof args.command === "string" &&
    args.command.length > 0 &&
    typeof args.cwd === "string" &&
    args.cwd.length > 0 &&
    typeof args.timeoutMs === "number" &&
    Number.isSafeInteger(args.timeoutMs) &&
    args.timeoutMs >= 1000 &&
    args.timeoutMs <= 600000
  );
}

/** Rebuild a detail with only the fields the renderer needs for display. */
export function sanitizeCommandProposalDetail(detail: CommandProposalDetail): CommandProposalDetail {
  return {
    taskId: detail.taskId,
    toolCallId: detail.toolCallId,
    proposalHash: detail.proposalHash,
    toolName: "command",
    contractVersion: "2.1.0",
    normalizedArguments: {
      command: detail.normalizedArguments.command,
      cwd: detail.normalizedArguments.cwd,
      timeoutMs: detail.normalizedArguments.timeoutMs,
    },
    baseContentHash: null,
    createdAt: detail.createdAt,
  };
}

/** Exposed for tests: a command tool's target/tool name mapping stays narrow. */
export function isCommandToolName(value: unknown): value is "command" {
  return value === "command";
}

/** Exposed for tests/helpers: stable key for a command tool call. */
export function commandToolKey(taskId: string, toolCallId: string): string {
  return `${taskId}\u0000${toolCallId}`;
}

export type { BlobResultRef, ToolName };
