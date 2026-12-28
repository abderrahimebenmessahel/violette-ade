import assert from "node:assert/strict";
import test from "node:test";
import type {
  CommandResultSummary,
  EventEnvelope,
  EventPayloads,
  EventType,
  StreamFrame,
} from "../src/common/contracts";
import { TaskStore } from "../src/common/view-model";

const HASH = "b".repeat(64);
const REF = "c".repeat(64);

function event<T extends EventType>(
  type: T,
  payload: EventPayloads[T],
  seq: number,
  options: { runId?: string | null; schemaVersion?: string } = {},
): EventEnvelope {
  return {
    schemaVersion: options.schemaVersion ?? "2.1.0",
    eventId: `evt-${seq}`,
    commandId: null,
    seq,
    projectId: "project",
    taskId: type.startsWith("runtime.") ? null : "task-a",
    runId: options.runId === undefined ? (type.startsWith("runtime.") ? null : "run-1") : options.runId,
    causationId: null,
    correlationId: null,
    timestamp: "2026-12-24T10:00:00.000Z",
    canonRef: { branchId: "task-a", rowIndex: seq },
    type,
    payload,
  } as unknown as EventEnvelope;
}

const runStarted: EventPayloads["run.started"] = {
  objective: "run a command",
  policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
};

function proposed(seq: number): EventEnvelope {
  return event(
    "tool.proposed",
    {
      toolCallId: "tool-1",
      providerToolCallId: "provider-tool-1",
      origin: "provider",
      toolName: "command",
      proposalHash: HASH,
      proposalRef: REF,
      targetPath: ".",
      baseContentHash: null,
      argumentsBytes: 42,
    },
    seq,
  );
}

function approvalRequested(seq: number): EventEnvelope {
  return event(
    "tool.approval_requested",
    {
      toolCallId: "tool-1",
      proposalHash: HASH,
      summary: "command (cwd: ., timeoutMs: 120000)",
      expiresAt: null,
    },
    seq,
  );
}

function approved(seq: number): EventEnvelope {
  return event(
    "tool.approved",
    {
      toolCallId: "tool-1",
      proposalHash: HASH,
      approvalId: "approval-1",
      approvedBy: "user",
    },
    seq,
  );
}

function started(seq: number): EventEnvelope {
  return event(
    "tool.started",
    {
      toolCallId: "tool-1",
      commandId: "cmd-1",
      toolName: "command",
      proposalHash: HASH,
      targetPath: ".",
      baseContentHash: null,
      plannedPostContentHash: null,
      preImageRef: null,
      tempFileName: null,
      raceDoctrine:
        "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas",
    },
    seq,
  );
}

function commandSummary(overrides: Partial<CommandResultSummary> = {}): CommandResultSummary {
  const empty = { blob: null, totalBytes: 0, truncated: false };
  return {
    cwd: ".",
    timeoutMs: 120_000,
    shell: "cmd.exe",
    exitCode: 0,
    signal: null,
    durationMs: 15,
    timeout: false,
    termination: "exited",
    stdout: empty,
    stderr: empty,
    ...overrides,
  };
}

function progressFrame(
  frameSeq: number,
  payload: { message: string; toolCallId?: string; channel?: "stdout" | "stderr"; chunkSeq?: number },
  schemaVersion = "2.1.0",
): StreamFrame {
  return {
    schemaVersion,
    frameId: `frame-${frameSeq}`,
    streamId: "stream-progress",
    frameSeq,
    projectId: "project",
    taskId: "task-a",
    runId: "run-1",
    timestamp: "2026-12-24T10:00:00.000Z",
    type: "tool.progress",
    durable: false,
    payload,
  } as StreamFrame;
}

test("2.1.0 command lifecycle keeps metadata, proposal ref and typed summary in the tool view", () => {
  const store = new TaskStore("project", "task-a", "2.1.0");
  assert.equal(store.apply(event("run.started", runStarted, 0)), "applied");
  assert.equal(store.apply(proposed(1)), "applied");
  assert.equal(store.apply(approvalRequested(2)), "applied");
  let snapshot = store.snapshot();
  assert.equal(snapshot.contractVersion, "2.1.0");
  assert.equal(snapshot.pendingApprovals.length, 1);
  assert.equal(snapshot.pendingApprovals[0]?.proposalRef, REF);
  assert.equal(snapshot.pendingApprovals[0]?.summary, "command (cwd: ., timeoutMs: 120000)");
  assert.equal(snapshot.pendingApprovals[0]?.toolName, "command");

  assert.equal(store.apply(approved(3)), "applied");
  assert.equal(store.apply(started(4)), "applied");
  snapshot = store.snapshot();
  assert.equal(snapshot.tools["tool-1"]?.phase, "executing");
  assert.equal(snapshot.pendingApprovals.length, 0);

  assert.equal(
    store.apply(
      event(
        "tool.finished",
        {
          toolCallId: "tool-1",
          commandId: "cmd-1",
          toolName: "command",
          proposalHash: HASH,
          targetPath: ".",
          postContentHash: null,
          result: null,
          read: null,
          patch: null,
          directorySync: "not_applicable",
          verification: "process_exit_observed",
          command: commandSummary({ exitCode: 7 }),
        },
        5,
      ),
    ),
    "applied",
  );
  snapshot = store.snapshot();
  const tool = snapshot.tools["tool-1"]!;
  assert.equal(tool.phase, "succeeded");
  assert.equal(tool.command?.exitCode, 7);
  assert.equal(tool.command?.termination, "exited");
  assert.equal(tool.verification, "process_exit_observed");
  assert.equal(tool.approvalId, "approval-1");
  assert.equal(tool.approvedBy, "user");
});

test("ephemeral tool.progress frames show live output while executing and clear on durable completion", () => {
  const store = new TaskStore("project", "task-a", "2.1.0");
  store.apply(event("run.started", runStarted, 0));
  store.apply(proposed(1));
  store.apply(approvalRequested(2));
  store.apply(approved(3));
  store.apply(started(4));

  assert.equal(
    store.applyStream(
      progressFrame(0, { toolCallId: "tool-1", channel: "stdout", chunkSeq: 0, message: "hello " }),
    ),
    true,
  );
  assert.equal(
    store.applyStream(
      progressFrame(1, { toolCallId: "tool-1", channel: "stdout", chunkSeq: 1, message: "world" }),
    ),
    true,
  );
  assert.equal(
    store.applyStream(
      progressFrame(2, { toolCallId: "tool-1", channel: "stderr", chunkSeq: 0, message: "warn" }),
    ),
    true,
  );
  let tool = store.snapshot().tools["tool-1"]!;
  assert.deepEqual(tool.liveProgress, {
    stdout: "hello world",
    stderr: "warn",
    truncated: false,
  });

  // Duplicate chunkSeq is ignored.
  assert.equal(
    store.applyStream(
      progressFrame(3, { toolCallId: "tool-1", channel: "stdout", chunkSeq: 1, message: "world" }),
    ),
    false,
  );

  store.apply(
    event(
      "tool.finished",
      {
        toolCallId: "tool-1",
        commandId: "cmd-1",
        toolName: "command",
        proposalHash: HASH,
        targetPath: ".",
        postContentHash: null,
        result: null,
        read: null,
        patch: null,
        directorySync: "not_applicable",
        verification: "process_exit_observed",
        command: commandSummary(),
      },
      5,
    ),
  );
  tool = store.snapshot().tools["tool-1"]!;
  assert.equal(tool.liveProgress, null);

  // Late progress after durable completion cannot recreate live output.
  assert.equal(
    store.applyStream(
      progressFrame(4, { toolCallId: "tool-1", channel: "stdout", chunkSeq: 2, message: "late" }),
    ),
    false,
  );
  assert.equal(store.snapshot().tools["tool-1"]?.liveProgress, null);
});

test("progress overtaking tool.started is buffered and drained; failed completion clears it", () => {
  const store = new TaskStore("project", "task-a", "2.1.0");
  store.apply(event("run.started", runStarted, 0));
  store.apply(proposed(1));
  store.apply(approvalRequested(2));
  store.apply(approved(3));
  assert.equal(
    store.applyStream(
      progressFrame(0, { toolCallId: "tool-1", channel: "stdout", chunkSeq: 0, message: "early" }),
    ),
    true,
  );
  assert.equal(store.snapshot().tools["tool-1"]?.liveProgress, undefined);
  store.apply(started(4));
  assert.equal(store.snapshot().tools["tool-1"]?.liveProgress?.stdout, "early");

  store.apply(
    event(
      "tool.failed",
      {
        toolCallId: "tool-1",
        commandId: "cmd-1",
        toolName: "command",
        proposalHash: HASH,
        error: { code: "COMMAND_TIMEOUT", message: "timed out", retryable: false },
        sideEffectPossible: true,
        stage: "post_start",
        command: commandSummary({ exitCode: null, termination: "timed_out", timeout: true }),
      },
      5,
    ),
  );
  const tool = store.snapshot().tools["tool-1"]!;
  assert.equal(tool.phase, "failed");
  assert.equal(tool.error?.code, "COMMAND_TIMEOUT");
  assert.equal(tool.command?.termination, "timed_out");
  assert.equal(tool.liveProgress, null);
});

test("kill_failed outcome_unknown and reconciliation are reflected for command tools", () => {
  const store = new TaskStore("project", "task-a", "2.1.0");
  store.apply(event("run.started", runStarted, 0));
  store.apply(proposed(1));
  store.apply(approvalRequested(2));
  store.apply(approved(3));
  store.apply(started(4));
  const evidence = {
    targetPath: ".",
    baseContentHash: null,
    plannedPostContentHash: null,
    observedContentHash: null,
    tempPresent: false,
    preImageRef: null,
  };
  assert.equal(
    store.apply(
      event(
        "tool.outcome_unknown",
        {
          toolCallId: "tool-1",
          commandId: "cmd-1",
          proposalHash: HASH,
          reason: "kill_failed",
          evidence,
        },
        5,
      ),
    ),
    "applied",
  );
  let snapshot = store.snapshot();
  assert.equal(snapshot.tools["tool-1"]?.phase, "outcome_unknown");
  assert.equal(snapshot.tools["tool-1"]?.unknownReason, "kill_failed");
  assert.equal(snapshot.unresolvedOutcomes.length, 1);
  assert.equal(snapshot.unresolvedOutcomes[0]?.toolCallId, "tool-1");

  assert.equal(
    store.apply(
      event(
        "tool.reconciled",
        {
          toolCallId: "tool-1",
          mode: "user_decision",
          resolution: "not_applied",
          evidence,
          decidedBy: "user",
          decisionId: "decision-1",
        },
        6,
      ),
    ),
    "applied",
  );
  snapshot = store.snapshot();
  assert.equal(snapshot.tools["tool-1"]?.phase, "reconciled");
  assert.equal(snapshot.tools["tool-1"]?.reconciled?.resolution, "not_applied");
  assert.equal(snapshot.unresolvedOutcomes.length, 0);
});

test("mixed versions fail closed and 2.0.0 runs stay command-free", () => {
  const v20 = new TaskStore("project", "task-a", "2.0.0");
  const event21 = event("run.started", runStarted, 0, { schemaVersion: "2.1.0" });
  assert.equal(v20.apply(event21), "unsupported-version");
  assert.equal(v20.snapshot().lastSeq, -1);

  const commandIn20 = event("tool.proposed", {
    toolCallId: "tool-1",
    providerToolCallId: null,
    origin: "provider",
    toolName: "command",
    proposalHash: HASH,
    proposalRef: REF,
    targetPath: ".",
    baseContentHash: null,
    argumentsBytes: 10,
  }, 0, { schemaVersion: "2.0.0" });
  assert.equal(v20.apply(event("run.started", runStarted, 0, { schemaVersion: "2.0.0" })), "applied");
  assert.equal(v20.apply(commandIn20), "invalid");
  assert.equal(v20.snapshot().tools["tool-1"], undefined);

  const v21 = new TaskStore("project", "task-a", "2.1.0");
  assert.equal(v21.apply(event("run.started", runStarted, 0)), "applied");
  assert.equal(
    v21.applyStream(progressFrame(0, { message: "legacy shape" }, "2.0.0")),
    false,
  );
  // Legacy 2.0.0 progress frames carry no tool attribution and are ignored.
  assert.equal(
    v21.applyStream(progressFrame(0, { message: "unattributed" }, "2.1.0")),
    false,
  );
});

test("a 2.1.0 session reads historical 2.0.0 rows while keeping 2.0.0 runs command-free", () => {
  const store = new TaskStore("project", "task-a", "2.1.0");
  assert.equal(
    store.apply(event("run.started", runStarted, 0, { schemaVersion: "2.0.0" })),
    "applied",
  );
  assert.equal(store.runContractVersion("run-1"), "2.0.0");
  const legacyProposed = event(
    "tool.proposed",
    {
      toolCallId: "tool-1",
      providerToolCallId: null,
      origin: "provider",
      toolName: "command",
      proposalHash: HASH,
      proposalRef: REF,
      targetPath: ".",
      baseContentHash: null,
      argumentsBytes: 10,
    },
    1,
    { schemaVersion: "2.0.0" },
  );
  assert.equal(store.apply(legacyProposed), "invalid");
  // A 2.1.0 row cannot attach to a historical 2.0.0 run.
  const mixedRun = event(
    "user.message",
    { text: "hi", textHash: "a".repeat(64), bytes: 2 },
    1,
    { schemaVersion: "2.1.0" },
  );
  assert.equal(store.apply(mixedRun), "invalid");
  assert.equal(store.snapshot().tools["tool-1"], undefined);

  // The 2.0.0 session itself rejects 2.1.0 rows (fail closed).
  const v20 = new TaskStore("project", "task-a", "2.0.0");
  assert.equal(
    v20.apply(event("run.started", runStarted, 0, { schemaVersion: "2.1.0" })),
    "unsupported-version",
  );
});

test("unrestricted stores still reject unsupported versions and unknown projects", () => {
  const store = new TaskStore("project", "task-a");
  assert.equal(
    store.apply(event("run.started", runStarted, 0, { schemaVersion: "1.0.0" })),
    "unsupported-version",
  );
  const foreign = {
    ...event("run.started", runStarted, 0),
    projectId: "other",
  };
  assert.equal(store.apply(foreign), "wrong-scope");
});
