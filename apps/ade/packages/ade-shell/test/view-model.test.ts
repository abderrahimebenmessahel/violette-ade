import { test } from "node:test";
import assert from "node:assert/strict";
import {
  makeEvent,
  policy,
  runStarted,
  toolProposed,
  approvalRequested,
  streamFrame,
} from "./helpers";
import { TaskStore } from "../src/common/view-model";

function store(): TaskStore {
  return new TaskStore("project", "main");
}

const evidence = {
  targetPath: "src/greeter.ts",
  baseContentHash: "a".repeat(64),
  plannedPostContentHash: "c".repeat(64),
  observedContentHash: "c".repeat(64),
  tempPresent: false,
  preImageRef: `sha256:${"a".repeat(64)}`,
};

test("sequential runs are retained per runId and the latest run is current", () => {
  const task = store();
  const events = [
    makeEvent(
      "runtime.started",
      {
        runtimeId: "runtime-1",
        contractVersion: "2.0.0",
        platform: "win32",
        nodeVersion: "22.24.0",
        pid: 1,
      },
      { seq: 0, runId: null, taskId: null },
    ),
    runStarted(1, "run-1", "First objective"),
    makeEvent(
      "user.message",
      { text: "first", textHash: "d".repeat(64), bytes: 5 },
      { seq: 2, runId: "run-1" },
    ),
    makeEvent(
      "provider.message_completed",
      {
        providerId: "p",
        model: "m",
        requestHash: "e".repeat(64),
        messageHash: "f".repeat(64),
        text: "done",
        textBytes: 4,
        frameCount: 1,
        finishReason: "stop",
      },
      { seq: 3, runId: "run-1" },
    ),
    makeEvent("run.completed", { turnsCompleted: 1 }, { seq: 4, runId: "run-1" }),
    runStarted(5, "run-2", "Follow-up"),
  ];
  for (const event of events) {
    assert.notEqual(task.apply(event), "invalid");
  }
  const snapshot = task.snapshot();
  assert.equal(snapshot.lastSeq, 5);
  assert.equal(snapshot.runs.length, 2);
  assert.equal(snapshot.runs[0]?.runId, "run-1");
  assert.equal(snapshot.runs[0]?.phase, "completed");
  assert.equal(snapshot.runs[1]?.runId, "run-2");
  assert.equal(snapshot.runs[1]?.phase, "running");
  assert.equal(snapshot.currentRunId, "run-2");
  assert.deepEqual(
    snapshot.visibleEvents.map(event => event.type),
    [
      "runtime.started",
      "run.started",
      "user.message",
      "provider.message_completed",
      "run.completed",
      "run.started",
    ],
  );
});

test("a duplicate seq is ignored and counted, not applied twice", () => {
  const task = store();
  const event = runStarted(0, "run-1");
  assert.equal(task.apply(event), "applied");
  assert.equal(task.apply(event), "duplicate");
  const snapshot = task.snapshot();
  assert.equal(snapshot.lastSeq, 0);
  assert.equal(snapshot.runs.length, 1);
  assert.equal(snapshot.duplicatesIgnored, 1);
});

test("an out-of-order event is buffered until the gap fills", () => {
  const task = store();
  assert.equal(task.apply(runStarted(0, "run-1")), "applied");
  const second = makeEvent("run.completed", { turnsCompleted: 1 }, { seq: 2, runId: "run-1" });
  assert.equal(task.apply(second), "out-of-order");
  assert.equal(task.snapshot().lastSeq, 0);
  assert.equal(task.snapshot().outOfOrderBuffered, 1);
  const third = makeEvent(
    "user.message",
    { text: "x", textHash: "d".repeat(64), bytes: 1 },
    { seq: 1, runId: "run-1" },
  );
  assert.equal(task.apply(third), "applied");
  assert.equal(task.snapshot().lastSeq, 2);
  assert.equal(task.snapshot().outOfOrderBuffered, 0);
  assert.equal(task.snapshot().currentRun?.phase, "completed");
});

test("approval is pending only for the exact awaiting proposal", () => {
  const task = store();
  task.apply(runStarted(0, "run-1"));
  task.apply(toolProposed(1, "run-1"));
  assert.equal(task.snapshot().pendingApprovals.length, 0);
  task.apply(approvalRequested(2, "run-1"));
  const pending = task.snapshot().pendingApprovals;
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.proposalHash, "b".repeat(64));
  assert.equal(pending[0]?.baseContentHash, "a".repeat(64));
  task.apply(
    makeEvent(
      "tool.approved",
      {
        toolCallId: "tool-1",
        proposalHash: "b".repeat(64),
        approvalId: "approval-1",
        approvedBy: "user",
      },
      { seq: 3, runId: "run-1" },
    ),
  );
  assert.equal(task.snapshot().pendingApprovals.length, 0);
  assert.equal(task.snapshot().tools["tool-1"]?.phase, "approved");
});

test("a denial is terminal and removes the pending approval", () => {
  const task = store();
  task.apply(runStarted(0, "run-1"));
  task.apply(toolProposed(1, "run-1"));
  task.apply(approvalRequested(2, "run-1"));
  task.apply(
    makeEvent(
      "tool.denied",
      {
        toolCallId: "tool-1",
        proposalHash: "b".repeat(64),
        deniedBy: "user",
        reason: "no",
      },
      { seq: 3, runId: "run-1" },
    ),
  );
  assert.equal(task.snapshot().pendingApprovals.length, 0);
  assert.equal(task.snapshot().tools["tool-1"]?.phase, "denied");
});

test("an unresolved mutating outcome is task-scoped and survives run cancellation", () => {
  const task = store();
  task.apply(runStarted(0, "run-1"));
  task.apply(toolProposed(1, "run-1"));
  task.apply(approvalRequested(2, "run-1"));
  task.apply(
    makeEvent(
      "tool.approved",
      {
        toolCallId: "tool-1",
        proposalHash: "b".repeat(64),
        approvalId: "approval-1",
        approvedBy: "user",
      },
      { seq: 3, runId: "run-1" },
    ),
  );
  task.apply(
    makeEvent(
      "tool.started",
      {
        toolCallId: "tool-1",
        commandId: "command-1",
        toolName: "write",
        proposalHash: "b".repeat(64),
        targetPath: "src/greeter.ts",
        baseContentHash: "a".repeat(64),
        plannedPostContentHash: "c".repeat(64),
        preImageRef: `sha256:${"a".repeat(64)}`,
        tempFileName: null,
        raceDoctrine:
          "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas",
      },
      { seq: 4, runId: "run-1" },
    ),
  );
  task.apply(
    makeEvent(
      "tool.outcome_unknown",
      {
        toolCallId: "tool-1",
        commandId: "command-1",
        proposalHash: "b".repeat(64),
        reason: "crash_after_started",
        evidence,
      },
      { seq: 5, runId: "run-1" },
    ),
  );
  task.apply(
    makeEvent(
      "run.blocked",
      { reason: "unresolved_side_effect", toolCallIds: ["tool-1"] },
      { seq: 6, runId: "run-1" },
    ),
  );
  task.apply(
    makeEvent(
      "run.cancel_requested",
      { requestedBy: "user", reason: "stop" },
      { seq: 7, runId: "run-1" },
    ),
  );
  task.apply(
    makeEvent(
      "run.cancelled",
      { reason: "stop", stage: "tool", framesEmitted: 0 },
      { seq: 8, runId: "run-1" },
    ),
  );
  let snapshot = task.snapshot();
  assert.equal(snapshot.currentRun?.phase, "cancelled");
  assert.equal(snapshot.unresolvedOutcomes.length, 1);
  assert.equal(snapshot.unresolvedOutcomes[0]?.evidence.targetPath, "src/greeter.ts");

  task.apply(runStarted(9, "run-2", "After cancel"));
  task.apply(
    makeEvent(
      "run.blocked",
      { reason: "unresolved_side_effect", toolCallIds: ["tool-1"] },
      { seq: 10, runId: "run-2" },
    ),
  );
  snapshot = task.snapshot();
  assert.equal(snapshot.runs.length, 2);
  assert.equal(snapshot.runs[0]?.phase, "cancelled");
  assert.equal(snapshot.currentRun?.phase, "blocked");
  assert.equal(snapshot.unresolvedOutcomes.length, 1);

  task.apply(
    makeEvent(
      "tool.reconciled",
      {
        toolCallId: "tool-1",
        mode: "user_decision",
        resolution: "applied",
        evidence,
        decidedBy: "user",
        decisionId: "decision-1",
      },
      { seq: 11, runId: "run-1" },
    ),
  );
  task.apply(
    makeEvent(
      "run.unblocked",
      { reconciledToolCallIds: ["tool-1"] },
      { seq: 12, runId: "run-2" },
    ),
  );
  snapshot = task.snapshot();
  assert.equal(snapshot.unresolvedOutcomes.length, 0);
  assert.equal(snapshot.currentRun?.phase, "running");
});

test("a stale-base failure is exposed without a side effect", () => {
  const task = store();
  task.apply(runStarted(0, "run-1"));
  task.apply(toolProposed(1, "run-1"));
  task.apply(
    makeEvent(
      "tool.failed",
      {
        toolCallId: "tool-1",
        commandId: "command-1",
        toolName: "write",
        proposalHash: "b".repeat(64),
        error: {
          code: "STALE_BASE",
          message: "target bytes changed",
          retryable: false,
        },
        sideEffectPossible: false,
        stage: "preflight",
      },
      { seq: 2, runId: "run-1" },
    ),
  );
  const tool = task.snapshot().tools["tool-1"];
  assert.equal(tool?.phase, "failed");
  assert.equal(tool?.error?.code, "STALE_BASE");
  assert.equal(tool?.sideEffectPossible, false);
});

test("ephemeral deltas stream and clear when the durable message completes", () => {
  const task = store();
  task.apply(runStarted(0, "run-1"));
  task.apply(
    makeEvent(
      "provider.started",
      {
        providerId: "p",
        model: "m",
        requestHash: "e".repeat(64),
        promptBytes: 10,
        estimatedTokens: 3,
        messageCount: 1,
        toolsProvided: 3,
        iteration: 1,
      },
      { seq: 1, runId: "run-1" },
    ),
  );
  assert.equal(task.applyStream(streamFrame("Hello ", { frameSeq: 0 })), true);
  assert.equal(task.applyStream(streamFrame("world", { frameSeq: 1 })), true);
  assert.equal(task.snapshot().streams[0]?.text, "Hello world");
  task.apply(
    makeEvent(
      "provider.message_completed",
      {
        providerId: "p",
        model: "m",
        requestHash: "e".repeat(64),
        messageHash: "f".repeat(64),
        text: "Hello world",
        textBytes: 11,
        frameCount: 2,
        finishReason: "stop",
      },
      { seq: 2, runId: "run-1" },
    ),
  );
  assert.equal(task.snapshot().streams.length, 0);
});

test("an early ephemeral delta waits for provider.started instead of being lost", () => {
  const task = store();
  task.apply(runStarted(0, "run-1"));
  assert.equal(task.applyStream(streamFrame("early ", { frameSeq: 0 })), true);
  assert.equal(task.snapshot().streams.length, 0, "no stream is shown before the turn starts");
  task.apply(
    makeEvent(
      "provider.started",
      {
        providerId: "p",
        model: "m",
        requestHash: "e".repeat(64),
        promptBytes: 10,
        estimatedTokens: 3,
        messageCount: 1,
        toolsProvided: 3,
        iteration: 1,
      },
      { seq: 1, runId: "run-1" },
    ),
  );
  assert.equal(task.snapshot().streams[0]?.text, "early ");
  assert.equal(task.applyStream(streamFrame("delta", { frameSeq: 1 })), true);
  assert.equal(task.snapshot().streams[0]?.text, "early delta");
});

test("late run-scoped events cannot reopen a terminal run or create an approval", () => {
  const task = store();
  task.apply(runStarted(0, "run-1"));
  task.apply(makeEvent("run.completed", { turnsCompleted: 1 }, { seq: 1, runId: "run-1" }));
  task.apply(
    makeEvent(
      "run.blocked",
      { reason: "unresolved_side_effect", toolCallIds: ["tool-late"] },
      { seq: 2, runId: "run-1" },
    ),
  );
  task.apply(toolProposed(3, "run-1", "tool-late"));
  task.apply(approvalRequested(4, "run-1", "tool-late"));
  assert.equal(task.snapshot().currentRun?.phase, "completed");
  assert.equal(task.snapshot().pendingApprovals.length, 0);
  assert.equal(task.snapshot().tools["tool-late"], undefined);
  assert.equal(
    task.applyStream(streamFrame("late", { frameSeq: 0, runId: "run-1" })),
    false,
  );
  assert.equal(task.snapshot().streams.length, 0);
});

test("a foreign task row advances seq but is not displayed or applied to this task", () => {
  const task = store();
  task.apply(runStarted(0, "run-1"));
  task.apply(
    makeEvent("run.started", { objective: "Other task", policy }, { seq: 1, runId: "other-run", taskId: "other" }),
  );
  task.apply(runStarted(2, "run-2", "Mine"));
  const snapshot = task.snapshot();
  assert.equal(snapshot.lastSeq, 2);
  assert.equal(snapshot.runs.length, 2);
  assert.deepEqual(snapshot.visibleEvents.map(event => event.runId), ["run-1", "run-2"]);
});

test("unsupported versions and foreign projects are rejected", () => {
  const task = store();
  const badVersion = { ...runStarted(0, "run-1"), schemaVersion: "1.0.0" };
  assert.equal(task.apply(badVersion), "unsupported-version");
  const foreign = makeEvent("run.started", { objective: "x", policy }, { seq: 0, runId: "run-1", projectId: "other" });
  assert.equal(task.apply(foreign), "wrong-scope");
  assert.equal(task.snapshot().lastSeq, -1);
});

test("a malformed seq/canonRef or a run-scoped event without runId is rejected before commit", () => {
  const task = store();
  const mismatched = {
    ...runStarted(0, "run-1"),
    canonRef: { branchId: "main", rowIndex: 7 },
  };
  assert.equal(task.apply(mismatched as never), "invalid");
  const noRun = {
    ...runStarted(0, "run-1"),
    runId: null,
  };
  assert.equal(task.apply(noRun as never), "invalid");
  assert.equal(task.snapshot().lastSeq, -1);
  assert.equal(task.snapshot().rejected.length, 2);
});
