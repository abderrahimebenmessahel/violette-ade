import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { PreviewManager } from "../../src/electron-main/preview/preview-manager";
import { previewSessionPartition } from "../../src/electron-main/preview/partition";
import { PreviewStateStore } from "../../src/electron-main/preview/state-store";
import { FakeElectronPort, FakeView, FakeWindow } from "./fake-electron";

const PROJECT_ID = "project-test";
const TASK_A = "task-a";
const TASK_B = "task-b";
const TASK_C = "task-c";

function tempEnv(): { stateDir: string; cleanup(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-preview-fixes-"));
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
): { manager: PreviewManager; port: FakeElectronPort } {
  const stateStore = new PreviewStateStore({ stateDir, projectId: PROJECT_ID });
  const manager = new PreviewManager({ port, projectId: PROJECT_ID, stateStore });
  return { manager, port };
}

function lastView(port: FakeElectronPort): FakeView {
  const view = port.views[port.views.length - 1];
  assert.ok(view !== undefined, "expected a created view");
  return view;
}

test("blank-surface showSurface defers device emulation until the first document loads", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await manager.showSurface(TASK_A, { bounds: { x: 0, y: 0, width: 1000, height: 700 } });
    const view = lastView(port);
    assert.equal(view.visible, true);
    assert.deepEqual(view.bounds, { x: 0, y: 0, width: 1000, height: 700 });
    assert.equal(view.webContents.emulationCalls.length, 0, "no emulation before a loaded document");

    // Changing the preset before any page loads stays deferred.
    await manager.setDevice(TASK_A, "tablet");
    assert.equal(view.webContents.emulationCalls.length, 0);

    // setBounds before any load must also not enable emulation.
    await manager.setBounds(TASK_A, { x: 10, y: 10, width: 800, height: 600 });
    assert.equal(view.webContents.emulationCalls.length, 0);

    await manager.navigate(TASK_A, "http://localhost:3000/app");
    assert.equal(view.webContents.emulationCalls.length, 0, "loadURL alone does not enable emulation");

    view.webContents.emit("did-finish-load");
    assert.equal(view.webContents.emulationCalls.length, 1);
    const first = view.webContents.emulationCalls[0];
    assert.deepEqual(first.viewSize, { width: 768, height: 1024 });
    assert.deepEqual(first.screenSize, { width: 768, height: 1024 });
    assert.equal(first.screenPosition, "desktop");

    // Document replacement re-applies the selected preset.
    view.webContents.emit("did-navigate", {}, "http://localhost:3000/next", 200, "OK");
    assert.equal(view.webContents.emulationCalls.length, 2);
    assert.deepEqual(view.webContents.emulationCalls[1].viewSize, { width: 768, height: 1024 });

    // Destroyed views are guarded: bounds/preset updates do not throw or call
    // into the destroyed webContents.
    const callsBefore = view.webContents.emulationCalls.length;
    view.webContents.destroyed = true;
    await manager.setBounds(TASK_A, { x: 0, y: 0, width: 500, height: 400 });
    await manager.setDevice(TASK_A, "mobile");
    await manager.show(TASK_A);
    assert.equal(view.webContents.emulationCalls.length, callsBefore);
  } finally {
    env.cleanup();
  }
});

test("fixed device presets use exact desktop-style CSS viewports", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    await manager.create(TASK_A);
    await manager.navigate(TASK_A, "http://localhost:3000/app");
    const view = lastView(port);
    view.webContents.emit("did-finish-load");
    const expected = {
      desktop: { width: 1280, height: 800 },
      tablet: { width: 768, height: 1024 },
      mobile: { width: 390, height: 844 },
    } as const;
    for (const device of ["desktop", "tablet", "mobile"] as const) {
      await manager.setDevice(TASK_A, device);
      const call = view.webContents.emulationCalls[view.webContents.emulationCalls.length - 1];
      assert.deepEqual(call.viewSize, expected[device], `${device} viewSize`);
      assert.deepEqual(call.screenSize, expected[device], `${device} screenSize`);
      assert.equal(call.screenPosition, "desktop", `${device} avoids the 980px mobile layout fallback`);
      assert.equal(call.deviceScaleFactor, 1);
    }
  } finally {
    env.cleanup();
  }
});

test("navigation status transitions emit state events", async () => {
  const env = tempEnv();
  try {
    const port = new FakeElectronPort();
    const { manager } = makeManager(env.stateDir, port);
    const statuses: string[] = [];
    manager.onEvent(event => {
      if (event.type === "state") statuses.push(event.state.status);
    });
    await manager.create(TASK_A);
    await manager.navigate(TASK_A, "http://localhost:3000/app");
    const view = lastView(port);
    view.webContents.emit("did-finish-load");
    assert.equal(statuses[statuses.length - 1], "ready");

    view.webContents.emit(
      "did-fail-load",
      {},
      -105,
      "ERR_NAME_NOT_RESOLVED",
      "http://localhost:3000/app",
      true,
      0,
      0,
    );
    assert.equal(statuses[statuses.length - 1], "error");

    await manager.navigate(TASK_A, "https://example.com/blocked");
    assert.equal(statuses[statuses.length - 1], "blocked");

    await manager.stop(TASK_A);
    assert.equal(statuses[statuses.length - 1], "stopped");

    for (const expected of ["ready", "error", "blocked", "stopped"]) {
      assert.equal(statuses.includes(expected), true, `missing ${expected} state event`);
    }
  } finally {
    env.cleanup();
  }
});

test("live views are owned per window; task switches and release are window-scoped", async () => {
  const env = tempEnv();
  try {
    const window0 = new FakeWindow();
    const window1 = new FakeWindow();
    const port = new FakeElectronPort({ windows: [window0, window1] });
    const { manager } = makeManager(env.stateDir, port);
    const bounds = { x: 0, y: 0, width: 900, height: 700 };

    port.focusWindow(0);
    await manager.showSurface(TASK_A, { bounds });
    await manager.open(TASK_A, { url: "http://localhost:3000/a" });
    const viewA = lastView(port);
    viewA.webContents.emit("did-finish-load");

    port.focusWindow(1);
    await manager.showSurface(TASK_B, { bounds });
    await manager.open(TASK_B, { url: "http://localhost:3000/b" });
    const viewB = lastView(port);
    viewB.webContents.emit("did-finish-load");

    assert.equal(viewA.webContents.closed, false, "task A stays live in window 0");
    assert.equal(viewA.webContents.destroyed, false);
    assert.equal(window0.contentView.children.includes(viewA), true);
    assert.equal(window1.contentView.children.includes(viewB), true);
    assert.equal(window1.contentView.children.includes(viewA), false);
    assert.notEqual(viewA.webPreferences.partition, viewB.webPreferences.partition);
    assert.equal((await manager.getState(TASK_A)).status, "ready");
    assert.equal((await manager.getState(TASK_B)).status, "ready");

    // A task switch in window 1 destroys only window 1's previous view.
    port.focusWindow(1);
    await manager.showSurface(TASK_C, { bounds });
    const viewC = lastView(port);
    assert.equal(viewB.webContents.closed, true);
    assert.equal(viewA.webContents.closed, false);
    assert.equal(window0.contentView.children.includes(viewA), true);
    assert.equal(window1.contentView.children.includes(viewC), true);
    assert.equal((await manager.getState(TASK_A)).status, "ready");
    assert.equal((await manager.getState(TASK_C)).status, "blank");

    // Explicit window scoping targets that window's live view without
    // creating or touching views in the focused window.
    port.focusWindow(1);
    const viewsBefore = port.views.length;
    await manager.showSurface(TASK_A, { bounds }, window0);
    assert.equal(port.views.length, viewsBefore, "existing window view reused");
    assert.equal(window0.contentView.children.includes(viewA), true);
    assert.equal(window1.contentView.children.includes(viewA), false);
    assert.equal(window1.contentView.children.includes(viewC), true);

    // Show task B in both windows; releaseTask disposes every view for B
    // across windows and clears only that task's partition once.
    port.focusWindow(0);
    await manager.showSurface(TASK_B, { bounds });
    assert.equal(viewA.webContents.closed, true);
    await manager.open(TASK_B, { url: "http://localhost:3000/b" });
    const viewB2 = lastView(port);
    port.focusWindow(1);
    await manager.showSurface(TASK_B, { bounds });
    await manager.open(TASK_B, { url: "http://localhost:3000/b" });
    const viewB3 = lastView(port);
    assert.notEqual(viewB2, viewB3);
    assert.equal(viewC.webContents.closed, true);
    const partitionB = previewSessionPartition(PROJECT_ID, TASK_B);
    const sessionB = port.sessions.get(partitionB)!;
    assert.equal(
      port.views.filter(view => view.webPreferences.partition === partitionB).length >= 2,
      true,
    );
    await manager.releaseTask(TASK_B);
    for (const view of port.views) {
      if (view.webPreferences.partition === partitionB) {
        assert.equal(view.webContents.closed, true, "all task B views disposed across windows");
      }
    }
    assert.equal(sessionB.clearStorageDataCount, 1);
    assert.equal(sessionB.clearCacheCount, 1);
    assert.equal(sessionB.closeAllConnectionsCount, 1);
    assert.equal(window0.contentView.children.some(view => view === viewB2), false);
    assert.equal(window1.contentView.children.some(view => view === viewB3), false);
    const stateA = await manager.getState(TASK_A);
    assert.equal(stateA.status, "blank");
    assert.equal(stateA.url, "http://localhost:3000/a");
  } finally {
    env.cleanup();
  }
});
