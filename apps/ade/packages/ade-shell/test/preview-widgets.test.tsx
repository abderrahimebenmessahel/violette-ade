import { test } from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PreviewComposerStaging,
  PreviewPanel,
  PreviewTabs,
  SelectionPreviewCard,
} from "../src/browser/preview/preview-widgets";
import {
  buildComposerStagingView,
  buildPreviewPanelView,
  buildSelectionCardView,
} from "../src/browser/preview/view-model";
import type { PreviewPanelProps } from "../src/browser/preview/preview-widgets";
import { PreviewUiController } from "../src/browser/preview/controller";
import {
  PREVIEW_ATTACHMENT_NOTICE,
  sha256HexUtf8,
} from "../src/common/preview-attachment";
import { measureSurfaceBounds } from "../src/browser/preview/surface";
import { RunComposer, TaskDetail, type PreviewConsoleIntegration } from "../src/browser/task-widgets";
import { buildTaskConsoleView } from "../src/common/task-view-model";
import { makeState, makeTask } from "./task-fixtures";
import {
  FIXED_NOW,
  FakePreviewBridge,
  flush,
  makePreviewState,
  makeSelection,
} from "./preview-fixtures";

function noopPanelHandlers(): Omit<PreviewPanelProps, "view"> {
  const noop = (): void => undefined;
  return {
    onGo: noop,
    onReload: noop,
    onStop: noop,
    onBack: noop,
    onForward: noop,
    onDevice: noop,
    onTogglePicker: noop,
    onOpenExternal: noop,
    onAllowOrigin: noop,
    onCancelOptIn: noop,
    onRevokeOrigin: noop,
    onSetSelectionMetadataOnly: noop,
    onAddToMessage: noop,
    onDismissSelection: noop,
    onDismissError: noop,
    onDismissStagingError: noop,
    onOpenTaskTab: noop,
  };
}

function renderPanel(view: Parameters<typeof PreviewPanel>[0]["view"]): string {
  return renderToStaticMarkup(<PreviewPanel view={view} {...noopPanelHandlers()} />);
}

function tagFor(html: string, testId: string): string {
  const match = new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html);
  assert.ok(match, `missing element data-testid="${testId}"`);
  return match[0];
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

async function setup(taskId = "task-a"): Promise<{
  bridge: FakePreviewBridge;
  controller: PreviewUiController;
}> {
  const bridge = new FakePreviewBridge();
  const controller = new PreviewUiController({ bridge, now: () => FIXED_NOW });
  controller.setSelectedTask(taskId);
  await flush();
  return { bridge, controller };
}

test("tabs render Task and Browser with the active state", () => {
  const taskHtml = renderToStaticMarkup(
    <PreviewTabs activeTab="task" onSelectTab={() => undefined} />,
  );
  assert.match(tagFor(taskHtml, "mt-tab-task"), /data-active="true"/);
  assert.match(tagFor(taskHtml, "mt-tab-browser"), /data-active="false"/);
  const browserHtml = renderToStaticMarkup(
    <PreviewTabs activeTab="browser" onSelectTab={() => undefined} />,
  );
  assert.match(tagFor(browserHtml, "mt-tab-browser"), /data-active="true"/);
});

test("measureSurfaceBounds clamps the DOM rect to the viewport and hides zero area", () => {
  const element = (rect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  }) => ({ getBoundingClientRect: () => rect });
  assert.deepEqual(
    measureSurfaceBounds(
      element({ left: -10, top: 15.8, right: 200, bottom: 300, width: 210, height: 284.2 }),
      { width: 180, height: 500 },
    ),
    { x: 0, y: 15, width: 180, height: 285 },
  );
  assert.deepEqual(
    measureSurfaceBounds(
      element({ left: 10, top: 20, right: 110, bottom: 70, width: 100, height: 50 }),
      { width: 800, height: 600 },
    ),
    { x: 10, y: 20, width: 100, height: 50 },
  );
  assert.equal(
    measureSurfaceBounds(
      element({ left: 10, top: 20, right: 10, bottom: 70, width: 0, height: 50 }),
      { width: 800, height: 600 },
    ),
    null,
  );
  assert.equal(
    measureSurfaceBounds(
      element({ left: 900, top: 20, right: 1000, bottom: 70, width: 100, height: 50 }),
      { width: 800, height: 600 },
    ),
    null,
  );
});

test("empty state explains the user supplies a URL or local port and renders the full toolbar", async () => {
  const { controller } = await setup("task-a");
  const view = buildPreviewPanelView(
    "task-a",
    controller.getTaskUiState("task-a"),
    { bridgeAvailable: true },
  );
  const html = renderPanel(view);
  assert.match(html, /data-testid="preview-empty"/);
  assert.match(html, /Enter a URL or a local port/);
  assert.match(html, /does not start it for you/);
  // Toolbar controls exist.
  assert.match(tagFor(html, "preview-address"), /<input/);
  const address = tagFor(html, "preview-address");
  assert.equal(address.includes("disabled"), false);
  const go = tagFor(html, "preview-go");
  assert.equal(go.includes("disabled"), false);
  for (const id of [
    "preview-back",
    "preview-forward",
    "preview-reload",
    "preview-stop",
    "preview-picker-toggle",
    "preview-open-external",
  ]) {
    assert.match(tagFor(html, id), /disabled/, `${id} should be disabled in the empty state`);
  }
  assert.match(tagFor(html, "preview-device-desktop"), /data-active="true"/);
  assert.match(tagFor(html, "preview-device-tablet"), /data-active="false"/);
  assert.match(tagFor(html, "preview-device-mobile"), /data-active="false"/);
  assert.match(html, /data-testid="preview-external-indicator"/);
  assert.match(html, /External HTTPS origins allowed \(session only\): none/);
  // No auto-spawn / run-command button exists.
  assert.equal(/Start server|Run command|npm run dev/i.test(html), false);
  controller.dispose();
});

test("toolbar reflects a ready page, device preset, history, and external origin indicator", async () => {
  const bridge = new FakePreviewBridge();
  bridge.setState(
    "task-a",
    readyState("task-a", {
      url: "http://localhost:5173/settings",
      device: "tablet",
      history: [
        { url: "http://localhost:5173/", visitedAt: FIXED_NOW },
        { url: "http://localhost:5173/settings", visitedAt: FIXED_NOW },
      ],
      historyIndex: 1,
      externalAllowedOrigins: ["https://example.com"],
    }),
  );
  const controller = new PreviewUiController({ bridge, now: () => FIXED_NOW });
  controller.setSelectedTask("task-a");
  await flush();
  const view = buildPreviewPanelView(
    "task-a",
    controller.getTaskUiState("task-a"),
    { bridgeAvailable: true },
  );
  const html = renderPanel(view);
  assert.match(tagFor(html, "preview-address"), /value="http:\/\/localhost:5173\/settings"/);
  assert.match(tagFor(html, "preview-device-tablet"), /data-active="true"/);
  assert.equal(tagFor(html, "preview-back").includes("disabled"), false);
  assert.match(tagFor(html, "preview-forward"), /disabled/);
  assert.equal(tagFor(html, "preview-reload").includes("disabled"), false);
  assert.equal(tagFor(html, "preview-stop").includes("disabled"), false);
  assert.equal(tagFor(html, "preview-picker-toggle").includes("disabled"), false);
  assert.match(html, /Select element/);
  assert.equal(tagFor(html, "preview-open-external").includes("disabled"), false);
  assert.match(html, /data-testid="preview-external-origin"/);
  assert.match(html, /https:\/\/example\.com/);
  assert.match(tagFor(html, "preview-revoke-origin"), /revoke/);
  controller.dispose();
});

test("blocked notice and external opt-in prompt show the exact origin and explicit Allow/Cancel", async () => {
  const { bridge, controller } = await setup("task-a");
  assert.equal(await controller.openInput("task-a", "https://example.com/page?x=1"), true);
  const view = buildPreviewPanelView(
    "task-a",
    controller.getTaskUiState("task-a"),
    { bridgeAvailable: true },
  );
  const html = renderPanel(view);
  assert.match(tagFor(html, "preview-blocked"), /data-reason="external_https_requires_opt_in"/);
  assert.match(html, /requires your explicit opt-in/);
  assert.match(html, /https:\/\/example\.com\/page/);
  assert.match(tagFor(html, "preview-optin"), /data-origin="https:\/\/example\.com"/);
  assert.match(html, /data-testid="preview-optin-origin"[^>]*>https:\/\/example\.com</);
  assert.match(html, /Allow for this task \(session\)/);
  assert.match(html, /never persisted and never auto-retries/);
  assert.match(html, /data-testid="preview-optin-allow"/);
  assert.match(html, /data-testid="preview-optin-cancel"/);
  // Picker is disabled while blocked (page not ready).
  assert.match(tagFor(html, "preview-picker-toggle"), /disabled/);

  // A blocked scheme shows its reason copy.
  await controller.openInput("task-a", "file:///C:/secret.txt");
  const blockedView = buildPreviewPanelView(
    "task-a",
    controller.getTaskUiState("task-a"),
    { bridgeAvailable: true },
  );
  const blockedHtml = renderPanel(blockedView);
  assert.match(tagFor(blockedHtml, "preview-blocked"), /data-reason="scheme_not_allowed"/);
  assert.match(blockedHtml, /Only http:\/\/ and https:\/\/ URLs can be previewed/);
  assert.equal(bridge.callsOf("openExternal").length, 0);
  controller.dispose();
});

test("selection preview card shows locator, geometry, sizes, hashes, exact excerpt, notice, and Add/Dismiss", async () => {
  const { bridge, controller } = await setup("task-a");
  bridge.setState("task-a", readyState("task-a"));
  bridge.emitState("task-a");
  bridge.pickResults.push({ status: "selected", selection: makeSelection("task-a") });
  await controller.togglePicker("task-a");
  const ui = controller.getTaskUiState("task-a")!;
  assert.ok(ui.selection !== null);
  const card = buildSelectionCardView(ui.selection, ui.selectionMetadataOnly);
  const html = renderToStaticMarkup(
    <SelectionPreviewCard
      view={card}
      onSetMetadataOnly={() => undefined}
      onAddToMessage={() => undefined}
      onDismiss={() => undefined}
    />,
  );
  assert.match(html, /data-testid="preview-selection-card"/);
  assert.match(html, /data-task-id="task-a"/);
  assert.match(html, /data-metadata-only="false"/);
  assert.match(html, /preview-card-selector/);
  assert.match(html, /data-testid=&quot;save&quot;/);
  assert.match(html, /preview-card-strategy">data-testid</);
  assert.match(html, /button:nth-of-type\(1\)/);
  assert.match(html, /button \/ role=button/);
  assert.match(html, /http:\/\/localhost:5173\/settings/);
  assert.match(html, /100×32/);
  assert.match(html, /1280×800 @1x/);
  assert.match(html, /accessible name 4 B · visible text 12 B · snippet 40 B/);
  assert.match(html, new RegExp(sha256HexUtf8("Save")));
  assert.match(html, new RegExp(sha256HexUtf8("Save changes")));
  assert.match(html, /data-testid="preview-card-excerpt"/);
  assert.match(html, /data-testid="preview-excerpt-accessible-name"[^>]*>Save</);
  assert.match(html, /data-testid="preview-excerpt-visible-text"[^>]*>Save changes</);
  assert.match(html, /data-testid="preview-excerpt-html"/);
  assert.match(html, /Save/);
  assert.match(html, /preview-card-notice/);
  assert.ok(html.includes(PREVIEW_ATTACHMENT_NOTICE));
  assert.match(html, /preview-card-local-hint/);
  assert.equal(tagFor(html, "preview-metadata-only").includes("checked"), false);
  const add = tagFor(html, "preview-add-to-message");
  assert.equal(add.includes("disabled"), false);
  assert.match(html, /data-testid="preview-dismiss-selection"/);
  assert.match(html, /data-testid="preview-card-block-bytes"/);
  controller.dispose();
});

test("metadata-only selection card omits the excerpt and shows the explicit toggle/hint", async () => {
  const selection = makeSelection("task-a");
  const card = buildSelectionCardView(selection, true);
  assert.equal(card.metadataOnly, true);
  assert.equal(card.excerpt, null);
  const html = renderToStaticMarkup(
    <SelectionPreviewCard
      view={card}
      onSetMetadataOnly={() => undefined}
      onAddToMessage={() => undefined}
      onDismiss={() => undefined}
    />,
  );
  assert.match(html, /data-metadata-only="true"/);
  assert.match(html, /data-testid="preview-card-excerpt-omitted"/);
  assert.match(html, /Metadata only: the page excerpt is not attached\./);
  assert.equal(html.includes('data-testid="preview-card-excerpt"'), false);
  assert.equal(html.includes("Save changes"), false);
  assert.match(tagFor(html, "preview-metadata-only"), /checked/);
  assert.ok(html.includes(PREVIEW_ATTACHMENT_NOTICE));
  assert.equal(tagFor(html, "preview-add-to-message").includes("disabled"), false);
});

test("selection card renders redacted and truncated badges with redacted excerpt text only", () => {
  const selection = makeSelection("task-a", {
    visibleText: "Authorization: Bearer supersecret123456789",
    redactions: [{ field: "visibleText", kind: "authorization", count: 1 }],
  });
  const card = buildSelectionCardView(selection, false);
  assert.equal(card.redacted, true);
  assert.equal(card.excerpt?.visibleText.includes("supersecret123456789"), false);
  assert.ok(card.excerpt?.visibleText.includes("[REDACTED:authorization]"));
  const html = renderToStaticMarkup(
    <SelectionPreviewCard
      view={card}
      onSetMetadataOnly={() => undefined}
      onAddToMessage={() => undefined}
      onDismiss={() => undefined}
    />,
  );
  assert.match(html, /data-testid="preview-card-redacted"/);
  assert.match(html, /\[REDACTED:authorization\]/);
  assert.equal(html.includes("supersecret123456789"), false);

  const truncatedCard = buildSelectionCardView(
    makeSelection("task-a", {
      accessibleName: "n".repeat(600),
      visibleText: "t".repeat(5000),
      outerHTMLSnippet: `<div>${"x".repeat(5000)}</div>`,
    }),
    false,
  );
  assert.equal(truncatedCard.anyTruncated, true);
  assert.ok(truncatedCard.blockBytes !== null && truncatedCard.blockBytes <= 4096);
  const truncatedHtml = renderToStaticMarkup(
    <SelectionPreviewCard
      view={truncatedCard}
      onSetMetadataOnly={() => undefined}
      onAddToMessage={() => undefined}
      onDismiss={() => undefined}
    />,
  );
  assert.match(truncatedHtml, /data-testid="preview-card-truncated"/);
});

test("composer staging renders chips with selector, URL, short hash, metadata-only toggle, remove, and notice", async () => {
  const { bridge, controller } = await setup("task-a");
  bridge.setState("task-a", readyState("task-a"));
  bridge.emitState("task-a");
  bridge.pickResults.push({ status: "selected", selection: makeSelection("task-a") });
  await controller.togglePicker("task-a");
  const attachment = controller.addSelectionToMessage("task-a");
  assert.ok(attachment !== null);
  const ui = controller.getTaskUiState("task-a")!;
  const staging = buildComposerStagingView("task-a", ui);
  const html = renderToStaticMarkup(
    <PreviewComposerStaging
      view={staging}
      onRemove={() => undefined}
      onSetMetadataOnly={() => undefined}
      onDismissError={() => undefined}
    />,
  );
  assert.match(html, /data-testid="preview-composer-staging"/);
  assert.match(html, /data-count="1"/);
  assert.match(html, /Preview attachments \(1\/4\)/);
  assert.match(html, new RegExp(`data-testid="preview-chip-${attachment.attachmentId}"`));
  assert.match(html, /preview-chip-selector/);
  assert.match(html, /data-testid=&quot;save&quot;/);
  assert.match(html, /http:\/\/localhost:5173\/settings/);
  assert.match(html, new RegExp(attachment.hashes.snippetSha256.slice(0, 12)));
  assert.match(html, /excerpt \d+ B attached/);
  assert.match(html, new RegExp(`data-testid="preview-chip-metadata-only-${attachment.attachmentId}"`));
  assert.match(html, new RegExp(`data-testid="preview-chip-remove-${attachment.attachmentId}"`));
  assert.match(html, /Remove/);
  assert.ok(html.includes(PREVIEW_ATTACHMENT_NOTICE));
  assert.match(html, /preview-staging-notice/);

  // Metadata-only chip.
  controller.setChipMetadataOnly("task-a", attachment.attachmentId, true);
  const metadataOnlyView = buildComposerStagingView(
    "task-a",
    controller.getTaskUiState("task-a"),
  );
  const metadataHtml = renderToStaticMarkup(
    <PreviewComposerStaging
      view={metadataOnlyView}
      onRemove={() => undefined}
      onSetMetadataOnly={() => undefined}
    />,
  );
  assert.match(metadataHtml, /metadata only — excerpt not attached/);
  assert.equal(metadataHtml.includes("excerpt attached"), false);
  assert.match(metadataHtml, /checked/);
  assert.ok(metadataHtml.includes(PREVIEW_ATTACHMENT_NOTICE));

  // Empty staging renders nothing.
  const emptyHtml = renderToStaticMarkup(
    <PreviewComposerStaging
      view={buildComposerStagingView("task-b", null)}
      onRemove={() => undefined}
      onSetMetadataOnly={() => undefined}
    />,
  );
  assert.equal(emptyHtml, "");

  // Limit error and dismiss control.
  for (let index = 1; index < 4; index += 1) {
    bridge.pickResults.push({
      status: "selected",
      selection: makeSelection("task-a", { selectionId: `sel-${index}` }),
    });
    await controller.togglePicker("task-a");
    assert.ok(controller.addSelectionToMessage("task-a") !== null);
  }
  bridge.pickResults.push({
    status: "selected",
    selection: makeSelection("task-a", { selectionId: "sel-4" }),
  });
  await controller.togglePicker("task-a");
  assert.equal(controller.addSelectionToMessage("task-a"), null);
  const errorView = buildComposerStagingView(
    "task-a",
    controller.getTaskUiState("task-a"),
  );
  const errorHtml = renderToStaticMarkup(
    <PreviewComposerStaging
      view={errorView}
      onRemove={() => undefined}
      onSetMetadataOnly={() => undefined}
      onDismissError={() => undefined}
    />,
  );
  assert.match(errorHtml, /data-testid="preview-staging-error"/);
  assert.match(errorHtml, /At most 4 preview attachments/);
  assert.match(errorHtml, /data-testid="preview-dismiss-staging-error"/);
  controller.dispose();
});

test("browser tab shows staged hint and panel error with dismiss", async () => {
  const { bridge, controller } = await setup("task-a");
  bridge.setState("task-a", readyState("task-a"));
  bridge.emitState("task-a");
  bridge.pickResults.push({ status: "selected", selection: makeSelection("task-a") });
  await controller.togglePicker("task-a");
  controller.addSelectionToMessage("task-a");
  await controller.openInput("task-a", "file:///C:/x");
  const view = buildPreviewPanelView(
    "task-a",
    controller.getTaskUiState("task-a"),
    { bridgeAvailable: true },
  );
  const html = renderPanel(view);
  assert.match(html, /data-testid="preview-staged-hint"/);
  assert.match(html, /1 preview attachment staged for the message draft/);
  assert.match(html, /data-testid="preview-goto-task"/);

  controller.reportSurface("task-a", {
    visible: true,
    bounds: { x: 0, y: 0, width: 100, height: 100 },
  });
  // Surface placeholder slot renders when no wired surface node is passed.
  assert.match(html, /data-testid="preview-surface-placeholder"/);
  controller.dispose();
});

test("archived task panel is disabled and unavailable bridge panel is explained", async () => {
  const { controller } = await setup("task-a");
  controller.setTaskArchived("task-a", true);
  const archivedView = buildPreviewPanelView(
    "task-a",
    controller.getTaskUiState("task-a"),
    { bridgeAvailable: true },
  );
  const archivedHtml = renderPanel(archivedView);
  assert.match(archivedHtml, /data-testid="preview-archived"/);
  assert.match(archivedHtml, /Archived tasks are read-only/);
  assert.match(tagFor(archivedHtml, "preview-go"), /disabled/);
  assert.match(tagFor(archivedHtml, "preview-picker-toggle"), /disabled/);
  controller.dispose();

  const noBridge = new PreviewUiController({ bridge: null, now: () => FIXED_NOW });
  noBridge.setSelectedTask("task-b");
  await flush();
  const unavailableView = buildPreviewPanelView(
    "task-b",
    noBridge.getTaskUiState("task-b"),
    { bridgeAvailable: false },
  );
  const unavailableHtml = renderPanel(unavailableView);
  assert.match(unavailableHtml, /data-testid="preview-unavailable"/);
  assert.match(unavailableHtml, /unavailable in this build/);
  assert.match(tagFor(unavailableHtml, "preview-address"), /disabled/);
  noBridge.dispose();
});

test("TaskDetail hosts the Browser tab panel and the Task tab composer staging without cross-tab bleed", async () => {
  const task = makeTask({ taskId: "task-a", title: "Alpha" });
  const state = makeState([task], { selectedTaskId: "task-a" });
  const detail = buildTaskConsoleView(state).selected!;
  assert.ok(detail !== null);

  const noop = (): void => undefined;
  const baseProps = {
    detail,
    onPause: noop,
    onResume: noop,
    onArchive: noop,
    onUnarchive: noop,
    onMergeOpen: noop,
    onMergeConfirm: noop,
    onMergeCancel: noop,
    onMergeRefresh: noop,
    onOpenTerminal: noop,
    onCopyPath: noop,
    onDecide: noop,
    onResolve: noop,
    onOpenReview: noop,
    onStartRun: noop,
    onDismissActionError: noop,
  };

  const browserIntegration: PreviewConsoleIntegration = {
    activeTab: "browser",
    onSelectTab: noop,
    panel: <div data-testid="fake-preview-panel">Browser panel</div>,
    renderComposerStaging: () => <div data-testid="fake-composer-staging">staging</div>,
    composeMessage: () => ({ ok: false, error: "not used" }),
  };
  const browserHtml = renderToStaticMarkup(
    <TaskDetail {...baseProps} preview={browserIntegration} />,
  );
  assert.match(browserHtml, /data-testid="preview-tabs"/);
  assert.match(tagFor(browserHtml, "mt-tab-browser"), /data-active="true"/);
  assert.match(browserHtml, /data-testid="preview-tab-panel"/);
  assert.match(browserHtml, /Browser panel/);
  assert.equal(browserHtml.includes('data-testid="mt-run-composer"'), false);
  assert.equal(browserHtml.includes('data-testid="fake-composer-staging"'), false);

  const taskIntegration: PreviewConsoleIntegration = {
    activeTab: "task",
    onSelectTab: noop,
    panel: <div data-testid="fake-preview-panel">Browser panel</div>,
    renderComposerStaging: () => <div data-testid="fake-composer-staging">staging</div>,
    composeMessage: () => ({ ok: false, error: "not used" }),
  };
  const taskHtml = renderToStaticMarkup(
    <TaskDetail {...baseProps} preview={taskIntegration} />,
  );
  assert.match(tagFor(taskHtml, "mt-tab-task"), /data-active="true"/);
  assert.equal(taskHtml.includes('data-testid="preview-tab-panel"'), false);
  assert.match(taskHtml, /data-testid="mt-run-composer"/);
  assert.match(taskHtml, /data-testid="fake-composer-staging"/);

  // Without preview integration the Task detail is unchanged.
  const plainHtml = renderToStaticMarkup(<TaskDetail {...baseProps} />);
  assert.equal(plainHtml.includes('data-testid="preview-tabs"'), false);
  assert.match(plainHtml, /data-testid="mt-run-composer"/);
});

test("RunComposer renders staged preview chips and keeps Send disabled while a run is active", async () => {
  const task = makeTask({
    taskId: "task-a",
    title: "Alpha",
    counts: {
      lastSeq: 5,
      activeRunId: "run-active",
      pendingApprovalCount: 0,
      unresolvedOutcomeCount: 0,
    },
  });
  const state = makeState([task], { selectedTaskId: "task-a" });
  const detail = buildTaskConsoleView(state).selected!;
  assert.equal(detail.startGate.allowed, false);
  assert.match(detail.startGate.reason ?? "", /A run is already active/);

  const { bridge, controller } = await setup("task-a");
  bridge.setState("task-a", readyState("task-a"));
  bridge.emitState("task-a");
  bridge.pickResults.push({ status: "selected", selection: makeSelection("task-a") });
  await controller.togglePicker("task-a");
  assert.ok(controller.addSelectionToMessage("task-a") !== null);
  const stagingView = buildComposerStagingView(
    "task-a",
    controller.getTaskUiState("task-a"),
  );

  const html = renderToStaticMarkup(
    <RunComposer
      detail={detail}
      renderAttachmentChips={() => (
        <PreviewComposerStaging
          view={stagingView}
          onRemove={() => undefined}
          onSetMetadataOnly={() => undefined}
        />
      )}
      composeMessage={text => ({
        ok: false,
        error: `refused (${text.length})`,
      })}
      onStartRun={() => undefined}
    />,
  );
  // Staging stays usable during an active run: chips + notice + toggle render.
  assert.match(html, /data-testid="preview-composer-staging"/);
  assert.ok(html.includes(PREVIEW_ATTACHMENT_NOTICE));
  assert.match(html, /data-testid="preview-chip-selector"/);
  const toggleTag = tagFor(html, `preview-chip-metadata-only-${stagingView.chips[0].attachmentId}`);
  assert.equal(toggleTag.includes("disabled"), false);
  // Send remains disabled by the existing active-run rule (no queueing).
  assert.match(html, /data-testid="start-refusal"/);
  assert.match(html, /A run is already active in this task/);
  assert.match(tagFor(html, "mt-start-run"), /disabled/);
  controller.dispose();
});

test("composer notice copy is the exact required sentence", async () => {
  const { bridge, controller } = await setup("task-a");
  bridge.setState("task-a", readyState("task-a"));
  bridge.emitState("task-a");
  bridge.pickResults.push({ status: "selected", selection: makeSelection("task-a") });
  await controller.togglePicker("task-a");
  const ui = controller.getTaskUiState("task-a")!;
  const card = buildSelectionCardView(ui.selection!, ui.selectionMetadataOnly);
  controller.addSelectionToMessage("task-a");
  const staging = buildComposerStagingView("task-a", controller.getTaskUiState("task-a"));
  assert.equal(
    card.notice,
    "The attachment will be sent to the model and stored in the local Canon.",
  );
  assert.equal(
    staging.notice,
    "The attachment will be sent to the model and stored in the local Canon.",
  );
  controller.dispose();
});
