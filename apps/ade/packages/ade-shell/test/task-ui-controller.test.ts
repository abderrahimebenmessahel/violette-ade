import { test } from "node:test";
import assert from "node:assert/strict";
import { MultiTaskUiController } from "../src/browser/task-ui-controller";
import {
  buildCreateTaskDialogView,
  buildSidebarView,
  buildTaskConsoleView,
  CANCEL_DOES_NOT_RESOLVE_WORDING,
} from "../src/common/task-view-model";
import {
  BASE_HEAD,
  EVIDENCE,
  RUN_STARTED_PAYLOAD,
  TASK_HEAD,
  makeTask,
  makeTaskEvent,
} from "./task-fixtures";
import { createFakeBackend, type FakeBackendHandle, type FakeBackendOptions } from "./task-fake-backend";
import type { TaskNotification, ToolApprovalView } from "../src/common/tasks";

function freshTask(
  overrides: Parameters<typeof makeTask>[0] = {},
): ReturnType<typeof makeTask> {
  return makeTask({
    ...overrides,
    counts: {
      lastSeq: -1,
      activeRunId: null,
      pendingApprovalCount: 0,
      unresolvedOutcomeCount: 0,
      ...overrides.counts,
    },
    unread: {
      unread: false,
      lastViewedSeq: -1,
      lastNotifiedSeq: -1,
      ...overrides.unread,
    },
  });
}

async function setup(
  options: FakeBackendOptions,
  controllerOptions: Partial<ConstructorParameters<typeof MultiTaskUiController>[0]> = {},
): Promise<{
  fake: FakeBackendHandle;
  controller: MultiTaskUiController;
  notifications: TaskNotification[];
}> {
  const fake = createFakeBackend(options);
  const notifications: TaskNotification[] = [];
  const controller = new MultiTaskUiController({
    service: fake.service,
    onNotify: notification => notifications.push(notification),
    ...controllerOptions,
  });
  const mode = await controller.initialize();
  assert.equal(mode, "multi");
  await controller.whenIdle();
  return { fake, controller, notifications };
}

function twoTasks(): ReturnType<typeof makeTask>[] {
  return [
    freshTask({
      taskId: "task-a",
      title: "Alpha",
      lastActiveAt: "2026-12-18T11:00:00.000Z",
    }),
    freshTask({
      taskId: "task-b",
      title: "Beta",
      lastActiveAt: "2026-12-18T10:00:00.000Z",
    }),
  ];
}

test("initialize detects legacy and error backends without fabricating multi-task state", async () => {
  const legacy = createFakeBackend({
    legacyState: {
      project: null,
      task: null,
      connection: {},
      backend: {},
      routeTaskMismatch: false,
    },
  });
  const legacyController = new MultiTaskUiController({ service: legacy.service });
  assert.equal(await legacyController.initialize(), "legacy");
  assert.deepEqual(legacy.calls.subscribeTask, []);
  assert.equal(legacyController.state, null);

  const broken = createFakeBackend({ failGetState: true });
  const brokenController = new MultiTaskUiController({ service: broken.service });
  assert.equal(await brokenController.initialize(), "error");
  assert.match(brokenController.error ?? "", /Multi-task state unavailable/i);
  assert.equal((brokenController.error ?? "").includes("secret"), false);
});

test("initialize subscribes each active task and advances viewed cursor through displayed seq", async () => {
  const tasks = twoTasks();
  const fake = createFakeBackend({ tasks, selectedTaskId: "task-a" });
  fake.emit("task-a", "run.started", RUN_STARTED_PAYLOAD, { runId: "run-1" });
  fake.task("task-a").unread.unread = true;
  const controller = new MultiTaskUiController({ service: fake.service });
  assert.equal(await controller.initialize(), "multi");
  await controller.whenIdle();
  const subscribed = fake.calls.subscribeTask.map(call => call.taskId).sort();
  assert.deepEqual(subscribed, ["task-a", "task-b"]);
  assert.equal(fake.calls.markTaskViewed.length, 1);
  assert.equal(fake.calls.markTaskViewed[0]!.taskId, "task-a");
  assert.equal(fake.calls.markTaskViewed[0]!.throughSeq, 0);
  assert.equal(controller.state?.tasks.find(task => task.record.taskId === "task-a")?.unread.lastViewedSeq, 0);
});

test("switching tasks keeps background stores, shows running indicator and never renders across tasks", async () => {
  const tasks = twoTasks();
  const { fake, controller } = await setup({ tasks, selectedTaskId: "task-a" });
  const eventA = fake.emit("task-a", "run.started", RUN_STARTED_PAYLOAD, { runId: "run-1" });
  controller.deliverTaskEvent("task-a", eventA);
  await controller.whenIdle();
  assert.equal(controller.snapshotFor("task-a")?.currentRun?.runId, "run-1");

  assert.equal(await controller.selectTask("task-b"), true);
  await controller.whenIdle();
  assert.equal(controller.selectedTaskId, "task-b");
  // A's sidecar was not cancelled, stopped, or paused by switching.
  assert.equal(fake.task("task-a").counts.activeRunId, "run-1");
  assert.equal(fake.task("task-a").runtime.slot, "live");
  assert.equal(controller.snapshotFor("task-a")?.currentRun?.runId, "run-1");
  assert.equal(controller.snapshotFor("task-b")?.events.length, 0);

  const view = buildTaskConsoleView(controller.state, {
    snapshots: controller.snapshotLookup,
  });
  const itemA = view.sidebar.active.find(item => item.taskId === "task-a");
  assert.equal(itemA?.badge, "running");
  assert.equal(itemA?.backgroundRunning, true);
  assert.equal(view.selected?.task.record.taskId, "task-b");
  assert.equal(view.selected?.events.length, 0);

  const privateEvent = fake.emit(
    "task-a",
    "user.message",
    { text: "A private prompt", textHash: "a".repeat(64), bytes: 16 },
  );
  const approvalProposal = fake.emit(
    "task-a",
    "tool.proposed",
    {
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
    { runId: "run-1" },
  );
  const approvalEvent = fake.emit(
    "task-a",
    "tool.approval_requested",
    { toolCallId: "tool-1", summary: "PROMPT-BODY-SECRET" },
    { runId: "run-1" },
  );
  controller.deliverTaskEvent("task-a", privateEvent);
  controller.deliverTaskEvent("task-a", approvalProposal);
  controller.deliverTaskEvent("task-a", approvalEvent);
  await controller.whenIdle();
  const viewAfter = buildTaskConsoleView(controller.state, {
    snapshots: controller.snapshotLookup,
  });
  assert.equal(viewAfter.selected?.events.some(event => JSON.stringify(event.payload).includes("A private prompt")), false);
  assert.equal(viewAfter.selected?.approvals.length, 0);
  assert.equal(controller.snapshotFor("task-a")?.events.length, 4);
  assert.equal(controller.snapshotFor("task-b")?.events.length, 0);
  assert.equal(viewAfter.sidebar.active.find(item => item.taskId === "task-a")?.badge, "awaiting_approval");

  // A mismatched explicit task tag is rejected and never applied.
  const before = controller.snapshotFor("task-b")?.lastSeq;
  controller.deliverTaskEvent("task-b", privateEvent);
  assert.equal(controller.snapshotFor("task-b")?.lastSeq, before);

  // Runtime-scoped events with null taskId are attributed only to the selected task.
  const runtimeEvent = makeTaskEvent("task-a", 0, {
    type: "runtime.started",
    eventTaskId: null,
    branchId: "task-b",
    payload: { runtimeId: "r", contractVersion: "2.0.0", platform: "win32", nodeVersion: "22.24.0", pid: 1 },
  });
  controller.deliverTaskEvent(null, runtimeEvent);
  assert.equal(controller.snapshotFor("task-b")?.events.length, 1);
  assert.equal(controller.snapshotFor("task-a")?.events.length, 4);
});

test("notifications are sanitized, suppressed while focused, and deduped per branch seq", async () => {
  const tasks = twoTasks();
  const { fake, controller, notifications } = await setup({
    tasks,
    selectedTaskId: "task-a",
  });
  fake.updateTask("task-a", { record: { ...fake.task("task-a").record, title: "Alpha\tbeta" } });
  await controller.refresh();
  const started = fake.emit("task-a", "run.started", RUN_STARTED_PAYLOAD, { runId: "run-1" });
  const proposal = fake.emit("task-a", "tool.proposed", {
    toolCallId: "tool-1",
    providerToolCallId: "provider-tool-1",
    origin: "provider",
    toolName: "write",
    proposalHash: "b".repeat(64),
    proposalRef: "proposal-1",
    targetPath: "src/greeter.ts",
    baseContentHash: "a".repeat(64),
    argumentsBytes: 42,
  }, { runId: "run-1" });
  const approval = fake.emit("task-a", "tool.approval_requested", {
    toolCallId: "tool-1",
    summary: "PROMPT-BODY-SECRET",
  }, { runId: "run-1" });
  // Focused task + focused window: suppressed.
  controller.deliverTaskEvent("task-a", started);
  controller.deliverTaskEvent("task-a", proposal);
  controller.deliverTaskEvent("task-a", approval);
  await controller.whenIdle();
  assert.equal(notifications.length, 0);

  // Unfocused window: notification emitted with sanitized title + category only.
  controller.setWindowFocused(false);
  const blocked = fake.emit("task-a", "run.blocked", { toolCallIds: ["tool-1"] }, { runId: "run-1" });
  controller.deliverTaskEvent("task-a", blocked);
  await controller.whenIdle();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]!.kind, "run_blocked");
  assert.equal(notifications[0]!.title, "Alpha beta");
  const record = controller.notificationLog.find(item => item.seq === blocked.seq);
  assert.equal(record?.message, 'Task "Alpha beta" — run blocked');
  assert.equal(record?.message.includes("PROMPT-BODY-SECRET"), false);

  // Duplicate delivery of the same seq does not notify again.
  controller.deliverTaskEvent("task-a", blocked);
  await controller.whenIdle();
  assert.equal(notifications.length, 1);

  // Background task while another task is selected notifies even when focused.
  controller.setWindowFocused(true);
  await controller.selectTask("task-b");
  const failed = fake.emit("task-a", "run.failed", {
    error: { code: "INTERNAL_ERROR", message: "app_closed", retryable: false },
  }, { runId: "run-1" });
  controller.deliverTaskEvent("task-a", failed);
  await controller.whenIdle();
  assert.equal(notifications.length, 2);
  assert.equal(notifications[1]!.kind, "run_interrupted");
});

test("unread is backend-global: opening a task clears it in another window through displayed seq", async () => {
  const tasks = twoTasks();
  const fake = createFakeBackend({ tasks, selectedTaskId: "task-b" });
  const controllerOne = new MultiTaskUiController({ service: fake.service });
  const controllerTwo = new MultiTaskUiController({ service: fake.service });
  assert.equal(await controllerOne.initialize(), "multi");
  assert.equal(await controllerTwo.initialize(), "multi");
  await controllerOne.whenIdle();
  await controllerTwo.whenIdle();

  const first = fake.emit("task-a", "run.started", RUN_STARTED_PAYLOAD, { runId: "run-1" });
  const second = fake.emit("task-a", "run.blocked", { toolCallIds: [] }, { runId: "run-1" });
  // Simulate summary ahead of the displayed snapshot: later seq not displayed yet.
  fake.task("task-a").counts.lastSeq = 10;
  controllerOne.deliverTaskEvent("task-a", first);
  controllerOne.deliverTaskEvent("task-a", second);
  await controllerOne.whenIdle();
  await controllerTwo.refresh();
  await controllerTwo.whenIdle();

  assert.equal(controllerOne.state?.tasks.find(task => task.record.taskId === "task-a")?.unread.unread, true);
  assert.equal(controllerTwo.state?.tasks.find(task => task.record.taskId === "task-a")?.unread.unread, true);

  const displayedSeq = controllerOne.snapshotFor("task-a")?.lastSeq;
  assert.equal(displayedSeq, 1);
  assert.equal(await controllerOne.selectTask("task-a"), true);
  await controllerOne.whenIdle();
  const markCalls = fake.calls.markTaskViewed.filter(call => call.taskId === "task-a");
  assert.equal(markCalls[markCalls.length - 1]!.throughSeq, 1);
  assert.equal(controllerOne.state?.tasks.find(task => task.record.taskId === "task-a")?.unread.unread, false);

  await controllerTwo.refresh();
  await controllerTwo.whenIdle();
  assert.equal(controllerTwo.state?.tasks.find(task => task.record.taskId === "task-a")?.unread.unread, false);
});

test("create task blocks duplicate titles/limits and reports progress states", async () => {
  const tasks = [freshTask({ taskId: "task-a", title: "Alpha" })];
  const { fake, controller } = await setup({
    tasks,
    selectedTaskId: "task-a",
    limits: { maxLiveSidecars: 2, maxActiveTasks: 20, maxTotalTasks: 100 },
  });

  const duplicate = await controller.createTask("  alpha ");
  assert.equal(duplicate, null);
  assert.equal(fake.calls.createTask.length, 0);
  assert.equal(controller.createProgress.kind, "failed");
  assert.match(
    controller.createProgress.kind === "failed" ? controller.createProgress.reason : "",
    /already exists/i,
  );

  const transitions: string[] = [];
  controller.onChange(() => {
    const kind = controller.createProgress.kind;
    if (transitions[transitions.length - 1] !== kind) transitions.push(kind);
  });
  const created = await controller.createTask("New task");
  await controller.whenIdle();
  assert.ok(created !== null);
  assert.equal(fake.calls.createTask.length, 1);
  assert.deepEqual(fake.calls.createTask[0], { title: "New task" });
  assert.equal(fake.calls.createTask.length, 1);
  assert.deepEqual(transitions, ["creating_worktree", "starting_sidecar", "ready"]);
  assert.equal(controller.createProgress.kind, "ready");
  assert.equal(controller.state?.tasks.length, 2);
  assert.equal(controller.selectedTaskId, created!.record.taskId);
  assert.equal(created!.record.baseCommit, BASE_HEAD);
});

test("create task guards an in-flight duplicate and sanitizes failures", async () => {
  const tasks = [freshTask({ taskId: "task-a", title: "Alpha" })];
  const fake = createFakeBackend({ tasks });
  const controller = new MultiTaskUiController({ service: fake.service });
  await controller.initialize();
  await controller.whenIdle();
  const first = controller.createTask("Beta");
  const second = await controller.createTask("Beta");
  assert.equal(second, null);
  const created = await first;
  assert.ok(created !== null);
  assert.equal(fake.calls.createTask.length, 1);

  // Failure path with absolute path is sanitized.
  const failing = createFakeBackend({
    tasks: [freshTask({ taskId: "task-a", title: "Alpha" })],
    createTaskImpl: async () => {
      throw new Error("worktree failed at C:\\Users\\alice\\secret\\repo\n    at spawn (x.js:1:1)");
    },
  });
  const failingController = new MultiTaskUiController({ service: failing.service });
  await failingController.initialize();
  const failed = await failingController.createTask("Gamma");
  assert.equal(failed, null);
  assert.equal(failingController.createProgress.kind, "failed");
  const reason = failingController.createProgress.kind === "failed" ? failingController.createProgress.reason : "";
  assert.equal(reason.includes("C:\\Users"), false);
  assert.equal(reason.includes("at spawn"), false);
  assert.match(reason, /worktree failed/);
  assert.equal(failing.calls.createTask.length, 1);
});

test("create task activation failure keeps the created task and reports failure", async () => {
  const tasks = [freshTask({ taskId: "task-a", title: "Alpha" })];
  let createdTaskId: string | null = null;
  const fake = createFakeBackend({
    tasks,
    selectTaskImpl: async () => {
      throw new Error("sidecar spawn failed at /home/alice/secret/runtime");
    },
  });
  const controller = new MultiTaskUiController({ service: fake.service });
  await controller.initialize();
  controller.onChange(() => {
    if (controller.createProgress.kind === "ready") createdTaskId = controller.createProgress.taskId;
  });
  // selectTaskImpl throws only for activation (selectTask is not called in init).
  const result = await controller.createTask("New task");
  assert.equal(result, null);
  assert.equal(controller.createProgress.kind, "failed");
  if (controller.createProgress.kind === "failed") {
    assert.equal(controller.createProgress.taskCreated, true);
    assert.ok(controller.createProgress.taskId !== null);
    assert.match(controller.createProgress.reason, /Task was created, but its sidecar could not start/);
    assert.equal(controller.createProgress.reason.includes("/home/alice"), false);
  }
  assert.equal(fake.calls.createTask.length, 1);
  assert.equal(createdTaskId, null);
  assert.equal(controller.state?.tasks.length, 2);
});

test("pause is idle-only and feature-detects host support; resume routes through activation", async () => {
  const tasks = twoTasks();
  const { fake, controller } = await setup({ tasks, selectedTaskId: "task-a" });
  assert.equal(await controller.pauseTask("task-a"), true);
  assert.deepEqual(fake.calls.pauseTask, ["task-a"]);
  assert.equal(fake.task("task-a").runtime.slot, "cold");
  const pausedView = buildTaskConsoleView(controller.state, {
    snapshots: controller.snapshotLookup,
  });
  assert.equal(pausedView.selected?.header.badge, "paused");
  assert.equal(pausedView.selected?.header.actions.resume.enabled, true);

  assert.equal(await controller.resumeTask("task-a"), true);
  await controller.whenIdle();
  assert.ok(fake.calls.selectTask.includes("task-a"));
  assert.equal(fake.task("task-a").runtime.slot, "live");
  assert.equal(await controller.resumeTask("task-a"), false);

  // A running task cannot be paused.
  fake.emit("task-a", "run.started", RUN_STARTED_PAYLOAD, { runId: "run-1" });
  await controller.refresh();
  const pauseCalls = fake.calls.pauseTask.length;
  assert.equal(await controller.pauseTask("task-a"), false);
  assert.equal(fake.calls.pauseTask.length, pauseCalls);
  assert.match(controller.taskError("task-a") ?? "", /only while this task is idle/i);

  // Host without pauseTask: refuses explicitly without pretending to pause.
  const noPauseTasks = twoTasks();
  const noPause = await setup({ tasks: noPauseTasks, pauseSupported: false });
  assert.equal(noPause.controller.pauseSupported, false);
  assert.equal(await noPause.controller.pauseTask("task-a"), false);
  assert.deepEqual(noPause.fake.calls.pauseTask, []);
  assert.match(noPause.controller.taskError("task-a") ?? "", /does not expose an idle-task pause operation/i);

  // RPC proxy whose backend lacks the method fails cleanly and disables pause.
  const rpcTasks = twoTasks();
  const rpcFake = createFakeBackend({ tasks: rpcTasks });
  (rpcFake.service as unknown as { pauseTask: () => Promise<unknown> }).pauseTask =
    async () => {
      throw new Error("method not found: pauseTask");
    };
  const rpcController = new MultiTaskUiController({ service: rpcFake.service });
  await rpcController.initialize();
  assert.equal(rpcController.pauseSupported, true);
  assert.equal(await rpcController.pauseTask("task-a"), false);
  assert.equal(rpcController.pauseSupported, false);
  assert.match(rpcController.taskError("task-a") ?? "", /does not expose an idle-task pause operation/i);
});

test("archive stops the task, disables read-only actions, and gates unarchive on preflight", async () => {
  const tasks = twoTasks();
  const { fake, controller } = await setup({ tasks, selectedTaskId: "task-a" });
  assert.equal(await controller.archiveTask("task-a"), true);
  await controller.whenIdle();
  assert.deepEqual(fake.calls.archiveTask, ["task-a"]);
  assert.equal(controller.state?.tasks.find(task => task.record.taskId === "task-a")?.record.state, "archived");
  const view = buildTaskConsoleView(controller.state, { snapshots: controller.snapshotLookup });
  assert.equal(view.selected?.archivedReadOnly, true);
  assert.equal(view.selected?.header.actions.pause.enabled, false);
  assert.equal(view.selected?.header.actions.merge.enabled, false);
  assert.equal(view.selected?.header.actions.unarchive.enabled, true);
  assert.equal(await controller.startRun("task-a", "obj", "msg"), null);
  assert.equal(fake.calls.startRun.length, 0);
  assert.match(controller.taskError("task-a") ?? "", /read-only/i);

  assert.equal(await controller.unarchiveTask("task-a"), true);
  await controller.whenIdle();
  assert.ok(fake.calls.unarchiveTask.includes("task-a"));
  assert.equal(fake.task("task-a").record.state, "active");

  // Unarchive preflight failure is refused locally.
  fake.task("task-a").record.state = "archived";
  fake.task("task-a").record.archivedAt = "2026-12-18T13:00:00.000Z";
  fake.task("task-a").conditions.push("worktree_missing");
  await controller.refresh();
  const unarchiveCalls = fake.calls.unarchiveTask.length;
  assert.equal(await controller.unarchiveTask("task-a"), false);
  assert.equal(fake.calls.unarchiveTask.length, unarchiveCalls);
  assert.match(controller.taskError("task-a") ?? "", /preflight failed/i);

  // A running task cannot be archived.
  fake.task("task-a").record.state = "active";
  fake.task("task-a").conditions.length = 0;
  fake.task("task-a").counts.activeRunId = "run-1";
  await controller.refresh();
  const archiveCalls = fake.calls.archiveTask.length;
  assert.equal(await controller.archiveTask("task-a"), false);
  assert.equal(fake.calls.archiveTask.length, archiveCalls);
  assert.match(controller.taskError("task-a") ?? "", /active run/i);
});

test("bound-full refuses new starts with pausable idle tasks and queues nothing", async () => {
  const a = freshTask({ taskId: "task-a", title: "Idle A", slot: "live" });
  const b = freshTask({ taskId: "task-b", title: "Idle B", slot: "live" });
  const c = freshTask({ taskId: "task-c", title: "Cold C", slot: "cold" });
  const limits = { maxLiveSidecars: 2, maxActiveTasks: 20, maxTotalTasks: 100 };
  const { fake, controller } = await setup({
    tasks: [a, b, c],
    selectedTaskId: "task-c",
    limits,
  });
  const gateView = buildTaskConsoleView(controller.state, {
    snapshots: controller.snapshotLookup,
    limits,
  });
  assert.equal(gateView.bound.full, true);
  assert.deepEqual(gateView.bound.pausableIdleTasks.map(task => task.taskId), ["task-a", "task-b"]);
  assert.equal(gateView.selected?.startGate.allowed, false);
  assert.match(gateView.selected?.startGate.reason ?? "", /no run was queued/i);

  assert.equal(await controller.startRun("task-c", "objective", "message"), null);
  assert.equal(fake.calls.startRun.length, 0);
  assert.match(controller.taskError("task-c") ?? "", /Live sidecar limit reached \(2\/2\)/);
  assert.match(controller.taskError("task-c") ?? "", /Idle A/);
  assert.match(controller.taskError("task-c") ?? "", /no run was queued/i);

  // Retrying while still full still refuses; nothing was queued automatically.
  assert.equal(await controller.startRun("task-c", "objective", "message"), null);
  await controller.whenIdle();
  assert.equal(fake.calls.startRun.length, 0);

  // Make B busy: only A is offered as pausable; B is listed as not idle.
  fake.emit("task-b", "run.started", RUN_STARTED_PAYLOAD, { runId: "run-2" });
  await controller.refresh();
  const busyView = buildTaskConsoleView(controller.state, {
    snapshots: controller.snapshotLookup,
    limits,
  });
  assert.deepEqual(busyView.bound.pausableIdleTasks.map(task => task.taskId), ["task-a"]);
  assert.deepEqual(busyView.bound.busyTasks.map(task => task.taskId), ["task-b"]);

  // Freeing a slot allows the start on the next explicit attempt.
  fake.setSlot("task-a", "cold");
  await controller.refresh();
  const outcome = await controller.startRun("task-c", "objective", "message");
  assert.ok(outcome !== null && outcome.ok === true);
  assert.equal(fake.calls.startRun.length, 1);
  assert.equal(fake.calls.startRun[0]!.taskId, "task-c");
});

test("host TASK_CONCURRENCY_LIMIT is shown on the target task without auto-retry", async () => {
  const tasks = [freshTask({ taskId: "task-a", title: "Alpha" })];
  const fake = createFakeBackend({
    tasks,
    selectedTaskId: "task-a",
    startRunImpl: async () => ({
      ok: false,
      commandId: null,
      error: {
        code: "TASK_CONCURRENCY_LIMIT",
        message: "live sidecar limit reached at C:\\secret\\x",
        retryable: false,
      } as unknown as never,
    }),
  });
  const controller = new MultiTaskUiController({ service: fake.service });
  await controller.initialize();
  const outcome = await controller.startRun("task-a", "obj", "msg");
  assert.ok(outcome !== null && outcome.ok === false);
  assert.equal(fake.calls.startRun.length, 1);
  assert.match(controller.taskError("task-a") ?? "", /All live sidecar slots are occupied/i);
  assert.equal((controller.taskError("task-a") ?? "").includes("secret"), false);
  await controller.whenIdle();
  await controller.refresh();
  await controller.whenIdle();
  assert.equal(fake.calls.startRun.length, 1);
});

test("approval decisions are bound to the displayed task tuple and refuse mismatches locally", async () => {
  const tasks = twoTasks();
  const fake = createFakeBackend({ tasks, selectedTaskId: "task-a" });
  fake.emit("task-a", "run.started", RUN_STARTED_PAYLOAD, { runId: "run-1" });
  fake.emit("task-a", "tool.proposed", {
    toolCallId: "tool-1",
    providerToolCallId: "provider-tool-1",
    origin: "provider",
    toolName: "write",
    proposalHash: "b".repeat(64),
    proposalRef: "proposal-1",
    targetPath: "src/greeter.ts",
    baseContentHash: "a".repeat(64),
    argumentsBytes: 42,
  }, { runId: "run-1" });
  fake.emit("task-a", "tool.approval_requested", {
    toolCallId: "tool-1",
    summary: "write src/greeter.ts",
  }, { runId: "run-1" });
  const controller = new MultiTaskUiController({ service: fake.service });
  await controller.initialize();
  await controller.whenIdle();
  const view = buildTaskConsoleView(controller.state, { snapshots: controller.snapshotLookup });
  assert.equal(view.selected?.approvals.length, 1);
  const card = view.selected!.approvals[0]!;
  assert.equal(card.taskId, "task-a");
  const displayed: ToolApprovalView = {
    taskId: card.taskId,
    toolCallId: card.toolCallId,
    runId: card.runId,
    toolName: card.toolName,
    targetPath: card.targetPath,
    proposalHash: card.proposalHash,
    baseContentHash: card.baseContentHash,
    summary: card.summary,
  };

  // A decision targeted at another task is refused and never sent.
  assert.equal(await controller.decideTool("task-b", displayed, "approve", null), null);
  assert.equal(fake.calls.decideTool.length, 0);
  assert.match(controller.taskError("task-b") ?? "", /APPROVAL_MISMATCH/);

  // A mismatched proposal/base hash is refused locally.
  assert.equal(
    await controller.decideTool("task-a", { ...displayed, proposalHash: "c".repeat(64) }, "approve", null),
    null,
  );
  assert.equal(fake.calls.decideTool.length, 0);
  assert.match(controller.taskError("task-a") ?? "", /APPROVAL_MISMATCH/);
  assert.equal(
    await controller.decideTool("task-a", { ...displayed, baseContentHash: "c".repeat(64) }, "approve", null),
    null,
  );
  assert.equal(fake.calls.decideTool.length, 0);

  // After switching away, the old task's approval cannot be decided from this task view.
  await controller.selectTask("task-b");
  await controller.whenIdle();
  assert.equal(await controller.decideTool("task-a", displayed, "approve", null), null);
  assert.equal(fake.calls.decideTool.length, 0);

  await controller.selectTask("task-a");
  await controller.whenIdle();
  const outcome = await controller.decideTool("task-a", displayed, "approve", null);
  await controller.whenIdle();
  assert.ok(outcome !== null && outcome.ok === true);
  assert.equal(fake.calls.decideTool.length, 1);
  assert.deepEqual(fake.calls.decideTool[0], {
    taskId: "task-a",
    toolCallId: "tool-1",
    proposalHash: "b".repeat(64),
    baseContentHash: "a".repeat(64),
    decision: "approve",
    reason: null,
  });
});

test("unresolved outcomes are reconciled only on the task that owns them", async () => {
  const tasks = twoTasks();
  const fake = createFakeBackend({ tasks, selectedTaskId: "task-a" });
  fake.emit("task-a", "run.started", RUN_STARTED_PAYLOAD, { runId: "run-1" });
  const proposed = fake.emit("task-a", "tool.proposed", {
    toolCallId: "tool-1",
    providerToolCallId: "provider-tool-1",
    origin: "provider",
    toolName: "write",
    proposalHash: "b".repeat(64),
    proposalRef: "proposal-1",
    targetPath: "src/greeter.ts",
    baseContentHash: "a".repeat(64),
    argumentsBytes: 42,
  }, { runId: "run-1" });
  const requestApproval = fake.emit("task-a", "tool.approval_requested", {
    toolCallId: "tool-1",
    summary: "write src/greeter.ts",
  }, { runId: "run-1" });
  const approved = fake.emit("task-a", "tool.approved", {
    toolCallId: "tool-1",
    approvalId: "approval-1",
    approvedBy: "user",
  }, { runId: "run-1" });
  void requestApproval;
  fake.emit("task-a", "tool.started", {
    toolCallId: "tool-1",
    toolName: "write",
    proposalHash: "b".repeat(64),
    targetPath: "src/greeter.ts",
    plannedPostContentHash: "c".repeat(64),
    preImageRef: `sha256:${"a".repeat(64)}`,
    tempFileName: ".tmp-1",
    raceDoctrine: "documented",
  }, { runId: "run-1" });
  const unknown = fake.emit("task-a", "tool.outcome_unknown", {
    toolCallId: "tool-1",
    evidence: EVIDENCE,
    reason: "app_closed",
  }, { runId: "run-1" });
  void proposed;
  void approved;
  const controller = new MultiTaskUiController({ service: fake.service });
  await controller.initialize();
  await controller.whenIdle();
  const view = buildTaskConsoleView(controller.state, { snapshots: controller.snapshotLookup });
  assert.equal(view.selected?.unresolved.length, 1);
  assert.equal(view.selected?.unresolved[0]?.taskId, "task-a");
  assert.equal(view.selected?.unresolved[0]?.cancellationWording, CANCEL_DOES_NOT_RESOLVE_WORDING);
  assert.equal(view.selected?.unresolved.some(item => item.toolCallId === "tool-1"), true);

  // Reconciling with another task or an unknown tool call is refused locally.
  const reconcileInput = {
    toolCallId: "tool-1",
    resolution: "applied" as const,
    decisionId: "decision-1",
    note: null,
  };
  assert.equal(await controller.reconcileTool("task-b", reconcileInput), null);
  assert.equal(fake.calls.reconcileTool.length, 0);
  assert.equal(
    await controller.reconcileTool("task-a", { ...reconcileInput, toolCallId: "tool-other" }),
    null,
  );
  assert.equal(fake.calls.reconcileTool.length, 0);

  const outcome = await controller.reconcileTool("task-a", reconcileInput);
  await controller.whenIdle();
  assert.ok(outcome !== null && outcome.ok === true);
  assert.equal(fake.calls.reconcileTool.length, 1);
  assert.equal(fake.calls.reconcileTool[0]!.taskId, "task-a");
  assert.equal(fake.calls.reconcileTool[0]!.input["decisionId"], "decision-1");
  void unknown;
});

test("merge flow binds confirmation to exact heads and handles manual/mismatch outcomes", async () => {
  const tasks = twoTasks();
  const outcomes = new Map<string, import("../src/common/tasks").MergeOutcome>();
  const { fake, controller } = await setup({
    tasks,
    selectedTaskId: "task-a",
    mergeOutcomes: outcomes,
  });
  assert.equal(controller.openMergeDialog("task-a"), true);
  const flow = controller.mergeFlow;
  assert.equal(flow.kind, "confirm");
  if (flow.kind === "confirm") {
    assert.deepEqual(flow.confirmation, {
      taskId: "task-a",
      baseBranch: "main",
      expectedBaseHead: BASE_HEAD,
      expectedTaskHead: TASK_HEAD,
      confirmed: true,
    });
  }
  outcomes.set("task-a", {
    kind: "manual_merge_required",
    taskId: "task-a",
    reason: "diverged",
    baseHead: BASE_HEAD,
    taskHead: TASK_HEAD,
  });
  const manual = await controller.confirmMerge("task-a");
  await controller.whenIdle();
  assert.equal(manual?.kind, "manual_merge_required");
  assert.equal(fake.calls.mergeTask.length, 1);
  const sent = fake.calls.mergeTask[0]!;
  assert.deepEqual(Object.keys(sent).sort(), [
    "baseBranch",
    "confirmed",
    "expectedBaseHead",
    "expectedTaskHead",
    "taskId",
  ]);
  assert.equal("force" in (sent as unknown as Record<string, unknown>), false);
  assert.equal("rebase" in (sent as unknown as Record<string, unknown>), false);
  const view = buildTaskConsoleView(controller.state, {
    snapshots: controller.snapshotLookup,
    mergeFlow: controller.mergeFlow,
  });
  assert.equal(view.selected?.mergeOutcome?.kind, "manual_merge_required");
  assert.equal(view.selected?.mergeOutcome?.showTerminalEscape, true);

  // Stale confirmation mismatch is surfaced; nothing retries automatically.
  controller.cancelMergeDialog();
  outcomes.set("task-a", {
    kind: "confirmation_mismatch",
    taskId: "task-a",
    expectedBaseHead: BASE_HEAD,
    actualBaseHead: "4".repeat(40),
    expectedTaskHead: TASK_HEAD,
    actualTaskHead: "5".repeat(40),
  });
  assert.equal(controller.openMergeDialog("task-a"), true);
  const mismatch = await controller.confirmMerge("task-a");
  await controller.whenIdle();
  assert.equal(mismatch?.kind, "confirmation_mismatch");
  assert.equal(fake.calls.mergeTask.length, 2);
  const mismatchView = buildTaskConsoleView(controller.state, {
    snapshots: controller.snapshotLookup,
    mergeFlow: controller.mergeFlow,
  });
  assert.equal(mismatchView.selected?.mergeOutcome?.mismatch?.actualBaseHead, "4".repeat(40));
  assert.equal(mismatchView.selected?.mergeOutcome?.canRetryAfterRefresh, true);

  // Not-ready task never opens a confirmation and never calls mergeTask.
  fake.task("task-a").merge = { ready: false, reason: "dirty" };
  controller.cancelMergeDialog();
  await controller.refresh();
  assert.equal(controller.openMergeDialog("task-a"), false);
  assert.match(controller.taskError("task-a") ?? "", /Dirty worktree|uncommitted/i);
  assert.equal(fake.calls.mergeTask.length, 2);
});

test("terminal opening returns host result and archived/unavailable states are explicit", async () => {
  const tasks = twoTasks();
  const { fake, controller } = await setup({ tasks, selectedTaskId: "task-a" });
  const opened = await controller.openTerminalInWorktree("task-a");
  assert.deepEqual(opened, {
    opened: true,
    taskId: "task-a",
    worktreePath: tasks[0]!.record.worktreePath,
  });
  assert.deepEqual(fake.calls.openTerminalInWorktree, ["task-a"]);

  fake.task("task-a").conditions.push("worktree_missing");
  await controller.refresh();
  const invalid = await controller.openTerminalInWorktree("task-a");
  assert.deepEqual(invalid, { opened: false, taskId: "task-a", reason: "worktree_invalid" });
  assert.match(controller.taskError("task-a") ?? "", /invalid/i);
  const view = buildTaskConsoleView(controller.state, {
    snapshots: controller.snapshotLookup,
  });
  assert.equal(view.selected?.anomalyPanel.unavailable, true);
  assert.equal(view.selected?.anomalyPanel.terminalEnabled, true);
  assert.equal(view.selected?.anomalyPanel.copyPathEnabled, true);
  assert.deepEqual(view.selected?.anomalyPanel.autoRepairActions, []);

  fake.task("task-b").record.state = "archived";
  fake.task("task-b").record.archivedAt = "2026-12-18T13:00:00.000Z";
  await controller.refresh();
  const callsBefore = fake.calls.openTerminalInWorktree.length;
  assert.equal(await controller.openTerminalInWorktree("task-b"), null);
  assert.equal(fake.calls.openTerminalInWorktree.length, callsBefore);
  assert.match(controller.taskError("task-b") ?? "", /read-only/i);
});

test("select/refresh/review errors are sanitized and review is task-scoped", async () => {
  const tasks = twoTasks();
  const fake = createFakeBackend({
    tasks,
    selectedTaskId: "task-a",
    selectTaskImpl: async () => {
      throw new Error("select failed at C:\\Users\\alice\\secret\\state");
    },
  });
  const controller = new MultiTaskUiController({ service: fake.service });
  await controller.initialize();
  assert.equal(await controller.selectTask("task-b"), false);
  assert.equal((controller.taskError("task-b") ?? "").includes("C:\\Users"), false);
  assert.match(controller.taskError("task-b") ?? "", /select failed/);

  const originalGetState = fake.service.getState.bind(fake.service);
  fake.service.getState = async () => {
    throw new Error("refresh failed at /home/alice/secret/file");
  };
  await controller.refresh();
  assert.match(controller.error ?? "", /Task state refresh failed/);
  assert.equal((controller.error ?? "").includes("/home/alice"), false);
  controller.clearError();
  assert.equal(controller.error, null);
  fake.service.getState = originalGetState;
  await controller.refresh();
  assert.equal(controller.error, null);

  const review = await controller.getReview("task-b", "tool-1");
  assert.equal(fake.calls.getReview[0]?.taskId, "task-b");
  assert.match(review.note, /task-b/);
  await assert.rejects(() => controller.getReview("task-missing", "tool-1"));
});

test("create dialog view stays tied to controller state and base commit", async () => {
  const tasks = [freshTask({ taskId: "task-a", title: "Alpha" })];
  const { controller } = await setup({ tasks, selectedTaskId: "task-a" });
  const dialog = buildCreateTaskDialogView({
    open: true,
    title: "Beta",
    project: controller.state?.project ?? null,
    baseHead: controller.state?.baseHead,
    tasks: controller.state?.tasks ?? [],
    limits: controller.limits,
    progress: controller.createProgress,
    busy: controller.createBusy,
  });
  assert.equal(dialog.projectBranch, "main");
  assert.equal(dialog.baseCommit, BASE_HEAD);
  assert.equal(dialog.canSubmit, true);
  assert.equal(dialog.slugEditable, false);
  const sidebar = buildSidebarView({
    tasks: controller.state?.tasks ?? [],
    selectedTaskId: controller.selectedTaskId,
  });
  assert.equal(sidebar.counters.activeTasks, 1);
});
