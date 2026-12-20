/**
 * Electron-main preview manager.
 *
 * Owns every preview WebContentsView, the per-task in-memory session
 * partitions, navigation/permission/popup/download policy, per-task state and
 * bounded history, and the isolated-world element picker. This module has no
 * Electron or Theia imports so its security/lifecycle logic is unit-testable
 * with a fake Electron port.
 */
import {
  PREVIEW_DEVICES,
  PREVIEW_LIMITS,
  PREVIEW_TASK_ID_PATTERN,
  previewError,
  type ElementSelection,
  type PreviewBlockedNavigation,
  type PreviewBlockedReason,
  type PreviewDevicePreset,
  type PreviewEvent,
  type PreviewHistoryEntry,
  type PreviewPickCancelReason,
  type PreviewPickResult,
  type PreviewPickResultEvent,
  type PreviewRect,
  type PreviewStateFileV1,
  type PreviewStatus,
  type PreviewTaskGate,
  type PreviewTaskState,
  type PreviewUrlPolicy,
  type PersistedPreviewTaskState,
  type TaskId,
} from "../../common/preview";
import type {
  PreviewElectronPort,
  PreviewSessionLike,
  PreviewViewLike,
  PreviewWebContentsLike,
  PreviewWebPreferencesOptions,
  PreviewWindowLike,
} from "./electron-port";
import {
  PICKER_WORLD_ID,
  buildPickerCancelScript,
  buildPickerScript,
} from "./picker-script";
import { assertPreviewPartition, previewSessionPartition } from "./partition";
import { processRawPickerSelection, sanitizeSelectionUrl } from "./selection";
import type { PreviewStateStore } from "./state-store";
import { defaultPreviewUrlPolicy } from "./url-policy";

export interface PreviewManagerOptions {
  port: PreviewElectronPort;
  projectId: string;
  stateStore?: PreviewStateStore | null;
  taskGate?: PreviewTaskGate;
  urlPolicy?: PreviewUrlPolicy;
  /** Exact secret values (for example the live capability token) redacted locally. */
  extraSecrets?: readonly string[];
}

interface PendingPicker {
  promise: Promise<PreviewPickResult>;
  resolve(result: PreviewPickResult): void;
  deliver?: (event: PreviewPickResultEvent) => void;
}

export interface TaskEntry {
  taskId: TaskId;
  url: string | null;
  history: PreviewHistoryEntry[];
  historyIndex: number;
  device: PreviewDevicePreset;
  status: PreviewStatus;
  blocked: PreviewBlockedNavigation | null;
  lastError: string | null;
  externalAllowedOrigins: Set<string>;
  updatedAt: string;
  liveUrl: string | null;
  view: PreviewViewLike | null;
  session: PreviewSessionLike | null;
  partition: string | null;
  hostWindow: PreviewWindowLike | null;
  bounds: PreviewRect | null;
  attached: boolean;
  visible: boolean;
  picker: PendingPicker | null;
}

const allowAllGate: PreviewTaskGate = {
  async taskExists(taskId: TaskId): Promise<boolean> {
    return PREVIEW_TASK_ID_PATTERN.test(taskId);
  },
  async isActive(taskId: TaskId): Promise<boolean> {
    return PREVIEW_TASK_ID_PATTERN.test(taskId);
  },
};

/**
 * Explicit preview WebPreferences: sandboxed, context-isolated, Node-disabled
 * (including subframes and workers), webview tag disabled, and no preload.
 */
export function previewWebPreferences(partition: string): PreviewWebPreferencesOptions {
  assertPreviewPartition(partition);
  return {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    partition,
  };
}

export class PreviewManager {
  protected readonly port: PreviewElectronPort;
  protected readonly projectId: string;
  protected readonly stateStore: PreviewStateStore | null;
  protected readonly taskGate: PreviewTaskGate;
  protected readonly urlPolicy: PreviewUrlPolicy;
  protected readonly entries = new Map<TaskId, TaskEntry>();
  protected readonly configuredSessions = new Map<string, PreviewSessionLike>();
  protected readonly listeners = new Set<(event: PreviewEvent) => void>();
  protected readonly extraSecrets: readonly string[];
  protected loaded = false;
  protected loadPromise: Promise<void> | null = null;
  protected activeTaskId: TaskId | null = null;
  protected persistQueue: Promise<void> = Promise.resolve();

  constructor(options: PreviewManagerOptions) {
    if (typeof options.projectId !== "string" || options.projectId.length === 0) {
      throw new Error("PreviewManager requires a project id.");
    }
    this.port = options.port;
    this.projectId = options.projectId;
    this.stateStore = options.stateStore ?? null;
    this.taskGate = options.taskGate ?? allowAllGate;
    this.urlPolicy = options.urlPolicy ?? defaultPreviewUrlPolicy;
    const secrets = new Set<string>(options.extraSecrets ?? []);
    for (const secret of options.port.extraSecrets?.() ?? []) secrets.add(secret);
    this.extraSecrets = [...secrets].filter(secret => secret.length > 0);
  }

  onEvent(listener: (event: PreviewEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  protected emit(event: PreviewEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Event listeners are app UI code; a listener failure never affects
        // preview security or lifecycle.
      }
    }
  }

  // --------------------------------------------------------------- state

  protected async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise === null) {
      this.loadPromise = this.loadState().finally(() => {
        this.loadPromise = null;
      });
    }
    await this.loadPromise;
  }

  protected async loadState(): Promise<void> {
    if (this.stateStore !== null) {
      const file = await this.stateStore.load();
      if (file !== null) {
        for (const [taskId, persisted] of Object.entries(file.tasks)) {
          if (!PREVIEW_TASK_ID_PATTERN.test(taskId)) continue;
          const entry = this.createEntry(taskId);
          entry.url = persisted.url;
          entry.history = persisted.history.map(entryValue => ({ ...entryValue }));
          entry.historyIndex = persisted.historyIndex;
          entry.device = normalizeDevice(persisted.device);
          entry.updatedAt = persisted.updatedAt;
        }
      }
    }
    this.loaded = true;
  }

  protected createEntry(taskId: TaskId): TaskEntry {
    const entry: TaskEntry = {
      taskId,
      url: null,
      history: [],
      historyIndex: -1,
      device: "desktop",
      status: "blank",
      blocked: null,
      lastError: null,
      externalAllowedOrigins: new Set<string>(),
      updatedAt: this.port.nowIso(),
      liveUrl: null,
      view: null,
      session: null,
      partition: null,
      hostWindow: null,
      bounds: null,
      attached: false,
      visible: false,
      picker: null,
    };
    this.entries.set(taskId, entry);
    return entry;
  }

  protected ensureEntry(taskId: TaskId): TaskEntry {
    return this.entries.get(taskId) ?? this.createEntry(taskId);
  }

  protected defaultState(taskId: TaskId): PreviewTaskState {
    return {
      taskId,
      url: null,
      history: [],
      historyIndex: -1,
      device: "desktop",
      status: "blank",
      blocked: null,
      lastError: null,
      externalAllowedOrigins: [],
      updatedAt: this.port.nowIso(),
    };
  }

  protected toPublicState(entry: TaskEntry): PreviewTaskState {
    return {
      taskId: entry.taskId,
      url: entry.url,
      history: entry.history.map(item => ({ ...item })),
      historyIndex: entry.historyIndex,
      device: entry.device,
      status: entry.status,
      blocked: entry.blocked === null ? null : { ...entry.blocked },
      lastError: entry.lastError,
      externalAllowedOrigins: [...entry.externalAllowedOrigins],
      updatedAt: entry.updatedAt,
    };
  }

  protected async ensureTaskAllowed(taskId: TaskId): Promise<void> {
    if (typeof taskId !== "string" || !PREVIEW_TASK_ID_PATTERN.test(taskId)) {
      throw previewError("PREVIEW_TASK_NOT_FOUND", "Unknown task.", false);
    }
    let exists = false;
    try {
      exists = await this.taskGate.taskExists(taskId);
    } catch {
      exists = false;
    }
    if (!exists) {
      throw previewError("PREVIEW_TASK_NOT_FOUND", "Unknown task.", false);
    }
    let active = false;
    try {
      active = await this.taskGate.isActive(taskId);
    } catch {
      active = false;
    }
    if (!active) {
      throw previewError("PREVIEW_TASK_INACTIVE", "The task is not active.", false);
    }
  }

  protected async ensureTaskKnown(taskId: TaskId): Promise<void> {
    if (typeof taskId !== "string" || !PREVIEW_TASK_ID_PATTERN.test(taskId)) {
      throw previewError("PREVIEW_TASK_NOT_FOUND", "Unknown task.", false);
    }
    let exists = false;
    try {
      exists = await this.taskGate.taskExists(taskId);
    } catch {
      exists = false;
    }
    if (!exists) {
      throw previewError("PREVIEW_TASK_NOT_FOUND", "Unknown task.", false);
    }
  }

  protected buildPersistedFile(): PreviewStateFileV1 {
    const tasks: Record<TaskId, PersistedPreviewTaskState> = {};
    for (const entry of this.entries.values()) {
      const url = isLoopbackStateUrl(this.urlPolicy, entry.url) ? entry.url : null;
      const history: PreviewHistoryEntry[] = [];
      for (const item of entry.history) {
        if (history.length >= PREVIEW_LIMITS.maxHistoryEntries) break;
        if (!isLoopbackStateUrl(this.urlPolicy, item.url)) continue;
        history.push({
          url: item.url,
          visitedAt:
            typeof item.visitedAt === "string" && !Number.isNaN(Date.parse(item.visitedAt))
              ? item.visitedAt
              : entry.updatedAt,
        });
      }
      let historyIndex =
        url !== null &&
        entry.historyIndex >= 0 &&
        entry.historyIndex < entry.history.length &&
        entry.history[entry.historyIndex]?.url === url
          ? history.findIndex(item => item.url === url)
          : -1;
      if (url !== null && historyIndex < 0) {
        const lastMatch = findLastIndex(history, item => item.url === url);
        if (lastMatch >= 0) {
          historyIndex = lastMatch;
        } else {
          history.push({ url, visitedAt: entry.updatedAt });
          historyIndex = history.length - 1;
          if (history.length > PREVIEW_LIMITS.maxHistoryEntries) {
            history.shift();
            historyIndex -= 1;
          }
        }
      }
      tasks[entry.taskId] = {
        url,
        history,
        historyIndex,
        device: entry.device,
        updatedAt: entry.updatedAt,
      };
    }
    return { schemaVersion: 1, projectId: this.projectId, tasks };
  }

  protected async persist(): Promise<void> {
    const store = this.stateStore;
    if (store === null) return;
    const snapshot = this.buildPersistedFile();
    const run = this.persistQueue.then(() => store.save(snapshot));
    this.persistQueue = run.catch(() => undefined);
    await run;
  }

  /** Awaits any queued state-file write (used by tests). */
  async flush(): Promise<void> {
    await this.persistQueue;
  }

  // ------------------------------------------------------------- sessions

  protected configureSession(
    entry: TaskEntry,
    session: PreviewSessionLike,
    partition: string,
  ): void {
    if (this.configuredSessions.get(partition) === session) return;
    session.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false);
    });
    session.setPermissionCheckHandler(() => false);
    session.on("will-download", (event, item) => {
      try {
        event.preventDefault();
      } catch {
        // ignore malformed event
      }
      try {
        item?.cancel?.();
      } catch {
        // ignore malformed download item
      }
      const current = this.entries.get(entry.taskId);
      if (current !== undefined) {
        this.recordBlocked(current, "download_blocked", current.url ?? "", null);
      }
    });
    this.configuredSessions.set(partition, session);
  }

  protected async clearSessionPartition(entry: TaskEntry): Promise<void> {
    const session = entry.session;
    entry.session = null;
    entry.partition = null;
    if (session === null) return;
    try {
      await Promise.all([
        session.clearStorageData().catch(() => undefined),
        session.clearCache().catch(() => undefined),
        session.closeAllConnections().catch(() => undefined),
      ]);
    } catch {
      // Best-effort cleanup; the view is already destroyed.
    }
  }

  // ---------------------------------------------------------- view control

  protected async ensureView(entry: TaskEntry): Promise<PreviewViewLike> {
    if (this.activeTaskId !== null && this.activeTaskId !== entry.taskId) {
      const old = this.entries.get(this.activeTaskId);
      if (old !== undefined) await this.destroyViewForTaskSwitch(old);
      this.activeTaskId = null;
    }
    if (entry.view !== null) return entry.view;

    const hostWindow = this.port.resolveHostWindow();
    if (hostWindow === null || hostWindow.isDestroyed?.() === true) {
      throw previewError(
        "PREVIEW_NOT_READY",
        "No application window is available to host the preview.",
        true,
      );
    }
    const partition = previewSessionPartition(this.projectId, entry.taskId);
    assertPreviewPartition(partition);
    const session = this.port.sessionForPartition(partition);
    this.configureSession(entry, session, partition);
    const webPreferences = previewWebPreferences(partition);
    const view = this.port.createView({ webPreferences });
    if (!view || !view.webContents) {
      throw previewError("PREVIEW_NOT_READY", "The preview view could not be created.", true);
    }
    entry.session = session;
    entry.partition = partition;
    entry.hostWindow = hostWindow;
    entry.view = view;
    entry.attached = false;
    entry.visible = false;
    entry.status = "blank";
    entry.blocked = null;
    entry.lastError = null;
    this.activeTaskId = entry.taskId;
    this.attachWebContents(entry, view.webContents);
    hostWindow.contentView.addChildView(view);
    entry.attached = true;
    view.setVisible(false);
    if (entry.bounds !== null) {
      view.setBounds(entry.bounds);
      this.applyDeviceEmulation(entry);
    }
    return view;
  }

  protected attachWebContents(entry: TaskEntry, webContents: PreviewWebContentsLike): void {
    webContents.setWindowOpenHandler(details => {
      if (entry.view?.webContents !== webContents) return { action: "deny" };
      const url = typeof details?.url === "string" ? details.url : "";
      this.recordBlocked(entry, "popup_blocked", url, null);
      return { action: "deny" };
    });
    webContents.on("will-attach-webview", (...args: unknown[]) => {
      preventDefaultFromArgs(args);
    });
    webContents.on("will-navigate", (...args: unknown[]) => {
      if (entry.view?.webContents !== webContents) return;
      this.handleNavigationAttempt(entry, args);
    });
    webContents.on("will-redirect", (...args: unknown[]) => {
      if (entry.view?.webContents !== webContents) return;
      this.handleNavigationAttempt(entry, args);
    });
    webContents.on("did-navigate", (...args: unknown[]) => {
      if (entry.view?.webContents !== webContents) return;
      const url = typeof args[1] === "string" ? args[1] : extractEventUrl(args);
      if (url !== undefined) this.handleDidNavigate(entry, url);
    });
    webContents.on("did-finish-load", (...args: unknown[]) => {
      if (entry.view?.webContents !== webContents) return;
      void args;
      if (entry.status === "loading") {
        entry.status = "ready";
        entry.updatedAt = this.port.nowIso();
      }
    });
    webContents.on("did-fail-load", (...args: unknown[]) => {
      if (entry.view?.webContents !== webContents) return;
      const errorCode = typeof args[1] === "number" ? args[1] : 0;
      const description = typeof args[2] === "string" ? args[2] : "Load failed.";
      const isMainFrame = args[4] !== false;
      if (!isMainFrame) return;
      if (errorCode === -3) return; // ERR_ABORTED (e.g. stop/blocked)
      if (entry.status === "stopped" || entry.status === "blocked") return;
      entry.status = "error";
      entry.lastError = sanitizeErrorText(description);
      entry.updatedAt = this.port.nowIso();
    });
  }

  protected handleNavigationAttempt(entry: TaskEntry, args: unknown[]): void {
    const url = extractEventUrl(args);
    if (url === undefined) {
      preventDefaultFromArgs(args);
      return;
    }
    if (url === "about:blank" && entry.status === "stopped") {
      // Internal blank page used by stop(); never initiated by page content.
      return;
    }
    const decision = this.urlPolicy.evaluate(url, {
      taskId: entry.taskId,
      externalAllowedOrigins: entry.externalAllowedOrigins,
    });
    if (!decision.allowed) {
      preventDefaultFromArgs(args);
      const sanitized =
        decision.sanitizedUrl ?? this.urlPolicy.sanitizeForDisplayAndState(url);
      this.recordBlocked(entry, decision.reason, sanitized, decision.origin);
      return;
    }
    this.cancelPickerInternal(entry, "navigation");
    entry.status = "loading";
    entry.blocked = null;
    entry.lastError = null;
  }

  protected handleDidNavigate(entry: TaskEntry, rawUrl: string): void {
    if (rawUrl === "about:blank") return;
    if (entry.status === "stopped") return;
    const sanitized = this.urlPolicy.sanitizeForDisplayAndState(rawUrl);
    if (sanitized.length === 0) return;
    const decision = this.urlPolicy.evaluate(rawUrl, {
      taskId: entry.taskId,
      externalAllowedOrigins: entry.externalAllowedOrigins,
    });
    if (!decision.allowed) {
      this.recordBlocked(
        entry,
        decision.reason,
        decision.sanitizedUrl ?? sanitized,
        decision.origin,
      );
      return;
    }
    entry.blocked = null;
    entry.lastError = null;
    if (entry.status === "blank" || entry.status === "error") entry.status = "loading";
    entry.liveUrl = rawUrl;
    if (entry.url !== sanitized) {
      entry.url = sanitized;
      if (!(entry.historyIndex >= 0 && entry.history[entry.historyIndex]?.url === sanitized)) {
        this.pushHistory(entry, sanitized);
      }
      entry.updatedAt = this.port.nowIso();
      void this.persist();
    }
  }

  protected pushHistory(entry: TaskEntry, sanitizedUrl: string): void {
    if (entry.historyIndex >= 0 && entry.historyIndex < entry.history.length - 1) {
      entry.history = entry.history.slice(0, entry.historyIndex + 1);
    } else if (entry.historyIndex < 0) {
      entry.history = [];
    }
    const now = this.port.nowIso();
    if (entry.history.length > 0 && entry.history[entry.history.length - 1].url === sanitizedUrl) {
      entry.history[entry.history.length - 1] = { url: sanitizedUrl, visitedAt: now };
    } else {
      entry.history.push({ url: sanitizedUrl, visitedAt: now });
    }
    while (entry.history.length > PREVIEW_LIMITS.maxHistoryEntries) {
      entry.history.shift();
    }
    entry.historyIndex = entry.history.length - 1;
  }

  protected applyDeviceEmulation(entry: TaskEntry): void {
    const webContents = entry.view?.webContents;
    if (!webContents || typeof webContents.enableDeviceEmulation !== "function") return;
    const size = PREVIEW_DEVICES[entry.device] ?? PREVIEW_DEVICES.desktop;
    const bounds = entry.bounds;
    const scale =
      bounds !== null
        ? Math.min(1, bounds.width / size.width, bounds.height / size.height)
        : 1;
    try {
      webContents.enableDeviceEmulation({
        screenPosition: entry.device === "desktop" ? "desktop" : "mobile",
        screenSize: { width: size.width, height: size.height },
        viewPosition: { x: 0, y: 0 },
        deviceScaleFactor: 1,
        viewSize: { width: size.width, height: size.height },
        scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
      });
    } catch {
      // Emulation failure must not break navigation.
    }
  }

  protected recordBlocked(
    entry: TaskEntry,
    reason: PreviewBlockedReason,
    attemptedRaw: string,
    origin: string | null,
  ): void {
    const at = this.port.nowIso();
    let attemptedUrl = this.urlPolicy.sanitizeForDisplayAndState(attemptedRaw);
    if (attemptedUrl.length > PREVIEW_LIMITS.maxUrlChars) {
      attemptedUrl = attemptedUrl.slice(0, PREVIEW_LIMITS.maxUrlChars);
    }
    entry.blocked = {
      attemptedUrl,
      origin,
      reason,
      at,
    };
    entry.status = "blocked";
    entry.lastError = null;
    entry.updatedAt = at;
    this.cancelPickerInternal(entry, "blocked");
    this.emit({ type: "navigation-blocked", taskId: entry.taskId, blocked: { ...entry.blocked } });
    if (reason === "external_https_requires_opt_in" && origin !== null) {
      this.emit({
        type: "external-opt-in-required",
        taskId: entry.taskId,
        origin,
        attemptedUrl,
      });
    }
  }

  protected async destroyViewForTaskSwitch(entry: TaskEntry): Promise<void> {
    this.cancelPickerInternal(entry, "task_changed");
    const view = entry.view;
    if (view !== null) {
      const hostWindow = entry.hostWindow;
      if (entry.attached && hostWindow !== null) {
        try {
          hostWindow.contentView.removeChildView(view);
        } catch {
          // Window may already be gone.
        }
      }
      entry.attached = false;
      entry.visible = false;
      entry.view = null;
      try {
        view.setVisible(false);
      } catch {
        // ignore
      }
      try {
        if (view.webContents.isDestroyed?.() !== true) {
          view.webContents.stop();
          view.webContents.close?.();
        }
      } catch {
        // ignore
      }
    }
    entry.liveUrl = null;
    entry.status = "blank";
    entry.updatedAt = this.port.nowIso();
    this.emit({ type: "state", state: this.toPublicState(entry) });
    await this.persist();
  }

  protected async destroyTaskView(entry: TaskEntry): Promise<void> {
    this.cancelPickerInternal(entry, "stopped");
    await this.destroyViewForTaskSwitchCore(entry);
    await this.clearSessionPartition(entry);
    entry.externalAllowedOrigins.clear();
    entry.status = "blank";
    entry.blocked = null;
    entry.lastError = null;
    entry.updatedAt = this.port.nowIso();
    if (this.activeTaskId === entry.taskId) this.activeTaskId = null;
    await this.persist();
  }

  protected async destroyViewForTaskSwitchCore(entry: TaskEntry): Promise<void> {
    const view = entry.view;
    if (view !== null) {
      const hostWindow = entry.hostWindow;
      if (entry.attached && hostWindow !== null) {
        try {
          hostWindow.contentView.removeChildView(view);
        } catch {
          // ignore
        }
      }
      entry.attached = false;
      entry.visible = false;
      entry.view = null;
      try {
        view.setVisible(false);
      } catch {
        // ignore
      }
      try {
        if (view.webContents.isDestroyed?.() !== true) {
          view.webContents.stop();
          view.webContents.close?.();
        }
      } catch {
        // ignore
      }
    }
    entry.liveUrl = null;
    entry.status = "blank";
  }

  // ------------------------------------------------------------- navigation

  protected async applyNavigation(
    entry: TaskEntry,
    rawUrl: string,
    options: { pushHistory: boolean },
  ): Promise<PreviewTaskState> {
    const decision = this.urlPolicy.evaluate(rawUrl, {
      taskId: entry.taskId,
      externalAllowedOrigins: entry.externalAllowedOrigins,
    });
    if (!decision.allowed) {
      this.cancelPickerInternal(entry, "blocked");
      const sanitized =
        decision.sanitizedUrl ?? this.urlPolicy.sanitizeForDisplayAndState(rawUrl);
      this.recordBlocked(entry, decision.reason, sanitized, decision.origin);
      return this.toPublicState(entry);
    }
    if (entry.view === null) {
      throw previewError("PREVIEW_NOT_READY", "The preview view is not ready.", true);
    }
    this.cancelPickerInternal(entry, "navigation");
    const sanitized = this.urlPolicy.sanitizeForDisplayAndState(decision.normalizedUrl);
    if (sanitized.length === 0) {
      const at = this.port.nowIso();
      entry.blocked = { attemptedUrl: "", origin: null, reason: "invalid_url", at };
      entry.status = "blocked";
      entry.updatedAt = at;
      return this.toPublicState(entry);
    }
    entry.blocked = null;
    entry.lastError = null;
    entry.status = "loading";
    entry.liveUrl = decision.normalizedUrl;
    entry.url = sanitized;
    entry.updatedAt = this.port.nowIso();
    if (options.pushHistory) {
      this.pushHistory(entry, sanitized);
    }
    await this.persist();
    const webContents = entry.view.webContents;
    void webContents.loadURL(decision.normalizedUrl).catch(() => {
      if (entry.view?.webContents !== webContents) return;
      if (entry.status === "blocked" || entry.status === "stopped") return;
      if (webContents.isDestroyed?.() === true) return;
      entry.status = "error";
      entry.lastError = "Navigation failed.";
      entry.updatedAt = this.port.nowIso();
    });
    return this.toPublicState(entry);
  }

  // ------------------------------------------------------------ public API

  async getState(taskId: TaskId): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.entries.get(taskId);
    return entry !== undefined ? this.toPublicState(entry) : this.defaultState(taskId);
  }

  async create(
    taskId: TaskId,
    input?: { url?: string; port?: number } | null,
  ): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.ensureEntry(taskId);
    await this.ensureView(entry);
    if (input !== undefined && input !== null) {
      const target = openInputToUrl(input);
      return this.applyNavigation(entry, target, { pushHistory: true });
    }
    if (entry.url !== null && entry.status === "blank") {
      return this.applyNavigation(entry, entry.url, { pushHistory: false });
    }
    return this.toPublicState(entry);
  }

  async open(
    taskId: TaskId,
    input: { url?: string; port?: number } | null,
  ): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.ensureEntry(taskId);
    await this.ensureView(entry);
    const target = openInputToUrl(input);
    return this.applyNavigation(entry, target, { pushHistory: true });
  }

  async navigate(taskId: TaskId, url: string): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.ensureEntry(taskId);
    await this.ensureView(entry);
    return this.applyNavigation(entry, url, { pushHistory: true });
  }

  async reload(taskId: TaskId): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.ensureEntry(taskId);
    await this.ensureView(entry);
    if (entry.status === "stopped" || entry.liveUrl === null) {
      if (entry.url === null) return this.toPublicState(entry);
      return this.applyNavigation(entry, entry.url, { pushHistory: false });
    }
    const decision = this.urlPolicy.evaluate(entry.liveUrl, {
      taskId: entry.taskId,
      externalAllowedOrigins: entry.externalAllowedOrigins,
    });
    if (!decision.allowed) {
      this.cancelPickerInternal(entry, "blocked");
      this.recordBlocked(
        entry,
        decision.reason,
        decision.sanitizedUrl ?? this.urlPolicy.sanitizeForDisplayAndState(entry.liveUrl),
        decision.origin,
      );
      return this.toPublicState(entry);
    }
    if (entry.view === null) {
      throw previewError("PREVIEW_NOT_READY", "The preview view is not ready.", true);
    }
    this.cancelPickerInternal(entry, "navigation");
    entry.blocked = null;
    entry.lastError = null;
    entry.status = "loading";
    entry.updatedAt = this.port.nowIso();
    await this.persist();
    const webContents = entry.view.webContents;
    try {
      webContents.reload();
    } catch {
      if (entry.view?.webContents === webContents) {
        entry.status = "error";
        entry.lastError = "Reload failed.";
      }
    }
    return this.toPublicState(entry);
  }

  async stop(taskId: TaskId): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.ensureEntry(taskId);
    if (entry.view === null) {
      entry.status = "stopped";
      entry.blocked = null;
      entry.lastError = null;
      entry.updatedAt = this.port.nowIso();
      return this.toPublicState(entry);
    }
    this.cancelPickerInternal(entry, "stopped");
    const webContents = entry.view.webContents;
    entry.status = "stopped";
    entry.blocked = null;
    entry.lastError = null;
    entry.liveUrl = null;
    entry.updatedAt = this.port.nowIso();
    try {
      webContents.stop();
      void webContents.loadURL("about:blank").catch(() => undefined);
    } catch {
      // ignore; status still stopped
    }
    await this.persist();
    return this.toPublicState(entry);
  }

  async back(taskId: TaskId): Promise<PreviewTaskState> {
    return this.stepHistory(taskId, -1);
  }

  async forward(taskId: TaskId): Promise<PreviewTaskState> {
    return this.stepHistory(taskId, 1);
  }

  protected async stepHistory(taskId: TaskId, delta: -1 | 1): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.ensureEntry(taskId);
    const targetIndex = entry.historyIndex + delta;
    if (targetIndex < 0 || targetIndex >= entry.history.length) {
      return this.toPublicState(entry);
    }
    const target = entry.history[targetIndex];
    await this.ensureView(entry);
    const decision = this.urlPolicy.evaluate(target.url, {
      taskId: entry.taskId,
      externalAllowedOrigins: entry.externalAllowedOrigins,
    });
    if (!decision.allowed) {
      this.cancelPickerInternal(entry, "blocked");
      this.recordBlocked(
        entry,
        decision.reason,
        decision.sanitizedUrl ?? this.urlPolicy.sanitizeForDisplayAndState(target.url),
        decision.origin,
      );
      return this.toPublicState(entry);
    }
    if (entry.view === null) {
      throw previewError("PREVIEW_NOT_READY", "The preview view is not ready.", true);
    }
    this.cancelPickerInternal(entry, "navigation");
    entry.historyIndex = targetIndex;
    const result = await this.applyNavigation(entry, target.url, { pushHistory: false });
    entry.historyIndex = targetIndex;
    return result;
  }

  async setBounds(taskId: TaskId, rect: PreviewRect): Promise<void> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    validateRect(rect);
    const entry = this.ensureEntry(taskId);
    const hostWindow =
      entry.hostWindow !== null && entry.hostWindow.isDestroyed?.() !== true
        ? entry.hostWindow
        : this.port.resolveHostWindow();
    if (hostWindow === null || hostWindow.isDestroyed?.() === true) {
      throw previewError("PREVIEW_NOT_READY", "No application window is available.", true);
    }
    const content = hostWindow.getContentBounds();
    const x = Math.max(0, Math.min(rect.x, content.width));
    const y = Math.max(0, Math.min(rect.y, content.height));
    const width = Math.min(rect.width, content.width - x);
    const height = Math.min(rect.height, content.height - y);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw previewError(
        "PREVIEW_SURFACE_INVALID",
        "The preview bounds have no visible area inside the window.",
        false,
      );
    }
    entry.bounds = { x, y, width, height };
    entry.hostWindow = hostWindow;
    if (entry.view !== null) {
      entry.view.setBounds(entry.bounds);
      this.applyDeviceEmulation(entry);
    }
  }

  async show(taskId: TaskId): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.ensureEntry(taskId);
    if (entry.view === null) return this.create(taskId, null);
    const view = entry.view;
    if (entry.hostWindow !== null && !entry.attached) {
      try {
        entry.hostWindow.contentView.addChildView(view);
        entry.attached = true;
      } catch {
        // host window may be gone; re-resolve below
      }
    }
    if (entry.hostWindow !== null) {
      if (entry.bounds !== null) view.setBounds(entry.bounds);
      this.applyDeviceEmulation(entry);
    }
    view.setVisible(true);
    entry.visible = true;
    // Restore a stopped/blank task with a saved URL on explicit show.
    if ((entry.status === "blank" || entry.status === "stopped") && entry.url !== null) {
      return this.applyNavigation(entry, entry.url, { pushHistory: false });
    }
    return this.toPublicState(entry);
  }

  async hide(taskId: TaskId): Promise<void> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.entries.get(taskId);
    if (entry === undefined) return;
    this.cancelPickerInternal(entry, "stopped");
    entry.visible = false;
    const view = entry.view;
    if (view !== null) {
      try {
        view.setVisible(false);
      } catch {
        // ignore
      }
      if (entry.attached && entry.hostWindow !== null) {
        try {
          entry.hostWindow.contentView.removeChildView(view);
        } catch {
          // ignore
        }
        entry.attached = false;
      }
    }
  }

  async destroy(taskId: TaskId): Promise<void> {
    await this.ensureTaskKnown(taskId);
    await this.ensureLoaded();
    const entry = this.entries.get(taskId);
    if (entry === undefined) return;
    await this.destroyTaskView(entry);
  }

  async releaseTask(taskId: TaskId): Promise<void> {
    return this.destroy(taskId);
  }

  async showSurface(
    taskId: TaskId,
    binding: { bounds: PreviewRect; zoomFactor?: number },
  ): Promise<void> {
    await this.setBounds(taskId, binding.bounds);
    await this.show(taskId);
  }

  async hideSurface(taskId: TaskId): Promise<void> {
    return this.hide(taskId);
  }

  async setDevice(taskId: TaskId, device: PreviewDevicePreset): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    if (typeof device !== "string" || !(device in PREVIEW_DEVICES)) {
      throw previewError("PREVIEW_SURFACE_INVALID", "Unknown device preset.", false);
    }
    const entry = this.ensureEntry(taskId);
    entry.device = device as PreviewDevicePreset;
    entry.updatedAt = this.port.nowIso();
    this.applyDeviceEmulation(entry);
    await this.persist();
    return this.toPublicState(entry);
  }

  async setExternalOptIn(
    taskId: TaskId,
    origin: string,
    allowed: boolean,
  ): Promise<PreviewTaskState> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const normalized = this.urlPolicy.parseExternalOrigin(origin);
    const entry = this.ensureEntry(taskId);
    if (allowed) {
      entry.externalAllowedOrigins.add(normalized);
    } else {
      entry.externalAllowedOrigins.delete(normalized);
    }
    entry.updatedAt = this.port.nowIso();
    // Opt-ins are never persisted (state file omits origins).
    return this.toPublicState(entry);
  }

  async allowExternalOrigin(taskId: TaskId, origin: string): Promise<PreviewTaskState> {
    return this.setExternalOptIn(taskId, origin, true);
  }

  async revokeExternalOrigin(taskId: TaskId, origin: string): Promise<PreviewTaskState> {
    return this.setExternalOptIn(taskId, origin, false);
  }

  async openExternal(taskId: TaskId): Promise<void> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.entries.get(taskId);
    if (entry === undefined || entry.url === null) {
      throw previewError("PREVIEW_INVALID_URL", "There is no current preview URL.", false);
    }
    if (entry.view === null) {
      throw previewError("PREVIEW_NOT_READY", "The preview view is not ready.", true);
    }
    const decision = this.urlPolicy.evaluate(entry.url, {
      taskId: entry.taskId,
      externalAllowedOrigins: entry.externalAllowedOrigins,
    });
    if (!decision.allowed) {
      const attempted =
        decision.sanitizedUrl ?? this.urlPolicy.sanitizeForDisplayAndState(entry.url);
      this.recordBlocked(entry, "external_open_blocked", attempted, decision.origin);
      throw previewError(
        "PREVIEW_NAVIGATION_BLOCKED",
        "The current URL cannot be opened in the external browser.",
        false,
      );
    }
    await this.port.openExternal(decision.normalizedUrl);
  }

  // ---------------------------------------------------------------- picker

  async pickStart(
    taskId: TaskId,
    deliver?: (event: PreviewPickResultEvent) => void,
  ): Promise<void> {
    await this.ensureTaskAllowed(taskId);
    await this.ensureLoaded();
    const entry = this.entries.get(taskId);
    if (entry === undefined || entry.view === null) {
      throw previewError("PREVIEW_NOT_READY", "The preview is not ready.", true);
    }
    if (!entry.visible || entry.status !== "ready") {
      throw previewError("PREVIEW_NOT_READY", "The preview must be visible and ready.", true);
    }
    if (entry.picker !== null) {
      throw previewError("PREVIEW_PICKER_ACTIVE", "A picker is already active.", false);
    }
    this.startPicker(entry, deliver);
  }

  async pickElement(taskId: TaskId): Promise<PreviewPickResult> {
    await this.pickStart(taskId);
    const entry = this.entries.get(taskId);
    if (entry === undefined || entry.picker === null) {
      return { status: "cancelled", reason: "error" };
    }
    return entry.picker.promise;
  }

  protected startPicker(
    entry: TaskEntry,
    deliver?: (event: PreviewPickResultEvent) => void,
  ): void {
    const view = entry.view;
    if (view === null) {
      throw previewError("PREVIEW_NOT_READY", "The preview is not ready.", true);
    }
    const webContents = view.webContents;
    let resolveFn: (result: PreviewPickResult) => void = () => undefined;
    const promise = new Promise<PreviewPickResult>(resolve => {
      resolveFn = resolve;
    });
    const pending: PendingPicker = { promise, resolve: resolveFn, deliver };
    entry.picker = pending;
    this.emit({ type: "pick-started", taskId: entry.taskId });
    let execution: Promise<unknown>;
    try {
      execution = webContents.executeJavaScriptInIsolatedWorld(PICKER_WORLD_ID, [
        { code: buildPickerScript() },
      ]);
    } catch (error) {
      this.finishPicker(entry, pending, this.pickErrorResult(entry, error));
      return;
    }
    void Promise.resolve(execution).then(
      raw => {
        if (entry.picker !== pending) return;
        this.finishPicker(entry, pending, this.selectionFromRaw(entry, raw));
      },
      error => {
        if (entry.picker !== pending) return;
        this.finishPicker(entry, pending, this.pickErrorResult(entry, error));
      },
    );
  }

  protected selectionFromRaw(entry: TaskEntry, raw: unknown): PreviewPickResult {
    try {
      if (typeof raw === "object" && raw !== null) {
        const record = raw as Record<string, unknown>;
        if (record.status === "cancelled") {
          const reason = normalizeCancelReason(record.reason);
          return { status: "cancelled", reason };
        }
      }
      let pageUrl = "";
      try {
        pageUrl = entry.view?.webContents.getURL() ?? "";
      } catch {
        pageUrl = "";
      }
      const url = sanitizeSelectionUrl(pageUrl.length > 0 ? pageUrl : entry.url ?? "");
      const selection: ElementSelection = processRawPickerSelection(raw, {
        taskId: entry.taskId,
        url,
        device: entry.device,
        extraSecrets: this.extraSecrets,
      });
      return { status: "selected", selection };
    } catch {
      return { status: "cancelled", reason: "error" };
    }
  }

  protected pickErrorResult(entry: TaskEntry, _error: unknown): PreviewPickResult {
    if (entry.status === "stopped") return { status: "cancelled", reason: "stopped" };
    if (entry.status === "blocked") return { status: "cancelled", reason: "blocked" };
    return { status: "cancelled", reason: "error" };
  }

  protected finishPicker(
    entry: TaskEntry,
    pending: PendingPicker,
    result: PreviewPickResult,
  ): void {
    if (entry.picker === pending) entry.picker = null;
    try {
      pending.resolve(result);
    } catch {
      // ignore
    }
    if (pending.deliver !== undefined) {
      try {
        pending.deliver({ taskId: entry.taskId, result });
      } catch {
        // Renderer callback failed; the result was still resolved locally.
      }
    }
    const eventReason =
      result.status === "selected"
        ? "selected"
        : result.reason === "user" || result.reason === "error"
          ? "cancelled"
          : result.reason;
    this.emit({ type: "pick-ended", taskId: entry.taskId, reason: eventReason });
  }

  protected cancelPickerInternal(entry: TaskEntry, reason: PreviewPickCancelReason): void {
    const pending = entry.picker;
    if (pending === null) return;
    entry.picker = null;
    const view = entry.view;
    if (view !== null) {
      try {
        void view.webContents
          .executeJavaScriptInIsolatedWorld(PICKER_WORLD_ID, [
            { code: buildPickerCancelScript(reason) },
          ])
          .catch(() => undefined);
      } catch {
        // View may be navigating or gone.
      }
    }
    const result: PreviewPickResult = { status: "cancelled", reason };
    try {
      pending.resolve(result);
    } catch {
      // ignore
    }
    if (pending.deliver !== undefined) {
      try {
        pending.deliver({ taskId: entry.taskId, result });
      } catch {
        // ignore
      }
    }
    const eventReason =
      reason === "user" || reason === "error" ? "cancelled" : reason;
    this.emit({ type: "pick-ended", taskId: entry.taskId, reason: eventReason });
  }

  async pickCancel(taskId: TaskId): Promise<void> {
    await this.ensureTaskKnown(taskId);
    await this.ensureLoaded();
    const entry = this.entries.get(taskId);
    if (entry === undefined) return;
    this.cancelPickerInternal(entry, "user");
  }

  async cancelPicker(taskId: TaskId): Promise<void> {
    return this.pickCancel(taskId);
  }

  // ------------------------------------------------------------- lifecycle

  async shutdown(): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      this.cancelPickerInternal(entry, "stopped");
      tasks.push(
        (async () => {
          await this.destroyViewForTaskSwitchCore(entry);
          await this.clearSessionPartition(entry);
        })(),
      );
    }
    await Promise.all(tasks);
    this.activeTaskId = null;
    await this.persist();
  }
}

export function openInputToUrl(input: { url?: string; port?: number } | null): string {
  if (input === null || typeof input !== "object") {
    throw previewError("PREVIEW_INVALID_URL", "A URL or local port is required.", false);
  }
  if (input.port !== undefined) {
    if (
      typeof input.port !== "number" ||
      !Number.isInteger(input.port) ||
      input.port < 1 ||
      input.port > 65535
    ) {
      throw previewError("PREVIEW_INVALID_URL", "The port must be an integer from 1 to 65535.", false);
    }
    return `http://127.0.0.1:${input.port}/`;
  }
  if (typeof input.url === "string" && input.url.trim().length > 0) {
    return input.url.trim();
  }
  throw previewError("PREVIEW_INVALID_URL", "A URL or local port is required.", false);
}

export function validateRect(rect: PreviewRect): void {
  if (
    typeof rect !== "object" ||
    rect === null ||
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.x < 0 ||
    rect.y < 0 ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    throw previewError(
      "PREVIEW_SURFACE_INVALID",
      "Preview bounds must be finite, non-negative position with positive size.",
      false,
    );
  }
}

function normalizeDevice(value: unknown): PreviewDevicePreset {
  return typeof value === "string" && value in PREVIEW_DEVICES
    ? (value as PreviewDevicePreset)
    : "desktop";
}

function isLoopbackStateUrl(policy: PreviewUrlPolicy, url: string | null): url is string {
  if (url === null) return false;
  const decision = policy.evaluate(url, {
    taskId: "persisted",
    externalAllowedOrigins: new Set<string>(),
  });
  return decision.allowed && decision.kind === "loopback";
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (predicate(items[index])) return index;
  }
  return -1;
}

function extractEventUrl(args: unknown[]): string | undefined {
  const first = args[0];
  if (
    first !== null &&
    typeof first === "object" &&
    typeof (first as { url?: unknown }).url === "string"
  ) {
    return (first as { url: string }).url;
  }
  if (typeof args[1] === "string") return args[1];
  return undefined;
}

function preventDefaultFromArgs(args: unknown[]): void {
  const first = args[0];
  if (
    first !== null &&
    typeof first === "object" &&
    typeof (first as { preventDefault?: unknown }).preventDefault === "function"
  ) {
    try {
      (first as { preventDefault(): void }).preventDefault();
    } catch {
      // ignore
    }
  }
}

function normalizeCancelReason(value: unknown): PreviewPickCancelReason {
  switch (value) {
    case "user":
    case "navigation":
    case "task_changed":
    case "stopped":
    case "blocked":
    case "error":
      return value;
    default:
      return "user";
  }
}

function sanitizeErrorText(value: string): string {
  const cleaned = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 256 ? cleaned.slice(0, 256) : cleaned || "Preview error.";
}
