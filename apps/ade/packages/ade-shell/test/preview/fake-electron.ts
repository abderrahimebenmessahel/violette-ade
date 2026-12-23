/**
 * Deterministic fake Electron port for preview-manager unit tests.
 *
 * It models the subset of Electron 45 used by the preview core: per-partition
 * Session objects, WebContentsView creation, browser-window contentView
 * attachment, JS execution in an isolated world, permission/popup/download
 * handlers, and load/reload/stop calls.
 */
import type { PreviewRect } from "../../src/common/preview";
import type {
  PreviewContentViewLike,
  PreviewDownloadEvent,
  PreviewDownloadItem,
  PreviewElectronPort,
  PreviewPermissionCheckHandler,
  PreviewPermissionRequestHandler,
  PreviewSessionLike,
  PreviewViewLike,
  PreviewWebContentsLike,
  PreviewWebPreferencesOptions,
  PreviewWindowLike,
} from "../../src/electron-main/preview/electron-port";

export class FakeSession implements PreviewSessionLike {
  readonly partition: string;
  permissionRequestHandler: PreviewPermissionRequestHandler | null = null;
  permissionCheckHandler: PreviewPermissionCheckHandler | null = null;
  downloadListeners: Array<
    (event: PreviewDownloadEvent, item?: PreviewDownloadItem, webContents?: unknown) => void
  > = [];
  clearStorageDataCount = 0;
  clearCacheCount = 0;
  closeAllConnectionsCount = 0;

  constructor(partition: string) {
    this.partition = partition;
  }

  setPermissionRequestHandler(handler: PreviewPermissionRequestHandler | null): void {
    this.permissionRequestHandler = handler;
  }

  setPermissionCheckHandler(handler: PreviewPermissionCheckHandler | null): void {
    this.permissionCheckHandler = handler;
  }

  on(
    event: "will-download",
    listener: (event: PreviewDownloadEvent, item?: PreviewDownloadItem, webContents?: unknown) => void,
  ): unknown {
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

  emitDownload(): { prevented: number; cancelled: number } {
    const result = { prevented: 0, cancelled: 0 };
    const event: PreviewDownloadEvent = {
      preventDefault: () => {
        result.prevented += 1;
      },
    };
    const item: PreviewDownloadItem = {
      cancel: () => {
        result.cancelled += 1;
      },
    };
    for (const listener of this.downloadListeners) listener(event, item, undefined);
    return result;
  }
}

export class FakeWebContents implements PreviewWebContentsLike {
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  windowOpenHandler: ((details: { url: string; [key: string]: unknown }) => { action: "deny" | "allow" }) | null = null;
  loadedUrls: string[] = [];
  reloadCount = 0;
  stopCount = 0;
  closed = false;
  destroyed = false;
  currentUrl = "";
  loadReject: Error | null = null;
  emulationCalls: Record<string, unknown>[] = [];
  isolatedCalls: Array<{ worldId: number; code: string }> = [];
  pickerResolvers: Array<(value: unknown) => void> = [];
  cancelScripts: string[] = [];
  readonly id = 1;

  on(event: string, listener: (...args: unknown[]) => void): unknown {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args);
    }
  }

  setWindowOpenHandler(
    handler: (details: { url: string; [key: string]: unknown }) => { action: "deny" | "allow" },
  ): void {
    this.windowOpenHandler = handler;
  }

  async loadURL(url: string): Promise<void> {
    if (this.loadReject !== null) throw this.loadReject;
    this.loadedUrls.push(url);
    if (url !== "about:blank") this.currentUrl = url;
  }

  reload(): void {
    this.reloadCount += 1;
  }

  stop(): void {
    this.stopCount += 1;
  }

  getURL(): string {
    return this.currentUrl;
  }

  executeJavaScriptInIsolatedWorld(
    worldId: number,
    scripts: { code: string }[],
    _userGesture?: boolean,
  ): Promise<unknown> {
    const code = scripts[0]?.code ?? "";
    this.isolatedCalls.push({ worldId, code });
    if (code.includes("__violettePickerActive === true")) {
      return new Promise(resolve => {
        this.pickerResolvers.push(resolve);
      });
    }
    if (code.includes("__violettePickerCancel(")) {
      this.cancelScripts.push(code);
      return Promise.resolve(true);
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

  close(_options?: unknown): void {
    this.closed = true;
    this.destroyed = true;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
}

export class FakeView implements PreviewViewLike {
  readonly webContents = new FakeWebContents();
  bounds: PreviewRect | null = null;
  visible = false;
  attached = false;
  readonly webPreferences: PreviewWebPreferencesOptions;

  constructor(webPreferences: PreviewWebPreferencesOptions) {
    this.webPreferences = webPreferences;
  }

  setBounds(bounds: PreviewRect): void {
    this.bounds = { ...bounds };
  }

  getBounds(): PreviewRect {
    return this.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }
}

export class FakeContentView implements PreviewContentViewLike {
  readonly children: PreviewViewLike[] = [];
  readonly events: string[] = [];

  addChildView(view: PreviewViewLike): void {
    this.children.push(view);
    if (view instanceof FakeView) view.attached = true;
    this.events.push("add");
  }

  removeChildView(view: PreviewViewLike): void {
    const index = this.children.indexOf(view);
    if (index >= 0) this.children.splice(index, 1);
    if (view instanceof FakeView) view.attached = false;
    this.events.push("remove");
  }
}

export class FakeWindow implements PreviewWindowLike {
  readonly contentView = new FakeContentView();
  bounds: PreviewRect = { x: 0, y: 0, width: 1200, height: 800 };
  destroyed = false;

  constructor(bounds?: Partial<PreviewRect>) {
    this.bounds = { ...this.bounds, ...bounds };
  }

  getContentBounds(): PreviewRect {
    return { ...this.bounds };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
}

export class FakeElectronPort implements PreviewElectronPort {
  readonly views: FakeView[] = [];
  readonly sessions = new Map<string, FakeSession>();
  readonly sessionLookups: string[] = [];
  readonly defaultSession = new FakeSession("default");
  readonly hostWindow: FakeWindow | null;
  readonly windows: FakeWindow[];
  protected focusedWindowIndex = 0;
  readonly openExternalUrls: string[] = [];
  readonly events: string[] = [];
  readonly createdWebPreferences: PreviewWebPreferencesOptions[] = [];
  readonly createSnapshots: Array<{ partition: string; closedViews: number }> = [];
  readonly secrets: string[] = [];
  protected clock = Date.parse("2026-12-20T00:00:00.000Z");
  protected idCounter = 0;

  constructor(options: { hostWindow?: FakeWindow | null; windows?: FakeWindow[]; secrets?: string[] } = {}) {
    if (options.windows !== undefined) {
      this.windows = options.windows;
      this.hostWindow = options.windows[0] ?? null;
    } else {
      this.hostWindow = options.hostWindow === undefined ? new FakeWindow() : options.hostWindow;
      this.windows = this.hostWindow === null ? [] : [this.hostWindow];
    }
    this.secrets = options.secrets ?? [];
  }

  focusWindow(index: number): void {
    if (index < 0 || index >= this.windows.length) {
      throw new Error("window index out of range");
    }
    this.focusedWindowIndex = index;
  }

  createView(options: { webPreferences: PreviewWebPreferencesOptions }): PreviewViewLike {
    const view = new FakeView(options.webPreferences);
    this.views.push(view);
    this.createdWebPreferences.push(options.webPreferences);
    this.createSnapshots.push({
      partition: options.webPreferences.partition,
      closedViews: this.views.filter(existing => existing.webContents.closed).length,
    });
    this.events.push(`create:${options.webPreferences.partition}`);
    return view;
  }

  sessionForPartition(partition: string): PreviewSessionLike {
    this.sessionLookups.push(partition);
    let session = this.sessions.get(partition);
    if (session === undefined) {
      session = new FakeSession(partition);
      this.sessions.set(partition, session);
    }
    return session;
  }

  resolveHostWindow(): PreviewWindowLike | null {
    const focused = this.windows[this.focusedWindowIndex];
    if (focused !== undefined && !focused.isDestroyed()) return focused;
    return this.windows.find(window => !window.isDestroyed()) ?? null;
  }

  async openExternal(url: string): Promise<void> {
    this.openExternalUrls.push(url);
  }

  nowIso(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  newId(): string {
    this.idCounter += 1;
    return `selection-${this.idCounter}`;
  }

  extraSecrets(): readonly string[] {
    return this.secrets;
  }
}

export function rawSelection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "selected",
    selector: '[data-testid="save"]',
    selectorStrategy: "data-testid",
    domPath: "body > div:nth-of-type(1) > button:nth-of-type(1)",
    tag: "BUTTON",
    role: null,
    accessibleName: "Save",
    visibleText: "Save",
    outerHTMLSnippet: '<button data-testid="save">Save</button>',
    boundingBox: { x: 10, y: 20, width: 80, height: 30 },
    viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
    truncated: { accessibleName: false, visibleText: false, snippet: false },
    pageRedactions: [],
    ...overrides,
  };
}
