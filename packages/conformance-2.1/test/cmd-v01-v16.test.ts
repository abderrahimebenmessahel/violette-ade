import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_2_1_0,
  LATEST_CONTRACT_VERSION,
  TOOL_DEFINITIONS,
  TOOL_DEFINITIONS_2_1_0,
  TOOL_NAMES,
  isMutatingTool,
  isToolNameForVersion,
  normalizeCommandCwd,
  requiresBaseContentHash,
  schemaSetForVersion,
  toolDefinitionsForRun,
  violetteError,
  type CommandResultSummary,
  type CommandStreamSummary,
} from "@violette/contracts";
import {
  FIXTURE,
  commandDoc,
  eventDoc,
  streamFrameDoc,
  validate,
} from "../src/index.ts";

const blob = { ref: FIXTURE.hash, bytes: 16, hash: FIXTURE.hash };
const zeroStream: CommandStreamSummary = { blob: null, totalBytes: 0, truncated: false };
const stream: CommandStreamSummary = { blob, totalBytes: 16, truncated: false };

function summary(overrides: Partial<CommandResultSummary> = {}): CommandResultSummary {
  return {
    cwd: ".",
    timeoutMs: 120_000,
    shell: "cmd.exe",
    exitCode: 0,
    signal: null,
    durationMs: 12,
    timeout: false,
    termination: "exited",
    stdout: stream,
    stderr: { blob: null, totalBytes: 0, truncated: false },
    ...overrides,
  };
}

function proposedEvent(toolCallId: string = FIXTURE.uuid, toolName = "command") {
  return eventDoc("tool.proposed", {
    toolCallId,
    providerToolCallId: "provider-call-1",
    origin: "provider",
    toolName,
    proposalHash: FIXTURE.hash,
    proposalRef: FIXTURE.hash,
    targetPath: ".",
    baseContentHash: null,
    argumentsBytes: 42,
  });
}

function startedEvent() {
  return eventDoc("tool.started", {
    toolCallId: FIXTURE.uuid,
    commandId: FIXTURE.commandId,
    toolName: "command",
    proposalHash: FIXTURE.hash,
    targetPath: ".",
    baseContentHash: null,
    plannedPostContentHash: null,
    preImageRef: null,
    tempFileName: null,
    raceDoctrine:
      "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas",
  });
}

function finishedEvent(command: CommandResultSummary = summary()) {
  return eventDoc("tool.finished", {
    toolCallId: FIXTURE.uuid,
    commandId: FIXTURE.commandId,
    toolName: "command",
    proposalHash: FIXTURE.hash,
    targetPath: ".",
    postContentHash: null,
    result: null,
    patch: null,
    directorySync: "not_applicable",
    verification: "process_exit_observed",
    read: null,
    command,
  });
}

function failedEvent(code: string, overrides: Record<string, unknown> = {}) {
  return eventDoc("tool.failed", {
    toolCallId: FIXTURE.uuid,
    commandId: FIXTURE.commandId,
    toolName: "command",
    proposalHash: FIXTURE.hash,
    error: violetteError(code as never, code),
    sideEffectPossible: true,
    stage: "post_start",
    command: null,
    ...overrides,
  });
}

function assertEvent(doc: Record<string, unknown>): void {
  assert.equal(
    validate.v21Event(doc),
    true,
    JSON.stringify(
      Array.isArray(validate.v21Event.errors)
        ? validate.v21Event.errors.slice(0, 3)
        : validate.v21Event.errors,
    ),
  );
}

test("CMD-V01 happy path event sequence and exit summary validate", () => {
  assertEvent(proposedEvent());
  assertEvent(
    eventDoc("tool.approval_requested", {
      toolCallId: FIXTURE.uuid,
      proposalHash: FIXTURE.hash,
      summary: "command (cwd: ., timeoutMs: 120000)",
      expiresAt: null,
    }),
  );
  assertEvent(
    eventDoc("tool.approved", {
      toolCallId: FIXTURE.uuid,
      proposalHash: FIXTURE.hash,
      approvalId: "approval-1",
      approvedBy: "user",
    }),
  );
  assertEvent(startedEvent());
  assertEvent(finishedEvent(summary({ exitCode: 7 })));
  assertEvent(
    eventDoc("tool.result_projected", {
      toolCallId: FIXTURE.uuid,
      providerToolCallId: "provider-call-1",
      toolName: "command",
      status: "succeeded",
      originalHash: FIXTURE.hash,
      projectionHash: FIXTURE.hash,
      originalBytes: 100,
      projectionBytes: 80,
      truncated: false,
      redactions: [],
      summary: "command exited 7: 100 -> 80 bytes",
    }),
  );
  assert.equal(validate.v2Event(proposedEvent()), false);
});

test("CMD-V02 deny validates and command is explicitly approvable only by user", () => {
  assertEvent(
    eventDoc("tool.denied", {
      toolCallId: FIXTURE.uuid,
      proposalHash: FIXTURE.hash,
      deniedBy: "user",
      reason: "not needed",
    }),
  );
  const commandDefinition = TOOL_DEFINITIONS_2_1_0[3];
  assert.ok(commandDefinition);
  assert.match(commandDefinition.description, /exact explicit user approval/i);
  assert.equal(isMutatingTool("command"), true);
  assert.equal(requiresBaseContentHash("command"), false);
});

test("CMD-V03 timeout failed outcome and terminal summary validate", () => {
  assertEvent(
    failedEvent("COMMAND_TIMEOUT", {
      command: summary({
        exitCode: null,
        timeout: true,
        termination: "timed_out",
        durationMs: 1000,
      }),
    }),
  );
  assert.equal(validate.v21Event(failedEvent("COMMAND_TIMEOUT")), true);
  assert.equal(
    validate.v21Event(
      failedEvent("COMMAND_TIMEOUT", { stage: "preflight", sideEffectPossible: false }),
    ),
    true,
  );
});

test("CMD-V04 cancel events and command cancelled summary validate", () => {
  assertEvent(
    eventDoc("run.cancel_requested", { requestedBy: "user", reason: "stop" }),
  );
  assertEvent(
    failedEvent("COMMAND_CANCELLED", {
      command: summary({
        exitCode: null,
        termination: "cancelled",
        timeout: false,
      }),
    }),
  );
  assertEvent(
    eventDoc("run.cancelled", {
      reason: "stop",
      stage: "tool",
      framesEmitted: 0,
    }),
  );
});

test("CMD-V05 process-tree kill failure produces kill_failed outcome_unknown", () => {
  const outcome = eventDoc("tool.outcome_unknown", {
    toolCallId: FIXTURE.uuid,
    commandId: FIXTURE.commandId,
    proposalHash: FIXTURE.hash,
    reason: "kill_failed",
    evidence: {
      targetPath: ".",
      baseContentHash: null,
      plannedPostContentHash: null,
      observedContentHash: null,
      tempPresent: false,
      preImageRef: null,
    },
  });
  assertEvent(outcome);
  assert.equal(
    validate.v21Event(
      eventDoc("tool.outcome_unknown", {
        ...(outcome["payload"] as Record<string, unknown>),
        reason: "invalid_reason",
      }),
    ),
    false,
  );
});

test("CMD-V06 crash after started recovers as crash_after_started and blocks", () => {
  assertEvent(
    eventDoc("tool.outcome_unknown", {
      toolCallId: FIXTURE.uuid,
      commandId: FIXTURE.commandId,
      proposalHash: FIXTURE.hash,
      reason: "crash_after_started",
      evidence: {
        targetPath: "src",
        baseContentHash: null,
        plannedPostContentHash: null,
        observedContentHash: null,
        tempPresent: false,
        preImageRef: null,
      },
    }),
  );
  assertEvent(
    eventDoc("run.blocked", {
      reason: "unresolved_side_effect",
      toolCallIds: [FIXTURE.uuid],
    }),
  );
  assertEvent(
    eventDoc("tool.reconciled", {
      toolCallId: FIXTURE.uuid,
      mode: "user_decision",
      resolution: "applied",
      evidence: {
        targetPath: "src",
        baseContentHash: null,
        plannedPostContentHash: null,
        observedContentHash: null,
        tempPresent: false,
        preImageRef: null,
      },
      decidedBy: "user",
      decisionId: "decision-1",
    }),
  );
});

test("CMD-V07 crash after exit still records unknown with null hash evidence", () => {
  const outcome = eventDoc("tool.outcome_unknown", {
    toolCallId: FIXTURE.uuid,
    commandId: FIXTURE.commandId,
    proposalHash: FIXTURE.hash,
    reason: "crash_after_started",
    evidence: {
      targetPath: ".",
      baseContentHash: null,
      plannedPostContentHash: null,
      observedContentHash: null,
      tempPresent: false,
      preImageRef: null,
    },
  });
  assertEvent(outcome);
  const evidence = (outcome["payload"] as { evidence: Record<string, unknown> }).evidence;
  assert.equal(evidence["observedContentHash"], null);
  assert.equal(evidence["tempPresent"], false);
  assert.equal(evidence["preImageRef"], null);
});

test("CMD-V08 output caps and runtime tool.progress frame schema validate", () => {
  const progress = streamFrameDoc("2.1.0", {
    message: "x".repeat(2048),
    toolCallId: FIXTURE.uuid,
    channel: "stdout",
    chunkSeq: 0,
  });
  assert.equal(validate.v21StreamFrame(progress), true);
  assert.equal(
    validate.v21StreamFrame(
      streamFrameDoc("2.1.0", {
        message: "x".repeat(2049),
        toolCallId: FIXTURE.uuid,
        channel: "stdout",
        chunkSeq: 0,
      }),
    ),
    false,
  );
  assert.equal(
    validate.v21StreamFrame(
      streamFrameDoc("2.0.0", { message: "chunk", toolCallId: FIXTURE.uuid }),
    ),
    false,
  );
  assertEvent(
    finishedEvent(
      summary({
        stdout: { blob, totalBytes: 2 * 1024 * 1024, truncated: true },
        stderr: { blob, totalBytes: 700_000, truncated: true },
      }),
    ),
  );
});

test("CMD-V09 command summaries are metadata-only and reject output text fields", () => {
  assertEvent(finishedEvent(summary()));
  const withText = {
    ...summary(),
    stdoutText: "raw output",
  };
  assert.equal(validate.v21Event(finishedEvent(withText as never)), false);
  assertEvent(
    eventDoc("tool.result_projected", {
      toolCallId: FIXTURE.uuid,
      providerToolCallId: null,
      toolName: "command",
      status: "succeeded",
      originalHash: FIXTURE.hash,
      projectionHash: FIXTURE.hash,
      originalBytes: 20,
      projectionBytes: 10,
      truncated: true,
      redactions: ["openai", "bearer"],
      summary: "command succeeded: 20 -> 10 bytes (truncated)",
    }),
  );
});

test("CMD-V10 fixed shell/env/no-quota description and argument limits are exported", () => {
  const definition = TOOL_DEFINITIONS_2_1_0[3];
  assert.ok(definition);
  assert.match(definition.description, /cmd\.exe \/d \/s \/c/);
  assert.match(definition.description, /\/bin\/sh -c/);
  assert.match(definition.description, /No sandbox/i);
  assert.match(definition.description, /no CPU\/memory\/disk\/fork quotas/i);
  assert.match(definition.description, /no TTY or stdin/i);
  assert.equal(
    validate.v21CommandArgs({ command: "npm_config_x=1 echo hi" }),
    true,
  );
});

test("CMD-V11 two sequential command calls validate with distinct toolCallIds", () => {
  const second = "90909090-9090-4090-8090-909090909090";
  assertEvent(proposedEvent(FIXTURE.uuid));
  assertEvent(finishedEvent(summary()));
  assertEvent(proposedEvent(second));
  assertEvent(
    eventDoc(
      "tool.finished",
      {
        ...(finishedEvent()["payload"] as Record<string, unknown>),
        toolCallId: second,
      },
    ),
  );
});

test("CMD-V12 cwd confinement/normalization rejects escapes and controls", () => {
  assert.equal(normalizeCommandCwd("."), ".");
  assert.equal(normalizeCommandCwd("src"), "src");
  assert.equal(normalizeCommandCwd("src\\nested"), "src/nested");
  assert.throws(() => normalizeCommandCwd("../B"));
  assert.throws(() => normalizeCommandCwd("/outside"));
  assert.throws(() => normalizeCommandCwd("C:/outside"));
  assert.throws(() => normalizeCommandCwd("a\u0007b"));
  assert.equal(
    validate.v21CommandArgs({ command: "pwd", cwd: "src", timeoutMs: 120000 }),
    true,
  );
  assert.equal(
    validate.v21CommandArgs({ command: "pwd", cwd: "x".repeat(1025) }),
    false,
  );
});

test("CMD-V13 both shell variants validate in command result summaries", () => {
  assertEvent(finishedEvent(summary({ shell: "cmd.exe" })));
  assertEvent(finishedEvent(summary({ shell: "sh" })));
  assert.equal(validate.v21Event(finishedEvent(summary({ shell: "bash" as never }))), false);
  assert.equal(
    validate.v21Command(
      commandDoc("2.1.0", "command.tool.propose", {
        toolName: "command",
        arguments: { command: 'node -e "console.log(1+1)"', cwd: "src", timeoutMs: 5000 },
      }),
    ),
    true,
  );
});

test("CMD-V14 compatibility constants, gates, and schema separation", () => {
  assert.equal(CONTRACT_VERSION, "2.0.0");
  assert.equal(CONTRACT_VERSION_2_1_0, "2.1.0");
  assert.equal(LATEST_CONTRACT_VERSION, "2.1.0");
  assert.deepEqual([...TOOL_NAMES], ["read", "write", "edit"]);
  assert.equal(TOOL_DEFINITIONS.length, 3);
  assert.equal(toolDefinitionsForRun("2.0.0").length, 3);
  assert.equal(toolDefinitionsForRun("2.1.0").length, 4);
  assert.equal(isToolNameForVersion("2.0.0", "command"), false);
  assert.equal(isToolNameForVersion("2.1.0", "command"), true);
  assert.equal(schemaSetForVersion("2.0.0"), "v2");
  assert.equal(schemaSetForVersion("2.1.0"), "v2.1");

  assert.equal(validate.v2Event(proposedEvent()), false);
  assertEvent(proposedEvent());
  assert.equal(
    validate.v2Command(
      commandDoc("2.0.0", "command.tool.propose", {
        toolName: "command",
        arguments: { command: "echo hi" },
      }),
    ),
    false,
  );

  const core21 = {
    kind: "violette.tool-proposal",
    contractVersion: "2.1.0",
    projectId: "project-1",
    taskId: "task-1",
    runId: FIXTURE.runId,
    toolName: "command",
    arguments: { command: "echo hi", cwd: ".", timeoutMs: 120000 },
    baseContentHash: null,
  };
  assert.equal(validate.v21ProposalCore(core21), true);
  assert.equal(validate.v21ProposalCore({ ...core21, contractVersion: "2.0.0" }), false);
  assert.equal(validate.v2ProposalCore(core21), false);
  assert.equal(
    validate.v21StoredProposal({
      ...core21,
      proposalHash: FIXTURE.hash,
      toolCallId: FIXTURE.uuid,
      createdAt: FIXTURE.timestamp,
    }),
    true,
  );
});

test("CMD-V15 proposal binding, normalized command args, and approval fields validate", () => {
  const core = {
    kind: "violette.tool-proposal",
    contractVersion: "2.1.0",
    projectId: "project-1",
    taskId: "task-1",
    runId: FIXTURE.runId,
    toolName: "command",
    arguments: { command: "echo hi", cwd: ".", timeoutMs: 120000 },
    baseContentHash: null,
  };
  assert.equal(validate.v21ProposalCore(core), true);
  assert.equal(
    validate.v21ProposalCore({ ...core, baseContentHash: FIXTURE.hash }),
    false,
  );
  assert.equal(
    validate.v21ProposalCore({ ...core, arguments: { command: "echo hi" } }),
    false,
  );
  assert.equal(
    validate.v21ProposalCore({ ...core, arguments: { command: "echo hi", cwd: ".", timeoutMs: 999 } }),
    false,
  );
  assertEvent(
    eventDoc("tool.approval_requested", {
      toolCallId: FIXTURE.uuid,
      proposalHash: FIXTURE.hash,
      summary: "command (cwd: ., timeoutMs: 120000)",
      expiresAt: null,
    }),
  );
  assert.equal(
    validate.v21Event(
      eventDoc("tool.approved", {
        toolCallId: FIXTURE.uuid,
        proposalHash: FIXTURE.hash,
        approvalId: "a",
        approvedBy: "nobody",
      }),
    ),
    false,
  );
});

test("CMD-V16 race/edge schema probes: controls, runtime-scoped, mixed snapshot, stdout summary", () => {
  const propose = (command: string) =>
    commandDoc("2.1.0", "command.tool.propose", {
      toolName: "command",
      arguments: { command },
    });
  for (const bad of ["a\rb", "a\nb", "a\u0000b", "a\u001bb", "a\u200fb", "a\u061cb"]) {
    assert.equal(validate.v21Command(propose(bad)), false, JSON.stringify(bad));
  }
  assert.equal(validate.v21Command(propose("a\tb")), true);

  const runtimeStarted = eventDoc(
    "runtime.started",
    {
      runtimeId: FIXTURE.uuid,
      contractVersion: "2.0.0",
      platform: "win32",
      nodeVersion: "v22.24.0",
      pid: 1,
    },
    { taskId: null, runId: null },
  );
  assert.equal(validate.v21Event(runtimeStarted), false);
  assert.equal(validate.v2Event({ ...runtimeStarted, schemaVersion: "2.0.0" }), true);

  const v2User = eventDoc(
    "user.message",
    { text: "hi", textHash: FIXTURE.hash, bytes: 2 },
    { schemaVersion: "2.0.0" },
  );
  const v21User = eventDoc("user.message", { text: "hi", textHash: FIXTURE.hash, bytes: 2 });
  assert.equal(
    validate.v21CanonSnapshot({
      branchId: "main",
      rows: [v2User, v21User],
      verified: true,
      lastRowHash: FIXTURE.hash,
      rowCount: 2,
      snapshotDigest: FIXTURE.hash,
    }),
    true,
  );
  assert.equal(
    validate.v21CanonRow({
      canonVersion: "2.0.0",
      branchId: "main",
      rowIndex: 0,
      prevRowHash: null,
      rowHash: FIXTURE.hash,
      envelope: v21User,
    }),
    true,
  );
  assertEvent(finishedEvent(summary({ stdout: zeroStream })));
  assert.equal(
    validate.v21Event(
      eventDoc("tool.finished", {
        ...(finishedEvent()["payload"] as Record<string, unknown>),
        command: null,
      }),
    ),
    false,
  );
});
