import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  PREVIEW_DEVICES,
  PREVIEW_LIMITS,
  type PreviewPickResultEvent,
  type PreviewTaskState,
} from "../../src/common/preview";
import {
  PreviewManager,
  previewWebPreferences,
} from "../../src/electron-main/preview/preview-manager";
import { previewSessionPartition } from "../../src/electron-main/preview/partition";
import { PreviewStateStore } from "../../src/electron-main/preview/state-store";
import {
  FakeElectronPort,
  FakeSession,
  FakeView,
  FakeWindow,
  rawSelection,
} from "./fake-electron";

const PROJECT_ID = "project-test";
const TASK_A = "task-a";
const TASK_B = "task-b";

function tempEnv(): { stateDir: string; cleanup(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-preview-manager-"));
  return {
    stateDir: dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeManager(
  stateDir: string,
  port: FakeElectronPort = new FakeElectronPort(),
  extras: Partial<ConstructorParameters<typeof PreviewManager>[0]> = {},
): { manager: PreviewManager; port: FakeElectronPort; stateStore: PreviewStateStore } {
  const stateStore = new PreviewStateStore({ stateDir, projectId: PROJECT_ID });
  const manager = new PreviewManager({
    port,
    projectId: PROJECT_ID,
    stateStore,
    ...extras,
  });
  return { manager, port, stateStore };
}

function lastView(port: FakeElectronPort): FakeView {
  const view = port.views[port.views.length - 1];
  assert.ok(view !== undefined, "expected a created view");
  return view;
}

async function createReady(
  manager: PreviewManager,
  port: FakeElectronPort,
  taskId: string,
  url = "http://localhost:3000/app",
): Promise<FakeView> {
  await manager.create(taskId);
  await manager.navigate(taskId, url);
  const view = lastView(port);
  view.webContents.emit("did-finish-load");
  return view;
}

async function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.notEqual(caught, null, `expected ${code}`);
  assert.equal((caught as { code?: string }).code, code);
}

function fakeNavEvent(url: string): { url: string; prevented: number; preventDefault(): void } {
  return {
    url,
    prevented: 0,
    preventDefault() {
      this.prevented += 1;
    },
  };
}

test("preview views use hardened WebPreferences and isolated per-task in-memory sessions", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await manager.create(TASK_A);
    const viewA = lastView(port);
    const partitionA = previewSessionPartition(PROJECT_ID, TASK_A);
    const prefs = viewA.webPreferences;
    assert.equal(prefs.sandbox, true);
    assert.equal(prefs.contextIsolation, true);
    assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.nodeIntegrationInSubFrames, false);
    assert.equal(prefs.nodeIntegrationInWorker, false);
    assert.equal(prefs.webSecurity, true);
    assert.equal(prefs.allowRunningInsecureContent, false);
    assert.equal(prefs.webviewTag, false);
    assert.equal(prefs.partition, partitionA);
    assert.equal(partitionA.startsWith("persist:"), false);
    assert.equal("preload" in (prefs as unknown as Record<string, unknown>), false);
    assert.deepEqual(previewWebPreferences(partitionA), prefs);

    const sessionA = port.sessions.get(partitionA);
    assert.ok(sessionA !== undefined);
    assert.notEqual(sessionA, port.defaultSession);
    assert.equal(port.sessionLookups.includes(""), false);
    assert.equal(port.sessionLookups.includes("default"), false);

    // Permissions are denied immediately by both handlers.
    assert.ok(sessionA!.permissionRequestHandler !== null);
    assert.ok(sessionA!.permissionCheckHandler !== null);
    for (const permission of [
      "camera",
      "microphone",
      "media",
      "geolocation",
      "notifications",
      "clipboard-read",
      "display-capture",
      "fullscreen",
      "openExternal",
      "usb",
      "serial",
      "midi",
      "pointerLock",
      "unknown",
    ]) {
      let granted: boolean | null = null;
      sessionA!.permissionRequestHandler!(null, permission, value => {
        granted = value;
      });
      assert.equal(granted, false, permission);
      assert.equal(sessionA!.permissionCheckHandler!(null, permission, "http://localhost:3000"), false, permission);
    }

    // Popups are denied by the window-open handler; nested webviews are refused.
    assert.ok(viewA.webContents.windowOpenHandler !== null);
    assert.deepEqual(viewA.webContents.windowOpenHandler!({ url: "https://popup.example/" }), {
      action: "deny",
    });
    let webviewPrevented = 0;
    viewA.webContents.emit("will-attach-webview", {
      preventDefault() {
        webviewPrevented += 1;
      },
    });
    assert.equal(webviewPrevented, 1);

    // A second task gets a distinct partition and session; the old view is
    // destroyed before the new one is created.
    await manager.create(TASK_B);
    const viewB = lastView(port);
    const partitionB = previewSessionPartition(PROJECT_ID, TASK_B);
    assert.notEqual(partitionA, partitionB);
    assert.notEqual(port.sessions.get(partitionA), port.sessions.get(partitionB));
    assert.equal(viewA.webContents.closed, true);
    assert.equal(port.createSnapshots[1].closedViews, 1);
    assert.equal(port.hostWindow!.contentView.children.includes(viewA), false);
    assert.equal(viewB.webPreferences.partition, partitionB);
    assert.equal(viewA.webPreferences.partition === viewB.webPreferences.partition, false);
  } finally {
    env.cleanup();
  }
});

test("navigation policy blocks file:, javascript:, data:, blob:, non-loopback http, and credentials before load", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    const events: string[] = [];
    manager.onEvent(event => events.push(event.type));
    await manager.create(TASK_A);
    const view = lastView(port);
    const cases: Array<[string, string]> = [
      ["file:///C:/Users/secret.txt", "scheme_not_allowed"],
      ["javascript:alert(1)", "scheme_not_allowed"],
      ["data:text/html,<script>alert(1)</script>", "scheme_not_allowed"],
      ["blob:https://example.com/1234", "scheme_not_allowed"],
      ["about:blank", "scheme_not_allowed"],
      ["http://example.com/page", "external_http_not_allowed"],
      ["http://localhost.evil.test/", "external_http_not_allowed"],
      ["http://user:pass@localhost:3000/", "credentials_not_allowed"],
      ["https://example.com/page", "external_https_requires_opt_in"],
      ["not a url", "invalid_url"],
    ];
    for (const [url, reason] of cases) {
      const state = await manager.navigate(TASK_A, url);
      assert.equal(state.status, "blocked", url);
      assert.equal(state.blocked?.reason, reason, url);
      assert.equal(view.webContents.loadedUrls.length, 0, url);
      assert.equal(state.url, null, url);
      assert.equal(state.blocked?.attemptedUrl.includes("?"), false, url);
      assert.equal(state.blocked?.attemptedUrl.includes("pass"), false, url);
    }
    assert.equal(events.filter(type => type === "navigation-blocked").length, cases.length);
    assert.equal(events.includes("external-opt-in-required"), true);

    const allowed = await manager.navigate(TASK_A, "http://localhost:3000/app?token=secret#frag");
    assert.equal(allowed.status, "loading");
    assert.equal(allowed.url, "http://localhost:3000/app");
    assert.deepEqual(view.webContents.loadedUrls, ["http://localhost:3000/app?token=secret#frag"]);
    view.webContents.emit("did-finish-load");
    assert.equal((await manager.getState(TASK_A)).status, "ready");
  } finally {
    env.cleanup();
  }
});

test("navigation events, redirects, popups, and downloads are intercepted fail-closed", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await createReady(manager, port, TASK_A, "http://localhost:3000/app");
    const view = lastView(port);
    const partition = previewSessionPartition(PROJECT_ID, TASK_A);
    const session = port.sessions.get(partition)!;

    const blockedNav = fakeNavEvent("https://external.example/x?q=secret");
    view.webContents.emit("will-navigate", blockedNav);
    assert.equal(blockedNav.prevented, 1);
    let state = await manager.getState(TASK_A);
    assert.equal(state.status, "blocked");
    assert.equal(state.blocked?.reason, "external_https_requires_opt_in");
    assert.equal(state.blocked?.origin, "https://external.example");
    assert.equal(state.blocked?.attemptedUrl, "https://external.example/x");

    const blockedFile = fakeNavEvent("file:///C:/secret");
    view.webContents.emit("will-navigate", blockedFile);
    assert.equal(blockedFile.prevented, 1);
    state = await manager.getState(TASK_A);
    assert.equal(state.blocked?.reason, "scheme_not_allowed");

    const allowedRedirect = fakeNavEvent("http://127.0.0.1:4000/next");
    view.webContents.emit("will-redirect", allowedRedirect);
    assert.equal(allowedRedirect.prevented, 0);
    assert.equal((await manager.getState(TASK_A)).status, "loading");

    const blockedRedirect = fakeNavEvent("https://redirect.example/");
    view.webContents.emit("will-redirect", blockedRedirect);
    assert.equal(blockedRedirect.prevented, 1);
    state = await manager.getState(TASK_A);
    assert.equal(state.blocked?.reason, "external_https_requires_opt_in");
    assert.equal(state.blocked?.origin, "https://redirect.example");

    assert.deepEqual(view.webContents.windowOpenHandler!({ url: "https://popup.example/x?q=1" }), {
      action: "deny",
    });
    state = await manager.getState(TASK_A);
    assert.equal(state.blocked?.reason, "popup_blocked");
    assert.equal(state.blocked?.attemptedUrl, "https://popup.example/x");

    const download = session.emitDownload();
    assert.equal(download.prevented, 1);
    assert.equal(download.cancelled, 1);
    state = await manager.getState(TASK_A);
    assert.equal(state.blocked?.reason, "download_blocked");
    assert.equal(view.webContents.loadedUrls.length, 1);
  } finally {
    env.cleanup();
  }
});

test("external HTTPS opt-in is exact-origin, per-task, session-only, and never persisted", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await manager.create(TASK_A);
    const viewA = lastView(port);
    let state = await manager.navigate(TASK_A, "https://a.example/page");
    assert.equal(state.blocked?.reason, "external_https_requires_opt_in");
    assert.equal(viewA.webContents.loadedUrls.length, 0);

    await rejectsWithCode(
      manager.setExternalOptIn(TASK_A, "https://a.example/path", true),
      "PREVIEW_INVALID_URL",
    );
    state = await manager.setExternalOptIn(TASK_A, "https://A.example", true);
    assert.deepEqual(state.externalAllowedOrigins, ["https://a.example"]);

    state = await manager.navigate(TASK_A, "https://a.example/page");
    assert.equal(state.status, "loading");
    assert.equal(state.url, "https://a.example/page");
    assert.equal(viewA.webContents.loadedUrls.includes("https://a.example/page"), true);

    for (const url of [
      "https://sub.a.example/",
      "https://b.example/",
      "http://a.example/",
    ]) {
      const blocked = await manager.navigate(TASK_A, url);
      assert.equal(blocked.status, "blocked", url);
    }

    // Another task never inherits the opt-in even for the same origin.
    await manager.create(TASK_B);
    const viewB = lastView(port);
    state = await manager.navigate(TASK_B, "https://a.example/page");
    assert.equal(state.blocked?.reason, "external_https_requires_opt_in");
    assert.deepEqual(state.externalAllowedOrigins, []);

    // Switching away preserves task A's session-only opt-in in memory.
    state = await manager.getState(TASK_A);
    assert.deepEqual(state.externalAllowedOrigins, ["https://a.example"]);

    // Revoking returns to blocked, and the persisted state file contains no
    // external URL/origin at all.
    state = await manager.setExternalOptIn(TASK_A, "https://a.example", false);
    assert.deepEqual(state.externalAllowedOrigins, []);
    await manager.flush();
    const raw = fs.readFileSync(
      path.join(env.stateDir, "projects", PROJECT_ID, "preview-state.json"),
      "utf8",
    );
    assert.equal(raw.includes("a.example"), false);
    assert.equal(raw.includes("externalAllowedOrigins"), false);

    // A fresh manager (app restart) has no opt-in and blocks again.
    const port2 = new FakeElectronPort();
    const restarted = makeManager(env.stateDir, port2).manager;
    await restarted.create(TASK_A);
    const restartedState = await restarted.navigate(TASK_A, "https://a.example/page");
    assert.equal(restartedState.blocked?.reason, "external_https_requires_opt_in");
    assert.deepEqual(restartedState.externalAllowedOrigins, []);
    assert.equal(lastView(port2).webContents.loadedUrls.length, 0);
    assert.equal(viewB.webPreferences.partition !== viewA.webPreferences.partition, true);
  } finally {
    env.cleanup();
  }
});

test("history is bounded, sanitized, and back/forward/reload/stop follow the policy", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await manager.create(TASK_A);
    const view = lastView(port);

    let state = await manager.navigate(TASK_A, "http://localhost:3000/a?token=secret#frag");
    assert.equal(state.url, "http://localhost:3000/a");
    assert.equal(state.history.length, 1);
    assert.equal(state.history[0].url, "http://localhost:3000/a");
    assert.equal(state.historyIndex, 0);
    assert.equal(JSON.stringify(state).includes("token"), false);

    state = await manager.navigate(TASK_A, "http://localhost:3000/b");
    assert.deepEqual(state.history.map(item => item.url), [
      "http://localhost:3000/a",
      "http://localhost:3000/b",
    ]);
    assert.equal(state.historyIndex, 1);

    state = await manager.back(TASK_A);
    assert.equal(state.historyIndex, 0);
    assert.equal(state.url, "http://localhost:3000/a");
    assert.equal(view.webContents.loadedUrls[view.webContents.loadedUrls.length - 1], "http://localhost:3000/a");

    state = await manager.forward(TASK_A);
    assert.equal(state.historyIndex, 1);
    assert.equal(state.url, "http://localhost:3000/b");
    const loadsBefore = view.webContents.loadedUrls.length;
    state = await manager.forward(TASK_A);
    assert.equal(view.webContents.loadedUrls.length, loadsBefore);

    state = await manager.reload(TASK_A);
    assert.equal(view.webContents.reloadCount, 1);
    assert.equal(state.status, "loading");

    view.webContents.emit("did-finish-load");
    state = await manager.stop(TASK_A);
    assert.equal(state.status, "stopped");
    assert.equal(state.url, "http://localhost:3000/b");
    assert.equal(view.webContents.stopCount, 1);
    assert.equal(view.webContents.loadedUrls.includes("about:blank"), true);

    state = await manager.reload(TASK_A);
    assert.equal(state.status, "loading");
    assert.equal(view.webContents.loadedUrls[view.webContents.loadedUrls.length - 1], "http://localhost:3000/b");

    view.webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "http://localhost:3000/b", true, 0, 0);
    state = await manager.getState(TASK_A);
    assert.equal(state.status, "error");
    assert.equal(state.lastError, "ERR_NAME_NOT_RESOLVED");

    // History persists sanitized and bounded to 50 entries.
    await manager.flush();
    const file = JSON.parse(
      fs.readFileSync(path.join(env.stateDir, "projects", PROJECT_ID, "preview-state.json"), "utf8"),
    ) as { tasks: Record<string, { history: Array<{ url: string }>; url: string }> };
    assert.equal(file.tasks[TASK_A].url, "http://localhost:3000/b");
    assert.equal(JSON.stringify(file).includes("secret"), false);
    for (let index = 0; index < 60; index++) {
      await manager.navigate(TASK_A, `http://localhost:3000/p${index}`);
    }
    state = await manager.getState(TASK_A);
    assert.equal(state.history.length, PREVIEW_LIMITS.maxHistoryEntries);
    assert.equal(state.history[state.history.length - 1].url, "http://localhost:3000/p59");
  } finally {
    env.cleanup();
  }
});

test("bounds are validated/clamped, device presets emulate viewports, and show/hide attach/detach", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await manager.create(TASK_A);
    const view = lastView(port);

    for (const bad of [
      { x: -1, y: 0, width: 100, height: 100 },
      { x: 0, y: -1, width: 100, height: 100 },
      { x: 0, y: 0, width: 0, height: 100 },
      { x: 0, y: 0, width: 100, height: -5 },
      { x: Number.NaN, y: 0, width: 100, height: 100 },
      { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 100 },
    ]) {
      await rejectsWithCode(manager.setBounds(TASK_A, bad), "PREVIEW_SURFACE_INVALID");
    }
    await rejectsWithCode(
      manager.setBounds(TASK_A, { x: 2000, y: 0, width: 100, height: 100 }),
      "PREVIEW_SURFACE_INVALID",
    );

    await manager.setBounds(TASK_A, { x: 100, y: 50, width: 2000, height: 2000 });
    assert.deepEqual(view.bounds, { x: 100, y: 50, width: 1100, height: 750 });
    assert.equal(view.attached, true);
    assert.equal(view.visible, false);

    await manager.show(TASK_A);
    assert.equal(view.visible, true);
    assert.equal(port.hostWindow!.contentView.children.includes(view), true);

    // Device emulation is never enabled before the view has a loaded document.
    assert.equal(view.webContents.emulationCalls.length, 0);

    // Mark the view as having a loaded document, then change presets.
    view.webContents.emit("did-finish-load");

    let state = await manager.setDevice(TASK_A, "mobile");
    assert.equal(state.device, "mobile");
    const emulation = view.webContents.emulationCalls[view.webContents.emulationCalls.length - 1];
    assert.deepEqual(emulation.viewSize, { width: 390, height: 844 });
    assert.deepEqual(emulation.screenSize, { width: 390, height: 844 });
    assert.equal(emulation.screenPosition, "desktop");

    await rejectsWithCode(manager.setDevice(TASK_A, "watch" as never), "PREVIEW_SURFACE_INVALID");

    await manager.hide(TASK_A);
    assert.equal(view.visible, false);
    assert.equal(port.hostWindow!.contentView.children.includes(view), false);
    assert.equal(view.webContents.closed, false);
    assert.equal((await manager.getState(TASK_A)).device, "mobile");

    await manager.setDevice(TASK_A, "tablet");
    state = await manager.getState(TASK_A);
    assert.equal(state.device, "tablet");
    const tablet = PREVIEW_DEVICES.tablet;
    const lastEmulation = view.webContents.emulationCalls[view.webContents.emulationCalls.length - 1];
    assert.deepEqual(lastEmulation.viewSize, { width: tablet.width, height: tablet.height });
  } finally {
    env.cleanup();
  }
});

test("task switch destroys the old view before creating the new one and restores per-task state", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await manager.create(TASK_A);
    await manager.setDevice(TASK_A, "mobile");
    await manager.navigate(TASK_A, "http://localhost:3000/a");
    const viewA1 = lastView(port);
    viewA1.webContents.emit("did-finish-load");

    await manager.create(TASK_B);
    const viewB = lastView(port);
    assert.equal(viewA1.webContents.closed, true);
    assert.equal(port.createSnapshots[1].closedViews, 1);
    await manager.navigate(TASK_B, "http://localhost:3000/b");
    viewB.webContents.emit("did-finish-load");

    // Switching back restores task A's URL/history/device and loads it fresh.
    const stateA = await manager.create(TASK_A);
    const viewA2 = lastView(port);
    assert.notEqual(viewA2, viewA1);
    assert.equal(viewB.webContents.closed, true);
    assert.equal(port.createSnapshots[2].closedViews, 2);
    assert.equal(stateA.url, "http://localhost:3000/a");
    assert.equal(stateA.device, "mobile");
    assert.deepEqual(stateA.history.map(item => item.url), ["http://localhost:3000/a"]);
    assert.equal(viewA2.webPreferences.partition, previewSessionPartition(PROJECT_ID, TASK_A));
    assert.equal(viewA2.webContents.loadedUrls[0], "http://localhost:3000/a");

    // Persisted state restores across an app restart (URL/history/device only).
    await manager.flush();
    const port2 = new FakeElectronPort();
    const restarted = makeManager(env.stateDir, port2).manager;
    const restored = await restarted.getState(TASK_A);
    assert.equal(restored.url, "http://localhost:3000/a");
    assert.equal(restored.device, "mobile");
    assert.equal(restored.history.length, 1);
    const stateB = await restarted.getState(TASK_B);
    assert.equal(stateB.url, "http://localhost:3000/b");
    assert.equal(stateB.device, "desktop");
    const created = await restarted.create(TASK_A);
    assert.equal(created.url, "http://localhost:3000/a");
    assert.equal(lastView(port2).webContents.loadedUrls[0], "http://localhost:3000/a");
  } finally {
    env.cleanup();
  }
});

test("destroy clears only the task's partition/view and revokes session opt-ins", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await manager.create(TASK_A);
    const viewA = lastView(port);
    await manager.navigate(TASK_A, "http://localhost:3000/a");
    await manager.setExternalOptIn(TASK_A, "https://a.example", true);
    await manager.create(TASK_B);
    const viewB = lastView(port);
    await manager.navigate(TASK_B, "http://localhost:3000/b");

    const sessionA = port.sessions.get(previewSessionPartition(PROJECT_ID, TASK_A))!;
    const sessionB = port.sessions.get(previewSessionPartition(PROJECT_ID, TASK_B))!;
    assert.ok(sessionA instanceof FakeSession);

    await manager.destroy(TASK_A);
    assert.equal(sessionA.clearStorageDataCount, 1);
    assert.equal(sessionA.clearCacheCount, 1);
    assert.equal(sessionA.closeAllConnectionsCount, 1);
    assert.equal(sessionB.clearStorageDataCount, 0);
    assert.equal(sessionB.clearCacheCount, 0);
    assert.equal(viewA.webContents.closed, true);
    assert.equal(viewB.webContents.closed, false);
    assert.equal(port.hostWindow!.contentView.children.includes(viewB), true);

    const stateA = await manager.getState(TASK_A);
    assert.deepEqual(stateA.externalAllowedOrigins, []);
    assert.equal(stateA.url, "http://localhost:3000/a");
    assert.equal(stateA.history[0].url, "http://localhost:3000/a");
    assert.equal(stateA.status, "blank");

    await manager.shutdown();
    assert.equal(viewB.webContents.closed, true);
    assert.equal(sessionB.clearStorageDataCount, 1);
  } finally {
    env.cleanup();
  }
});

test("openExternal hands only validated current http(s) URLs to the OS browser", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await manager.create(TASK_A);
    await rejectsWithCode(manager.openExternal(TASK_A), "PREVIEW_INVALID_URL");
    await manager.navigate(TASK_A, "http://localhost:3000/page?token=secret#frag");
    await manager.openExternal(TASK_A);
    assert.deepEqual(port.openExternalUrls, ["http://localhost:3000/page"]);

    await manager.setExternalOptIn(TASK_A, "https://a.example", true);
    await manager.navigate(TASK_A, "https://a.example/x?q=1");
    await manager.openExternal(TASK_A);
    assert.deepEqual(port.openExternalUrls, [
      "http://localhost:3000/page",
      "https://a.example/x",
    ]);

    await manager.setExternalOptIn(TASK_A, "https://a.example", false);
    await rejectsWithCode(manager.openExternal(TASK_A), "PREVIEW_NAVIGATION_BLOCKED");
    assert.equal(port.openExternalUrls.length, 2);
    const state = await manager.getState(TASK_A);
    assert.equal(state.blocked?.reason, "external_open_blocked");
  } finally {
    env.cleanup();
  }
});

test("element picker is user-initiated, isolated-world, bounded, redacted, and cancelable", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort({ secrets: ["live-capability-token-12345"] });
    const { manager } = makeManager(env.stateDir, port);
    await manager.create(TASK_A);
    const view = lastView(port);
    await manager.setDevice(TASK_A, "mobile");
    await manager.navigate(TASK_A, "http://localhost:3000/app?token=page-secret#frag");
    view.webContents.emit("did-finish-load");

    // Hidden view/not-ready picker requests fail closed; nothing is injected.
    await rejectsWithCode(manager.pickStart(TASK_A), "PREVIEW_NOT_READY");
    assert.equal(view.webContents.isolatedCalls.length, 0);
    await manager.show(TASK_A);
    assert.equal(view.webContents.isolatedCalls.length, 0);

    const deliveries: PreviewPickResultEvent[] = [];
    let delivered: () => void = () => undefined;
    const deliveredPromise = new Promise<void>(resolve => {
      delivered = resolve;
    });
    await manager.pickStart(TASK_A, event => {
      deliveries.push(event);
      delivered();
    });
    assert.equal(view.webContents.isolatedCalls.length, 1);
    assert.equal(view.webContents.isolatedCalls[0].worldId, 1001);
    assert.equal(view.webContents.isolatedCalls[0].code.includes('attachShadow({ mode: "closed" })'), true);
    await rejectsWithCode(manager.pickStart(TASK_A), "PREVIEW_PICKER_ACTIVE");

    const longText = `live-capability-token-12345 sk-test-1234567890 password=hunter2 ${"x".repeat(6000)}`;
    view.webContents.resolvePicker(
      rawSelection({
        selector: '[data-testid="save"]',
        selectorStrategy: "data-testid",
        tag: "BUTTON",
        role: null,
        accessibleName: "Authorization: Bearer abcdef12345 Save",
        visibleText: longText,
        outerHTMLSnippet: `<button data-testid="save">${"a".repeat(9000)} ${longText}</button>`,
        boundingBox: { x: 380, y: 800, width: 100, height: 100 },
        viewport: { width: 390, height: 844, devicePixelRatio: 2 },
      }),
    );
    await deliveredPromise;
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].taskId, TASK_A);
    assert.equal(deliveries[0].result.status, "selected");
    if (deliveries[0].result.status !== "selected") return;
    const selection = deliveries[0].result.selection;
    assert.equal(selection.taskId, TASK_A);
    assert.equal(selection.url, "http://localhost:3000/app");
    assert.equal(selection.device, "mobile");
    assert.equal(selection.selectorStrategy, "data-testid");
    assert.equal(selection.localOnly, true);
    assert.equal(Buffer.byteLength(selection.visibleText, "utf8") <= PREVIEW_LIMITS.maxVisibleTextBytes, true);
    assert.equal(Buffer.byteLength(selection.outerHTMLSnippet, "utf8") <= PREVIEW_LIMITS.maxOuterHtmlBytes, true);
    assert.equal(Buffer.byteLength(selection.accessibleName, "utf8") <= PREVIEW_LIMITS.maxAccessibleNameBytes, true);
    assert.equal(selection.truncated.visibleText, true);
    assert.equal(selection.truncated.snippet, true);
    for (const field of [selection.accessibleName, selection.visibleText, selection.outerHTMLSnippet]) {
      assert.equal(field.includes("sk-test-1234567890"), false);
      assert.equal(field.includes("hunter2"), false);
      assert.equal(field.includes("live-capability-token-12345"), false);
      assert.equal(field.includes("abcdef12345"), false);
    }
    assert.equal(selection.visibleText.includes("[REDACTED:"), true);
    const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
    assert.equal(selection.hashes.visibleTextSha256, sha(selection.visibleText));
    assert.equal(selection.hashes.snippetSha256, sha(selection.outerHTMLSnippet));
    assert.equal(selection.hashes.accessibleNameSha256, sha(selection.accessibleName));
    assert.deepEqual(selection.boundingBox, { x: 380, y: 800, width: 10, height: 44 });
    assert.equal(selection.selector.length > 0, true);
    assert.equal("capturePage" in view.webContents, false);

    // Explicit cancel resolves cancelled and injects the isolated-world cancel hook.
    const cancelPromise = manager.pickElement(TASK_A);
    await new Promise(resolve => setImmediate(resolve));
    await manager.pickCancel(TASK_A);
    assert.deepEqual(await cancelPromise, { status: "cancelled", reason: "user" });
    assert.equal(view.webContents.cancelScripts.length, 1);
    assert.equal(view.webContents.cancelScripts[0].includes('"user"'), true);

    // Escape is handled inside the picker script.
    const escapePromise = manager.pickElement(TASK_A);
    await new Promise(resolve => setImmediate(resolve));
    view.webContents.resolvePicker({ status: "cancelled", reason: "user" });
    assert.deepEqual(await escapePromise, { status: "cancelled", reason: "user" });

    // Navigation cancels an active picker with reason "navigation".
    const navPromise = manager.pickElement(TASK_A);
    await new Promise(resolve => setImmediate(resolve));
    await manager.navigate(TASK_A, "http://localhost:3000/other");
    assert.deepEqual(await navPromise, { status: "cancelled", reason: "navigation" });
  } finally {
    env.cleanup();
  }
});

test("task switch and stop cancel an active picker with task-scoped reasons", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await createReady(manager, port, TASK_A, "http://localhost:3000/app");
    await manager.show(TASK_A);
    const pickA = manager.pickElement(TASK_A);
    await new Promise(resolve => setImmediate(resolve));
    await manager.create(TASK_B);
    assert.deepEqual(await pickA, { status: "cancelled", reason: "task_changed" });

    await createReady(manager, port, TASK_B, "http://localhost:3000/b");
    await manager.show(TASK_B);
    const pickB = manager.pickElement(TASK_B);
    await new Promise(resolve => setImmediate(resolve));
    await manager.stop(TASK_B);
    assert.deepEqual(await pickB, { status: "cancelled", reason: "stopped" });

    // Invalid raw output fails closed into a cancelled error result.
    await createReady(manager, port, TASK_B, "http://localhost:3000/b");
    await manager.show(TASK_B);
    const invalid = manager.pickElement(TASK_B);
    await new Promise(resolve => setImmediate(resolve));
    lastView(port).webContents.resolvePicker(null);
    const result = await invalid;
    assert.equal(result.status, "cancelled");
    if (result.status === "cancelled") assert.equal(result.reason, "error");
  } finally {
    env.cleanup();
  }
});

test("task gate rejects unknown/inactive tasks and invalid ids", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port, {
      taskGate: {
        async taskExists(taskId: string): Promise<boolean> {
          return taskId === TASK_A || taskId === TASK_B;
        },
        async isActive(taskId: string): Promise<boolean> {
          return taskId === TASK_A;
        },
      },
    });
    const state: PreviewTaskState = await manager.getState(TASK_A);
    assert.equal(state.status, "blank");
    await rejectsWithCode(manager.getState("task-missing"), "PREVIEW_TASK_NOT_FOUND");
    await rejectsWithCode(manager.getState("bad task"), "PREVIEW_TASK_NOT_FOUND");
    await rejectsWithCode(manager.getState(TASK_B), "PREVIEW_TASK_INACTIVE");
    await rejectsWithCode(manager.create(TASK_B), "PREVIEW_TASK_INACTIVE");
  } finally {
    env.cleanup();
  }
});
