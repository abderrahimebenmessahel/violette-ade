/**
 * Shared support for the preview verification cases (PV-SEC, PV-FUN, PV-WN).
 *
 * The cases load the real preview core and UI pipeline modules that the tests
 * host-build compiles from `apps/ade/packages/ade-shell/src`. The in-memory
 * Electron port below models the subset of Electron 45 the preview manager
 * uses; real-browser probes run in a separate Electron process through
 * `tests/support/preview-electron-probe.cjs`.
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import path from "node:path";

export interface PreviewModules {
  preview: any;
  attachment: any;
  manager: any;
  urlPolicy: any;
  partition: any;
  redaction: any;
  selection: any;
  stateStore: any;
  pickerScript: any;
  electronPort: any;
  electronAdapter: any;
  controller: any;
  uiTypes: any;
  viewModel: any;
}

export function previewModules(workspaceRoot: string): PreviewModules {
  const base = path.join(workspaceRoot, "tests", "host-build", "loader.cjs");
  if (!existsSync(path.dirname(base))) {
    throw new Error(
      `preview host build is missing at ${path.dirname(base)}; run npm run build`,
    );
  }
  const require = createRequire(base);
  let electronAdapter: any = null;
  try {
    electronAdapter = require("./electron-main/preview/electron-adapter.js");
  } catch {
    // In plain Node the electron module is unavailable; the real adapter is
    // loaded inside the Electron probe process instead.
    electronAdapter = null;
  }
  return {
    preview: require("./common/preview.js"),
    attachment: require("./common/preview-attachment.js"),
    manager: require("./electron-main/preview/preview-manager.js"),
    urlPolicy: require("./electron-main/preview/url-policy.js"),
    partition: require("./electron-main/preview/partition.js"),
    redaction: require("./electron-main/preview/redaction.js"),
    selection: require("./electron-main/preview/selection.js"),
    stateStore: require("./electron-main/preview/state-store.js"),
    pickerScript: require("./electron-main/preview/picker-script.js"),
    electronPort: require("./electron-main/preview/electron-port.js"),
    electronAdapter,
    controller: require("./browser/preview/controller.js"),
    uiTypes: require("./browser/preview/types.js"),
    viewModel: require("./browser/preview/view-model.js"),
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function settle(rounds = 3): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

export async function waitForValue<T>(
  probe: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 5_000,
  intervalMs = 10,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------------------
// In-memory Electron port (unit/integration cases)
// ---------------------------------------------------------------------------

export class PreviewTestSession {
  readonly partition: string;
  permissionRequestHandler: any = null;
  permissionCheckHandler: any = null;
  readonly downloadListeners: Array<(event: any, item?: any) => void> = [];
  clearStorageDataCount = 0;
  clearCacheCount = 0;
  closeAllConnectionsCount = 0;

  constructor(partition: string) {
    this.partition = partition;
  }

  setPermissionRequestHandler(handler: any): void {
    this.permissionRequestHandler = handler;
  }

  setPermissionCheckHandler(handler: any): void {
    this.permissionCheckHandler = handler;
  }

  on(event: string, listener: (event: any, item?: any) => void): unknown {
    if (event === "will-download") this.downloadListeners.push(listener);
    return this;
  }

  async clearStorageData(): Promise<void> {
    this.clearStorageDataCount += 1;
  }

  async clearCache(): Promise<void> {
    this.clearCacheCount += 1;
  }

  async closeAllConnections(): Promise<void> {
    this.closeAllConnectionsCount += 1;
  }

  requestPermission(permission: string): boolean {
    if (this.permissionRequestHandler === null) {
      throw new Error(`partition ${this.partition} has no permission request handler`);
    }
    let granted: boolean | null = null;
    this.permissionRequestHandler({}, permission, (value: boolean) => {
      granted = value;
    }, {});
    if (granted === null) {
      throw new Error(`permission request handler did not call back for ${permission}`);
    }
    return granted;
  }

  checkPermission(permission: string, origin = "http://127.0.0.1"): boolean {
    if (this.permissionCheckHandler === null) {
      throw new Error(`partition ${this.partition} has no permission check handler`);
    }
    return this.permissionCheckHandler({}, permission, origin, {}) === true;
  }

  emitDownload(): { prevented: number; cancelled: number } {
    const result = { prevented: 0, cancelled: 0 };
    const event = {
      preventDefault: () => {
        result.prevented += 1;
      },
    };
    const item = {
      cancel: () => {
        result.cancelled += 1;
      },
    };
    for (const listener of [...this.downloadListeners]) listener(event, item);
    return result;
  }
}

export class PreviewTestWebContents {
  readonly listeners = new Map<string, Array<(...args: any[]) => void>>();
  windowOpenHandler: ((details: { url: string }) => { action: "deny" | "allow" }) | null = null;
  readonly loadedUrls: string[] = [];
  reloadCount = 0;
  stopCount = 0;
  closed = false;
  destroyed = false;
  currentUrl = "";
  loadReject: Error | null = null;
  autoCompleteLoad: boolean;
  readonly emulationCalls: Array<Record<string, unknown>> = [];
  readonly isolatedCalls: Array<{ worldId: number; code: string }> = [];
  readonly cancelScripts: string[] = [];
  readonly pickerResolvers: Array<(value: unknown) => void> = [];
  readonly id: number;

  constructor(autoCompleteLoad: boolean, id = 1) {
    this.autoCompleteLoad = autoCompleteLoad;
    this.id = id;
  }

  on(event: string, listener: (...args: any[]) => void): unknown {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
    return this;
  }

  emit(event: string, ...args: any[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args);
    }
  }

  setWindowOpenHandler(
    handler: (details: { url: string }) => { action: "deny" | "allow" },
  ): void {
    this.windowOpenHandler = handler;
  }

  async loadURL(url: string): Promise<void> {
    if (this.loadReject !== null) throw this.loadReject;
    this.loadedUrls.push(url);
    if (url === "about:blank") {
      this.currentUrl = url;
      return;
    }
    this.currentUrl = url;
    if (this.autoCompleteLoad) {
      queueMicrotask(() => {
        if (this.destroyed || this.currentUrl !== url) return;
        this.emit("did-navigate", {}, url, 200, "OK");
        this.emit("did-finish-load", {}, true);
      });
    }
  }

  completeLoad(): void {
    const url = this.currentUrl;
    this.emit("did-navigate", {}, url, 200, "OK");
    this.emit("did-finish-load", {}, true);
  }

  reload(): void {
    this.reloadCount += 1;
    if (this.autoCompleteLoad) {
      queueMicrotask(() => {
        if (this.destroyed) return;
        this.emit("did-navigate", {}, this.currentUrl, 200, "OK");
        this.emit("did-finish-load", {}, true);
      });
    }
  }

  stop(): void {
    this.stopCount += 1;
  }

  getURL(): string {
    return this.currentUrl;
  }

  executeJavaScriptInIsolatedWorld(
    worldId: number,
    scripts: Array<{ code: string }>,
  ): Promise<unknown> {
    const code = scripts[0]?.code ?? "";
    this.isolatedCalls.push({ worldId, code });
    if (code.includes("__violettePickerCancel(")) {
      this.cancelScripts.push(code);
      return Promise.resolve(true);
    }
    if (code.includes("__violettePickerActive === true")) {
      return new Promise(resolve => {
        this.pickerResolvers.push(resolve);
      });
    }
    return Promise.resolve(undefined);
  }

  resolvePicker(value: unknown): void {
    const resolver = this.pickerResolvers.pop();
    if (resolver === undefined) throw new Error("No pending picker resolver");
    resolver(value);
  }

  enableDeviceEmulation(parameters: Record<string, unknown>): void {
    this.emulationCalls.push(parameters);
  }

  disableDeviceEmulation(): void {
    // no-op
  }

  close(): void {
    this.closed = true;
    this.destroyed = true;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
}

export class PreviewTestView {
  readonly webContents: PreviewTestWebContents;
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  visible = false;
  readonly webPreferences: any;

  constructor(webPreferences: any, autoCompleteLoad: boolean, id = 1) {
    this.webPreferences = webPreferences;
    this.webContents = new PreviewTestWebContents(autoCompleteLoad, id);
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...bounds };
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  getBounds(): { x: number; y: number; width: number; height: number } {
    return { ...this.bounds };
  }
}

export class PreviewTestWindow {
  readonly children: any[] = [];
  readonly contentView: {
    addChildView(view: any): void;
    removeChildView(view: any): void;
  };
  destroyed = false;
  bounds = { x: 0, y: 0, width: 1200, height: 800 };

  constructor() {
    this.contentView = {
      addChildView: (view: any) => {
        if (!this.children.includes(view)) this.children.push(view);
      },
      removeChildView: (view: any) => {
        const index = this.children.indexOf(view);
        if (index >= 0) this.children.splice(index, 1);
      },
    };
  }

  getContentBounds(): { x: number; y: number; width: number; height: number } {
    return { ...this.bounds };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
}

export interface PreviewTestPortOptions {
  autoCompleteLoad?: boolean;
  windowCount?: number;
  now?: () => string;
}

export class PreviewTestPort {
  readonly createdViews: PreviewTestView[] = [];
  readonly createdPreferences: any[] = [];
  readonly sessions = new Map<string, PreviewTestSession>();
  readonly sessionOrder: string[] = [];
  readonly openedExternal: string[] = [];
  readonly windows: PreviewTestWindow[] = [];
  focusedWindowIndex = 0;
  readonly defaultSession = new PreviewTestSession("default-session-sentinel");
  autoCompleteLoad: boolean;
  private readonly now: () => string;
  private nextId = 0;

  constructor(options: PreviewTestPortOptions = {}) {
    this.autoCompleteLoad = options.autoCompleteLoad !== false;
    this.now = options.now ?? (() => new Date().toISOString());
    const count = Math.max(1, options.windowCount ?? 1);
    for (let index = 0; index < count; index += 1) {
      this.windows.push(new PreviewTestWindow());
    }
  }

  createView(options: { webPreferences: any }): PreviewTestView {
    this.createdPreferences.push(options.webPreferences);
    this.nextId += 1;
    const view = new PreviewTestView(options.webPreferences, this.autoCompleteLoad, this.nextId);
    this.createdViews.push(view);
    return view;
  }

  sessionForPartition(partition: string): PreviewTestSession {
    let session = this.sessions.get(partition);
    if (session === undefined) {
      session = new PreviewTestSession(partition);
      this.sessions.set(partition, session);
      this.sessionOrder.push(partition);
    }
    return session;
  }

  resolveHostWindow(): PreviewTestWindow | null {
    const focused = this.windows[this.focusedWindowIndex];
    if (focused !== undefined && !focused.isDestroyed()) return focused;
    return this.windows.find(window => !window.isDestroyed()) ?? null;
  }

  focusWindow(index: number): void {
    if (index < 0 || index >= this.windows.length) throw new Error("window index out of range");
    this.focusedWindowIndex = index;
  }

  async openExternal(url: string): Promise<void> {
    this.openedExternal.push(url);
  }

  nowIso(): string {
    return this.now();
  }

  newId(): string {
    return randomUUID();
  }

  extraSecrets(): readonly string[] {
    return [];
  }
}

export interface PreviewHarnessOptions {
  projectId?: string;
  stateDir?: string;
  extraSecrets?: readonly string[];
  autoCompleteLoad?: boolean;
  windowCount?: number;
  taskGate?: any;
  now?: () => string;
}

export interface PreviewHarness {
  port: PreviewTestPort;
  manager: any;
  stateStore: any;
  projectId: string;
}

export function createPreviewHarness(
  modules: PreviewModules,
  options: PreviewHarnessOptions = {},
): PreviewHarness {
  const projectId = options.projectId ?? "preview-verification-project";
  const port = new PreviewTestPort({
    ...(options.autoCompleteLoad === undefined
      ? {}
      : { autoCompleteLoad: options.autoCompleteLoad }),
    ...(options.windowCount === undefined ? {} : { windowCount: options.windowCount }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const stateStore =
    options.stateDir === undefined
      ? null
      : new modules.stateStore.PreviewStateStore({ stateDir: options.stateDir, projectId });
  const manager = new modules.manager.PreviewManager({
    port,
    projectId,
    stateStore,
    ...(options.taskGate === undefined ? {} : { taskGate: options.taskGate }),
    extraSecrets: options.extraSecrets ?? [],
  });
  return { port, manager, stateStore, projectId };
}

/** PREVIEW_INTERFACE `PreviewService` adapter over the real PreviewManager. */
export function managerBridge(manager: any): any {
  return {
    getState: (taskId: string) => manager.getState(taskId),
    open: (taskId: string, input: any) => manager.open(taskId, input),
    navigate: (taskId: string, url: string) => manager.navigate(taskId, url),
    reload: (taskId: string) => manager.reload(taskId),
    stop: (taskId: string) => manager.stop(taskId),
    back: (taskId: string) => manager.back(taskId),
    forward: (taskId: string) => manager.forward(taskId),
    setDevice: (taskId: string, device: string) => manager.setDevice(taskId, device),
    openExternal: (taskId: string) => manager.openExternal(taskId),
    allowExternalOrigin: (taskId: string, origin: string) =>
      manager.allowExternalOrigin(taskId, origin),
    revokeExternalOrigin: (taskId: string, origin: string) =>
      manager.revokeExternalOrigin(taskId, origin),
    pickElement: (taskId: string) => manager.pickElement(taskId),
    cancelPicker: (taskId: string) => manager.cancelPicker(taskId),
    showSurface: (taskId: string, binding: any) => manager.showSurface(taskId, binding),
    hideSurface: (taskId: string) => manager.hideSurface(taskId),
    releaseTask: (taskId: string) => manager.releaseTask(taskId),
    onEvent: (listener: (event: any) => void) => manager.onEvent(listener),
  };
}

/** Make a task view visible and ready in the fake port. */
export async function openReady(
  harness: PreviewHarness,
  taskId: string,
  url: string,
  bounds = { x: 0, y: 0, width: 1000, height: 700 },
): Promise<any> {
  await harness.manager.showSurface(taskId, { bounds });
  const state = await harness.manager.open(taskId, { url });
  await waitForValue(async () => {
    const current = await harness.manager.getState(taskId);
    return current.status === "ready" ? current : null;
  });
  return state;
}

// ---------------------------------------------------------------------------
// Raw picker / selection fixtures
// ---------------------------------------------------------------------------

export function makeRawSelection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "selected",
    selector: '[data-testid="save"]',
    selectorStrategy: "data-testid",
    domPath: "html > body > main > form > button:nth-of-type(1)",
    tag: "button",
    role: "button",
    accessibleName: "Save",
    visibleText: "Save changes",
    outerHTMLSnippet: '<button data-testid="save">Save changes</button>',
    boundingBox: { x: 10, y: 20, width: 100, height: 32 },
    viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
    truncated: { accessibleName: false, visibleText: false, snippet: false },
    pageRedactions: [],
    ...overrides,
  };
}

export function makeSelection(
  modules: PreviewModules,
  overrides: Record<string, unknown> = {},
  context: Record<string, unknown> = {},
): any {
  return modules.selection.processRawPickerSelection(makeRawSelection(overrides), {
    taskId: "task-a",
    url: "http://127.0.0.1:5173/a",
    device: "desktop",
    capturedAt: "2026-12-20T12:00:00.000Z",
    selectionId: "selection-1",
    ...context,
  });
}

// ---------------------------------------------------------------------------
// Local loopback fixture server
// ---------------------------------------------------------------------------

export interface FixturePage {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface FixtureServer {
  baseUrl: string;
  port: number;
  requests: Array<{ url: string; headers: Record<string, string | string[] | undefined> }>;
  close(): Promise<void>;
}

const FIXTURE_PAGES: Record<string, FixturePage> = {
  "/": {
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<main>
  <h1>Fixture Root</h1>
  <button data-testid="root-btn">Root page</button>
  <div id="marker-root">PAGE_MARKER_ROOT</div>
</main>
</body></html>`,
  },
  "/a": {
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<main>
  <h1>Fixture A</h1>
  <button data-testid="save" aria-label="Save">Save changes PAGE_MARKER_A</button>
  <input id="room-input" name="room" value="ROOM_CODE_42" />
  <div id="marker-a">PAGE_MARKER_A</div>
</main>
</body></html>`,
  },
  "/b": {
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<main>
  <h1>Fixture B</h1>
  <button data-testid="save-b" aria-label="Save B">Save changes PAGE_MARKER_B</button>
  <div id="marker-b">PAGE_MARKER_B</div>
</main>
</body></html>`,
  },
  "/probe": {
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<button data-testid="probe-btn" aria-label="Probe Target">Probe target</button>
</body></html>`,
  },
  "/permissions": {
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><p>permission fixture</p></body></html>`,
  },
  "/tamper": {
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<button data-testid="tamper-pick" aria-label="Tamper target" style="display:block;width:160px;height:40px;font-size:16px">Tamper target</button>
<script>
  // Page main-world tampering: the isolated-world picker must keep its own
  // built-ins and still return a bounded selection.
  Array.prototype.slice = function () { throw new Error("main-world slice tampered"); };
  Array.prototype.map = function () { throw new Error("main-world map tampered"); };
  Document.prototype.querySelectorAll = function () { return []; };
  Element.prototype.querySelectorAll = function () { return []; };
  Element.prototype.getBoundingClientRect = function () {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
  };
  Event.prototype.composedPath = function () { throw new Error("main-world composedPath tampered"); };
  window.__tamperInstalled = true;
</script>
</body></html>`,
  },
  "/selectors": {
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<div id="holder"></div>
<script>
  const holder = document.getElementById("holder");
  holder.innerHTML = [
    '<button data-testid="save" id="save-id" name="save-name" style="display:block;width:140px;height:32px">Save</button>',
    '<input id="unique-id" name="shared-name" value="x" style="display:block;width:140px;height:24px" />',
    '<input name="unique-name" value="y" style="display:block;width:140px;height:24px" />',
    '<div class="plain-wrap"><span class="plain-leaf" style="display:inline-block;width:120px;height:24px">Plain leaf</span></div>',
    '<div data-testid="shadow-host" id="shadow-host" style="display:block;width:140px;height:32px"></div>',
    '<iframe id="frame-one" title="frame one" srcdoc="<html><body><button id=inner>inside</button></body></html>" style="display:block;width:160px;height:80px"></iframe>'
  ].join("");
  const host = document.getElementById("shadow-host");
  const shadow = host.attachShadow({ mode: "open" });
  const inner = document.createElement("button");
  inner.textContent = "Inside shadow";
  inner.style.cssText = "display:block;width:120px;height:28px";
  shadow.appendChild(inner);
  window.__shadowInner = inner;
</script>
</body></html>`,
  },
  "/redirect-external": {
    status: 302,
    headers: { Location: "https://external.invalid/blocked-target" },
    body: "",
  },
  "/download": {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="preview-download.bin"',
    },
    body: "preview-download-payload",
  },
};

export async function startFixtureServer(
  extraPages: Record<string, FixturePage> = {},
): Promise<FixtureServer> {
  const pages = { ...FIXTURE_PAGES, ...extraPages };
  const requests: FixtureServer["requests"] = [];
  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
    requests.push({
      url: rawUrl,
      headers: { ...req.headers },
    });
    const page = pages[pathname];
    if (page === undefined) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    const headers: Record<string, string> = {
      "Content-Type": "text/html; charset=utf-8",
      ...(page.headers ?? {}),
    };
    res.writeHead(page.status ?? 200, headers);
    res.end(page.body ?? "");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("fixture server did not bind a loopback port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic local HTTP provider (real sidecar turns)
// ---------------------------------------------------------------------------

export interface QuoteProviderServer {
  baseUrl: string;
  requests: Array<{ userText: string; messageCount: number; authorizationPresent: boolean }>;
  replies: string[];
  close(): Promise<void>;
}

/**
 * A deterministic OpenAI-compatible SSE provider. It records the last user
 * message it received and replies with a bounded quote of a configured marker
 * when that marker appears in the message. It never logs the authorization
 * header value.
 */
export async function startQuoteProvider(options: { quoteMarker?: string } = {}): Promise<QuoteProviderServer> {
  const requests: QuoteProviderServer["requests"] = [];
  const replies: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      let body: any = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = {};
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      let userText = "";
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message && message.role === "user" && typeof message.content === "string") {
          userText = message.content;
          break;
        }
      }
      requests.push({
        userText,
        messageCount: messages.length,
        authorizationPresent:
          typeof req.headers.authorization === "string" && req.headers.authorization.length > 0,
      });
      const marker = options.quoteMarker;
      const content =
        marker !== undefined && userText.includes(marker)
          ? `Quoted excerpt: ${marker}`
          : `Provider received ${userText.length} characters.`;
      replies.push(content);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const frame = (delta: Record<string, unknown>, finish?: string) =>
        `data: ${JSON.stringify({ choices: [{ delta, ...(finish === undefined ? {} : { finish_reason: finish }) }] })}\n\n`;
      res.write(frame({ role: "assistant" }));
      res.write(frame({ content }));
      res.write(frame({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("quote provider did not bind a loopback port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    replies,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

export function writeTestKeychain(
  directory: string,
  handle: string,
  secret: string,
): string {
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "test-keychain.json");
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        version: 1,
        entries: [
          {
            service: "violette.ade.provider",
            account: handle,
            secret,
          },
        ],
      },
      undefined,
      2,
    )}\n`,
    "utf8",
  );
  return path.resolve(file);
}

export function httpProviderConfig(baseUrl: string, handle: string): Record<string, unknown> {
  return {
    providerId: "preview-verification-http",
    model: "deterministic-quote",
    transport: "http",
    baseUrl,
    credential: { kind: "secret-ref", handle },
    maxOutputBytes: 65_536,
    networkEnabled: true,
    allowLoopbackHttp: true,
    timeoutMs: 30_000,
  };
}

// ---------------------------------------------------------------------------
// Real Electron probe launcher
// ---------------------------------------------------------------------------

export function electronExecutable(workspaceRoot: string): string | null {
  const declared = process.env["VIOLETTE_ELECTRON_BIN"];
  if (declared !== undefined && declared.length > 0 && existsSync(declared)) {
    return path.resolve(declared);
  }
  const electronRoot = path.join(workspaceRoot, "apps", "ade", "node_modules", "electron", "dist");
  const candidates =
    process.platform === "win32"
      ? [path.join(electronRoot, "electron.exe")]
      : [path.join(electronRoot, "electron"), path.join(electronRoot, "Electron")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function runElectronProbe<T = Record<string, unknown>>(
  workspaceRoot: string,
  executable: string,
  probe: string,
  payload: Record<string, unknown>,
  timeoutMs = 90_000,
): Promise<T> {
  const probeScript = path.join(workspaceRoot, "tests", "support", "preview-electron-probe.cjs");
  if (!existsSync(probeScript)) {
    throw new Error(`preview Electron probe script is missing: ${probeScript}`);
  }
  const workDir = mkdtempSync(path.join(os.tmpdir(), "nvpv-probe-"));
  const outPath = path.join(workDir, "result.json");
  const progressPath = path.join(workDir, "progress.log");
  const args = [
    probeScript,
    probe,
    JSON.stringify({ ...payload, workspaceRoot, outPath, debugLog: progressPath }),
  ];
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>(
    resolve => {
      const child = spawn(executable, args, {
        cwd: workspaceRoot,
        env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const cap = (value: string, chunk: Buffer): string =>
        (value + chunk.toString("utf8")).slice(-16_000);
      child.stdout?.on("data", chunk => {
        stdout = cap(stdout, Buffer.from(chunk));
      });
      child.stderr?.on("data", chunk => {
        stderr = cap(stderr, Buffer.from(chunk));
      });
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
      }, timeoutMs);
      child.once("error", error => {
        clearTimeout(timer);
        resolve({ code: null, stdout: `${stdout}\n${error.message}`, stderr, timedOut });
      });
      child.once("close", code => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    },
  );
  try {
    if (!existsSync(outPath)) {
      throw new Error(
        `preview Electron probe ${probe} produced no result (code=${String(result.code)} timedOut=${result.timedOut})\nprogress: ${existsSync(progressPath) ? readFileSync(progressPath, "utf8") : ""}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    }
    const parsed = JSON.parse(readFileSync(outPath, "utf8")) as {
      ok: boolean;
      result?: T;
      error?: string;
    };
    if (!parsed.ok) {
      throw new Error(`preview Electron probe ${probe} failed: ${parsed.error ?? "unknown error"}`);
    }
    return parsed.result as T;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
