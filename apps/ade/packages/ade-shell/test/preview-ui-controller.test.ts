import { test } from "node:test";
import assert from "node:assert/strict";
import { PreviewUiController } from "../src/browser/preview/controller";
import {
  buildComposerStagingView,
  buildPreviewPanelView,
  buildSelectionCardView,
} from "../src/browser/preview/view-model";
import {
  PREVIEW_ATTACHMENT_NOTICE,
  PreviewError,
  parseContextAttachments,
  type ElementSelection,
} from "../src/common/preview-attachment";
import {
  FIXED_NOW,
  FakePreviewBridge,
  SURFACE_BOUNDS,
  deferred,
  flush,
  makePreviewState,
  makeSelection,
} from "./preview-fixtures";
import type { PreviewPickResult } from "../src/browser/preview/types";

function setup(options: { windowFocused?: boolean; maxAttachments?: number } = {}): {
  bridge: FakePreviewBridge;
  controller: PreviewUiController;
} {
  const bridge = new FakePreviewBridge();
  const controller = new PreviewUiController({
    bridge,
    now: () => FIXED_NOW,
    windowFocused: options.windowFocused,
    maxAttachments: options.maxAttachments,
  });
  return { bridge, controller };
}

function readyState(taskId: string, overrides: Parameters<typeof makePreviewState>[1] = {}) {
  return makePreviewState(taskId, {
    url: `http://localhost:5173/${taskId}`,
    status: "ready",
    history: [{ url: `http://localhost:5173/${taskId}`, visitedAt: FIXED_NOW }],
    historyIndex: 0,
    ...overrides,
  });
}

function viewOf(controller: PreviewUiController, taskId: string, bridgeAvailable = true) {
  return buildPreviewPanelView(taskId, controller.getTaskUiState(taskId), {
    bridgeAvailable,
    maxAttachments: controller.maxAttachments,
  });
}

async function pickAndAdd(
  controller: PreviewUiController,
  bridge: FakePreviewBridge,
  taskId: string,
  selection: ElementSelection,
): Promise<void> {
  bridge.pickResults.push({ status: "selected", selection });
  await controller.togglePicker(taskId);
  const added = controller.addSelectionToMessage(taskId);
  assert.ok(added !== null);
}

test("per-task state, URL, device restore on switch and never show another task's page", async () => {
  const { bridge, controller } = setup();
  bridge.setState(
    "task-a",
    readyState("task-a", {
      url: "http://localhost:5173/a",
      device: "tablet",
    }),
  );
  bridge.setState(
    "task-b",
    readyState("task-b", {
      url: "http://127.0.0.1:8080/b",
      device: "mobile",
    }),
  );
  controller.setSelectedTask("task-a");
  await flush();
  let view = viewOf(controller, "task-a");
  assert.equal(view.taskId, "task-a");
  assert.equal(view.url, "http://localhost:5173/a");
  assert.equal(view.device, "tablet");
  assert.equal(view.devices.find(option => option.preset === "tablet")?.active, true);
  assert.equal(view.empty, false);

  controller.reportSurface("task-a", { visible: true, bounds: SURFACE_BOUNDS });
  await flush();
  const showsA = bridge.callsOf("showSurface");
  assert.equal(showsA.length, 1);
  assert.equal(showsA[0].taskId, "task-a");
  assert.deepEqual(showsA[0].args[0], { bounds: SURFACE_BOUNDS });

  controller.setSelectedTask("task-b");
  await flush();
  assert.equal(
    bridge.callsOf("hideSurface").some(call => call.taskId === "task-a"),
    true,
    "switching tasks must hide the previous task surface",
  );
  view = viewOf(controller, "task-b");
  assert.equal(view.taskId, "task-b");
  assert.equal(view.url, "http://127.0.0.1:8080/b");
  assert.equal(view.device, "mobile");
  assert.equal(view.devices.find(option => option.preset === "mobile")?.active, true);
  // Task A's cached state is not overwritten by task B.
  const viewA = viewOf(controller, "task-a");
  assert.equal(viewA.url, "http://localhost:5173/a");
  assert.equal(viewA.device, "tablet");

  // A stale report for the previous task must not show its view again.
  controller.reportSurface("task-a", { visible: true, bounds: SURFACE_BOUNDS });
  controller.reportSurface("task-b", {
    visible: true,
    bounds: { x: 0, y: 0, width: 200, height: 150 },
  });
  await flush();
  assert.equal(
    bridge.callsOf("showSurface").filter(call => call.taskId === "task-a").length,
    1,
  );
  const showsB = bridge.callsOf("showSurface").filter(call => call.taskId === "task-b");
  assert.equal(showsB.length, 1);
  assert.deepEqual(showsB[0].args[0], { bounds: { x: 0, y: 0, width: 200, height: 150 } });

  // Switching back restores A from its own state; B's surface is hidden.
  controller.setSelectedTask("task-a");
  await flush();
  assert.equal(
    bridge.callsOf("hideSurface").some(call => call.taskId === "task-b"),
    true,
  );
  view = viewOf(controller, "task-a");
  assert.equal(view.url, "http://localhost:5173/a");
  assert.equal(view.device, "tablet");
  controller.dispose();
});

test("selection card is task-scoped: pick does not auto-attach and cards clear on switch while chips stay per task", async () => {
  const { bridge, controller } = setup();
  bridge.setState("task-a", readyState("task-a"));
  bridge.setState("task-b", readyState("task-b"));
  controller.setSelectedTask("task-a");
  await flush();

  bridge.pickResults.push({
    status: "selected",
    selection: makeSelection("task-a"),
  });
  await controller.togglePicker("task-a");
  let ui = controller.getTaskUiState("task-a")!;
  assert.ok(ui.selection !== null);
  assert.equal(ui.staged.length, 0, "picking must never auto-attach");
  assert.equal(controller.stagedAttachments("task-a").length, 0);

  const card = buildSelectionCardView(ui.selection!, ui.selectionMetadataOnly);
  assert.equal(card.notice, PREVIEW_ATTACHMENT_NOTICE);
  assert.equal(card.notice, "The attachment will be sent to the model and stored in the local Canon.");
  assert.equal(card.selector, '[data-testid="save"]');
  assert.equal(card.domPath, "html > body > main > form > button:nth-of-type(1)");
  assert.equal(card.tag, "button");
  assert.equal(card.role, "button");
  assert.equal(card.excerpt?.visibleText, "Save changes");
  assert.equal(card.canAdd, true);

  // No bridge call happens on add: nothing is sent or navigated.
  const callsBeforeAdd = bridge.calls.length;
  const attachment = controller.addSelectionToMessage("task-a");
  assert.ok(attachment !== null);
  assert.equal(bridge.calls.length, callsBeforeAdd, "add to message must stay local");
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.selection, null);
  assert.equal(ui.staged.length, 1);
  assert.equal(controller.stagedAttachments("task-a").length, 1);

  // Pick another selection and leave it on the card, then switch tasks.
  bridge.pickResults.push({
    status: "selected",
    selection: makeSelection("task-a", {
      selectionId: "selection-2",
      selector: "#cancel",
      selectorStrategy: "id",
    }),
  });
  await controller.togglePicker("task-a");
  assert.ok(controller.getTaskUiState("task-a")!.selection !== null);
  controller.setSelectedTask("task-b");
  await flush();
  const uiB = controller.getTaskUiState("task-b")!;
  assert.equal(uiB.selection, null);
  assert.equal(uiB.staged.length, 0);
  assert.equal(buildComposerStagingView("task-b", uiB).chips.length, 0);
  controller.setSelectedTask("task-a");
  await flush();
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.selection, null, "temporary selection card is cleared on task switch");
  assert.equal(ui.staged.length, 1, "staged chips stay in their task's UI memory");
  const staging = buildComposerStagingView("task-a", ui);
  assert.equal(staging.chips.length, 1);
  assert.equal(staging.notice, PREVIEW_ATTACHMENT_NOTICE);
  assert.equal(staging.chips[0].selector, '[data-testid="save"]');
  assert.equal(staging.chips[0].url, "http://localhost:5173/settings");

  // Controller refuses to act for a non-selected task.
  bridge.pickResults.push({
    status: "selected",
    selection: makeSelection("task-b"),
  });
  await controller.togglePicker("task-b");
  assert.equal(controller.getTaskUiState("task-b")!.selection, null);
  assert.equal(bridge.callsOf("pickElement").some(call => call.taskId === "task-b"), false);
  assert.equal(controller.addSelectionToMessage("task-b"), null);
  controller.dispose();
});

test("picker lifecycle: active toggle cancels, late result is discarded, not-ready and cross-task results are refused", async () => {
  const { bridge, controller } = setup();
  bridge.setState("task-a", makePreviewState("task-a"));
  controller.setSelectedTask("task-a");
  await flush();

  // Not ready: picker is refused locally.
  await controller.togglePicker("task-a");
  assert.equal(bridge.callsOf("pickElement").length, 0);
  assert.match(controller.getTaskUiState("task-a")!.error ?? "", /Load a page before selecting/i);

  bridge.setState("task-a", readyState("task-a"));
  bridge.emitState("task-a");
  const pending = deferred<PreviewPickResult>();
  bridge.pickResults.push(() => pending.promise);
  const pickPromise = controller.togglePicker("task-a");
  let ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.pickerActive, true);
  let view = viewOf(controller, "task-a");
  assert.equal(view.pickerActive, true);
  assert.equal(view.canTogglePicker, true);
  assert.equal(view.pickerLabel, "Cancel picker");

  // Toggling off cancels and bumps the picker token.
  await controller.togglePicker("task-a");
  assert.equal(bridge.callsOf("cancelPicker").length, 1);
  assert.equal(controller.getTaskUiState("task-a")!.pickerActive, false);
  pending.resolve({ status: "selected", selection: makeSelection("task-a") });
  await pickPromise;
  await flush();
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.selection, null, "a result after cancel must be discarded");

  // Cancelled result sets no card.
  bridge.pickResults.push({ status: "cancelled", reason: "user" });
  await controller.togglePicker("task-a");
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.pickerActive, false);
  assert.equal(ui.selection, null);
  assert.match(ui.statusNotice ?? "", /cancelled/i);

  // Cross-task selection is refused.
  bridge.pickResults.push({
    status: "selected",
    selection: makeSelection("task-b"),
  });
  await controller.togglePicker("task-a");
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.selection, null);
  assert.match(ui.error ?? "", /different task/i);

  // Picker events update state.
  bridge.emit({ type: "pick-started", taskId: "task-a" });
  assert.equal(controller.getTaskUiState("task-a")!.pickerActive, true);
  bridge.emit({ type: "pick-ended", taskId: "task-a", reason: "cancelled" });
  assert.equal(controller.getTaskUiState("task-a")!.pickerActive, false);
  controller.dispose();
});

test("metadata-only toggle removes and restores the excerpt on the card and on chips", async () => {
  const { bridge, controller } = setup();
  bridge.setState("task-a", readyState("task-a"));
  controller.setSelectedTask("task-a");
  await flush();
  bridge.pickResults.push({
    status: "selected",
    selection: makeSelection("task-a"),
  });
  await controller.togglePicker("task-a");
  let ui = controller.getTaskUiState("task-a")!;
  assert.ok(ui.selection !== null);

  controller.setSelectionMetadataOnly("task-a", true);
  ui = controller.getTaskUiState("task-a")!;
  let card = buildSelectionCardView(ui.selection!, ui.selectionMetadataOnly);
  assert.equal(card.metadataOnly, true);
  assert.equal(card.excerpt, null);
  assert.equal(card.notice, PREVIEW_ATTACHMENT_NOTICE);

  const attachment = controller.addSelectionToMessage("task-a");
  assert.ok(attachment !== null);
  assert.equal("excerpt" in attachment, false);
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.staged[0].metadataOnly, true);
  let staging = buildComposerStagingView("task-a", ui);
  assert.equal(staging.chips[0].metadataOnly, true);
  assert.equal(staging.chips[0].excerptBytes, 0);
  assert.equal(staging.hasMetadataOnlyChip, true);

  // Toggle the chip back to include the excerpt: rebuilt from in-memory source.
  controller.setChipMetadataOnly("task-a", attachment.attachmentId, false);
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.staged[0].metadataOnly, false);
  assert.equal(ui.staged[0].attachment.attachmentId, attachment.attachmentId);
  assert.equal(ui.staged[0].attachment.excerpt?.visibleText, "Save changes");
  staging = buildComposerStagingView("task-a", ui);
  assert.equal(staging.chips[0].metadataOnly, false);
  assert.ok(staging.chips[0].excerptBytes > 0);
  assert.equal(staging.hasExcerptChip, true);

  controller.setChipMetadataOnly("task-a", attachment.attachmentId, true);
  ui = controller.getTaskUiState("task-a")!;
  assert.equal("excerpt" in ui.staged[0].attachment, false);
  assert.equal(ui.staged[0].metadataOnly, true);

  // Metadata-only default on the card creates a metadata-only chip.
  bridge.pickResults.push({
    status: "selected",
    selection: makeSelection("task-a", { selectionId: "selection-2" }),
  });
  await controller.togglePicker("task-a");
  controller.setSelectionMetadataOnly("task-a", true);
  const second = controller.addSelectionToMessage("task-a");
  assert.ok(second !== null);
  assert.equal("excerpt" in second, false);
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.staged[1].metadataOnly, true);

  // Removing a chip is local.
  controller.removeChip("task-a", attachment.attachmentId);
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.staged.length, 1);
  assert.equal(ui.staged[0].attachmentId, second.attachmentId);
  controller.dispose();
});

test("caps: at most 4 attachments per message and over-cap compose is refused locally", async () => {
  const { bridge, controller } = setup();
  bridge.setState("task-a", readyState("task-a"));
  controller.setSelectedTask("task-a");
  await flush();
  for (let index = 0; index < 4; index += 1) {
    await pickAndAdd(
      controller,
      bridge,
      "task-a",
      makeSelection("task-a", { selectionId: `sel-${index}` }),
    );
  }
  let ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.staged.length, 4);
  let staging = buildComposerStagingView("task-a", ui);
  assert.equal(staging.atLimit, true);

  bridge.pickResults.push({
    status: "selected",
    selection: makeSelection("task-a", { selectionId: "sel-5" }),
  });
  await controller.togglePicker("task-a");
  const fifth = controller.addSelectionToMessage("task-a");
  assert.equal(fifth, null);
  ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.staged.length, 4);
  assert.match(ui.stagingError ?? "", /At most 4 preview attachments/i);
  staging = buildComposerStagingView("task-a", ui);
  assert.equal(staging.error, ui.stagingError);

  // Valid compose keeps the objective to typed text only.
  const ok = controller.composeForSend("task-a", "  fix the header  ");
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.composed.objective, "fix the header");
    assert.ok(ok.composed.message.startsWith("fix the header\n\n"));
    assert.equal(ok.composed.blockHashes.length, 4);
    const parsed = parseContextAttachments(ok.composed.message);
    assert.equal(parsed.userText, "fix the header");
    assert.equal(parsed.attachments.length, 4);
    assert.equal(parsed.invalidBlocks.length, 0);
  }

  // Over-cap composed message is refused before any send.
  const over = controller.composeForSend("task-a", "a".repeat(245760));
  assert.equal(over.ok, false);
  if (!over.ok) assert.match(over.error, /too large/i);

  // Empty instruction is refused.
  const empty = controller.composeForSend("task-a", "   ");
  assert.equal(empty.ok, false);

  // Composing for another task is refused.
  const wrong = controller.composeForSend("task-b", "hi");
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.match(wrong.error, /different task/i);
  controller.dispose();
});

test("surface visibility: hide on blur, document hidden, invalid bounds, archive, and on task removal", async () => {
  const { bridge, controller } = setup();
  bridge.setState("task-a", readyState("task-a"));
  controller.setSelectedTask("task-a");
  await flush();

  controller.reportSurface("task-a", { visible: true, bounds: SURFACE_BOUNDS });
  await flush();
  assert.equal(bridge.callsOf("showSurface").length, 1);
  // Same bounds again are deduplicated.
  controller.reportSurface("task-a", { visible: true, bounds: { ...SURFACE_BOUNDS } });
  await flush();
  assert.equal(bridge.callsOf("showSurface").length, 1);
  // New bounds report a new binding.
  const newBounds = { x: 5, y: 6, width: 250, height: 300 };
  controller.reportSurface("task-a", { visible: true, bounds: newBounds });
  await flush();
  assert.equal(bridge.callsOf("showSurface").length, 2);
  assert.deepEqual(bridge.callsOf("showSurface")[1].args[0], { bounds: newBounds });

  controller.setWindowFocused(false);
  await flush();
  assert.equal(bridge.callsOf("hideSurface").length, 1);
  controller.setWindowFocused(true);
  await flush();
  assert.equal(bridge.callsOf("showSurface").length, 3);
  assert.deepEqual(bridge.callsOf("showSurface")[2].args[0], { bounds: newBounds });

  controller.setDocumentHidden(true);
  await flush();
  assert.equal(bridge.callsOf("hideSurface").length, 2);
  controller.setDocumentHidden(false);
  await flush();
  assert.equal(bridge.callsOf("showSurface").length, 4);

  // Invalid bounds never reach the bridge and hide an existing surface.
  const showBefore = bridge.callsOf("showSurface").length;
  controller.reportSurface("task-a", {
    visible: true,
    bounds: { x: 0, y: 0, width: 0, height: 100 },
  });
  await flush();
  assert.equal(bridge.callsOf("showSurface").length, showBefore);
  assert.equal(bridge.callsOf("hideSurface").length, 3);
  controller.reportSurface("task-a", {
    visible: true,
    bounds: { x: Number.NaN, y: 0, width: 10, height: 10 },
  });
  await flush();
  assert.equal(bridge.callsOf("showSurface").length, showBefore);

  // Archived task: surface hidden, view disabled, picker/add refused.
  controller.reportSurface("task-a", { visible: true, bounds: SURFACE_BOUNDS });
  await flush();
  assert.equal(bridge.callsOf("showSurface").length, showBefore + 1);
  controller.setTaskArchived("task-a", true);
  await flush();
  const hideCount = bridge.callsOf("hideSurface").length;
  assert.ok(hideCount >= 4);
  const archivedView = viewOf(controller, "task-a");
  assert.equal(archivedView.archived, true);
  assert.equal(archivedView.canGo, false);
  assert.equal(archivedView.canTogglePicker, false);
  assert.ok(archivedView.archivedHint !== null);
  controller.reportSurface("task-a", { visible: true, bounds: SURFACE_BOUNDS });
  await flush();
  assert.equal(bridge.callsOf("showSurface").length, showBefore + 1);
  assert.equal(await controller.openInput("task-a", "5173"), false);
  assert.match(controller.getTaskUiState("task-a")!.error ?? "", /Archived tasks are read-only/i);

  controller.setTaskRemoved("task-a");
  await flush();
  assert.equal(controller.getTaskUiState("task-a"), null);
  assert.equal(controller.selectedTaskId, null);
  controller.dispose();
});

test("address bar validation and navigation flow (ports, URLs, blocked, errors)", async () => {
  const { bridge, controller } = setup();
  controller.setSelectedTask("task-a");
  await flush();
  const initial = viewOf(controller, "task-a");
  assert.equal(initial.empty, true);
  assert.equal(initial.loaded, true);

  for (const bad of ["", "   ", "0", "65536", "70000", "12.5", "not a url", "a".repeat(2049)]) {
    const ok = await controller.openInput("task-a", bad);
    assert.equal(ok, false, `expected ${JSON.stringify(bad.slice(0, 20))} to be rejected`);
  }
  assert.equal(bridge.callsOf("open").length, 0);
  assert.equal(bridge.callsOf("navigate").length, 0);
  assert.match(controller.getTaskUiState("task-a")!.error ?? "", /URL|Port|port/i);

  // Valid port on a blank task opens by port and normalizes to loopback.
  assert.equal(await controller.openInput("task-a", "5173"), true);
  assert.deepEqual(bridge.callsOf("open")[0].args[0], { port: 5173 });
  let view = viewOf(controller, "task-a");
  assert.equal(view.url, "http://127.0.0.1:5173/");
  assert.equal(view.status, "ready");
  assert.equal(view.canStop, true);
  assert.equal(view.canOpenExternal, true);
  assert.equal(view.canTogglePicker, true);

  // A second port navigates rather than reopening.
  assert.equal(await controller.openInput("task-a", "8080"), true);
  assert.equal(bridge.callsOf("navigate")[0].args[0], "http://127.0.0.1:8080/");
  view = viewOf(controller, "task-a");
  assert.equal(view.url, "http://127.0.0.1:8080/");

  // URL navigation stores the sanitized origin + pathname only.
  assert.equal(
    await controller.openInput("task-a", "http://localhost:3000/app?token=secret#frag"),
    true,
  );
  view = viewOf(controller, "task-a");
  assert.equal(view.url, "http://localhost:3000/app");
  assert.equal(JSON.stringify(view).includes("token=secret"), false);

  // Blocked scheme surfaces a visible blocked state and reason copy.
  assert.equal(await controller.openInput("task-a", "file:///C:/secret.txt"), true);
  view = viewOf(controller, "task-a");
  assert.equal(view.status, "blocked");
  assert.equal(view.blocked?.reason, "scheme_not_allowed");
  assert.match(view.blocked?.message ?? "", /scheme is blocked/i);
  assert.match(view.blocked?.attemptedUrl ?? "", /C:\/secret\.txt/);

  // External HTTPS without opt-in prompts for the exact origin and never auto-retries.
  assert.equal(await controller.openInput("task-a", "https://example.com/path?x=1"), true);
  view = viewOf(controller, "task-a");
  assert.equal(view.blocked?.reason, "external_https_requires_opt_in");
  assert.equal(view.optIn?.origin, "https://example.com");
  const navigateCallsBeforeAllow = bridge.callsOf("navigate").length;
  assert.equal(await controller.allowExternalOrigin("task-a", "https://example.com"), true);
  assert.equal(bridge.callsOf("allowExternalOrigin").length, 1);
  assert.equal(
    bridge.callsOf("navigate").length,
    navigateCallsBeforeAllow,
    "allowing an origin must not auto-navigate or auto-retry",
  );
  view = viewOf(controller, "task-a");
  assert.equal(view.optIn, null);
  assert.match(view.statusNotice ?? "", /Press Go/i);
  assert.deepEqual(view.externalAllowedOrigins, ["https://example.com"]);

  // Explicit fresh Go succeeds after opt-in.
  assert.equal(await controller.openInput("task-a", "https://example.com/path"), true);
  view = viewOf(controller, "task-a");
  assert.equal(view.url, "https://example.com/path");
  assert.equal(view.blocked, null);
  assert.equal(view.status, "ready");

  // Revoke removes the session opt-in.
  assert.equal(await controller.revokeExternalOrigin("task-a", "https://example.com"), true);
  view = viewOf(controller, "task-a");
  assert.deepEqual(view.externalAllowedOrigins, []);

  // Bridge errors are surfaced and sanitized.
  bridge.failures.set("reload", new Error("boom\u0000 secret-ish line\u2028more"));
  assert.equal(await controller.reload("task-a"), false);
  const error = controller.getTaskUiState("task-a")!.error ?? "";
  assert.equal(/[\u0000\u2028]/.test(error), false);
  assert.match(error, /boom/);

  // Dismiss clears the error.
  controller.clearError("task-a");
  assert.equal(controller.getTaskUiState("task-a")!.error, null);

  // Opt-in Cancel dismisses the prompt without calling the bridge.
  bridge.setState(
    "task-a",
    makePreviewState("task-a", {
      status: "blocked",
      blocked: {
        reason: "external_https_requires_opt_in",
        origin: "https://other.example",
        attemptedUrl: "https://other.example/",
        at: FIXED_NOW,
      },
    }),
  );
  bridge.emitState("task-a");
  view = viewOf(controller, "task-a");
  assert.equal(view.optIn?.origin, "https://other.example");
  const allowCalls = bridge.callsOf("allowExternalOrigin").length;
  controller.dismissOptIn("task-a");
  view = viewOf(controller, "task-a");
  assert.equal(view.optIn, null);
  assert.equal(bridge.callsOf("allowExternalOrigin").length, allowCalls);
  controller.dispose();
});

test("state echoes do not reopen a dismissed or allowed external-HTTPS opt-in; explicit Go prompts again", async () => {
  const { bridge, controller } = setup();
  bridge.setState("task-a", readyState("task-a"));
  controller.setSelectedTask("task-a");
  await flush();

  assert.equal(await controller.openInput("task-a", "https://example.com/"), true);
  assert.equal(viewOf(controller, "task-a").optIn?.origin, "https://example.com");
  const blockedState = controller.getTaskUiState("task-a")!.state;
  assert.equal(blockedState.blocked?.reason, "external_https_requires_opt_in");
  assert.equal(blockedState.blocked?.origin, "https://example.com");

  controller.dismissOptIn("task-a");
  assert.equal(viewOf(controller, "task-a").optIn, null);
  // showSurface/focus echoes repeat the same still-blocked task state.
  bridge.emitState("task-a");
  bridge.emitState("task-a");
  assert.equal(viewOf(controller, "task-a").optIn, null);

  // A fresh explicit Go to the same URL prompts again.
  assert.equal(await controller.openInput("task-a", "https://example.com/"), true);
  assert.equal(viewOf(controller, "task-a").optIn?.origin, "https://example.com");

  // Allow: the real manager keeps the blocked state until navigation; mirror
  // that stale blocked state on the allow response and in a following echo.
  const originalAllow = bridge.allowExternalOrigin.bind(bridge);
  bridge.allowExternalOrigin = async (taskId, origin) => {
    await originalAllow(taskId, origin);
    const stale = makePreviewState(taskId, {
      ...blockedState,
      externalAllowedOrigins: [origin],
    });
    bridge.setState(taskId, stale);
    return { ...stale };
  };
  assert.equal(await controller.allowExternalOrigin("task-a", "https://example.com"), true);
  assert.equal(viewOf(controller, "task-a").optIn, null);
  bridge.emitState("task-a");
  assert.equal(viewOf(controller, "task-a").optIn, null);
  assert.match(viewOf(controller, "task-a").statusNotice ?? "", /Press Go/i);

  controller.dispose();
});

test("toolbar actions call the bridge for the selected task and surface state changes", async () => {
  const { bridge, controller } = setup();
  bridge.setState(
    "task-a",
    readyState("task-a", {
      history: [
        { url: "http://localhost:5173/a", visitedAt: FIXED_NOW },
        { url: "http://localhost:5173/b", visitedAt: FIXED_NOW },
      ],
      historyIndex: 1,
    }),
  );
  controller.setSelectedTask("task-a");
  await flush();
  let view = viewOf(controller, "task-a");
  assert.equal(view.canBack, true);
  assert.equal(view.canForward, false);
  assert.equal(await controller.back("task-a"), true);
  assert.equal(bridge.callsOf("back").length, 1);
  assert.equal(viewOf(controller, "task-a").url, "http://localhost:5173/a");
  view = viewOf(controller, "task-a");
  assert.equal(view.canForward, true);
  assert.equal(await controller.forward("task-a"), true);
  assert.equal(viewOf(controller, "task-a").url, "http://localhost:5173/b");

  assert.equal(await controller.setDevice("task-a", "mobile"), true);
  assert.deepEqual(bridge.callsOf("setDevice")[0].args, ["mobile"]);
  view = viewOf(controller, "task-a");
  assert.equal(view.device, "mobile");
  assert.equal(view.devices.find(option => option.preset === "mobile")?.active, true);
  assert.equal(await controller.setDevice("task-a", "watch" as never), false);
  assert.equal(bridge.callsOf("setDevice").length, 1);

  assert.equal(await controller.stop("task-a"), true);
  view = viewOf(controller, "task-a");
  assert.equal(view.status, "stopped");
  assert.match(view.statusMessage ?? "", /Stopped/);
  assert.equal(view.canStop, false);
  assert.equal(view.canReload, true);

  assert.equal(await controller.reload("task-a"), true);
  assert.equal(bridge.callsOf("reload").length, 1);
  assert.equal(viewOf(controller, "task-a").status, "ready");

  assert.equal(await controller.openExternal("task-a"), true);
  assert.equal(bridge.callsOf("openExternal").length, 1);

  // Wrong task id never calls the bridge.
  assert.equal(await controller.reload("task-b"), false);
  assert.equal(bridge.callsOf("reload").length, 1);
  controller.dispose();
});

test("bridge events update only their own task; wrong-task state responses are ignored", async () => {
  const { bridge, controller } = setup();
  bridge.setState("task-a", readyState("task-a"));
  controller.setSelectedTask("task-a");
  await flush();

  bridge.emit({
    type: "state",
    state: readyState("task-a", {
      url: "http://localhost:5173/event",
      device: "mobile",
    }),
  });
  let view = viewOf(controller, "task-a");
  assert.equal(view.url, "http://localhost:5173/event");
  assert.equal(view.device, "mobile");

  bridge.emit({
    type: "state",
    state: readyState("task-b", { url: "http://localhost:5173/other" }),
  });
  view = viewOf(controller, "task-a");
  assert.equal(view.url, "http://localhost:5173/event");
  assert.equal(
    viewOf(controller, "task-b").url,
    "http://localhost:5173/other",
  );

  bridge.emit({
    type: "external-opt-in-required",
    taskId: "task-a",
    origin: "https://example.org",
    attemptedUrl: "https://example.org/page",
  });
  view = viewOf(controller, "task-a");
  assert.equal(view.optIn?.origin, "https://example.org");

  bridge.emit({
    type: "navigation-blocked",
    taskId: "task-a",
    blocked: {
      reason: "download_blocked",
      origin: null,
      attemptedUrl: "http://localhost:5173/file.zip",
      at: FIXED_NOW,
    },
  });
  view = viewOf(controller, "task-a");
  assert.equal(view.blocked?.reason, "download_blocked");
  assert.match(view.blocked?.message ?? "", /Downloads are blocked/i);

  const wrongBridge = new FakePreviewBridge({ getStateTaskId: () => "task-other" });
  const wrongController = new PreviewUiController({
    bridge: wrongBridge,
    now: () => FIXED_NOW,
  });
  wrongController.setSelectedTask("task-a");
  await flush();
  const wrongView = viewOf(wrongController, "task-a");
  assert.equal(wrongView.url, null);
  assert.match(
    wrongController.getTaskUiState("task-a")!.error ?? "",
    /different task/i,
  );
  controller.dispose();
  wrongController.dispose();
});

test("controller without a bridge is unavailable, refuses actions, and never crashes", async () => {
  const controller = new PreviewUiController({ bridge: null, now: () => FIXED_NOW });
  controller.setSelectedTask("task-a");
  await flush();
  const view = viewOf(controller, "task-a", false);
  assert.equal(view.bridgeAvailable, false);
  assert.equal(view.canGo, false);
  assert.equal(view.canTogglePicker, false);
  assert.ok(view.unavailableHint !== null);
  assert.equal(await controller.openInput("task-a", "5173"), false);
  assert.match(controller.getTaskUiState("task-a")!.error ?? "", /unavailable/i);
  assert.equal(controller.addSelectionToMessage("task-a"), null);
  await controller.togglePicker("task-a");
  assert.equal(controller.getTaskUiState("task-a")!.pickerActive, false);
  controller.reportSurface("task-a", { visible: true, bounds: SURFACE_BOUNDS });
  const empty = controller.composeForSend("task-a", "hello");
  assert.equal(empty.ok, true);
  controller.dispose();
});

test("bridge failures for surface show and picker are reported without throwing", async () => {
  const { bridge, controller } = setup();
  bridge.setState("task-a", readyState("task-a"));
  controller.setSelectedTask("task-a");
  await flush();

  bridge.failures.set("showSurface", new PreviewError("PREVIEW_SURFACE_INVALID", "bad bounds"));
  controller.reportSurface("task-a", { visible: true, bounds: SURFACE_BOUNDS });
  await flush();
  assert.match(controller.getTaskUiState("task-a")!.error ?? "", /surface bounds are invalid/i);

  bridge.setState("task-a", readyState("task-a"));
  bridge.emitState("task-a");
  bridge.failures.set("pickElement", new PreviewError("PREVIEW_NOT_READY", "not ready"));
  await controller.togglePicker("task-a");
  const ui = controller.getTaskUiState("task-a")!;
  assert.equal(ui.pickerActive, false);
  assert.match(ui.error ?? "", /not ready/i);
  controller.dispose();
});

test("explicit reload after external opt-in re-attempts the blocked URL without auto-navigation", async () => {
  const { bridge, controller } = setup();
  bridge.setState(
    "task-a",
    makePreviewState("task-a", {
      status: "blocked",
      url: null,
      blocked: {
        reason: "external_https_requires_opt_in",
        origin: "https://example.com",
        attemptedUrl: "https://example.com/path",
        at: FIXED_NOW,
      },
    }),
  );
  controller.setSelectedTask("task-a");
  await flush();
  assert.equal(viewOf(controller, "task-a").canReload, false);

  assert.equal(await controller.allowExternalOrigin("task-a", "https://example.com"), true);
  assert.equal(bridge.callsOf("navigate").length, 0, "allow never navigates or retries");
  // The real manager keeps the blocked state and records the opt-in; mirror
  // that state shape here (the test fake clears the blocked notice on allow).
  bridge.setState(
    "task-a",
    makePreviewState("task-a", {
      status: "blocked",
      url: null,
      externalAllowedOrigins: ["https://example.com"],
      blocked: {
        reason: "external_https_requires_opt_in",
        origin: "https://example.com",
        attemptedUrl: "https://example.com/path",
        at: FIXED_NOW,
      },
    }),
  );
  bridge.emitState("task-a");
  assert.equal(viewOf(controller, "task-a").canReload, true);

  assert.equal(await controller.reload("task-a"), true);
  assert.deepEqual(bridge.callsOf("navigate")[0]?.args, ["https://example.com/path"]);
  assert.equal(bridge.callsOf("reload").length, 0);
  controller.dispose();
});
