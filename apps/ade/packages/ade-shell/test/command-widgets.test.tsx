import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import type { CommandResultSummary } from "../src/common/contracts";
import {
  COMMAND_NO_AUTO_RETRY_WORDING,
  COMMAND_RECONCILIATION_HASH_WORDING,
  COMMAND_RECONCILIATION_WORDING,
  COMMAND_RISK_NOTICE,
  buildCommandApprovalCardView,
  buildCommandTranscriptView,
  type CommandProposalDetail,
  type CommandTranscriptView,
} from "../src/common/command-view-model";
import { CommandApprovalCard, CommandTranscriptCard } from "../src/browser/command-widgets";
import { TaskEvents } from "../src/browser/task-widgets";
import { TaskStore, type ToolView } from "../src/common/view-model";
import type { EventEnvelope, EventPayloads } from "../src/common/contracts";

const HASH = "b".repeat(64);
const REF = "c".repeat(64);

function detail(overrides: Partial<CommandProposalDetail> = {}): CommandProposalDetail {
  return {
    taskId: "task-a",
    toolCallId: "tool-1",
    proposalHash: HASH,
    toolName: "command",
    contractVersion: "2.1.0",
    normalizedArguments: { command: "echo hello", cwd: ".", timeoutMs: 120_000 },
    baseContentHash: null,
    createdAt: "2026-12-24T10:00:00.000Z",
    ...overrides,
  };
}

function commandSummary(overrides: Partial<CommandResultSummary> = {}): CommandResultSummary {
  const empty = { blob: null, totalBytes: 0, truncated: false };
  return {
    cwd: ".",
    timeoutMs: 120_000,
    shell: "cmd.exe",
    exitCode: 0,
    signal: null,
    durationMs: 12,
    timeout: false,
    termination: "exited",
    stdout: empty,
    stderr: empty,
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
    proposalRef: REF,
    baseContentHash: null,
    phase: "executing",
    proposedSeq: 1,
    ...overrides,
  };
}

function card(overrides: Partial<Parameters<typeof buildCommandApprovalCardView>[0]> = {}) {
  return buildCommandApprovalCardView({
    taskId: "task-a",
    approval: {
      toolCallId: "tool-1",
      proposalHash: HASH,
      proposalRef: REF,
      summary: "command (cwd: ., timeoutMs: 120000)",
      targetPath: ".",
      baseContentHash: null,
    },
    worktreePath: "C:\\work\\task-a",
    platform: "win32",
    state: { status: "verified", detail: detail() },
    ...overrides,
  });
}

test("command approval card renders the exact command verbatim with no truncation/HTML/markdown interpretation", () => {
  const command = `echo "<script>alert(1)</script>" **bold** && echo ${"x".repeat(300)}`;
  const view = card({
    state: {
      status: "verified",
      detail: detail({ normalizedArguments: { command, cwd: "sub", timeoutMs: 120_000 } }),
    },
  });
  const html = renderToStaticMarkup(
    <CommandApprovalCard approval={view} taskId="task-a" onDecide={() => undefined} />,
  );
  assert.match(html, /data-tool-name="command"/);
  assert.match(html, /data-proposal-integrity="verified"/);
  assert.equal(html.includes("<script>"), false);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("**bold**"));
  assert.ok(html.includes("x".repeat(300)));
  const textMatch = /<pre[^>]*data-testid="mt-command-text-task-a-tool-1"[^>]*>([\s\S]*?)<\/pre>/.exec(html);
  assert.ok(textMatch !== null);
  assert.equal(textMatch![1]!.includes("…"), false);
  assert.equal(textMatch![1]!.includes("..."), false);
  assert.ok(html.includes(COMMAND_RISK_NOTICE));
  assert.ok(html.includes("No sandbox:"));
  assert.ok(html.includes("No CPU/memory/disk/fork quotas:"));
  assert.ok(html.includes("C:\\work\\task-a\\sub"));
  assert.ok(html.includes("cmd.exe /d /s /c"));
  assert.ok(html.includes("120000 ms (maximum 600000 ms)"));
  assert.ok(html.includes("base: not applicable"));
  assert.ok(html.includes(HASH));
  const approve = /<button[^>]*data-testid="mt-approve-task-a-tool-1"[^>]*>/.exec(html);
  assert.ok(approve !== null);
  assert.equal(approve![0]!.includes("disabled"), false);
  const deny = /<button[^>]*data-testid="mt-deny-task-a-tool-1"[^>]*>/.exec(html);
  assert.ok(deny !== null);
  assert.equal(deny![0]!.includes("disabled"), false);
});

test("missing and mismatched proposal blobs disable Approve with typed codes while Deny stays possible", () => {
  for (const [state, code] of [
    [{ status: "missing", error: { code: "PROPOSAL_NOT_FOUND", message: "blob absent" } }, "PROPOSAL_NOT_FOUND"],
    [{ status: "hash_mismatch", error: { code: "PROPOSAL_HASH_MISMATCH", message: "hash changed" } }, "PROPOSAL_HASH_MISMATCH"],
  ] as const) {
    const view = card({ state: state as never });
    const html = renderToStaticMarkup(
      <CommandApprovalCard approval={view} taskId="task-a" onDecide={() => undefined} />,
    );
    assert.ok(html.includes(code));
    assert.equal(html.includes('data-testid="mt-command-text-task-a-tool-1"'), false);
    assert.match(html, new RegExp(`data-testid="mt-command-integrity-error-task-a-tool-1"[^>]*data-integrity-code="${code}"`));
    const approve = /<button[^>]*data-testid="mt-approve-task-a-tool-1"[^>]*>/.exec(html);
    assert.ok(approve !== null);
    assert.equal(approve![0]!.includes("disabled"), true, `${code} approve must be disabled`);
    const deny = /<button[^>]*data-testid="mt-deny-task-a-tool-1"[^>]*>/.exec(html);
    assert.ok(deny !== null);
    assert.equal(deny![0]!.includes("disabled"), false, "Deny remains possible for an unverifiable proposal");
  }
});

test("command transcript card renders non-zero exit, duration, termination, badges and excerpts", () => {
  const transcript = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "succeeded",
      approvedBy: "user",
      approvalId: "approval-1",
      command: commandSummary({ exitCode: 7, durationMs: 1234, termination: "exited", timeout: false }),
    }),
    proposal: {
      status: "verified",
      detail: detail(),
    },
    output: {
      stdout: { text: "out line", truncated: true, redacted: true },
      stderr: { text: "err line", truncated: false, redacted: false },
      loaded: true,
    },
    platform: "win32",
  });
  const html = renderToStaticMarkup(
    <CommandTranscriptCard transcript={transcript} taskId="task-a" onReconcile={() => undefined} />,
  );
  assert.match(html, /data-phase="succeeded"/);
  assert.match(html, /data-termination="exited"/);
  assert.match(html, /data-exit-code="7"/);
  assert.ok(html.includes("Exited 7"));
  assert.ok(html.includes("exit code: 7"));
  assert.ok(html.includes("duration: 1234 ms"));
  assert.ok(html.includes("out line"));
  assert.ok(html.includes("err line"));
  assert.ok(html.includes('data-badge="truncated"'));
  assert.ok(html.includes('data-badge="redacted"'));
  assert.equal(html.includes("committed"), false);
  assert.equal(html.includes("success"), false);
});

test("command transcript card shows live progress while running and omits it when cleared", () => {
  const live = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "executing",
      liveProgress: { stdout: "streaming out", stderr: "streaming err", truncated: false },
    }),
    proposal: { status: "verified", detail: detail() },
  });
  const liveHtml = renderToStaticMarkup(
    <CommandTranscriptCard transcript={live} taskId="task-a" onReconcile={() => undefined} />,
  );
  assert.ok(liveHtml.includes('data-testid="mt-command-live-task-a-tool-1"'));
  assert.ok(liveHtml.includes("streaming out"));
  assert.ok(liveHtml.includes("streaming err"));

  const done = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "succeeded",
      command: commandSummary(),
      liveProgress: null,
    }),
    proposal: { status: "verified", detail: detail() },
  });
  const doneHtml = renderToStaticMarkup(
    <CommandTranscriptCard transcript={done} taskId="task-a" onReconcile={() => undefined} />,
  );
  assert.equal(doneHtml.includes('data-testid="mt-command-live-task-a-tool-1"'), false);
});

test("command reconciliation panel uses design wording, cwd evidence, user-only actions and resolved state", () => {
  const evidence = {
    targetPath: "sub",
    baseContentHash: null,
    plannedPostContentHash: null,
    observedContentHash: null,
    tempPresent: false,
    preImageRef: null,
  };
  const unknown = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "outcome_unknown",
      unknownReason: "kill_failed",
      unknownEvidence: evidence,
    }),
    proposal: { status: "verified", detail: detail() },
    taskBlocked: true,
  });
  const html = renderToStaticMarkup(
    <CommandTranscriptCard transcript={unknown} taskId="task-a" onReconcile={() => undefined} />,
  );
  assert.ok(html.includes(COMMAND_RECONCILIATION_WORDING));
  assert.ok(html.includes(COMMAND_RECONCILIATION_HASH_WORDING));
  assert.ok(html.includes(COMMAND_NO_AUTO_RETRY_WORDING));
  assert.ok(html.includes("cwd evidence: sub"));
  assert.ok(html.includes("hash evidence applicable: false"));
  assert.ok(html.includes("Mark effects occurred"));
  assert.ok(html.includes("Mark no effects"));
  assert.ok(html.includes("Task mutating controls are disabled"));
  assert.ok(html.includes('data-testid="mt-command-mark-applied-task-a-tool-1"'));
  assert.ok(html.includes('data-testid="mt-command-mark-not-applied-task-a-tool-1"'));
  assert.equal(html.includes("auto-retry"), false);

  const reconciled = buildCommandTranscriptView({
    taskId: "task-a",
    tool: commandTool({
      phase: "reconciled",
      unknownReason: "kill_failed",
      unknownEvidence: evidence,
      reconciled: {
        mode: "user_decision",
        resolution: "applied",
        decidedBy: "user",
        decisionId: "decision-9",
        evidence,
      },
    }),
    proposal: { status: "verified", detail: detail() },
  });
  const reconciledHtml = renderToStaticMarkup(
    <CommandTranscriptCard
      transcript={reconciled}
      taskId="task-a"
      onReconcile={() => undefined}
    />,
  );
  assert.ok(reconciledHtml.includes('data-resolution="applied"'));
  assert.ok(reconciledHtml.includes("Reconciled: effects occurred (applied)"));
  assert.ok(reconciledHtml.includes("decided by user"));
  assert.ok(reconciledHtml.includes("decision-9"));
  assert.ok(reconciledHtml.includes(COMMAND_NO_AUTO_RETRY_WORDING));
});

function schema21Event<T extends EventEnvelope["type"]>(
  type: T,
  payload: EventPayloads[T],
  seq: number,
): EventEnvelope {
  return {
    schemaVersion: "2.1.0",
    eventId: `evt-${seq}`,
    commandId: null,
    seq,
    projectId: "project",
    taskId: "task-a",
    runId: "run-1",
    causationId: null,
    correlationId: null,
    timestamp: "2026-12-24T10:00:00.000Z",
    canonRef: { branchId: "task-a", rowIndex: seq },
    type,
    payload,
  } as unknown as EventEnvelope;
}

test("task transcript renders one command card and hides raw command tool event lines", () => {
  const store = new TaskStore("project", "task-a", "2.1.0");
  const events: EventEnvelope[] = [
    schema21Event(
      "run.started",
      {
        objective: "run",
        policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
      },
      0,
    ),
    schema21Event(
      "tool.proposed",
      {
        toolCallId: "tool-1",
        providerToolCallId: "p-1",
        origin: "provider",
        toolName: "command",
        proposalHash: HASH,
        proposalRef: REF,
        targetPath: ".",
        baseContentHash: null,
        argumentsBytes: 20,
      },
      1,
    ),
    schema21Event(
      "tool.approval_requested",
      {
        toolCallId: "tool-1",
        proposalHash: HASH,
        summary: "command (cwd: ., timeoutMs: 120000)",
        expiresAt: null,
      },
      2,
    ),
    schema21Event(
      "tool.approved",
      { toolCallId: "tool-1", proposalHash: HASH, approvalId: "approval-1", approvedBy: "user" },
      3,
    ),
    schema21Event(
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
      4,
    ),
    schema21Event(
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
        command: commandSummary({ exitCode: 1 }),
      },
      5,
    ),
  ];
  for (const item of events) assert.notEqual(store.apply(item), "invalid");
  const snapshot = store.snapshot();
  const transcript = buildCommandTranscriptView({
    taskId: "task-a",
    tool: snapshot.tools["tool-1"]!,
    proposal: { status: "verified", detail: detail() },
    platform: "win32",
  });
  const html = renderToStaticMarkup(
    <TaskEvents
      events={snapshot.visibleEvents}
      commandTranscripts={[transcript]}
      taskId="task-a"
      onReconcile={() => undefined}
    />,
  );
  assert.equal((html.match(/data-testid="mt-command-task-a-tool-1"/g) ?? []).length, 1);
  assert.ok(html.includes("Exited 1"));
  assert.equal(html.includes("mt-event-evt-1"), false);
  assert.equal(html.includes("mt-event-evt-5"), false);
  assert.ok(html.includes("mt-event-evt-0"));
});
