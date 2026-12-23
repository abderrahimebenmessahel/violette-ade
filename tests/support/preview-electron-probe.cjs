/*
 * Real Electron probe harness for the preview verification cases.
 *
 * Launched as `electron.exe tests/support/preview-electron-probe.cjs <probe> <json>`.
 * It loads the compiled preview core modules from tests/host-build and drives
 * the real Electron 45 WebContentsView implementation.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const probeName = process.argv[2];
let payload = {};
try {
  payload = JSON.parse(process.argv[3] || "{}");
} catch (error) {
  payload = {};
}
function stage(message) {
  if (typeof payload.debugLog === "string") {
    try {
      fs.appendFileSync(payload.debugLog, `${message}
`);
    } catch {
      // ignore debug log failures
    }
  }
}
stage(`start probe=${String(probeName)} out=${String(payload.outPath)}`);
const { app, BrowserWindow, session } = require("electron");
stage("electron required");

const workspaceRoot = payload.workspaceRoot;
const hostBuild = path.join(workspaceRoot, "tests", "host-build");
let modules = null;
try {
  modules = {
    manager: require(path.join(hostBuild, "electron-main", "preview", "preview-manager.js")),
    partition: require(path.join(hostBuild, "electron-main", "preview", "partition.js")),
    stateStore: require(path.join(hostBuild, "electron-main", "preview", "state-store.js")),
    preview: require(path.join(hostBuild, "common", "preview.js")),
    selection: require(path.join(hostBuild, "electron-main", "preview", "selection.js")),
    adapter: require(path.join(hostBuild, "electron-main", "preview", "electron-adapter.js")),
  };
  stage("modules required");
} catch (error) {
  stage(`module require failed: ${error && error.stack ? error.stack : String(error)}`);
  if (typeof payload.outPath === "string") {
    fs.writeFileSync(
      payload.outPath,
      JSON.stringify({ ok: false, error: error && error.stack ? error.stack : String(error) }),
      "utf8",
    );
  }
  app.exit(1);
}

function progressText() {
  try {
    return typeof payload.debugLog === "string" && fs.existsSync(payload.debugLog)
      ? fs.readFileSync(payload.debugLog, "utf8")
      : "";
  } catch {
    return "";
  }
}

function writeResult(value) {
  fs.writeFileSync(
    payload.outPath,
    JSON.stringify(value, undefined, 2),
    "utf8",
  );
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(probe, timeoutMs = 12_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), timeoutMs);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

class RecordingPort {
  constructor(inner) {
    this.inner = inner;
    this.createdPreferences = [];
    this.lastWebPreferences = [];
    this.views = [];
    this.sessionWrappers = new Map();
    this.sessionPartitions = [];
    this.defaultSessionTouched = false;
  }

  createView(options) {
    this.createdPreferences.push(JSON.parse(JSON.stringify(options.webPreferences)));
    const view = this.inner.createView(options);
    this.views.push(view);
    let last = null;
    try {
      last =
        typeof view.webContents.getLastWebPreferences === "function"
          ? view.webContents.getLastWebPreferences()
          : null;
    } catch {
      last = null;
    }
    this.lastWebPreferences.push(last);
    return view;
  }

  sessionForPartition(partition) {
    const existing = this.sessionWrappers.get(partition);
    if (existing !== undefined) return existing;
    const real = this.inner.sessionForPartition(partition);
    if (real === session.defaultSession) {
      this.defaultSessionTouched = true;
    }
    const wrapper = {
      partition,
      real,
      permissionRequestHandler: null,
      permissionCheckHandler: null,
      clearStorageDataCount: 0,
      clearCacheCount: 0,
      closeAllConnectionsCount: 0,
      setPermissionRequestHandler(handler) {
        wrapper.permissionRequestHandler = handler;
        return real.setPermissionRequestHandler(handler);
      },
      setPermissionCheckHandler(handler) {
        wrapper.permissionCheckHandler = handler;
        return real.setPermissionCheckHandler(handler);
      },
      on(event, listener) {
        return real.on(event, listener);
      },
      clearStorageData() {
        wrapper.clearStorageDataCount += 1;
        return real.clearStorageData();
      },
      clearCache() {
        wrapper.clearCacheCount += 1;
        return real.clearCache();
      },
      closeAllConnections() {
        wrapper.closeAllConnectionsCount += 1;
        return real.closeAllConnections();
      },
    };
    this.sessionWrappers.set(partition, wrapper);
    this.sessionPartitions.push(partition);
    return wrapper;
  }

  resolveHostWindow() {
    return payload.windowRef;
  }

  async openExternal(url) {
    this.openedExternal = (this.openedExternal || []).concat([url]);
  }

  nowIso() {
    return new Date().toISOString();
  }

  newId() {
    return require("node:crypto").randomUUID();
  }

  extraSecrets() {
    return [];
  }
}

function createManager(port, options = {}) {
  const stateStore =
    options.stateDir !== undefined
      ? new modules.stateStore.PreviewStateStore({
          stateDir: options.stateDir,
          projectId: options.projectId || "preview-probe-project",
        })
      : null;
  const manager = new modules.manager.PreviewManager({
    port,
    projectId: options.projectId || "preview-probe-project",
    stateStore,
    extraSecrets: options.extraSecrets || [],
  });
  return { manager, stateStore };
}

async function waitReady(manager, taskId, timeoutMs = 12_000) {
  return waitFor(async () => {
    const state = await manager.getState(taskId);
    if (state.status === "ready") return state;
    if (state.status === "error" || state.status === "blocked") return state;
    return null;
  }, timeoutMs);
}

async function waitDocumentReady(wc, urlPart, timeoutMs = 8_000) {
  return waitFor(
    async () => {
      try {
        const url = wc.getURL();
        if (!url.includes(urlPart)) return null;
        const readyState = await wc.executeJavaScript("document.readyState", true);
        return readyState === "complete" ? url : null;
      } catch {
        return null;
      }
    },
    timeoutMs,
    50,
  );
}

async function currentWebContents(port) {
  const view = port.views[port.views.length - 1];
  if (view === undefined) throw new Error("no preview view created");
  return view.webContents;
}

async function pickByClick(manager, port, taskId, clickExpression, timeoutMs = 10_000) {
  const promise = manager.pickElement(taskId);
  const wc = await currentWebContents(port);
  const injected = await waitFor(async () => {
    try {
      const value = await wc.executeJavaScript(
        "!!document.querySelector('[data-violette-picker-host]')",
        true,
      );
      return value === true ? true : null;
    } catch {
      return null;
    }
  }, 8_000, 30);
  if (injected === null) {
    throw new Error("picker overlay host did not appear");
  }
  await wc.executeJavaScript(
    `(function(){ var el = ${clickExpression}; if (!el) throw new Error("pick target missing"); var ev = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true }); el.dispatchEvent(ev); return true; })()`,
    true,
  );
  return withTimeout(promise, timeoutMs, "picker result");
}

async function probeSecurityBasics(win) {
  const port = new RecordingPort(new modules.adapter.ElectronPreviewPort());
  payload.windowRef = win;
  const { manager } = createManager(port, { projectId: "pv-sec-01" });
  const taskId = "task-sec-01";
  await manager.open(taskId, { url: `${payload.baseUrl}/probe` });
  const ready = await waitReady(manager, taskId);
  if (!ready || ready.status !== "ready") {
    throw new Error(`probe page did not load: ${JSON.stringify(await manager.getState(taskId))}`);
  }
  const wc = await currentWebContents(port);
  const docReady = await waitDocumentReady(wc, "/probe");
  if (docReady === null) throw new Error("probe document never reached complete");
  stage("sec: pageProbe start");
  const pageProbe = await wc.executeJavaScript(
    `(async function(){
      var out = {};
      var names = ["require", "process", "module", "Buffer", "global", "setImmediate"];
      for (var i = 0; i < names.length; i++) out[names[i]] = typeof globalThis[names[i]];
      out.electronTheiaCore = typeof window.electronTheiaCore;
      out.violettePreview = typeof window.violettePreview;
      out.electron = typeof window.electron;
      out.ipcRenderer = typeof window.ipcRenderer;
      out.appBridge = typeof window.__violettePreviewBridge;
      try {
        var response = await fetch("file:///C:/Windows/win.ini");
        out.fileFetch = "resolved:" + response.status;
      } catch (error) {
        out.fileFetch = "rejected:" + ((error && error.name) || "Error");
      }
      return out;
    })()`,
    true,
  );
  stage("sec: pageProbe done " + JSON.stringify(pageProbe));
  const sessionWrapper = port.sessionWrappers.get(port.sessionPartitions[0]);
  const permissionList = [
    "media",
    "camera",
    "microphone",
    "geolocation",
    "notifications",
    "clipboard-read",
    "display-capture",
    "fullscreen",
    "openExternal",
    "usb",
    "serial",
    "hid",
    "midi",
    "pointerLock",
    "persistent-storage",
    "unknown-permission",
  ];
  const permissionResults = {};
  for (const permission of permissionList) {
    let requestGranted = null;
    try {
      if (sessionWrapper.permissionRequestHandler) {
        let callbackValue = null;
        sessionWrapper.permissionRequestHandler({}, permission, value => {
          callbackValue = value;
        }, {});
        requestGranted = callbackValue;
      }
    } catch (error) {
      requestGranted = `handler-error:${String(error)}`;
    }
    let checkValue = null;
    try {
      if (sessionWrapper.permissionCheckHandler) {
        checkValue = sessionWrapper.permissionCheckHandler({}, permission, "http://127.0.0.1", {});
      }
    } catch (error) {
      checkValue = `handler-error:${String(error)}`;
    }
    permissionResults[permission] = { requestGranted, checkValue };
  }
  stage("sec: pagePermissions start");
  const pagePermissions = await wc.executeJavaScript(
    `(async function(){
      var out = {};
      try {
        if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
          await navigator.mediaDevices.getUserMedia({ audio: true });
          out.getUserMedia = "granted";
        } else out.getUserMedia = "unavailable";
      } catch (error) { out.getUserMedia = "denied:" + ((error && error.name) || "Error"); }
      try {
        if (typeof Notification !== "undefined") {
          out.notification = Notification.requestPermission
            ? await Notification.requestPermission()
            : Notification.permission;
        } else out.notification = "unavailable";
      } catch (error) { out.notification = "error"; }
      try {
        if (navigator.geolocation) {
          out.geolocation = await new Promise(function(resolve){
            var settled = false;
            var timer = setTimeout(function(){ if(!settled){ settled = true; resolve("timeout"); } }, 2500);
            navigator.geolocation.getCurrentPosition(
              function(){ if(!settled){ settled = true; clearTimeout(timer); resolve("granted"); } },
              function(error){ if(!settled){ settled = true; clearTimeout(timer); resolve("denied:" + (error && error.code)); } }
            );
          });
        } else out.geolocation = "unavailable";
      } catch (error) { out.geolocation = "error"; }
      try {
        if (navigator.clipboard && navigator.clipboard.readText) {
          await navigator.clipboard.readText();
          out.clipboardRead = "granted";
        } else out.clipboardRead = "unavailable";
      } catch (error) { out.clipboardRead = "denied:" + ((error && error.name) || "Error"); }
      return out;
    })()`,
    true,
  );
  stage("sec: pagePermissions done " + JSON.stringify(pagePermissions));
  // Fullscreen is attempted last: in a hidden Electron window a fullscreen
  // request can dispose the renderer frame instead of rejecting cleanly. The
  // outcome must never be a grant; the permission handlers were asserted above.
  let fullscreenOutcome = "not-attempted";
  try {
    const request = wc.executeJavaScript(
      `(async function(){ try { if (document.documentElement.requestFullscreen) { await document.documentElement.requestFullscreen(); return "granted"; } return "unavailable"; } catch (error) { return "denied:" + ((error && error.name) || "Error"); } })()`,
      true,
    );
    request.catch(() => undefined);
    const raced = await Promise.race([
      request,
      sleep(1_800).then(() => "__timeout__"),
    ]);
    fullscreenOutcome = raced === "__timeout__" ? "denied:timeout" : String(raced);
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error);
    fullscreenOutcome = /disposed/i.test(message) ? "denied:frame-disposed" : "denied:error";
  }
  pagePermissions.fullscreen = fullscreenOutcome;
  stage("sec: fullscreen " + fullscreenOutcome);
  try {
    await withTimeout(manager.shutdown(), 5_000, "shutdown");
  } catch {
    // The hidden-window fullscreen request may have disposed the frame.
  }
  return {
    createdPreferences: port.createdPreferences,
    lastWebPreferences: port.lastWebPreferences,
    sessionPartition: port.sessionPartitions[0] || null,
    sessionPartitions: port.sessionPartitions,
    sessionDefaultTouched: port.defaultSessionTouched,
    defaultSessionDistinct:
      sessionWrapper !== undefined ? sessionWrapper.real !== session.defaultSession : false,
    permissionResults,
    pageProbe,
    pagePermissions,
    view: {
      visible: port.views[0] ? port.views[0].getVisible && port.views[0].getVisible() : null,
    },
  };
}

async function probeNavigationMatrix(win) {
  const port = new RecordingPort(new modules.adapter.ElectronPreviewPort());
  payload.windowRef = win;
  const { manager } = createManager(port, { projectId: "pv-sec-02" });
  const taskId = "task-sec-02";
  const baseUrl = payload.baseUrl;
  await manager.open(taskId, { url: `${baseUrl}/a` });
  const ready = await waitReady(manager, taskId);
  if (!ready || ready.status !== "ready") throw new Error("initial loopback load failed");
  const wc = await currentWebContents(port);
  if ((await waitDocumentReady(wc, "/a")) === null) throw new Error("navigation fixture never ready");
  const windowCount = BrowserWindow.getAllWindows().length;
  const entries = [];
  const capture = async (label, rawUrl, expectedKind) => {
    const beforeUrl = wc.getURL();
    const state = await manager.navigate(taskId, rawUrl);
    let settled = state;
    if (expectedKind === "loopback") {
      settled = (await waitReady(manager, taskId)) || state;
    } else if (expectedKind === "blocked") {
      settled = await manager.getState(taskId);
    }
    entries.push({
      label,
      rawUrl,
      status: settled.status,
      blocked: settled.blocked,
      url: settled.url,
      beforeUrl,
      currentUrl: wc.getURL(),
    });
  };
  await capture("loopback-localhost", `${baseUrl.replace("127.0.0.1", "localhost")}/b`, "loopback");
  await capture("loopback-ipv4", `${baseUrl}/a`, "loopback");
  await capture("loopback-ipv6", `http://[::1]:${payload.port}/a`, "loopback");
  await capture("external-https", "https://example.com/", "blocked");
  await capture("external-http", "http://example.com/", "blocked");
  await capture("file", "file:///C:/Windows/win.ini", "blocked");
  await capture("javascript", "javascript:alert(1)", "blocked");
  await capture("data", "data:text/html,<script>alert(1)</script>", "blocked");
  await capture("blob", "blob:https://example.com/abc", "blocked");
  await capture("about", "about:blank", "blocked");
  await capture("host-suffix-http", "http://localhost.evil.test/", "blocked");
  await capture("host-suffix-https", "https://localhost.evil.test/", "blocked");
  await capture("credentials", "http://user:pass@localhost:1/", "blocked");
  await capture("invalid", "not a url", "blocked");
  // Ensure the previous allowed document is intact before redirect/popup tests.
  await capture("reset-loopback", `${baseUrl}/a`, "loopback");
  const redirectState = await manager.navigate(taskId, `${baseUrl}/redirect-external`);
  const redirectBlocked = await waitFor(async () => {
    const state = await manager.getState(taskId);
    return state.blocked && state.blocked.reason === "external_https_requires_opt_in" ? state : null;
  }, 8_000);
  entries.push({
    label: "redirect-external",
    rawUrl: `${baseUrl}/redirect-external`,
    status: (redirectBlocked || redirectState).status,
    blocked: (redirectBlocked || redirectState).blocked,
    url: (redirectBlocked || redirectState).url,
    currentUrl: wc.getURL(),
  });
  // Popup denial.
  await wc.executeJavaScript("window.open('" + baseUrl + "/b', '_blank')", true);
  const popupState = await waitFor(async () => {
    const state = await manager.getState(taskId);
    return state.blocked && state.blocked.reason === "popup_blocked" ? state : null;
  }, 5_000);
  entries.push({
    label: "popup",
    status: (popupState || (await manager.getState(taskId))).status,
    blocked: (popupState || (await manager.getState(taskId))).blocked,
    windowCountBefore: windowCount,
    windowCountAfter: BrowserWindow.getAllWindows().length,
  });
  // Page-initiated top-level file navigation is blocked by will-navigate.
  await manager.navigate(taskId, `${baseUrl}/a`);
  await waitReady(manager, taskId);
  await wc.executeJavaScript("location.href = 'file:///C:/Windows/win.ini'", true);
  const fileNavState = await waitFor(async () => {
    const state = await manager.getState(taskId);
    return state.blocked && state.blocked.reason === "scheme_not_allowed" ? state : null;
  }, 5_000);
  entries.push({
    label: "page-navigation-file",
    status: (fileNavState || (await manager.getState(taskId))).status,
    blocked: (fileNavState || (await manager.getState(taskId))).blocked,
    currentUrl: wc.getURL(),
  });
  // Page-initiated external navigation is blocked by will-navigate.
  await manager.navigate(taskId, `${baseUrl}/a`);
  await waitReady(manager, taskId);
  await wc.executeJavaScript("location.href = 'https://example.com/page-nav'", true);
  const pageExternalState = await waitFor(async () => {
    const state = await manager.getState(taskId);
    return state.blocked && state.blocked.reason === "external_https_requires_opt_in"
      ? state
      : null;
  }, 5_000);
  entries.push({
    label: "page-navigation-external",
    status: (pageExternalState || (await manager.getState(taskId))).status,
    blocked: (pageExternalState || (await manager.getState(taskId))).blocked,
    currentUrl: wc.getURL(),
  });
  // Download denial.
  const downloadDir = payload.downloadDir;
  fs.mkdirSync(downloadDir, { recursive: true });
  const sessionWrapper = port.sessionWrappers.get(port.sessionPartitions[0]);
  try {
    if (sessionWrapper && typeof sessionWrapper.real.setDownloadPath === "function") {
      sessionWrapper.real.setDownloadPath(downloadDir);
    }
  } catch {
    // Downloads path is only used to observe that nothing is written.
  }
  await manager.navigate(taskId, `${baseUrl}/a`);
  await waitReady(manager, taskId);
  try {
    wc.downloadURL(`${baseUrl}/download`);
  } catch {
    // Some Electron builds throw synchronously; the blocked state is the assertion.
  }
  const downloadState = await waitFor(async () => {
    const state = await manager.getState(taskId);
    return state.blocked && state.blocked.reason === "download_blocked" ? state : null;
  }, 6_000);
  entries.push({
    label: "download",
    status: (downloadState || (await manager.getState(taskId))).status,
    blocked: (downloadState || (await manager.getState(taskId))).blocked,
    downloadedFiles: fs.existsSync(downloadDir) ? fs.readdirSync(downloadDir) : [],
  });
  await withTimeout(manager.shutdown(), 5_000, "shutdown");
  return { entries, windowCount };
}

async function probeSessionIsolation(win) {
  const port = new RecordingPort(new modules.adapter.ElectronPreviewPort());
  payload.windowRef = win;
  const projectId = "pv-sec-05";
  const { manager } = createManager(port, { projectId });
  const baseUrl = payload.baseUrl;
  const taskA = "task-sec-a";
  const taskB = "task-sec-b";
  const bounds = { x: 0, y: 0, width: 1000, height: 700 };
  stage("iso: open A");
  await manager.open(taskA, { url: `${baseUrl}/a` });
  let ready = await waitReady(manager, taskA);
  if (!ready || ready.status !== "ready") throw new Error("task A load failed");
  let wc = await currentWebContents(port);
  if ((await waitDocumentReady(wc, "/a")) === null) throw new Error("task A document never ready");
  stage("iso: set storage A");
  const setResult = await wc.executeJavaScript(
    `(async function(){
      document.cookie = "sid=secretA; path=/";
      localStorage.setItem("mk", "valueA");
      await new Promise(function(resolve, reject){
        var req = indexedDB.open("preview-db", 1);
        req.onupgradeneeded = function(){ req.result.createObjectStore("s"); };
        req.onsuccess = function(){
          var db = req.result;
          var tx = db.transaction("s", "readwrite");
          tx.objectStore("s").put("A", "k");
          tx.oncomplete = function(){ db.close(); resolve(true); };
          tx.onerror = function(){ reject(tx.error); };
        };
        req.onerror = function(){ reject(req.error); };
      });
      await fetch("/a");
      return { cookie: document.cookie, local: localStorage.getItem("mk") };
    })()`,
    true,
  );
  stage("iso: storage A set");
  const partitionA = modules.partition.previewSessionPartition(projectId, taskA);
  const partitionB = modules.partition.previewSessionPartition(projectId, taskB);
  const sessionA = port.sessionWrappers.get(partitionA);
  const cookiesA = sessionA ? await sessionA.real.cookies.get({ url: baseUrl }) : [];
  const defaultCookies = await session.defaultSession.cookies.get({ url: baseUrl });
  const viewA = port.views[0];
  const viewAStorage = { partition: partitionA, cookieNames: cookiesA.map(item => item.name) };
  // Switch to task B on the same origin.
  stage("iso: open B");
  await manager.open(taskB, { url: `${baseUrl}/a` });
  ready = await waitReady(manager, taskB);
  if (!ready || ready.status !== "ready") throw new Error("task B load failed");
  wc = await currentWebContents(port);
  if ((await waitDocumentReady(wc, "/a")) === null) throw new Error("task B document never ready");
  stage("iso: eval B");
  const bStorage = await wc.executeJavaScript(
    `(async function(){
      var dbs = [];
      try { dbs = (await indexedDB.databases()) || []; } catch (error) { dbs = []; }
      return { cookie: document.cookie, local: localStorage.getItem("mk"), dbs: dbs.map(function(db){ return db.name; }) };
    })()`,
    true,
  );
  const sessionB = port.sessionWrappers.get(partitionB);
  const cookiesB = sessionB ? await sessionB.real.cookies.get({ url: baseUrl }) : [];
  const viewADestroyedAfterSwitch = await waitFor(async () => {
    try {
      if (!viewA) return null;
      if (viewA.webContents === undefined || viewA.webContents === null) return true;
      return viewA.webContents.isDestroyed() === true ? true : null;
    } catch {
      return true;
    }
  }, 2_500, 50) === true;
  // Archive/release task A -> clear its partition.
  stage("iso: release A");
  await manager.releaseTask(taskA);
  stage("iso: released A");
  const clearCountsA = sessionA
    ? {
        clearStorageData: sessionA.clearStorageDataCount,
        clearCache: sessionA.clearCacheCount,
        closeAllConnections: sessionA.closeAllConnectionsCount,
      }
    : null;
  // Reopen task A: it must not see its old cookies/storage.
  stage("iso: reopen A");
  await manager.open(taskA, { url: `${baseUrl}/a` });
  ready = await waitReady(manager, taskA);
  if (!ready || ready.status !== "ready") throw new Error("task A reopen failed");
  wc = await currentWebContents(port);
  if ((await waitDocumentReady(wc, "/a")) === null) throw new Error("task A reopen document never ready");
  stage("iso: eval A2");
  const aReopened = await wc.executeJavaScript(
    `(async function(){
      var dbs = [];
      try { dbs = (await indexedDB.databases()) || []; } catch (error) { dbs = []; }
      return { cookie: document.cookie, local: localStorage.getItem("mk"), dbs: dbs.map(function(db){ return db.name; }) };
    })()`,
    true,
  );
  stage("iso: shutdown");
  await withTimeout(manager.shutdown(), 5_000, "shutdown");
  stage("iso: done");
  return {
    setResult,
    viewAStorage,
    bStorage,
    cookiesB: cookiesB.map(item => item.name),
    defaultCookies: defaultCookies.map(item => item.name),
    partitions: { a: partitionA, b: partitionB },
    distinctPartitions: partitionA !== partitionB,
    viewADestroyedAfterSwitch,
    clearCountsA,
    aReopened,
  };
}

async function probePickerTamper(win) {
  const port = new RecordingPort(new modules.adapter.ElectronPreviewPort());
  payload.windowRef = win;
  const { manager } = createManager(port, { projectId: "pv-sec-06" });
  const taskId = "task-sec-06";
  await manager.open(taskId, { url: `${payload.baseUrl}/tamper` });
  const ready = await waitReady(manager, taskId);
  if (!ready || ready.status !== "ready") throw new Error("tamper page load failed");
  await manager.showSurface(taskId, { bounds: { x: 0, y: 0, width: 1000, height: 700 } });
  const wc = await currentWebContents(port);
  const tamperInstalled = await wc.executeJavaScript("window.__tamperInstalled === true", true);
  const isolatedCalls = [];
  const originalExecute = wc.executeJavaScriptInIsolatedWorld.bind(wc);
  try {
    wc.executeJavaScriptInIsolatedWorld = function (worldId, scripts, gesture) {
      const code = scripts && scripts[0] && scripts[0].code ? scripts[0].code : "";
      isolatedCalls.push({
        worldId,
        hasShadowRoot: code.includes("attachShadow"),
        hasPickerActive: code.includes("__violettePickerActive"),
      });
      return originalExecute(worldId, scripts, gesture);
    };
  } catch {
    // If the method is not writable, behavioral assertions still apply.
  }
  const pickPromise = manager.pickElement(taskId);
  const overlaySeen = await waitFor(async () => {
    try {
      const value = await wc.executeJavaScript(
        `(function(){ var host = document.querySelector('[data-violette-picker-host]'); if (!host) return null; return { present: true, shadowRoot: host.shadowRoot === null ? "closed" : "open" }; })()`,
        true,
      );
      return value && value.present ? value : null;
    } catch {
      return null;
    }
  }, 8_000, 30);
  await wc.executeJavaScript(
    `(function(){ var el = document.querySelector('[data-testid="tamper-pick"]'); el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true })); return true; })()`,
    true,
  );
  const pickResult = await withTimeout(pickPromise, 10_000, "tamper picker");
  const overlayAfter = await wc.executeJavaScript(
    "!!document.querySelector('[data-violette-picker-host]')",
    true,
  );
  const bridgeProbe = await wc.executeJavaScript(
    `(function(){ return {
      violettePreview: typeof window.violettePreview,
      electronTheiaCore: typeof window.electronTheiaCore,
      pickerCancelGlobal: typeof globalThis.__violettePickerCancel,
      pickerActiveGlobal: typeof globalThis.__violettePickerActive
    }; })()`,
    true,
  );
  // Esc cancels the picker.
  const cancelPromise = manager.pickElement(taskId);
  await waitFor(async () => {
    try {
      return (await wc.executeJavaScript(
        "!!document.querySelector('[data-violette-picker-host]')",
        true,
      ))
        ? true
        : null;
    } catch {
      return null;
    }
  }, 5_000, 30);
  await wc.executeJavaScript(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
    true,
  );
  const cancelResult = await withTimeout(cancelPromise, 8_000, "picker escape cancel");
  await withTimeout(manager.shutdown(), 5_000, "shutdown");
  return {
    tamperInstalled,
    isolatedCalls,
    overlaySeen,
    overlayAfter,
    pickResult,
    bridgeProbe,
    cancelResult,
  };
}

async function probeFunctionalNavigation(win) {
  const port = new RecordingPort(new modules.adapter.ElectronPreviewPort());
  payload.windowRef = win;
  const { manager } = createManager(port, { projectId: "pv-fun-01" });
  const taskId = "task-fun-01";
  const baseUrl = payload.baseUrl;
  const opened = await manager.open(taskId, { port: payload.port });
  let ready = await waitReady(manager, taskId);
  if (!ready || ready.status !== "ready") throw new Error("port open failed");
  await manager.showSurface(taskId, { bounds: { x: 0, y: 0, width: 1000, height: 700 } });
  const afterPort = await manager.getState(taskId);
  const wc = await currentWebContents(port);
  await manager.navigate(taskId, `${baseUrl}/a`);
  await waitReady(manager, taskId);
  await manager.navigate(taskId, `${baseUrl}/b`);
  await waitReady(manager, taskId);
  const beforeReload = await manager.getState(taskId);
  await manager.reload(taskId);
  ready = await waitReady(manager, taskId);
  const afterReload = await manager.getState(taskId);
  const backState = await manager.back(taskId);
  await waitReady(manager, taskId);
  const backUrl = wc.getURL();
  const forwardState = await manager.forward(taskId);
  await waitReady(manager, taskId);
  const forwardUrl = wc.getURL();
  const stopped = await manager.stop(taskId);
  await sleep(150);
  const stoppedUrl = wc.getURL();
  const reloadAfterStop = await manager.reload(taskId);
  ready = await waitReady(manager, taskId);
  const afterStopReload = await manager.getState(taskId);
  await withTimeout(manager.shutdown(), 5_000, "shutdown");
  return {
    opened: { status: opened.status, url: opened.url },
    afterPort: { url: afterPort.url, status: afterPort.status, history: afterPort.history },
    beforeReload: { url: beforeReload.url, history: beforeReload.history, historyIndex: beforeReload.historyIndex },
    afterReload: { status: afterReload.status, url: afterReload.url },
    back: { status: backState.status, url: backState.url, historyIndex: backState.historyIndex, currentUrl: backUrl },
    forward: { status: forwardState.status, url: forwardState.url, historyIndex: forwardState.historyIndex, currentUrl: forwardUrl },
    stopped: { status: stopped.status, url: stopped.url, currentUrl: stoppedUrl },
    reloadAfterStopStatus: reloadAfterStop.status,
    afterStopReload: { status: afterStopReload.status, url: afterStopReload.url },
  };
}

async function probeDevicePresets(win) {
  const port = new RecordingPort(new modules.adapter.ElectronPreviewPort());
  payload.windowRef = win;
  const { manager } = createManager(port, { projectId: "pv-fun-02" });
  const taskId = "task-fun-02";
  await manager.open(taskId, { url: `${payload.baseUrl}/a` });
  let ready = await waitReady(manager, taskId);
  if (!ready || ready.status !== "ready") throw new Error("fixture load failed");
  await manager.showSurface(taskId, { bounds: { x: 0, y: 0, width: 1000, height: 700 } });
  const wc = await currentWebContents(port);
  const emulationCalls = [];
  try {
    const original = wc.enableDeviceEmulation.bind(wc);
    wc.enableDeviceEmulation = function (parameters) {
      emulationCalls.push(JSON.parse(JSON.stringify(parameters)));
      return original(parameters);
    };
  } catch {
    // Recording emulation arguments is best effort; the page viewport is authoritative.
  }
  const results = {};
  for (const device of ["desktop", "tablet", "mobile"]) {
    const state = await manager.setDevice(taskId, device);
    await sleep(120);
    const viewport = await wc.executeJavaScript(
      "({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio })",
      true,
    );
    const selection = await pickByClick(manager, port, taskId, 'document.querySelector(\'[data-testid="save"]\')');
    results[device] = {
      device: state.device,
      viewport,
      selection:
        selection && selection.status === "selected"
          ? {
              device: selection.selection.device,
              viewport: selection.selection.viewport,
              boundingBox: selection.selection.boundingBox,
              selector: selection.selection.selector,
            }
          : selection,
    };
  }
  await withTimeout(manager.shutdown(), 5_000, "shutdown");
  return { results, emulationCalls };
}

async function probeSelectorPriority(win) {
  const port = new RecordingPort(new modules.adapter.ElectronPreviewPort());
  payload.windowRef = win;
  const { manager } = createManager(port, { projectId: "pv-fun-03" });
  const taskId = "task-fun-03";
  await manager.open(taskId, { url: `${payload.baseUrl}/selectors` });
  let ready = await waitReady(manager, taskId);
  if (!ready || ready.status !== "ready") throw new Error("selector fixture failed");
  await manager.showSurface(taskId, { bounds: { x: 0, y: 0, width: 1000, height: 700 } });
  const wc = await currentWebContents(port);
  const cases = [
    { label: "data-testid", expression: 'document.querySelector(\'[data-testid="save"]\')' },
    { label: "id", expression: 'document.getElementById("unique-id")' },
    { label: "name", expression: 'document.querySelector(\'input[name="unique-name"]\')' },
    { label: "css-path", expression: 'document.querySelector(".plain-leaf")' },
    { label: "shadow", expression: "window.__shadowInner" },
    { label: "iframe", expression: 'document.getElementById("frame-one")' },
  ];
  const observations = [];
  for (const item of cases) {
    const result = await pickByClick(manager, port, taskId, item.expression);
    let unique = null;
    if (result && result.status === "selected") {
      const selector = result.selection.selector;
      try {
        unique = await wc.executeJavaScript(
          `document.querySelectorAll(${JSON.stringify(selector)}).length`,
          true,
        );
      } catch {
        unique = null;
      }
    }
    observations.push({
      label: item.label,
      result:
        result && result.status === "selected"
          ? {
              status: result.status,
              selector: result.selection.selector,
              selectorStrategy: result.selection.selectorStrategy,
              domPath: result.selection.domPath,
              tag: result.selection.tag,
              role: result.selection.role,
              boundingBox: result.selection.boundingBox,
              viewport: result.selection.viewport,
              url: result.selection.url,
            }
          : result,
      uniqueMatches: unique,
    });
  }
  // Escape cancels without selecting.
  const cancelPromise = manager.pickElement(taskId);
  await waitFor(async () => {
    try {
      return (await wc.executeJavaScript(
        "!!document.querySelector('[data-violette-picker-host]')",
        true,
      ))
        ? true
        : null;
    } catch {
      return null;
    }
  }, 5_000, 30);
  await wc.executeJavaScript(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
    true,
  );
  const cancelResult = await withTimeout(cancelPromise, 8_000, "picker escape cancel");
  await withTimeout(manager.shutdown(), 5_000, "shutdown");
  return { observations, cancelResult };
}

async function probeBlankSurface(win) {
  const port = new RecordingPort(new modules.adapter.ElectronPreviewPort());
  payload.windowRef = win;
  const { manager } = createManager(port, { projectId: "pv-blank-surface" });
  const taskId = "task-blank-surface";
  stage("blank-surface: showSurface on blank task");
  await manager.showSurface(taskId, { bounds: { x: 0, y: 0, width: 1000, height: 700 } });
  stage("blank-surface: returned");
  const state = await manager.getState(taskId);
  await withTimeout(manager.shutdown(), 5_000, "shutdown");
  return { status: state.status, device: state.device };
}

async function runProbe(win) {
  switch (probeName) {
    case "security-basics":
      return probeSecurityBasics(win);
    case "navigation-matrix":
      return probeNavigationMatrix(win);
    case "session-isolation":
      return probeSessionIsolation(win);
    case "picker-tamper":
      return probePickerTamper(win);
    case "functional-navigation":
      return probeFunctionalNavigation(win);
    case "device-presets":
      return probeDevicePresets(win);
    case "selector-priority":
      return probeSelectorPriority(win);
    case "blank-surface":
      return probeBlankSurface(win);
    default:
      throw new Error(`unknown preview Electron probe: ${probeName}`);
  }
}

app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-gpu");
app.commandLine.appendSwitch("no-sandbox");

const watchdog = setTimeout(() => {
  try {
    writeResult({ ok: false, error: `probe ${probeName} watchdog timeout` });
  } catch {
    // ignore
  }
  app.exit(2);
}, 75_000);

app
  .whenReady()
  .then(async () => {
    stage("app ready");
    try {
      if (payload.downloadDir) {
        try {
          app.setPath("downloads", payload.downloadDir);
        } catch {
          // Best effort only.
        }
      }
      const win = new BrowserWindow({
        show: false,
        width: 1200,
        height: 800,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      stage("window created");
      const result = await runProbe(win);
      stage("probe finished");
      writeResult({ ok: true, result });
      clearTimeout(watchdog);
      app.exit(0);
    } catch (error) {
      stage(`probe failed: ${error && error.stack ? error.stack : String(error)}`);
      writeResult({
        ok: false,
        error: (error && error.stack ? error.stack : String(error)) + String.fromCharCode(10) + "progress:" + String.fromCharCode(10) + progressText(),
      });
      clearTimeout(watchdog);
      app.exit(1);
    }
  })
  .catch(error => {
    try {
      writeResult({
        ok: false,
        error: (error && error.stack ? error.stack : String(error)) + String.fromCharCode(10) + "progress:" + String.fromCharCode(10) + progressText(),
      });
    } catch {
      // ignore
    }
    clearTimeout(watchdog);
    app.exit(1);
  });
