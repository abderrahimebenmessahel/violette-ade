import { test } from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AnomalyPanel,
  BoundFullBanner,
  CreateTaskDialog,
  MergeConfirmDialog,
  MergeOutcomePanel,
  MergePanel,
  MultiTaskApprovalCard,
  MultiTaskUnresolvedCard,
  TaskConsoleComponent,
  TaskHeader,
  TaskNotificationList,
  TaskSidebar,
  type TaskConsoleComponentProps,
} from "../src/browser/task-widgets";
import { TaskStore, type TaskSnapshot } from "../src/common/view-model";
import {
  buildApprovalCards,
  buildCreateTaskDialogView,
  buildMergeConfirmDialogView,
  buildMergeOutcomeView,
  buildMergePanelView,
  buildSidebarView,
  buildTaskBoundView,
  buildTaskConsoleView,
  buildTaskHeaderView,
  buildUnresolvedCards,
  createMergeConfirmation,
} from "../src/common/task-view-model";
import type {
  MergeOutcome,
  MultiTaskShellState,
  TaskNotification,
  TaskSummaryView,
} from "../src/common/tasks";
import {
  BASE_HEAD,
  EVIDENCE,
  PROJECT_ID,
  RUN_STARTED_PAYLOAD,
  TASK_HEAD,
  emptySnapshot,
  makeState,
  makeTask,
  makeTaskEvent,
} from "./task-fixtures";

function snapshotFrom(task: TaskSummaryView, events: ReturnType<typeof makeTaskEvent>[]): TaskSnapshot {
  const store = new TaskStore(PROJECT_ID, task.record.taskId);
  store.reset(-1);
  for (const event of events) store.apply(event);
  return store.snapshot();
}

function noopConsoleProps(
  overrides: Partial<TaskConsoleComponentProps>,
): TaskConsoleComponentProps {
  return {
    view: buildTaskConsoleView(null),
    createDialog: buildCreateTaskDialogView({
      open: false,
      title: "",
      project: null,
      tasks: [],
    }),
    onCreateTitleChange: () => undefined,
    onCreateSubmit: () => undefined,
    onCreateCancel: () => undefined,
    onSelectTask: () => undefined,
    onToggleArchived: () => undefined,
    onOpenCreate: () => undefined,
    onPauseTask: () => undefined,
    onResumeTask: () => undefined,
    onArchiveTask: () => undefined,
    onUnarchiveTask: () => undefined,
    onMergeOpen: () => undefined,
    onMergeConfirm: () => undefined,
    onMergeCancel: () => undefined,
    onMergeRefresh: () => undefined,
    onOpenTerminal: () => undefined,
    onCopyPath: () => undefined,
    onDecide: () => undefined,
    onResolve: () => undefined,
    onOpenReview: () => undefined,
    onStartRun: () => undefined,
    onDismissActionError: () => undefined,
    onDismissError: () => undefined,
    onOpenProject: () => undefined,
    ...overrides,
  };
}

function renderConsole(
  state: MultiTaskShellState | null,
  options: Parameters<typeof buildTaskConsoleView>[1] = {},
  overrides: Partial<TaskConsoleComponentProps> = {},
  createOverrides: {
    open?: boolean;
    title?: string;
    progress?: Parameters<typeof buildCreateTaskDialogView>[0]["progress"];
  } = {},
): string {
  const view = buildTaskConsoleView(state, options);
  const createDialog = buildCreateTaskDialogView({
    open: createOverrides.open ?? false,
    title: createOverrides.title ?? "",
    project: state?.project ?? null,
    baseHead: state?.baseHead ?? null,
    tasks: state?.tasks ?? [],
    limits: options.limits ?? state?.limits,
    progress: createOverrides.progress,
  });
  return renderToStaticMarkup(
    <TaskConsoleComponent
      {...noopConsoleProps(overrides)}
      view={view}
      createDialog={createDialog}
    />,
  );
}

function buttonTag(html: string, testId: string): string {
  const match = html.match(new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`));
  assert.ok(match !== null, `missing button ${testId}`);
  return match![0];
}

function buttonLabels(html: string): string[] {
  return Array.from(html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)).map(match =>
    match[1]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
  );
}

test("sidebar widget renders badges, unread dot, background running indicator, counters and collapsed archives", () => {
  const alpha = makeTask({
    taskId: "task-a",
    title: "Alpha task",
    lastActiveAt: "2026-12-18T11:00:00.000Z",
    unread: { unread: true },
  });
  const beta = makeTask({
    taskId: "task-b",
    title: "Beta task",
    lastActiveAt: "2026-12-18T10:00:00.000Z",
    counts: { activeRunId: "run-b", lastSeq: 1 },
  });
  const archived = makeTask({
    taskId: "task-z",
    title: "Archived task",
    state: "archived",
  });
  const state = makeState([alpha, beta, archived], { selectedTaskId: "task-a" });
  const collapsed = renderConsole(state);
  assert.match(collapsed, /data-testid="task-item-task-a"/);
  assert.match(collapsed, /data-badge="idle"/);
  assert.match(collapsed, /data-testid="unread-dot-task-a"/);
  assert.match(collapsed, /Alpha task/);
  assert.match(collapsed, new RegExp(alpha.record.branchName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(collapsed, /2026-12-18 11:00 UTC/);
  assert.match(collapsed, /data-testid="background-running-task-b"/);
  assert.match(collapsed, /data-testid="task-badge-task-b"/);
  assert.match(collapsed, /data-badge="running"/);
  assert.match(collapsed, /Active 2\/20/);
  assert.match(collapsed, /Live sidecars 2\/2/);
  assert.match(collapsed, /Total 3\/100/);
  assert.match(collapsed, /live limit reached/);
  assert.match(collapsed, /data-testid="archived-toggle"/);
  assert.match(collapsed, /Archived \(1\)/);
  assert.equal(collapsed.includes('data-testid="archived-task-list"'), false);
  assert.equal(collapsed.includes("task-item-task-z"), false);

  const expanded = renderConsole(state, { archivedExpanded: true });
  assert.match(expanded, /data-testid="archived-task-list"/);
  assert.match(expanded, /data-testid="task-item-task-z"/);
  assert.match(expanded, /data-read-only="true"/);
  assert.match(expanded, /data-testid="archived-readonly-task-z"/);
});

test("console renders empty, no-project, error, selection-missing and no-selection states", () => {
  const noProject = renderConsole(null);
  assert.match(noProject, /data-testid="mt-no-project"/);
  assert.match(noProject, /data-testid="tasks-empty"/);
  assert.equal(noProject.includes('data-testid="task-detail"'), false);

  const error = renderConsole(makeState([]), { error: "state refresh failed: boom" });
  assert.match(error, /data-testid="mt-error-banner"/);
  assert.match(error, /state refresh failed: boom/);
  assert.match(error, /data-testid="mt-empty-state"/);
  assert.match(error, /data-testid="mt-dismiss-error"/);

  const missing = renderConsole(makeState([makeTask()], { selectedTaskId: "task-gone" }));
  assert.match(missing, /data-testid="mt-no-selection"/);
  assert.match(missing, /selected task is not in the task list/i);

  const noSelection = renderConsole(makeState([makeTask()], { selectedTaskId: null }));
  assert.match(noSelection, /data-testid="mt-no-selection"/);
  assert.match(noSelection, /Select a task/i);
});

test("create task dialog shows branch and exact base commit, no editable slug, and progress states", () => {
  const existing = makeTask({ taskId: "task-a", title: "Alpha" });
  const state = makeState([existing], { selectedTaskId: "task-a" });
  const open = renderConsole(state, {}, {}, { open: true, title: "New task" });
  assert.match(open, /data-testid="create-task-dialog"/);
  assert.match(open, /data-testid="create-project-branch"[^>]*>main</);
  assert.match(open, new RegExp(`data-testid="create-base-commit"[^>]*>${BASE_HEAD}<`));
  assert.match(open, /data-testid="create-slug-note"/);
  assert.equal(open.includes("slug-input"), false);
  assert.equal((open.match(/<input/g) ?? []).length, 1);
  assert.equal(buttonTag(open, "create-submit").includes("disabled"), false);

  const unknownBase = renderConsole(
    makeState([existing], { selectedTaskId: "task-a", baseHead: null, project: { ...state.project!, baseHead: null } }),
    {},
    {},
    { open: true, title: "New task" },
  );
  assert.match(unknownBase, /data-testid="create-base-commit"[^>]*data-known="false"/);
  assert.match(unknownBase, /unknown — the host did not report/);
  assert.match(unknownBase, /data-testid="create-disabled-reason"/);
  assert.match(unknownBase, /exact base commit/i);
  assert.equal(buttonTag(unknownBase, "create-submit").includes("disabled"), true);

  const duplicate = renderConsole(state, {}, {}, { open: true, title: " alpha " });
  assert.match(duplicate, /data-testid="create-title-error"/);
  assert.match(duplicate, /already exists/i);
  assert.equal(buttonTag(duplicate, "create-submit").includes("disabled"), true);

  for (const [progress, attr, label] of [
    [{ kind: "creating_worktree", title: "New task" }, "creating_worktree", "Creating worktree…"],
    [{ kind: "starting_sidecar", title: "New task", taskId: "task-new" }, "starting_sidecar", "Starting sidecar…"],
    [
      {
        kind: "ready",
        title: "New task",
        taskId: "task-new",
        branchName: "violette/task-new",
        baseCommit: BASE_HEAD,
        worktreePath: "/w",
      },
      "ready",
      "Task ready",
    ],
  ] as const) {
    const html = renderConsole(state, {}, {}, { open: true, title: "New task", progress: progress as never });
    assert.match(html, new RegExp(`data-testid="create-progress"[^>]*data-progress="${attr}"`));
    assert.match(html, new RegExp(label.replace(/…/g, "…")));
  }
  const failed = renderConsole(
    state,
    {},
    {},
    {
      open: true,
      title: "New task",
      progress: {
        kind: "failed",
        title: "New task",
        reason: "TASK_STATE_CONFLICT: title or slug collision",
        taskCreated: false,
        taskId: null,
      },
    },
  );
  assert.match(failed, /data-progress="failed"/);
  assert.match(failed, /data-testid="create-failed-reason"/);
  assert.match(failed, /Failed: TASK_STATE_CONFLICT/);
});

test("header widget shows branch/base/worktree/run and disables actions by state", () => {
  const running = makeTask({
    taskId: "task-a",
    title: "Running task",
    counts: { activeRunId: "run-1", lastSeq: 1 },
  });
  const state = makeState([running], { selectedTaskId: "task-a" });
  const html = renderConsole(state);
  assert.match(html, /data-testid="task-header-branch"[^>]*>branch: violette\/task-a/);
  assert.match(html, new RegExp(`data-testid="task-header-base-commit"[^>]*>base commit: ${running.record.baseCommit}`));
  assert.match(html, /data-testid="task-header-worktree-path"/);
  assert.match(html, /data-testid="task-header-state"[^>]*>active</);
  assert.match(html, /data-testid="task-header-current-run"[^>]*>current run: run-1 \(active\)/);
  assert.equal(buttonTag(html, "task-action-pause").includes("disabled"), true);
  assert.match(buttonTag(html, "task-action-pause"), /title="Pause is available only while this task is idle/);
  assert.equal(buttonTag(html, "task-action-archive").includes("disabled"), true);
  assert.equal(buttonTag(html, "task-action-merge").includes("disabled"), false);
  assert.equal(buttonTag(html, "task-action-open-terminal").includes("disabled"), false);
  assert.equal(buttonTag(html, "copy-worktree-path").includes("disabled"), false);
  assert.match(html, /data-testid="task-header-badge"[^>]*data-badge="running"/);

  const cold = makeTask({ taskId: "task-c", title: "Cold task", slot: "cold" });
  const coldHtml = renderConsole(makeState([cold], { selectedTaskId: "task-c" }));
  assert.equal(buttonTag(coldHtml, "task-action-pause").includes("disabled"), true);
  assert.equal(buttonTag(coldHtml, "task-action-resume").includes("disabled"), false);

  const archived = makeTask({ taskId: "task-z", title: "Archived task", state: "archived" });
  const archivedHtml = renderConsole(makeState([archived], { selectedTaskId: "task-z" }));
  assert.match(archivedHtml, /data-testid="archived-readonly-banner"/);
  assert.equal(buttonTag(archivedHtml, "task-action-pause").includes("disabled"), true);
  assert.equal(buttonTag(archivedHtml, "task-action-resume").includes("disabled"), true);
  assert.equal(buttonTag(archivedHtml, "task-action-archive").includes("disabled"), true);
  assert.equal(buttonTag(archivedHtml, "task-action-merge").includes("disabled"), true);
  assert.equal(buttonTag(archivedHtml, "task-action-open-terminal").includes("disabled"), true);
  assert.equal(buttonTag(archivedHtml, "task-action-unarchive").includes("disabled"), false);
});

test("unavailable task widget shows anomaly, copy path and terminal, and no auto-repair", () => {
  const broken = makeTask({
    taskId: "task-a",
    title: "Broken task",
    conditions: ["worktree_missing", "worktree_dirty"],
    merge: { ready: false, reason: "worktree_invalid" },
  });
  const state = makeState([broken], { selectedTaskId: "task-a" });
  const html = renderConsole(state);
  assert.match(html, /data-testid="anomaly-panel"[^>]*data-unavailable="true"/);
  assert.match(html, /data-testid="anomaly-worktree_missing"/);
  assert.match(html, /data-testid="anomaly-worktree_dirty"/);
  assert.match(html, /Worktree is missing/);
  assert.match(html, /Dirty worktree/);
  assert.equal(buttonTag(html, "anomaly-copy-path").includes("disabled"), false);
  assert.equal(buttonTag(html, "anomaly-open-terminal").includes("disabled"), false);
  assert.match(buttonTag(html, "task-action-open-terminal").includes("disabled") ? "disabled" : "enabled", /enabled/);
  const labels = buttonLabels(html).join(" | ");
  assert.equal(/repair|recreate|reset|stash|clean/i.test(labels), false);
  assert.equal(html.includes("testid=\"anomaly-repair\""), false);
  assert.equal(html.includes("data-testid=\"start-refusal\""), true);
  assert.equal(buttonTag(html, "mt-start-run").includes("disabled"), true);
});

test("merge widgets show blocked reasons, exact-head confirmation, manual escape and no rewriting actions", () => {
  const ready = makeTask({ taskId: "task-a", title: "Ready task" });
  const state = makeState([ready], { selectedTaskId: "task-a" });
  const confirmation = createMergeConfirmation(ready)!;
  const confirmFlow = { kind: "confirm" as const, confirmation };
  const readyHtml = renderConsole(state, { mergeFlow: confirmFlow });
  assert.match(readyHtml, /data-testid="merge-panel"[^>]*data-status="ready"/);
  assert.match(readyHtml, new RegExp(`data-testid="merge-base-head"[^>]*>base head: ${BASE_HEAD}`));
  assert.match(readyHtml, new RegExp(`data-testid="merge-task-head"[^>]*>task head: ${TASK_HEAD}`));
  assert.match(readyHtml, /data-testid="merge-confirm-dialog"/);
  assert.match(readyHtml, new RegExp(`data-testid="merge-confirm-base-head"[^>]*>${BASE_HEAD}<`));
  assert.match(readyHtml, new RegExp(`data-testid="merge-confirm-task-head"[^>]*>${TASK_HEAD}<`));
  assert.match(readyHtml, /Merge violette\/task-a into main \(fast-forward only\)/);
  assert.equal(buttonTag(readyHtml, "merge-confirm-submit").includes("disabled"), false);
  assert.equal(buttonTag(readyHtml, "merge-confirm-cancel").includes("disabled"), false);
  const readyLabels = buttonLabels(readyHtml).join(" | ");
  assert.equal(/force|reset|rebase|conflict/i.test(readyLabels), false);

  for (const [reason, title, testId] of [
    ["dirty", "Dirty worktree", "merge-blocker-dirty"],
    ["active_run", "Active run", "merge-blocker-active_run"],
    ["unresolved_outcomes", "Unresolved outcomes", "merge-blocker-unresolved_outcomes"],
  ] as const) {
    const blockedTask = makeTask({
      taskId: "task-a",
      title: "Blocked task",
      merge: { ready: false, reason },
    });
    const blockedHtml = renderConsole(
      makeState([blockedTask], { selectedTaskId: "task-a" }),
    );
    assert.match(blockedHtml, /data-testid="merge-panel"[^>]*data-status="blocked"/);
    assert.match(blockedHtml, new RegExp(`data-testid="${testId}"`));
    assert.match(blockedHtml, new RegExp(title));
    assert.equal(blockedHtml.includes('data-testid="merge-open-confirm"'), false);
    assert.equal(buttonTag(blockedHtml, "task-action-merge").includes("disabled"), true);
  }

  const manualTask = makeTask({
    taskId: "task-a",
    title: "Diverged task",
    merge: { ready: false, reason: "manual_merge_required" },
  });
  const manualHtml = renderConsole(makeState([manualTask], { selectedTaskId: "task-a" }));
  assert.match(manualHtml, /data-testid="merge-panel"[^>]*data-status="manual_merge_required"/);
  assert.match(manualHtml, /data-testid="manual-merge-explanation"/);
  assert.match(manualHtml, /does not create a merge commit, rebase, force-update/i);
  assert.match(manualHtml, /data-testid="merge-terminal-escape"/);
  const manualLabels = buttonLabels(manualHtml).join(" | ");
  assert.equal(/force|reset|rebase/i.test(manualLabels), false);

  const manualOutcome: MergeOutcome = {
    kind: "manual_merge_required",
    taskId: "task-a",
    reason: "diverged",
    baseHead: BASE_HEAD,
    taskHead: TASK_HEAD,
  };
  const outcomeHtml = renderConsole(
    makeState([ready], { selectedTaskId: "task-a" }),
    { mergeFlow: { kind: "result", outcome: manualOutcome } },
  );
  assert.match(outcomeHtml, /data-testid="merge-outcome"[^>]*data-kind="manual_merge_required"/);
  assert.match(outcomeHtml, /data-testid="merge-outcome-terminal"/);
  assert.match(outcomeHtml, new RegExp(`base head: ${BASE_HEAD}`));
  assert.match(outcomeHtml, new RegExp(`task head: ${TASK_HEAD}`));

  const mismatchOutcome: MergeOutcome = {
    kind: "confirmation_mismatch",
    taskId: "task-a",
    expectedBaseHead: BASE_HEAD,
    actualBaseHead: "4".repeat(40),
    expectedTaskHead: TASK_HEAD,
    actualTaskHead: "5".repeat(40),
  };
  const mismatchHtml = renderConsole(
    makeState([ready], { selectedTaskId: "task-a" }),
    { mergeFlow: { kind: "result", outcome: mismatchOutcome } },
  );
  assert.match(mismatchHtml, /data-kind="confirmation_mismatch"/);
  assert.match(mismatchHtml, /data-testid="merge-mismatch-heads"/);
  assert.match(mismatchHtml, new RegExp(`actual base: ${"4".repeat(40)}`));
  assert.match(mismatchHtml, /Nothing was merged/);
});

test("bound-full widget lists idle pausable tasks and shows start refusal", () => {
  const a = makeTask({ taskId: "task-a", title: "Idle A", slot: "live" });
  const b = makeTask({
    taskId: "task-b",
    title: "Running B",
    slot: "live",
    counts: { activeRunId: "run-b", lastSeq: 1 },
  });
  const c = makeTask({ taskId: "task-c", title: "Cold C", slot: "cold" });
  const limits = { maxLiveSidecars: 2, maxActiveTasks: 20, maxTotalTasks: 100 };
  const state = makeState([a, b, c], { selectedTaskId: "task-c", limits });
  const html = renderConsole(state, { limits });
  assert.match(html, /data-testid="bound-full-banner"/);
  assert.match(html, /Live sidecar limit reached \(2\/2\)/);
  assert.match(html, /data-testid="pausable-task-task-a"/);
  assert.match(html, /data-testid="pause-idle-task-a"/);
  assert.match(html, /data-testid="busy-live-tasks"/);
  assert.match(html, /Running B/);
  assert.match(html, /data-testid="start-refusal"/);
  assert.match(html, /no run was queued/i);
  assert.match(html, /data-testid="mt-bound-at-task"/);
  assert.equal(buttonTag(html, "mt-start-run").includes("disabled"), true);

  const unsupported = renderConsole(state, { limits, pauseSupported: false }, { pauseSupported: false });
  assert.equal(unsupported.includes('data-testid="pause-idle-task-a"'), false);
  assert.match(unsupported, /Pause requires host support not present in this build/);

  const notFull = renderConsole(
    makeState([a], { selectedTaskId: "task-a", limits }),
    { limits },
  );
  assert.equal(notFull.includes('data-testid="bound-full-banner"'), false);
  assert.equal(buttonTag(notFull, "mt-start-run").includes("disabled"), true); // empty composer
});

test("approval and unresolved cards stay bound to the task and keep cancellation wording", () => {
  const taskA = makeTask({
    taskId: "task-a",
    title: "Task A",
    counts: { activeRunId: "run-1", pendingApprovalCount: 1, lastSeq: 2 },
  });
  const taskB = makeTask({
    taskId: "task-b",
    title: "Task B",
    counts: { pendingApprovalCount: 0, lastSeq: 0 },
  });
  const snapshotA = snapshotFrom(taskA, [
    makeTaskEvent("task-a", 0, { type: "run.started", runId: "run-1", payload: RUN_STARTED_PAYLOAD }),
    makeTaskEvent("task-a", 1, {
      type: "tool.proposed",
      runId: "run-1",
      payload: {
        toolCallId: "tool-1",
        providerToolCallId: "provider-tool-1",
        origin: "provider",
        toolName: "write",
        proposalHash: "b".repeat(64),
        proposalRef: "proposal-1",
        targetPath: "src/greeter.ts",
        baseContentHash: "a".repeat(64),
        argumentsBytes: 42,
      },
    }),
    makeTaskEvent("task-a", 2, {
      type: "tool.approval_requested",
      runId: "run-1",
      payload: { toolCallId: "tool-1", summary: "write src/greeter.ts" },
    }),
  ]);
  const state = makeState([taskA, taskB], { selectedTaskId: "task-a" });
  const html = renderConsole(state, {
    snapshots: taskId => (taskId === "task-a" ? snapshotA : undefined),
  });
  assert.match(html, /data-testid="mt-approval-task-a-tool-1"/);
  assert.match(html, /data-testid="approval-task-id"[^>]*>task: task-a/);
  assert.match(html, new RegExp(`data-testid="approval-proposal-hash"[^>]*>proposal: ${"b".repeat(64)}`));
  assert.match(html, new RegExp(`data-testid="approval-base-hash"[^>]*>base: ${"a".repeat(64)}`));
  assert.equal(buttonTag(html, "mt-approve-task-a-tool-1").includes("disabled"), false);
  assert.equal(buttonTag(html, "mt-deny-task-a-tool-1").includes("disabled"), false);
  assert.equal(html.includes("mt-approval-task-b"), false);

  // Direct card binding mismatch disables the decision and shows the reason.
  const cards = buildApprovalCards(taskA, snapshotA);
  const mismatched = renderToStaticMarkup(
    <MultiTaskApprovalCard
      approval={{ ...cards[0]!, bound: false, canDecide: false, mismatchReason: "Proposal hash changed" }}
      taskId="task-a"
      onDecide={() => undefined}
    />,
  );
  assert.match(mismatched, /data-bound="false"/);
  assert.match(mismatched, /data-testid="approval-mismatch"/);
  assert.match(mismatched, /Proposal hash changed/);
  assert.equal(buttonTag(mismatched, "mt-approve-task-a-tool-1").includes("disabled"), true);

  // Unresolved outcome panel for A with exact cancellation wording.
  const unresolvedTask = makeTask({
    taskId: "task-a",
    title: "Task A",
    counts: { activeRunId: "run-1", unresolvedOutcomeCount: 1, lastSeq: 5 },
  });
  const snapshotUnresolved = snapshotFrom(unresolvedTask, [
    makeTaskEvent("task-a", 0, { type: "run.started", runId: "run-1", payload: RUN_STARTED_PAYLOAD }),
    makeTaskEvent("task-a", 1, {
      type: "tool.proposed",
      runId: "run-1",
      payload: {
        toolCallId: "tool-1",
        providerToolCallId: "provider-tool-1",
        origin: "provider",
        toolName: "write",
        proposalHash: "b".repeat(64),
        proposalRef: "proposal-1",
        targetPath: "src/greeter.ts",
        baseContentHash: "a".repeat(64),
        argumentsBytes: 42,
      },
    }),
    makeTaskEvent("task-a", 2, {
      type: "tool.approval_requested",
      runId: "run-1",
      payload: { toolCallId: "tool-1", summary: "write" },
    }),
    makeTaskEvent("task-a", 3, {
      type: "tool.approved",
      runId: "run-1",
      payload: { toolCallId: "tool-1", approvalId: "approval-1", approvedBy: "user" },
    }),
    makeTaskEvent("task-a", 4, {
      type: "tool.started",
      runId: "run-1",
      payload: {
        toolCallId: "tool-1",
        toolName: "write",
        proposalHash: "b".repeat(64),
        targetPath: "src/greeter.ts",
        plannedPostContentHash: "c".repeat(64),
        preImageRef: `sha256:${"a".repeat(64)}`,
        tempFileName: ".tmp-1",
        raceDoctrine: "documented",
      },
    }),
    makeTaskEvent("task-a", 5, {
      type: "tool.outcome_unknown",
      runId: "run-1",
      payload: { toolCallId: "tool-1", evidence: EVIDENCE, reason: "app_closed" },
    }),
  ]);
  const unresolvedHtml = renderConsole(
    makeState([unresolvedTask, taskB], { selectedTaskId: "task-a" }),
    { snapshots: taskId => (taskId === "task-a" ? snapshotUnresolved : undefined) },
  );
  assert.match(unresolvedHtml, /data-testid="mt-unresolved-panel"[^>]*data-task-id="task-a"/);
  assert.match(unresolvedHtml, /data-testid="mt-unresolved-task-a-tool-1"/);
  assert.match(unresolvedHtml, /data-testid="mt-cancel-does-not-resolve"/);
  assert.match(unresolvedHtml, /does not resolve the unknown side effect/);
  assert.equal(unresolvedHtml.includes("mt-unresolved-task-b"), false);
  const unresolvedCards = buildUnresolvedCards(unresolvedTask, snapshotUnresolved);
  assert.equal(unresolvedCards.length, 1);
  assert.equal(unresolvedCards[0]!.cancellationWording.includes("does not resolve the unknown side effect"), true);
  const cardHtml = renderToStaticMarkup(
    <MultiTaskUnresolvedCard
      unresolved={unresolvedCards[0]!}
      taskId="task-a"
      onResolve={() => undefined}
      onOpenReview={() => undefined}
    />,
  );
  assert.match(cardHtml, /mt-resolve-applied-task-a-tool-1/);
  assert.match(cardHtml, /does not resolve the unknown side effect/);
});

test("a foreign snapshot or foreign event row is never rendered in the selected task", () => {
  const taskA = makeTask({ taskId: "task-a", title: "Task A", counts: { lastSeq: 1 } });
  const taskB = makeTask({ taskId: "task-b", title: "Task B", canonBranchId: "task-b" });
  const foreignSnapshot: TaskSnapshot = {
    ...emptySnapshot(PROJECT_ID, "task-b"),
    lastSeq: 0,
    visibleEvents: [
      makeTaskEvent("task-b", 0, {
        type: "user.message",
        payload: { text: "B SECRET PROMPT", textHash: "a".repeat(64), bytes: 15 },
      }),
    ],
  };
  const html = renderConsole(
    makeState([taskA, taskB], { selectedTaskId: "task-a", selectedSnapshot: foreignSnapshot }),
    { snapshots: () => undefined },
  );
  assert.equal(html.includes("B SECRET PROMPT"), false);
  assert.match(html, /data-testid="snapshot-mismatch"/);
  assert.match(html, /belongs to another task and is not displayed here/);
  assert.match(html, /data-testid="mt-empty-events"/);

  const mixedSnapshot: TaskSnapshot = {
    ...emptySnapshot(PROJECT_ID, "task-a"),
    lastSeq: 1,
    events: [
      makeTaskEvent("task-a", 0, {
        type: "user.message",
        payload: { text: "A visible prompt", textHash: "a".repeat(64), bytes: 16 },
      }),
      makeTaskEvent("task-a", 1, {
        type: "user.message",
        eventTaskId: "task-b",
        branchId: "task-b",
        payload: { text: "B foreign row", textHash: "a".repeat(64), bytes: 13 },
      }),
    ],
    visibleEvents: [
      makeTaskEvent("task-a", 0, {
        type: "user.message",
        payload: { text: "A visible prompt", textHash: "a".repeat(64), bytes: 16 },
      }),
      makeTaskEvent("task-a", 1, {
        type: "user.message",
        eventTaskId: "task-b",
        branchId: "task-b",
        payload: { text: "B foreign row", textHash: "a".repeat(64), bytes: 13 },
      }),
    ],
  };
  const mixedHtml = renderConsole(
    makeState([taskA, taskB], { selectedTaskId: "task-a" }),
    { snapshots: taskId => (taskId === "task-a" ? mixedSnapshot : undefined) },
  );
  assert.match(mixedHtml, /A visible prompt/);
  assert.equal(mixedHtml.includes("B foreign row"), false);
});

test("priority helper components render merge confirm/outcome and notifications directly", () => {
  const ready = makeTask({ taskId: "task-a", title: "Ready task" });
  const confirmation = createMergeConfirmation(ready)!;
  const dialog = buildMergeConfirmDialogView(ready, { kind: "confirm", confirmation })!;
  const dialogHtml = renderToStaticMarkup(
    <MergeConfirmDialog view={dialog} onConfirm={() => undefined} onCancel={() => undefined} />,
  );
  assert.match(dialogHtml, new RegExp(BASE_HEAD));
  assert.match(dialogHtml, new RegExp(TASK_HEAD));
  assert.equal(/force|reset|rebase/i.test(buttonLabels(dialogHtml).join(" | ")), false);

  const outcome = buildMergeOutcomeView({
    kind: "fast_forwarded",
    taskId: "task-a",
    baseBranch: "main",
    fromHead: BASE_HEAD,
    toHead: TASK_HEAD,
  });
  const outcomeHtml = renderToStaticMarkup(
    <MergeOutcomePanel view={outcome} onOpenTerminal={() => undefined} onRefresh={() => undefined} />,
  );
  assert.match(outcomeHtml, /data-kind="fast_forwarded"/);
  assert.match(outcomeHtml, /Fast-forwarded/);

  const notifications: TaskNotification[] = [
    { taskId: "task-a", title: "Sanitized title", kind: "approval_requested", at: "2026-12-18T10:00:00.000Z" },
  ];
  const notificationHtml = renderToStaticMarkup(
    <TaskNotificationList notifications={notifications} />,
  );
  assert.match(notificationHtml, /Task &quot;Sanitized title&quot; — approval_requested/);

  // Header-only and panel helpers render standalone too.
  const headerHtml = renderToStaticMarkup(
    <TaskHeader
      header={buildTaskHeaderView({ task: ready })}
      onPause={() => undefined}
      onResume={() => undefined}
      onArchive={() => undefined}
      onUnarchive={() => undefined}
      onMerge={() => undefined}
      onOpenTerminal={() => undefined}
      onCopyPath={() => undefined}
    />,
  );
  assert.match(headerHtml, /data-testid="task-header"/);
  const sidebarHtml = renderToStaticMarkup(
    <TaskSidebar
      view={buildSidebarView({ tasks: [ready], selectedTaskId: "task-a" })}
      onSelectTask={() => undefined}
      onToggleArchived={() => undefined}
      onCreateTask={() => undefined}
    />,
  );
  assert.match(sidebarHtml, /data-testid="task-sidebar"/);
  const anomalyHtml = renderToStaticMarkup(
    <AnomalyPanel
      view={{
        visible: true,
        unavailable: true,
        anomalies: [
          {
            condition: "worktree_moved",
            title: "Worktree moved",
            detail: "detail",
            severity: "error",
            blocksRun: true,
          },
        ],
        worktreePath: "C:/w",
        copyPathEnabled: true,
        terminalEnabled: true,
        autoRepairActions: [],
        explanation: "explanation",
      }}
      onCopyPath={() => undefined}
      onOpenTerminal={() => undefined}
    />,
  );
  assert.match(anomalyHtml, /data-testid="anomaly-worktree_moved"/);
  const boundHtml = renderToStaticMarkup(
    <BoundFullBanner view={buildTaskBoundView([ready], { maxLiveSidecars: 2, maxActiveTasks: 20, maxTotalTasks: 100 })} />,
  );
  assert.equal(boundHtml, "");
  const mergePanelHtml = renderToStaticMarkup(
    <MergePanel
      view={buildMergePanelView(ready, "main")}
      onOpenConfirm={() => undefined}
      onOpenTerminal={() => undefined}
    />,
  );
  assert.match(mergePanelHtml, /Ready for a fast-forward-only merge/);
});
