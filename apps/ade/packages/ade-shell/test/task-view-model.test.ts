import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BASE_COMMIT,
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
import {
  CANCEL_DOES_NOT_RESOLVE_WORDING,
  MANUAL_MERGE_EXPLANATION,
  MERGE_BLOCKER_COPY,
  TASK_CONDITION_COPY,
  badgeInfo,
  buildAnomalyPanelView,
  buildApprovalCards,
  buildCreateTaskDialogView,
  buildMergeConfirmDialogView,
  buildMergeOutcomeView,
  buildMergePanelView,
  buildSidebarView,
  buildTaskBoundView,
  buildTaskConsoleView,
  buildTaskCounters,
  buildTaskHeaderView,
  buildTaskNotificationIfDue,
  buildToolDecisionInput,
  buildUnresolvedCards,
  checkStartRunAllowed,
  classifyTaskEvent,
  createMergeConfirmation,
  createProgressLabel,
  deriveTaskBadge,
  isEventForTask,
  isMultiTaskShellState,
  isTaskUnavailable,
  markViewedThroughSeq,
  mergeBlockerView,
  sanitizeFailureReason,
  sanitizeTaskTitle,
  scopeSnapshotToTask,
  taskNotificationMessage,
  taskScopedEvents,
  validateCreateTaskTitle,
  verifyApprovalBinding,
} from "../src/common/task-view-model";
import type { TaskSnapshot } from "../src/common/view-model";
import type { TaskSummaryView, ToolApprovalView } from "../src/common/tasks";

function withSnapshot(
  task: TaskSummaryView,
  events: Array<ReturnType<typeof makeTaskEvent>>,
): TaskSnapshot {
  // Build a minimal snapshot matching the task with pending/unresolved derived
  // from a real store-like state for view-model tests.
  const approvalEvent = events.find(event => event.type === "tool.approval_requested");
  const unresolvedEvent = events.find(event => event.type === "tool.outcome_unknown");
  const lastSeq = events.length === 0 ? -1 : events[events.length - 1]!.seq;
  const pendingApprovals =
    approvalEvent !== undefined
      ? [
          {
            toolCallId: String((approvalEvent.payload as { toolCallId: string }).toolCallId),
            runId: approvalEvent.runId ?? "run-1",
            proposalHash: "b".repeat(64),
            summary: "write src/greeter.ts",
            targetPath: "src/greeter.ts",
            toolName: "write" as const,
            baseContentHash: "a".repeat(64),
            expiresAt: null,
            requestedSeq: approvalEvent.seq,
          },
        ]
      : [];
  const unresolvedOutcomes =
    unresolvedEvent !== undefined
      ? [
          {
            toolCallId: String((unresolvedEvent.payload as { toolCallId: string }).toolCallId),
            runId: unresolvedEvent.runId ?? "run-1",
            proposalHash: "b".repeat(64),
            reason: "app_closed",
            evidence: EVIDENCE,
            unknownSeq: unresolvedEvent.seq,
          },
        ]
      : [];
  return {
    ...emptySnapshot(task.record ? PROJECT_ID : PROJECT_ID, task.record.taskId),
    lastSeq,
    events,
    visibleEvents: events,
    pendingApprovals,
    unresolvedOutcomes,
    currentRun:
      events.length === 0
        ? null
        : {
            runId: events[0]!.runId ?? "run-1",
            objective: "Do the thing",
            startedAt: events[0]!.timestamp,
            phase: "running",
            turnsCompleted: null,
            cancelStage: null,
            error: null,
            lastSeq,
          },
  };
}

test("state badges cover every required badge and priority", () => {
  assert.equal(deriveTaskBadge(makeTask()).badge, "idle");
  assert.equal(deriveTaskBadge(makeTask({ slot: "starting" })).badge, "starting");
  assert.equal(
    deriveTaskBadge(makeTask({ counts: { activeRunId: "run-1" } })).badge,
    "running",
  );
  assert.equal(
    deriveTaskBadge(makeTask({ counts: { pendingApprovalCount: 1 } })).badge,
    "awaiting_approval",
  );
  assert.equal(
    deriveTaskBadge(makeTask({ counts: { unresolvedOutcomeCount: 1 } })).badge,
    "unresolved",
  );
  assert.equal(deriveTaskBadge(makeTask({ slot: "cold" })).badge, "paused");
  assert.equal(
    deriveTaskBadge(makeTask({ conditions: ["worktree_missing"] })).badge,
    "unavailable",
  );
  assert.equal(deriveTaskBadge(makeTask({ state: "archived" })).badge, "archived");

  const running = makeTask({ counts: { activeRunId: "run-1", lastSeq: 1 } });
  const blockedSnapshot = withSnapshot(running, [
    makeTaskEvent(running.record.taskId, 0, {
      type: "run.started",
      runId: "run-1",
      payload: RUN_STARTED_PAYLOAD,
    }),
    makeTaskEvent(running.record.taskId, 1, {
      type: "run.blocked",
      runId: "run-1",
      payload: { toolCallIds: ["tool-1"] },
    }),
  ]);
  blockedSnapshot.currentRun = { ...blockedSnapshot.currentRun!, phase: "blocked" };
  assert.equal(deriveTaskBadge(running, blockedSnapshot).badge, "blocked");

  const completedTask = makeTask();
  const completedSnapshot = withSnapshot(completedTask, [
    makeTaskEvent(completedTask.record.taskId, 0, {
      type: "run.started",
      runId: "run-1",
      payload: RUN_STARTED_PAYLOAD,
    }),
    makeTaskEvent(completedTask.record.taskId, 1, {
      type: "run.completed",
      runId: "run-1",
      payload: { turnsCompleted: 1 },
    }),
  ]);
  completedSnapshot.currentRun = {
    ...completedSnapshot.currentRun!,
    phase: "completed",
  };
  assert.equal(deriveTaskBadge(completedTask, completedSnapshot).badge, "completed");

  assert.equal(
    deriveTaskBadge(
      makeTask({ conditions: ["worktree_missing"], counts: { pendingApprovalCount: 1 } }),
    ).badge,
    "unavailable",
  );
  assert.equal(
    deriveTaskBadge(
      makeTask({ counts: { unresolvedOutcomeCount: 1, pendingApprovalCount: 1 } }),
    ).badge,
    "unresolved",
  );
  assert.equal(badgeInfo("awaiting_approval").label, "Awaiting approval");
  assert.equal(badgeInfo("unavailable").label, "Unavailable");
  assert.equal(isTaskUnavailable(makeTask({ conditions: ["worktree_dirty"] })), false);
  assert.equal(isTaskUnavailable(makeTask({ conditions: ["worktree_moved"] })), true);
});

test("sidebar lists active tasks with badges, unread dots, background runs and collapsed archives", () => {
  const older = makeTask({
    taskId: "task-a",
    title: "Older task",
    lastActiveAt: "2026-12-18T09:00:00.000Z",
    counts: { activeRunId: "run-a", lastSeq: 1 },
  });
  const newer = makeTask({
    taskId: "task-b",
    title: "Newer task",
    lastActiveAt: "2026-12-18T11:00:00.000Z",
    unread: { unread: true },
  });
  const archived = makeTask({
    taskId: "task-c",
    title: "Archived task",
    state: "archived",
  });
  const view = buildSidebarView({
    tasks: [older, newer, archived],
    selectedTaskId: "task-b",
    archivedExpanded: false,
  });
  assert.deepEqual(
    view.active.map(item => item.taskId),
    ["task-b", "task-a"],
  );
  assert.equal(view.archivedExpanded, false);
  assert.equal(view.archivedCount, 1);
  assert.equal(view.archived[0]?.readOnly, true);
  assert.equal(view.archived[0]?.badge, "archived");
  assert.equal(view.archived[0]?.branchName, archived.record.branchName);
  assert.equal(view.active[0]?.unread, true);
  assert.equal(view.active[1]?.unread, false);
  assert.equal(view.active[1]?.running, true);
  assert.equal(view.active[1]?.backgroundRunning, true);
  assert.equal(view.active[0]?.backgroundRunning, false);
  assert.equal(view.active[0]?.lastActivityLabel, "2026-12-18 11:00 UTC");
  assert.equal(view.counters.activeTasks, 2);
  assert.equal(view.counters.liveSidecars, 2);
  assert.equal(view.counters.archivedTasks, 1);
  assert.match(view.counters.indicator, /Active 2\/20/);
  assert.match(view.counters.indicator, /Live sidecars 2\/2/);
  assert.equal(view.counters.liveLimitReached, true);
  assert.equal(view.emptyActive, false);
  assert.equal(view.emptyAll, false);
});

test("sidebar renders empty states for no tasks and no project data", () => {
  const empty = buildSidebarView({ tasks: [], selectedTaskId: null });
  assert.equal(empty.emptyAll, true);
  assert.equal(empty.emptyActive, true);
  assert.equal(empty.counters.activeTasks, 0);
  assert.equal(empty.counters.liveSidecars, 0);

  const consoleView = buildTaskConsoleView(null);
  assert.equal(consoleView.project, null);
  assert.equal(consoleView.selected, null);
  assert.equal(consoleView.sidebar.emptyAll, true);
  assert.equal(consoleView.error, null);
});

test("create-task validation refuses duplicates and limits; slug is generated, not editable", () => {
  const existing = makeTask({ taskId: "task-a", title: "Fix login bug" });
  assert.equal(validateCreateTaskTitle("", [existing]).ok, false);
  assert.match(validateCreateTaskTitle("", [existing]).error ?? "", /required/i);
  assert.equal(validateCreateTaskTitle("x".repeat(121), [existing]).ok, false);
  assert.equal(validateCreateTaskTitle("  fix   LOGIN bug ", [existing]).ok, false);
  assert.match(validateCreateTaskTitle("Fix login bug", [existing]).error ?? "", /already exists/i);
  assert.equal(validateCreateTaskTitle("Fix login bug 2", [existing]).ok, true);

  const activeAtLimit = Array.from({ length: 20 }, (_, index) =>
    makeTask({ taskId: `task-${index}`, title: `Task ${index}` }),
  );
  const limitError = validateCreateTaskTitle("Another", activeAtLimit);
  assert.equal(limitError.ok, false);
  assert.match(limitError.error ?? "", /Active task limit reached \(20 of 20\)/);

  const totalAtLimit = Array.from({ length: 100 }, (_, index) =>
    makeTask({
      taskId: `task-${index}`,
      title: `Task ${index}`,
      state: index < 10 ? "active" : "archived",
    }),
  );
  const totalError = validateCreateTaskTitle("Another", totalAtLimit);
  assert.equal(totalError.ok, false);
  assert.match(totalError.error ?? "", /Task limit reached \(100 of 100\)/);

  const dialog = buildCreateTaskDialogView({
    open: true,
    title: "New work",
    project: makeState([]).project,
    baseHead: BASE_HEAD,
    tasks: [existing],
    progress: { kind: "idle" },
  });
  assert.equal(dialog.open, true);
  assert.equal(dialog.projectBranch, "main");
  assert.equal(dialog.baseCommit, BASE_HEAD);
  assert.equal(dialog.baseCommitKnown, true);
  assert.equal(dialog.slugEditable, false);
  assert.match(dialog.slugNote, /not user-editable/i);
  assert.equal(dialog.canSubmit, true);

  const unknownBase = buildCreateTaskDialogView({
    open: true,
    title: "New work",
    project: { ...makeState([]).project!, baseHead: null },
    tasks: [],
  });
  assert.equal(unknownBase.baseCommitKnown, false);
  assert.equal(unknownBase.canSubmit, false);
  assert.match(unknownBase.canSubmit === false ? unknownBase.submitDisabledReason ?? "" : "", /exact base commit/i);

  assert.equal(createProgressLabel({ kind: "creating_worktree", title: "x" }), "Creating worktree…");
  assert.equal(createProgressLabel({ kind: "starting_sidecar", title: "x", taskId: "t" }), "Starting sidecar…");
  assert.equal(createProgressLabel({ kind: "ready", title: "x", taskId: "t", branchName: "violette/t", baseCommit: BASE_COMMIT, worktreePath: "/w" }), "Task ready");
  assert.ok(createProgressLabel({ kind: "failed", title: "x", reason: "boom", taskCreated: false, taskId: null })?.startsWith("Failed: boom"));
});

test("failure sanitization strips paths and stack frames and maps known codes", () => {
  const error = new Error(
    "Worktree add failed at C:\\Users\\alice\\secret\\project\\file.txt\n    at spawn (C:\\x\\y.js:1:2)",
  );
  const sanitized = sanitizeFailureReason(error);
  assert.equal(sanitized.includes("C:\\Users"), false);
  assert.equal(sanitized.includes("at spawn"), false);
  assert.ok(sanitized.length <= 220);
  assert.match(sanitized, /Worktree add failed/);
  assert.match(sanitizeFailureReason({ code: "TASK_CONCURRENCY_LIMIT", message: "x" }), /no run was queued/i);
  assert.match(sanitizeFailureReason({ code: "TASK_LIMIT_REACHED", message: "x" }), /limit reached/i);
  assert.match(sanitizeFailureReason({ code: "TASK_STATE_CONFLICT", message: "x" }), /title or slug collision/i);
  assert.equal(sanitizeFailureReason({ code: "E_NOPE", message: "failed on /home/alice/secret/file.ts" }).includes("/home/alice"), false);
});

test("task header shows branch, base, worktree, run, state and action gating", () => {
  const idle = makeTask({ counts: { lastSeq: 2, pendingApprovalCount: 0 } });
  const header = buildTaskHeaderView({ task: idle, snapshot: null });
  assert.equal(header.branchName, idle.record.branchName);
  assert.equal(header.baseCommit, BASE_COMMIT);
  assert.equal(header.worktreePath, idle.record.worktreePath);
  assert.equal(header.worktreePathCopyable, true);
  assert.equal(header.badge, "idle");
  assert.equal(header.actions.pause.enabled, true);
  assert.equal(header.actions.resume.enabled, false);
  assert.equal(header.actions.archive.enabled, true);
  assert.equal(header.actions.merge.enabled, true);
  assert.equal(header.actions.openTerminal.enabled, true);

  const running = makeTask({ counts: { activeRunId: "run-1" } });
  const runningHeader = buildTaskHeaderView({ task: running });
  assert.equal(runningHeader.actions.pause.enabled, false);
  assert.match(runningHeader.actions.pause.reason ?? "", /only while this task is idle/i);
  assert.equal(runningHeader.actions.archive.enabled, false);
  assert.match(runningHeader.actions.archive.reason ?? "", /active run/i);
  assert.equal(runningHeader.currentRun?.runId, "run-1");
  assert.equal(runningHeader.currentRun?.active, true);

  const cold = makeTask({ slot: "cold", sidecarPid: null });
  const coldHeader = buildTaskHeaderView({ task: cold });
  assert.equal(coldHeader.badge, "paused");
  assert.equal(coldHeader.actions.pause.enabled, false);
  assert.equal(coldHeader.actions.resume.enabled, true);

  const unsupported = buildTaskHeaderView({ task: idle, pauseSupported: false });
  assert.equal(unsupported.actions.pause.enabled, false);
  assert.match(unsupported.actions.pause.reason ?? "", /does not expose an idle-task pause operation/i);

  const archived = makeTask({ state: "archived" });
  const archivedHeader = buildTaskHeaderView({ task: archived });
  assert.equal(archivedHeader.archivedReadOnly, true);
  assert.equal(archivedHeader.actions.pause.enabled, false);
  assert.equal(archivedHeader.actions.resume.enabled, false);
  assert.equal(archivedHeader.actions.archive.enabled, false);
  assert.equal(archivedHeader.actions.merge.enabled, false);
  assert.equal(archivedHeader.actions.openTerminal.enabled, false);
  assert.equal(archivedHeader.actions.unarchive.enabled, true);

  const brokenArchived = makeTask({ state: "archived", conditions: ["worktree_missing"] });
  assert.equal(buildTaskHeaderView({ task: brokenArchived }).actions.unarchive.enabled, false);

  const unavailable = makeTask({
    conditions: ["worktree_moved"],
    merge: { ready: false, reason: "worktree_invalid" },
  });
  const unavailableHeader = buildTaskHeaderView({ task: unavailable });
  assert.equal(unavailableHeader.actions.openTerminal.enabled, true);
  assert.equal(unavailableHeader.actions.copyPath.enabled, true);
  assert.equal(unavailableHeader.actions.merge.enabled, false);

  const dirty = makeTask({ conditions: ["worktree_dirty"] });
  const dirtyHeader = buildTaskHeaderView({ task: dirty });
  assert.equal(dirtyHeader.actions.archive.enabled, true);
  assert.equal(dirtyHeader.actions.merge.enabled, true);
  assert.equal(dirtyHeader.anomalies[0]?.condition, "worktree_dirty");
});

test("anomaly panel reports missing/moved/dirty anomalies with copy + terminal and no auto-repair", () => {
  const dirty = makeTask({ conditions: ["worktree_dirty"] });
  const dirtyPanel = buildAnomalyPanelView(dirty);
  assert.equal(dirtyPanel.visible, true);
  assert.equal(dirtyPanel.unavailable, false);
  assert.equal(dirtyPanel.anomalies[0]?.title, TASK_CONDITION_COPY.worktree_dirty.title);
  assert.match(dirtyPanel.anomalies[0]?.detail ?? "", /blocks merge/i);
  assert.equal(dirtyPanel.copyPathEnabled, true);
  assert.equal(dirtyPanel.terminalEnabled, true);
  assert.deepEqual(dirtyPanel.autoRepairActions, []);

  for (const condition of ["worktree_missing", "worktree_moved", "branch_mismatch"] as const) {
    const task = makeTask({ conditions: [condition] });
    const panel = buildAnomalyPanelView(task);
    assert.equal(panel.unavailable, true);
    assert.ok(panel.anomalies.some(item => item.condition === condition));
    assert.equal(panel.copyPathEnabled, true);
    assert.equal(panel.terminalEnabled, true);
    assert.match(panel.explanation, /does not repair, reset, stash, or recreate/i);
  }
});

test("merge readiness exposes explicit blockers and manual merge copy", () => {
  const reasons = ["dirty", "active_run", "unresolved_outcomes"] as const;
  for (const reason of reasons) {
    const task = makeTask({ merge: { ready: false, reason } });
    const panel = buildMergePanelView(task, "main");
    assert.equal(panel.status, "blocked");
    assert.equal(panel.ready, false);
    assert.equal(panel.blockers[0]?.reason, reason);
    assert.match(panel.blockedExplanation ?? "", new RegExp(MERGE_BLOCKER_COPY[reason].title, "i"));
    assert.equal(createMergeConfirmation(task), null);
  }
  assert.equal(MERGE_BLOCKER_COPY.dirty.title, "Dirty worktree");
  assert.equal(MERGE_BLOCKER_COPY.active_run.title, "Active run");
  assert.equal(MERGE_BLOCKER_COPY.unresolved_outcomes.title, "Unresolved outcomes");
  assert.match(MERGE_BLOCKER_COPY.unresolved_outcomes.explanation, /does not resolve the unknown side effect/i);

  const manual = makeTask({ merge: { ready: false, reason: "manual_merge_required" } });
  const manualPanel = buildMergePanelView(manual, "main");
  assert.equal(manualPanel.status, "manual_merge_required");
  assert.equal(manualPanel.showTerminalEscape, true);
  assert.equal(manualPanel.manualMergeExplanation, MANUAL_MERGE_EXPLANATION);
  assert.match(MANUAL_MERGE_EXPLANATION, /does not create a merge commit, rebase, force-update/i);
  assert.equal(manualPanel.offeredOperations.join(","), "fast_forward_only");

  const ready = makeTask();
  const readyPanel = buildMergePanelView(ready, "main");
  assert.equal(readyPanel.status, "ready");
  assert.equal(readyPanel.blockers.length, 0);
  assert.equal(readyPanel.baseHead, BASE_HEAD);
  assert.equal(readyPanel.taskHead, TASK_HEAD);
  assert.equal(readyPanel.canOpenConfirm, true);
  const confirmation = createMergeConfirmation(ready);
  assert.deepEqual(confirmation, {
    taskId: ready.record.taskId,
    baseBranch: "main",
    expectedBaseHead: BASE_HEAD,
    expectedTaskHead: TASK_HEAD,
    confirmed: true,
  });

  const dialog = buildMergeConfirmDialogView(ready, {
    kind: "confirm",
    confirmation: confirmation!,
  });
  assert.ok(dialog !== null);
  assert.equal(dialog!.open, true);
  assert.equal(dialog!.expectedBaseHead, BASE_HEAD);
  assert.equal(dialog!.expectedTaskHead, TASK_HEAD);
  assert.equal(dialog!.headRows[0]?.value, BASE_HEAD);
  assert.equal(dialog!.headRows[1]?.value, TASK_HEAD);
  assert.equal(dialog!.confirmLabel, "Merge (fast-forward only)");
  assert.equal(dialog!.canConfirm, true);
  assert.equal(
    buildMergeConfirmDialogView(ready, { kind: "submitting", confirmation: confirmation! })?.canConfirm,
    false,
  );

  const blocked = mergeBlockerView("base_dirty", "index.lock");
  assert.equal(blocked.detail, "index.lock");
});

test("merge outcomes render manual escape, stale confirmation mismatch, and fast-forward copy", () => {
  const ff = buildMergeOutcomeView({
    kind: "fast_forwarded",
    taskId: "t",
    baseBranch: "main",
    fromHead: BASE_HEAD,
    toHead: TASK_HEAD,
  });
  assert.equal(ff.title, "Fast-forwarded");
  assert.match(ff.detail, new RegExp(TASK_HEAD));

  const manual = buildMergeOutcomeView({
    kind: "manual_merge_required",
    taskId: "t",
    reason: "diverged",
    baseHead: BASE_HEAD,
    taskHead: TASK_HEAD,
  });
  assert.equal(manual.showTerminalEscape, true);
  assert.match(manual.detail, /conflict auto-resolution|auto-resolve conflicts/i);
  assert.equal(manual.manualMerge?.baseHead, BASE_HEAD);
  assert.equal(manual.manualMerge?.taskHead, TASK_HEAD);

  const mismatch = buildMergeOutcomeView({
    kind: "confirmation_mismatch",
    taskId: "t",
    expectedBaseHead: BASE_HEAD,
    actualBaseHead: "4".repeat(40),
    expectedTaskHead: TASK_HEAD,
    actualTaskHead: "5".repeat(40),
  });
  assert.equal(mismatch.canRetryAfterRefresh, true);
  assert.equal(mismatch.mismatch?.actualBaseHead, "4".repeat(40));
  assert.match(mismatch.detail, /Nothing was merged/i);

  const blocked = buildMergeOutcomeView({
    kind: "blocked",
    taskId: "t",
    reason: "dirty",
  });
  assert.equal(blocked.blocked?.reason, "dirty");
  assert.equal(blocked.showTerminalEscape, false);
});

test("bound-full view lists pausable idle tasks and refuses new starts with no queue", () => {
  const a = makeTask({ taskId: "task-a", title: "Idle A", slot: "live" });
  const b = makeTask({
    taskId: "task-b",
    title: "Running B",
    slot: "live",
    counts: { activeRunId: "run-b", lastSeq: 1 },
  });
  const c = makeTask({ taskId: "task-c", title: "Cold C", slot: "cold" });
  const limits = { maxLiveSidecars: 2, maxActiveTasks: 20, maxTotalTasks: 100 };
  const bound = buildTaskBoundView([a, b, c], limits);
  assert.equal(bound.full, true);
  assert.equal(bound.liveSidecars, 2);
  assert.deepEqual(bound.pausableIdleTasks.map(task => task.taskId), ["task-a"]);
  assert.deepEqual(bound.busyTasks.map(task => task.taskId), ["task-b"]);
  assert.match(bound.message ?? "", /Live sidecar limit reached \(2\/2\)/);
  assert.match(bound.message ?? "", /no run is queued/i);
  assert.match(bound.message ?? "", /Idle A/);
  assert.match(bound.message ?? "", /Running B/);

  const gateC = checkStartRunAllowed({ task: c, tasks: [a, b, c], limits });
  assert.equal(gateC.allowed, false);
  assert.equal(gateC.boundFull, true);
  assert.match(gateC.reason ?? "", /no run was queued/i);
  assert.match(gateC.reason ?? "", /Idle A/);

  const gateA = checkStartRunAllowed({ task: a, tasks: [a, b, c], limits });
  assert.equal(gateA.allowed, true);

  const gateArchived = checkStartRunAllowed({
    task: makeTask({ taskId: "task-d", state: "archived" }),
    tasks: [a, b, c],
    limits,
  });
  assert.equal(gateArchived.allowed, false);
  assert.match(gateArchived.reason ?? "", /read-only/i);

  const gateUnavailable = checkStartRunAllowed({
    task: makeTask({ taskId: "task-e", slot: "live", conditions: ["worktree_missing"] }),
    tasks: [a, b, c],
    limits,
  });
  assert.equal(gateUnavailable.allowed, false);
  assert.match(gateUnavailable.reason ?? "", /unavailable/i);
  assert.match(gateUnavailable.reason ?? "", /nothing is repaired automatically/i);

  const counters = buildTaskCounters([a, b, c], limits);
  assert.equal(counters.limitsSource, "host");
  assert.equal(counters.liveLimitReached, true);
  const defaults = buildTaskCounters([a]);
  assert.equal(defaults.limitsSource, "default");
  assert.equal(defaults.limits.maxLiveSidecars, 2);
});

test("notifications use only sanitized task title and event category", () => {
  const task = makeTask({
    taskId: "task-a",
    title: "Fix\tlogin\nbug with a very long title that goes past the display bound " + "x".repeat(80),
  });
  const approvalEvent = makeTaskEvent("task-a", 3, {
    type: "tool.approval_requested",
    payload: { toolCallId: "tool-1", summary: "SECRET prompt and file content must not leak" },
  });
  assert.equal(classifyTaskEvent(approvalEvent), "approval_requested");
  assert.equal(
    classifyTaskEvent(
      makeTaskEvent("task-a", 4, { type: "run.blocked", payload: { toolCallIds: ["t"] } }),
    ),
    "run_blocked",
  );
  assert.equal(
    classifyTaskEvent(
      makeTaskEvent("task-a", 5, {
        type: "tool.outcome_unknown",
        payload: { toolCallId: "t", reason: "x", evidence: EVIDENCE },
      }),
    ),
    "run_blocked",
  );
  assert.equal(
    classifyTaskEvent(
      makeTaskEvent("task-a", 6, {
        type: "run.failed",
        payload: { error: { code: "INTERNAL_ERROR", message: "x", retryable: false } },
      }),
    ),
    "run_interrupted",
  );
  assert.equal(
    classifyTaskEvent(
      makeTaskEvent("task-a", 7, { type: "run.completed", payload: { turnsCompleted: 1 } }),
    ),
    "run_finished",
  );
  assert.equal(classifyTaskEvent(makeTaskEvent("task-a", 8, { type: "user.message", payload: { text: "hi", textHash: "a".repeat(64), bytes: 2 } })), null);

  const sanitized = sanitizeTaskTitle(task.record.title);
  assert.equal(/[\n\t]/.test(sanitized), false);
  assert.ok(sanitized.length <= 80);
  assert.ok(sanitized.endsWith("…"));

  const notification = buildTaskNotificationIfDue({
    event: approvalEvent,
    taskId: "task-a",
    task,
    selectedTaskId: "task-b",
    windowFocused: true,
  });
  assert.ok(notification !== null);
  assert.equal(notification!.kind, "approval_requested");
  assert.equal(notification!.title, sanitized);
  assert.deepEqual(Object.keys(notification!).sort(), ["at", "kind", "taskId", "title"]);
  const message = taskNotificationMessage(notification!);
  assert.match(message, /approval requested/);
  assert.equal(message.includes("SECRET"), false);
  assert.equal(message.includes("summary"), false);

  // Suppressed while focused in a focused window.
  assert.equal(
    buildTaskNotificationIfDue({
      event: approvalEvent,
      taskId: "task-a",
      task,
      selectedTaskId: "task-a",
      windowFocused: true,
    }),
    null,
  );
  // Still emitted for the focused task when the window is unfocused.
  assert.ok(
    buildTaskNotificationIfDue({
      event: approvalEvent,
      taskId: "task-a",
      task,
      selectedTaskId: "task-a",
      windowFocused: false,
    }) !== null,
  );
  // Dedupe by branch-local seq cursor and no foreign task events.
  assert.equal(
    buildTaskNotificationIfDue({
      event: approvalEvent,
      taskId: "task-a",
      task,
      selectedTaskId: "task-b",
      windowFocused: true,
      lastNotifiedSeq: 3,
    }),
    null,
  );
  assert.equal(
    buildTaskNotificationIfDue({
      event: approvalEvent,
      taskId: "task-b",
      task,
      selectedTaskId: "task-a",
      windowFocused: true,
    }),
    null,
  );
});

test("unread cursor only advances through the displayed task sequence", () => {
  const task = makeTask({
    unread: { unread: true, lastViewedSeq: 2 },
    counts: { lastSeq: 5 },
  });
  const snapshot: TaskSnapshot = {
    ...emptySnapshot(PROJECT_ID, task.record.taskId),
    lastSeq: 4,
  };
  assert.equal(markViewedThroughSeq(task, snapshot), 4);
  assert.equal(markViewedThroughSeq(task, snapshot, 3), 3);
  assert.equal(markViewedThroughSeq(task, snapshot, 5), null);
  assert.equal(markViewedThroughSeq(task, snapshot, 2), null);
  assert.equal(markViewedThroughSeq(task, snapshot, 1), null);
  assert.equal(
    markViewedThroughSeq(task, { ...snapshot, taskId: "task-other" }),
    null,
  );
  const upToDate = makeTask({ unread: { lastViewedSeq: 5 }, counts: { lastSeq: 5 } });
  assert.equal(markViewedThroughSeq(upToDate, { ...snapshot, lastSeq: 5 }), null);
});

test("approval binding requires exact taskId, toolCallId, proposalHash and baseContentHash", () => {
  const task = makeTask({ taskId: "task-a" });
  const approvalEvent = makeTaskEvent("task-a", 0, {
    type: "tool.approval_requested",
    payload: { toolCallId: "tool-1", summary: "write" },
  });
  const snapshot = withSnapshot(task, [approvalEvent]);
  const displayed: ToolApprovalView = {
    taskId: "task-a",
    toolCallId: "tool-1",
    runId: "run-1",
    toolName: "write",
    targetPath: "src/greeter.ts",
    proposalHash: "b".repeat(64),
    baseContentHash: "a".repeat(64),
    summary: "write",
  };
  assert.equal(verifyApprovalBinding(displayed, "task-a", snapshot).bound, true);
  assert.equal(verifyApprovalBinding(displayed, "task-b", snapshot).bound, false);
  assert.match(verifyApprovalBinding(displayed, "task-b", snapshot).reason ?? "", /different task/i);
  assert.equal(verifyApprovalBinding({ ...displayed, taskId: "task-b" }, "task-a", snapshot).bound, false);
  assert.equal(
    verifyApprovalBinding({ ...displayed, proposalHash: "c".repeat(64) }, "task-a", snapshot).bound,
    false,
  );
  assert.equal(
    verifyApprovalBinding({ ...displayed, baseContentHash: "c".repeat(64) }, "task-a", snapshot).bound,
    false,
  );
  assert.equal(
    verifyApprovalBinding({ ...displayed, baseContentHash: null }, "task-a", snapshot).bound,
    false,
  );
  assert.equal(
    verifyApprovalBinding({ ...displayed, toolCallId: "tool-2" }, "task-a", snapshot).bound,
    false,
  );

  const cards = buildApprovalCards(task, snapshot);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.taskId, "task-a");
  assert.equal(cards[0]!.canDecide, true);
  assert.equal(cards[0]!.proposalHash, "b".repeat(64));
  assert.equal(cards[0]!.baseContentHash, "a".repeat(64));

  const foreignTask = makeTask({ taskId: "task-b" });
  assert.equal(buildApprovalCards(foreignTask, snapshot).length, 0);

  const archived = makeTask({ taskId: "task-a", state: "archived" });
  assert.equal(buildApprovalCards(archived, snapshot)[0]!.canDecide, false);

  assert.equal(buildToolDecisionInput("task-a", displayed, "approve", null)?.taskId, "task-a");
  assert.equal(buildToolDecisionInput("task-b", displayed, "approve", null), null);
});

test("unresolved outcome panel is task-scoped and keeps cancellation wording", () => {
  const task = makeTask({ taskId: "task-a" });
  const unknownEvent = makeTaskEvent("task-a", 1, {
    type: "tool.outcome_unknown",
    payload: { toolCallId: "tool-1", reason: "app_closed", evidence: EVIDENCE },
  });
  const snapshot = withSnapshot(task, [unknownEvent]);
  const cards = buildUnresolvedCards(task, snapshot);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.taskId, "task-a");
  assert.equal(cards[0]!.toolCallId, "tool-1");
  assert.equal(cards[0]!.reason, "app_closed");
  assert.equal(cards[0]!.cancellationWording, CANCEL_DOES_NOT_RESOLVE_WORDING);
  assert.match(cards[0]!.cancellationWording, /does not resolve the unknown side effect/);
  const foreign = makeTask({ taskId: "task-b" });
  assert.equal(buildUnresolvedCards(foreign, snapshot).length, 0);
});

test("events and snapshots never render across tasks", () => {
  const record = makeTask({ taskId: "task-a", canonBranchId: "task-a" }).record;
  const own = makeTaskEvent("task-a", 0, {
    type: "run.started",
    runId: "run-1",
    payload: RUN_STARTED_PAYLOAD,
  });
  assert.equal(isEventForTask(record, PROJECT_ID, own), true);
  assert.equal(
    isEventForTask(record, PROJECT_ID, { ...own, eventId: "x", type: "user.message", payload: { text: "hi", textHash: "a".repeat(64), bytes: 2 }, taskId: "task-b" } as unknown as typeof own),
    false,
  );
  assert.equal(
    isEventForTask(record, PROJECT_ID, { ...own, canonRef: { branchId: "task-b", rowIndex: 0 } } as unknown as typeof own),
    false,
  );
  assert.equal(
    isEventForTask(record, "other-project", own),
    false,
  );
  const runtime = makeTaskEvent("task-a", 0, {
    type: "runtime.started",
    eventTaskId: null,
    payload: { runtimeId: "r", contractVersion: "2.0.0", platform: "win32", nodeVersion: "22.24.0", pid: 1 },
  });
  assert.equal(isEventForTask(record, PROJECT_ID, runtime), true);
  const taskScopedNull = makeTaskEvent("task-a", 0, {
    type: "run.started",
    eventTaskId: null,
    payload: RUN_STARTED_PAYLOAD,
  });
  assert.equal(isEventForTask(record, PROJECT_ID, taskScopedNull), false);

  const taskA = makeTask({ taskId: "task-a", canonBranchId: "task-a" });
  const taskB = makeTask({ taskId: "task-b", canonBranchId: "task-b" });
  const snapshotA: TaskSnapshot = {
    ...emptySnapshot(PROJECT_ID, "task-a"),
    lastSeq: 1,
    visibleEvents: [
      makeTaskEvent("task-a", 0, { type: "user.message", payload: { text: "A-only prompt", textHash: "a".repeat(64), bytes: 14 } }),
      makeTaskEvent("task-a", 1, {
        type: "user.message",
        eventTaskId: "task-b",
        branchId: "task-b",
        payload: { text: "B-foreign prompt", textHash: "a".repeat(64), bytes: 16 },
      }),
    ],
  };
  assert.deepEqual(taskScopedEvents(snapshotA, "task-a").map(event => event.eventId), ["task-a-event-0"]);
  assert.equal(scopeSnapshotToTask(snapshotA, "task-a"), snapshotA);
  assert.equal(scopeSnapshotToTask(snapshotA, "task-b"), null);
  assert.equal(scopeSnapshotToTask(snapshotA, taskB.record.taskId), null);
  const consoleView = buildTaskConsoleView(
    makeState([taskA, taskB], { selectedTaskId: "task-a", selectedSnapshot: snapshotA }),
    { snapshots: taskId => (taskId === "task-a" ? snapshotA : undefined) },
  );
  assert.equal(consoleView.selected?.task.record.taskId, "task-a");
  assert.equal(consoleView.selected?.events.some(event => event.payload && JSON.stringify(event.payload).includes("B-foreign")), false);
});

test("isMultiTaskShellState discriminates multi-task state from legacy ShellState", () => {
  const state = makeState([makeTask()]);
  assert.equal(isMultiTaskShellState(state), true);
  assert.equal(
    isMultiTaskShellState({
      project: { root: "x", projectId: "p", taskId: "main", branchId: "main", displayName: "x" },
      task: null,
      connection: {},
      backend: {},
      routeTaskMismatch: false,
    }),
    false,
  );
  assert.equal(isMultiTaskShellState(null), false);
  assert.equal(isMultiTaskShellState({ tasks: "nope" }), false);
});

test("console composition surfaces empty, error, archived and selection-missing states", () => {
  const empty = buildTaskConsoleView(makeState([]), { error: "state refresh failed" });
  assert.equal(empty.sidebar.emptyAll, true);
  assert.equal(empty.selected, null);
  assert.equal(empty.error, "state refresh failed");

  const archived = makeTask({
    taskId: "task-z",
    title: "Archived",
    state: "archived",
    conditions: ["worktree_dirty"],
  });
  const archivedView = buildTaskConsoleView(
    makeState([archived], { selectedTaskId: "task-z" }),
  );
  assert.equal(archivedView.selected?.archivedReadOnly, true);
  assert.equal(archivedView.selected?.header.actions.archive.enabled, false);
  assert.equal(archivedView.sidebar.archivedExpanded, false);
  assert.equal(archivedView.sidebar.archivedCount, 1);

  const missing = buildTaskConsoleView(
    makeState([makeTask()], { selectedTaskId: "task-gone" }),
  );
  assert.equal(missing.selectionMissing, true);
  assert.equal(missing.selected, null);

  const taskA = makeTask({ taskId: "task-a" });
  const snapshotB = {
    ...emptySnapshot(PROJECT_ID, "task-b"),
    lastSeq: 0,
    visibleEvents: [
      makeTaskEvent("task-b", 0, { type: "user.message", payload: { text: "B secret", textHash: "a".repeat(64), bytes: 8 } }),
    ],
  };
  const foreignSnapshotView = buildTaskConsoleView(
    makeState([taskA], { selectedTaskId: "task-a", selectedSnapshot: snapshotB as TaskSnapshot }),
    { snapshots: () => undefined },
  );
  assert.equal(foreignSnapshotView.selected?.snapshotMismatch, true);
  assert.equal(foreignSnapshotView.selected?.snapshot, null);
  assert.equal(foreignSnapshotView.selected?.events.length, 0);
});
