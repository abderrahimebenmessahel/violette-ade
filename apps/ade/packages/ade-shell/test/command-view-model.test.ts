import assert from "node:assert/strict";
import test from "node:test";
import type {
  CommandResultSummary,
  CommandStreamSummary,
  ReconciliationEvidence,
} from "../src/common/contracts";
import {
  COMMAND_NO_AUTO_RETRY_WORDING,
  COMMAND_RECONCILIATION_HASH_WORDING,
  COMMAND_RECONCILIATION_WORDING,
  COMMAND_RISK_NOTICE,
  buildCommandApprovalCardView,
  buildCommandTranscriptView,
  buildCommandTranscriptViews,
  commandShellForPlatform,
  commandShellInvocation,
  commandStatusLabel,
  resolveCommandCwd,
  type CommandProposalDetail,
  type CommandProposalState,
} from "../src/common/command-view-model";
import type { ToolView } from "../src/common/view-model";

const HASH = "b".repeat(64);

function streamSummary(overrides: Partial<CommandStreamSummary> = {}): CommandStreamSummary {
  return { blob: null, totalBytes: 0, truncated: false, ...overrides };
}

function commandSummary(overrides: Partial<CommandResultSummary> = {}): CommandResultSummary {
  return {
    cwd: ".",
    timeoutMs: 120_000,
    shell: "cmd.exe",
    exitCode: 0,
    signal: null,
    durationMs: 12,
    timeout: false,
    termination: "exited",
    stdout: streamSummary(),
    stderr: streamSummary(),
    ...overrides,
  };
}

function commandTool(overrides: Partial<ToolView> = {}): ToolView {
  return {
    toolCallId: "tool-1",
    runId: "run-1",
    toolName: "command",
    targetPath: ".",
    proposalHash: HASH,
    proposalRef: "c".repeat(64),
    baseContentHash: null,
    phase: "executing",
    proposedSeq: 1,
    ...overrides,
  };
}

function detail(overrides: Partial<CommandProposalDetail> = {}): CommandProposalDetail {
  return {
    taskId: "task-a",
    toolCallId: "tool-1",
    proposalHash: HASH,
    toolName: "command",
    contractVersion: "2.1.0",
    normalizedArguments: {
      command: "echo hello",
      cwd: "sub",
      timeoutMs: 120_000,
    },
    baseContentHash: null,
    createdAt: "2026-12-24T10:00:00.000Z",
    ...overrides,
  };
}

function verifiedState(overrides: Partial<CommandProposalDetail> = {}): CommandProposalState {
  return { status: "verified", detail: detail(overrides) };
}

const evidence: ReconciliationEvidence = {
  targetPath: "sub",
  baseContentHash: null,
  plannedPostContentHash: null,
  observedContentHash: null,
  tempPresent: false,
  preImageRef: null,
};

test("verified command approval card shows exact command, cwd/resolved path, shell, timeout, risk notice and hash", () => {
  const card = buildCommandApprovalCardView({
    taskId: "task-a",
    approval: {
      toolCallId: "tool-1",
      proposalHash: HASH,
      proposalRef: "c".repeat(64),
      summary: "command (cwd: sub, timeoutMs: 120000)",
      targetPath: "sub",
      baseContentHash: null,
    },
    worktreePath: "C:\\work\\task-a",
    platform: "win32",
    state: verifiedState(),
  });
  assert.equal(card.taskId, "task-a");
  assert.equal(card.toolCallId, "tool-1");
  assert.equal(card.proposalHash, HASH);
  assert.equal(card.toolName, "command");
  assert.equal(card.command, "echo hello");
  assert.equal(card.cwd, "sub");
  assert.equal(card.resolvedCwd, "C:\\work\\task-a\\sub");
  assert.equal(card.shell, "cmd.exe");
  assert.equal(card.timeoutMs, 120_000);
  assert.equal(card.riskNotice, COMMAND_RISK_NOTICE);
  assert.match(card.riskNotice, /No sandbox/);
  assert.match(card.riskNotice, /No CPU\/memory\/disk\/fork quotas/);
  assert.match(card.riskNotice, /Only approve if you understand it/);
  assert.equal(card.expiresAt, null);
  assert.equal(card.baseContentHash, null);
  assert.equal(card.proposalIntegrity, "verified");
  assert.equal(card.canDecide, true);
  assert.equal(card.canDeny, true);
  assert.equal(card.disabledReason, null);
  assert.equal(card.loading, false);
  assert.equal(card.integrityError, null);
});

test("POSIX shell/resolved path and shell invocation labels follow the runtime platform", () => {
  assert.equal(commandShellForPlatform("linux"), "sh");
  assert.equal(commandShellForPlatform("darwin"), "sh");
  assert.equal(commandShellForPlatform("win32"), "cmd.exe");
  assert.equal(commandShellInvocation("cmd.exe"), "cmd.exe /d /s /c");
  assert.equal(commandShellInvocation("sh"), "/bin/sh -c");
  assert.equal(resolveCommandCwd("/work/task-a", "."), "/work/task-a");
  assert.equal(resolveCommandCwd("/work/task-a", "src/app"), "/work/task-a/src/app");
  const card = buildCommandApprovalCardView({
    taskId: "task-a",
    approval: { toolCallId: "tool-1", proposalHash: HASH, targetPath: "src/app" },
    worktreePath: "/work/task-a",
    platform: "linux",
    state: verifiedState({
      normalizedArguments: { command: "pwd", cwd: "src/app", timeoutMs: 5_000 },
    }),
  });
  assert.equal(card.shell, "sh");
  assert.equal(card.resolvedCwd, "/work/task-a/src/app");
  assert.equal(card.command, "pwd");
});

test("missing, mismatched and loading proposal blobs disable approve with the typed code", () => {
  const base = {
    taskId: "task-a",
    approval: {
      toolCallId: "tool-1",
      proposalHash: HASH,
      proposalRef: "c".repeat(64),
      summary: "command (cwd: ., timeoutMs: 120000)",
    },
    worktreePath: "/work/task-a",
    platform: "linux",
  };
  const missing = buildCommandApprovalCardView({
    ...base,
    state: {
      status: "missing",
      error: { code: "PROPOSAL_NOT_FOUND", message: "blob absent" },
    },
  });
  assert.equal(missing.proposalIntegrity, "missing");
  assert.equal(missing.command, "");
  assert.equal(missing.canDecide, false);
  assert.equal(missing.canDeny, true);
  assert.match(missing.disabledReason ?? "", /PROPOSAL_NOT_FOUND/);
  assert.equal(missing.integrityError?.code, "PROPOSAL_NOT_FOUND");

  const mismatch = buildCommandApprovalCardView({
    ...base,
    state: {
      status: "hash_mismatch",
      error: { code: "PROPOSAL_HASH_MISMATCH", message: "hash mismatch" },
    },
  });
  assert.equal(mismatch.proposalIntegrity, "hash_mismatch");
  assert.equal(mismatch.command, "");
  assert.equal(mismatch.canDecide, false);
  assert.equal(mismatch.canDeny, true);
  assert.match(mismatch.disabledReason ?? "", /PROPOSAL_HASH_MISMATCH/);

  const loading = buildCommandApprovalCardView({ ...base, state: undefined });
  assert.equal(loading.loading, true);
  assert.equal(loading.canDecide, false);
  assert.equal(loading.canDeny, true);
  assert.match(loading.disabledReason ?? "", /Verifying/);

  // A backend detail for another tool hash is never trusted for display.
  const spoofed = buildCommandApprovalCardView({
    ...base,
    state: verifiedState({ proposalHash: "d".repeat(64), toolCallId: "tool-other" }),
  });
  assert.equal(spoofed.proposalIntegrity, "hash_mismatch");
  assert.equal(spoofed.command, "");
  assert.equal(spoofed.canDecide, false);
});

test("unbound, archived, busy or unresolved task disables command approve/deny", () => {
  const base = {
    taskId: "task-a",
    approval: { toolCallId: "tool-1", proposalHash: HASH, proposalRef: "c".repeat(64) },
    worktreePath: "/work/task-a",
    state: verifiedState(),
  };
  const unbound = buildCommandApprovalCardView({
    ...base,
    bound: false,
    bindingReason: "The proposal hash changed; refresh and review the current proposal.",
  });
  assert.equal(unbound.canDecide, false);
  assert.equal(unbound.canDeny, false);
  assert.match(unbound.disabledReason ?? "", /proposal hash changed/i);

  const unresolved = buildCommandApprovalCardView({ ...base, unresolvedOutcomeCount: 1 });
  assert.equal(unresolved.canDecide, false);
  assert.equal(unresolved.canDeny, false);
  assert.match(unresolved.disabledReason ?? "", /unresolved side effects/i);

  const archived = buildCommandApprovalCardView({ ...base, archived: true });
  assert.equal(archived.canDecide, false);
  assert.equal(archived.canDeny, false);
  assert.match(archived.disabledReason ?? "", /Archived/);
});

test("non-zero exit is rendered as a completed result with the exact code, never committed/success", () => {
  const view = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "succeeded",
      approvedBy: "user",
      approvalId: "approval-1",
      command: commandSummary({ exitCode: 7, durationMs: 1234, shell: "cmd.exe", cwd: "sub" }),
    }),
    proposal: verifiedState(),
    output: {
      stdout: { text: "out\n", truncated: false, redacted: false },
      stderr: { text: "err\n", truncated: false, redacted: false },
      loaded: true,
    },
    platform: "win32",
  });
  assert.equal(view.phase, "succeeded");
  assert.equal(view.statusLabel, "Exited 7");
  assert.equal(view.exitCode, 7);
  assert.equal(view.durationMs, 1234);
  assert.equal(view.termination, "exited");
  assert.equal(view.timeout, false);
  assert.equal(view.command, "echo hello");
  assert.equal(view.cwd, "sub");
  assert.equal(view.shell, "cmd.exe");
  assert.equal(view.timeoutMs, 120_000);
  assert.equal(view.stdoutExcerpt, "out\n");
  assert.equal(view.stderrExcerpt, "err\n");
  assert.deepEqual(view.badges, []);
  assert.equal(view.approval?.approvedBy, "user");
  assert.equal(view.approval?.approvalId, "approval-1");
  assert.equal(JSON.stringify(view).includes("committed"), false);
  assert.equal(view.statusLabel.includes("success"), false);
});

test("timeout, cancellation, spawn failure and preflight failures carry typed labels/badges", () => {
  const timedOut = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "failed",
      error: { code: "COMMAND_TIMEOUT", message: "timed out", retryable: false },
      sideEffectPossible: true,
      stage: "post_start",
      command: commandSummary({
        exitCode: null,
        termination: "timed_out",
        timeout: true,
        durationMs: 120_000,
      }),
    }),
  });
  assert.equal(timedOut.statusLabel, "Timed out");
  assert.equal(timedOut.timeout, true);
  assert.equal(timedOut.termination, "timed_out");
  assert.ok(timedOut.badges.includes("timed_out"));
  assert.equal(timedOut.badges.includes("cancelled"), false);

  const cancelled = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "failed",
      error: { code: "COMMAND_CANCELLED", message: "cancelled", retryable: false },
      sideEffectPossible: true,
      stage: "post_start",
      command: commandSummary({ exitCode: null, termination: "cancelled", timeout: false }),
    }),
  });
  assert.equal(cancelled.statusLabel, "Cancelled (COMMAND_CANCELLED)");
  assert.equal(cancelled.termination, "cancelled");
  assert.ok(cancelled.badges.includes("cancelled"));

  const spawnFailed = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "failed",
      error: { code: "COMMAND_SPAWN_FAILED", message: "spawn failed", retryable: false },
      sideEffectPossible: false,
      stage: "pre_start",
      command: commandSummary({ exitCode: null, termination: "spawn_failed", timeout: false }),
    }),
  });
  assert.match(spawnFailed.statusLabel, /Spawn failed/);
  assert.equal(spawnFailed.termination, "spawn_failed");
  assert.equal(spawnFailed.error?.code, "COMMAND_SPAWN_FAILED");

  const preflight = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "failed",
      error: { code: "PATH_ESCAPE", message: "cwd escaped", retryable: false },
      sideEffectPossible: false,
      stage: "preflight",
    }),
  });
  assert.equal(preflight.statusLabel, "Failed (PATH_ESCAPE)");
  assert.equal(preflight.exitCode, null);
  assert.equal(preflight.termination, null);
});

test("truncated, redacted and projection_truncated badges reflect summary/projection/excerpt flags", () => {
  const view = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "succeeded",
      command: commandSummary({
        stdout: streamSummary({ truncated: true, totalBytes: 2_000_000 }),
        stderr: streamSummary(),
      }),
      projection: {
        toolCallId: "tool-1",
        providerToolCallId: null,
        toolName: "command",
        status: "succeeded",
        originalHash: "a".repeat(64),
        projectionHash: "b".repeat(64),
        originalBytes: 100,
        projectionBytes: 80,
        truncated: true,
        redactions: ["openai"],
        summary: "command succeeded: 100 -> 80 bytes (truncated)",
      },
    }),
    proposal: verifiedState(),
    output: {
      stdout: { text: "excerpt [REDACTED:openai]", truncated: true, redacted: true },
      stderr: null,
      loaded: true,
    },
  });
  assert.equal(view.outputTruncated, true);
  assert.equal(view.outputRedacted, true);
  for (const badge of ["truncated", "redacted", "projection_truncated"] as const) {
    assert.ok(view.badges.includes(badge), `missing badge ${badge}`);
  }
});

test("live progress is carried while executing and omitted once the tool is terminal", () => {
  const executing = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "executing",
      liveProgress: { stdout: "live out", stderr: "live err", truncated: false },
    }),
    proposal: verifiedState(),
  });
  assert.deepEqual(executing.liveProgress, {
    stdout: "live out",
    stderr: "live err",
    truncated: false,
  });
  assert.equal(executing.statusLabel, "Running");

  const finished = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "succeeded",
      command: commandSummary(),
      liveProgress: { stdout: "stale", stderr: "", truncated: false },
    }),
    proposal: verifiedState(),
  });
  assert.equal(finished.liveProgress, null);
});

test("outcome_unknown reconciliation uses cwd evidence only and user-decision wording", () => {
  assert.match(COMMAND_RECONCILIATION_WORDING, /Outcome unknown — the command may have run or may still be running; no automatic retry\. Inspect the worktree, then record your decision\./);
  assert.match(COMMAND_RECONCILIATION_HASH_WORDING, /not applicable/);
  assert.match(COMMAND_NO_AUTO_RETRY_WORDING, /never re-executes the command/);

  const unknown = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "outcome_unknown",
      unknownReason: "kill_failed",
      unknownEvidence: evidence,
      command: commandSummary({ exitCode: null, termination: "timed_out", timeout: true }),
    }),
    proposal: verifiedState(),
    taskBlocked: true,
  });
  assert.equal(unknown.statusLabel, "Outcome unknown");
  assert.ok(unknown.badges.includes("outcome_unknown"));
  assert.ok(unknown.reconciliation !== null);
  const reconciliation = unknown.reconciliation!;
  assert.equal(reconciliation.required, true);
  assert.equal(reconciliation.toolCallId, "tool-1");
  assert.equal(reconciliation.proposalHash, HASH);
  assert.equal(reconciliation.cwd, "sub");
  assert.equal(reconciliation.reason, "kill_failed");
  assert.deepEqual(reconciliation.evidence, evidence);
  assert.equal(reconciliation.evidence.baseContentHash, null);
  assert.equal(reconciliation.evidence.observedContentHash, null);
  assert.equal(reconciliation.evidence.tempPresent, false);
  assert.equal(reconciliation.hashEvidenceApplicable, false);
  assert.equal(reconciliation.resolution, null);
  assert.equal(reconciliation.decidedBy, null);
  assert.equal(reconciliation.decisionId, null);
  assert.equal(reconciliation.taskBlocked, true);

  const reconciled = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "reconciled",
      unknownReason: "crash_after_started",
      unknownEvidence: evidence,
      reconciled: {
        mode: "user_decision",
        resolution: "applied",
        decidedBy: "user",
        decisionId: "decision-1",
        evidence,
      },
    }),
    proposal: verifiedState(),
    taskBlocked: false,
  });
  assert.equal(reconciled.statusLabel, "Reconciled: effects occurred");
  assert.equal(reconciled.reconciliation?.resolution, "applied");
  assert.equal(reconciled.reconciliation?.decidedBy, "user");
  assert.equal(reconciled.reconciliation?.decisionId, "decision-1");
  assert.equal(reconciled.reconciliation?.hashEvidenceApplicable, false);
  assert.equal(reconciled.reconciliation?.taskBlocked, false);
});

test("command approval never exposes a policy approval path", () => {
  const view = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "executing",
      approvedBy: "policy",
      approvalId: "approval-policy",
    }),
    proposal: verifiedState(),
  });
  assert.equal(view.approval, null);
  assert.equal(commandStatusLabel(commandTool({ phase: "awaiting_approval" })), "Awaiting approval");
});

test("buildCommandTranscriptViews orders command tools and matches lookup state", () => {
  const views = buildCommandTranscriptViews({
    taskId: "task-a",
    tools: {
      "tool-2": commandTool({ toolCallId: "tool-2", proposedSeq: 5, phase: "succeeded", command: commandSummary() }),
      "tool-1": commandTool({ toolCallId: "tool-1", proposedSeq: 2, phase: "succeeded", command: commandSummary({ exitCode: 1 }) }),
      "write-1": {
        ...commandTool({ toolCallId: "write-1", toolName: "write", proposedSeq: 1 }),
      },
    },
    lookup: {
      proposal: (_taskId, toolCallId) =>
        toolCallId === "tool-1" ? verifiedState({ toolCallId: "tool-1" }) : undefined,
      output: (_taskId, toolCallId) =>
        toolCallId === "tool-1"
          ? { stdout: { text: "x", truncated: false, redacted: false }, stderr: null, loaded: true }
          : undefined,
    },
  });
  assert.deepEqual(views.map(view => view.toolCallId), ["tool-1", "tool-2"]);
  assert.equal(views[0]?.statusLabel, "Exited 1");
  assert.equal(views[0]?.command, "echo hello");
  assert.equal(views[0]?.stdoutExcerpt, "x");
  assert.equal(views[1]?.command, null);
  assert.equal(views[1]?.statusLabel, "Exited 0");
});
