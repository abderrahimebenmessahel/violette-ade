/*
 * Real Electron 45 regression probe for the B1 preview core fixes.
 *
 * Usage:
 *   electron.exe apps/ade/packages/ade-shell/test/preview/real-electron-fixes-probe.cjs <outPath>
 *
 * Verifies against the real Electron WebContentsView/device-emulation
 * implementation:
 *  1. showSurface on a blank task does not crash and defers emulation;
 *  2. Desktop/Tablet/Mobile presets yield the exact CSS viewports
 *     1280x800 / 768x1024 / 390x844 on a responsive fixture;
 *  3. Navigation status transitions emit state events (ready/blocked/stopped).
 */
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "..", "..", "..");
const outPath = process.argv[2] || path.join(process.cwd(), "real-electron-fixes-probe.json");
const hostBuild = path.join(workspaceRoot, "tests", "host-build");

const { app, BrowserWindow } = require("electron");

function writeResult(value) {
  fs.writeFileSync(outPath, JSON.stringify(value, undefined, 2), "utf8");
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(probe, timeoutMs = 12000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

async function waitReady(manager, taskId, timeoutMs = 12000) {
  return waitFor(async () => {
    const state = await manager.getState(taskId);
    if (state.status === "ready" || state.status === "error" || state.status === "blocked") {
      return state;
    }
    return null;
  }, timeoutMs);
}

class ProbePort {
  constructor(adapter) {
    this.adapter = adapter;
    this.views = [];
    this.emulationCalls = [];
  }
  createView(options) {
    const view = this.adapter.createView(options);
    this.views.push(view);
    const wc = view.webContents;
    const original = wc.enableDeviceEmulation.bind(wc);
    wc.enableDeviceEmulation = parameters => {
      this.emulationCalls.push(JSON.parse(JSON.stringify(parameters)));
      return original(parameters);
    };
    return view;
  }
  sessionForPartition(partition) {
    return this.adapter.sessionForPartition(partition);
  }
  resolveHostWindow() {
    return this.adapter.resolveHostWindow();
  }
  openExternal(url) {
    return this.adapter.openExternal(url);
  }
  nowIso() {
    return this.adapter.nowIso();
  }
  newId() {
    return this.adapter.newId();
  }
  extraSecrets() {
    return [];
  }
}

async function startFixture() {
  const body = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><button data-testid="save" style="display:block;width:120px;height:32px">Save</button></body></html>`;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () =>
      new Promise(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function run() {
  const managerModule = require(path.join(hostBuild, "electron-main", "preview", "preview-manager.js"));
  const adapterModule = require(path.join(hostBuild, "electron-main", "preview", "electron-adapter.js"));
  const fixture = await startFixture();
  try {
    // 1. Blank-surface showSurface.
    const blankPort = new ProbePort(new adapterModule.ElectronPreviewPort());
    const blankManager = new managerModule.PreviewManager({
      port: blankPort,
      projectId: "probe-fixes-blank",
      stateStore: null,
    });
    await blankManager.showSurface("task-blank", { bounds: { x: 0, y: 0, width: 1000, height: 700 } });
    const blankState = await blankManager.getState("task-blank");
    const blankEmulationCalls = blankPort.emulationCalls.length;
    await blankManager.shutdown();

    // 2. Device presets on responsive fixture.
    const devicePort = new ProbePort(new adapterModule.ElectronPreviewPort());
    const deviceManager = new managerModule.PreviewManager({
      port: devicePort,
      projectId: "probe-fixes-devices",
      stateStore: null,
    });
    await deviceManager.open("task-devices", { url: fixture.url });
    const opened = await waitReady(deviceManager, "task-devices");
    if (opened === null || opened.status !== "ready") {
      throw new Error(`fixture did not load: ${JSON.stringify(opened)}`);
    }
    await deviceManager.showSurface("task-devices", {
      bounds: { x: 0, y: 0, width: 1000, height: 700 },
    });
    const view = devicePort.views[devicePort.views.length - 1];
    if (view === undefined) throw new Error("no preview view created");
    const expected = {
      desktop: { width: 1280, height: 800 },
      tablet: { width: 768, height: 1024 },
      mobile: { width: 390, height: 844 },
    };
    const viewports = {};
    for (const device of ["desktop", "tablet", "mobile"]) {
      await deviceManager.setDevice("task-devices", device);
      await sleep(150);
      const measured = await view.webContents.executeJavaScript(
        "({ width: window.innerWidth, height: window.innerHeight })",
        true,
      );
      viewports[device] = measured;
      if (
        measured.width !== expected[device].width ||
        measured.height !== expected[device].height
      ) {
        throw new Error(`viewport mismatch for ${device}: ${JSON.stringify(measured)}`);
      }
    }
    const deviceEmulationCalls = devicePort.emulationCalls.slice();

    // 4. IPC sender validation against the real Electron adapter: the app
    // window's own main frame resolves; preview WebContentsViews are refused.
    const senderAdapter = new adapterModule.ElectronPreviewPort();
    const appWindow = BrowserWindow.getAllWindows()[0];
    const senderValidation = {
      appWindowMainFrame: senderAdapter.resolveWindowForSender(appWindow.webContents, appWindow.webContents.mainFrame) === appWindow,
      previewViewRefused: senderAdapter.resolveWindowForSender(view.webContents) === null,
      nullSenderRefused: senderAdapter.resolveWindowForSender(null) === null,
    };
    if (
      !senderValidation.appWindowMainFrame ||
      !senderValidation.previewViewRefused ||
      !senderValidation.nullSenderRefused
    ) {
      throw new Error(`sender validation failed: ${JSON.stringify(senderValidation)}`);
    }
    await deviceManager.shutdown();

    // 3. State events on navigation transitions.
    const eventPort = new ProbePort(new adapterModule.ElectronPreviewPort());
    const eventManager = new managerModule.PreviewManager({
      port: eventPort,
      projectId: "probe-fixes-events",
      stateStore: null,
    });
    const stateStatuses = [];
    eventManager.onEvent(event => {
      if (event.type === "state") stateStatuses.push(event.state.status);
    });
    await eventManager.open("task-events", { url: fixture.url });
    const eventReady = await waitReady(eventManager, "task-events");
    if (eventReady === null || eventReady.status !== "ready") {
      throw new Error("state-events fixture did not load");
    }
    await eventManager.navigate("task-events", "https://example.com/blocked");
    await eventManager.stop("task-events");
    await sleep(100);
    const readySeen = stateStatuses.includes("ready");
    const blockedSeen = stateStatuses.includes("blocked");
    const stoppedSeen = stateStatuses.includes("stopped");
    if (!readySeen || !blockedSeen || !stoppedSeen) {
      throw new Error(`missing state events: ${JSON.stringify(stateStatuses)}`);
    }
    await eventManager.shutdown();

    return {
      blankSurface: { status: blankState.status, emulationCalls: blankEmulationCalls },
      devicePresets: { viewports, emulationCalls: deviceEmulationCalls },
      stateEvents: { statuses: stateStatuses },
      senderValidation,
    };
  } finally {
    await fixture.close();
  }
}

app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-gpu");
app.commandLine.appendSwitch("no-sandbox");

app
  .whenReady()
  .then(async () => {
    const window = new BrowserWindow({
      show: false,
      width: 1200,
      height: 800,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    try {
      const result = await run();
      writeResult({ ok: true, result });
      window.destroy();
      app.exit(0);
    } catch (error) {
      writeResult({ ok: false, error: error && error.stack ? error.stack : String(error) });
      window.destroy();
      app.exit(1);
    }
  })
  .catch(error => {
    writeResult({ ok: false, error: error && error.stack ? error.stack : String(error) });
    app.exit(1);
  });
