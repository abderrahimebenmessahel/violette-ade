/**
 * Test fixtures for the preview UI/attachment unit tests.
 */
import {
  PreviewError,
  type ElementSelection,
  type PreviewDevicePreset,
  type PreviewRect,
  sanitizePreviewUrl,
  sha256HexUtf8,
  utf8ByteLength,
} from "../src/common/preview-attachment";
import type {
  PreviewBlockedReason,
  PreviewEvent,
  PreviewOpenInput,
  PreviewPickResult,
  PreviewService,
  PreviewSurfaceBinding,
  PreviewTaskState,
} from "../src/browser/preview/types";

export const FIXED_NOW = "2026-12-20T12:00:00.000Z";

export function makePreviewState(
  taskId: string,
  overrides: Partial<PreviewTaskState> = {},
): PreviewTaskState {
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
    updatedAt: FIXED_NOW,
    ...overrides,
  };
}

export function makeSelection(
  taskId = "task-a",
  overrides: Partial<ElementSelection> = {},
): ElementSelection {
  const accessibleName = overrides.accessibleName ?? "Save";
  const visibleText = overrides.visibleText ?? "Save changes";
  const outerHTMLSnippet =
    overrides.outerHTMLSnippet ?? '<button data-testid="save">Save</button>';
  const hashes = overrides.hashes ?? {
    accessibleNameSha256: sha256HexUtf8(accessibleName),
    visibleTextSha256: sha256HexUtf8(visibleText),
    snippetSha256: sha256HexUtf8(outerHTMLSnippet),
  };
  const sizes = overrides.sizes ?? {
    accessibleNameBytes: utf8ByteLength(accessibleName),
    visibleTextBytes: utf8ByteLength(visibleText),
    snippetBytes: utf8ByteLength(outerHTMLSnippet),
  };
  return {
    version: 1,
    selectionId: "selection-1",
    taskId,
    capturedAt: FIXED_NOW,
    url: "http://localhost:5173/settings",
    selector: '[data-testid="save"]',
    selectorStrategy: "data-testid",
    domPath: "html > body > main > form > button:nth-of-type(1)",
    tag: "button",
    role: "button",
    boundingBox: { x: 10, y: 20, width: 100, height: 32 },
    viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
    device: "desktop",
    accessibleName,
    visibleText,
    outerHTMLSnippet,
    hashes,
    sizes,
    truncated: { accessibleName: false, visibleText: false, snippet: false },
    redactions: [],
    localOnly: true,
    ...overrides,
  };
}

export interface BridgeCall {
  method: string;
  taskId: string | null;
  args: unknown[];
}

export interface FakeBridgeOptions {
  /** Returned state taskId from getState (to simulate a wrong-task response). */
  getStateTaskId?: (taskId: string) => string;
  /** Throw these errors from specific methods (one-shot per method key). */
  failures?: Record<string, unknown>;
}

export class FakePreviewBridge implements PreviewService {
  readonly calls: BridgeCall[] = [];
  readonly states = new Map<string, PreviewTaskState>();
  readonly listeners = new Set<(event: PreviewEvent) => void>();
  readonly failures = new Map<string, unknown>();
  getStateTaskId: ((taskId: string) => string) | null = null;
  pickResults: Array<PreviewPickResult | (() => Promise<PreviewPickResult>)> = [];
  defaultPick: PreviewPickResult = { status: "cancelled", reason: "user" };
  externalUrlPolicy = true;

  constructor(options: FakeBridgeOptions = {}) {
    this.getStateTaskId = options.getStateTaskId ?? null;
    for (const [key, value] of Object.entries(options.failures ?? {})) {
      this.failures.set(key, value);
    }
  }

  protected log(method: string, taskId: string | null, ...args: unknown[]): void {
    this.calls.push({ method, taskId, args });
  }

  protected failIfConfigured(method: string): void {
    if (this.failures.has(method)) {
      const error = this.failures.get(method);
      this.failures.delete(method);
      throw error;
    }
  }

  callsOf(method: string): BridgeCall[] {
    return this.calls.filter(call => call.method === method);
  }

  stateOf(taskId: string): PreviewTaskState {
    let state = this.states.get(taskId);
    if (state === undefined) {
      state = makePreviewState(taskId);
      this.states.set(taskId, state);
    }
    return state;
  }

  setState(taskId: string, state: PreviewTaskState): void {
    this.states.set(taskId, state);
  }

  patchState(taskId: string, patch: Partial<PreviewTaskState>): void {
    const current = this.stateOf(taskId);
    this.states.set(taskId, { ...current, ...patch });
  }

  emit(event: PreviewEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  emitState(taskId: string): void {
    this.emit({ type: "state", state: { ...this.stateOf(taskId) } });
  }

  async getState(taskId: string): Promise<PreviewTaskState> {
    this.log("getState", taskId);
    this.failIfConfigured("getState");
    const state = this.stateOf(taskId);
    const reportedTaskId = this.getStateTaskId !== null ? this.getStateTaskId(taskId) : taskId;
    return { ...state, taskId: reportedTaskId, history: [...state.history] };
  }

  protected applyNavigation(taskId: string, inputUrl: string): PreviewTaskState {
    const state = this.stateOf(taskId);
    const blocked = (reason: PreviewBlockedReason, origin: string | null = null): PreviewTaskState => {
      const next: PreviewTaskState = {
        ...state,
        status: "blocked",
        blocked: {
          reason,
          origin,
          attemptedUrl: sanitizePreviewUrl(inputUrl) || "blocked",
          at: FIXED_NOW,
        },
      };
      this.states.set(taskId, next);
      return next;
    };
    const trimmed = inputUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return blocked("invalid_url");
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return blocked("credentials_not_allowed");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return blocked("scheme_not_allowed");
    }
    const host = parsed.hostname.toLowerCase();
    const loopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    if (parsed.protocol === "http:" && !loopback) {
      return blocked("external_http_not_allowed");
    }
    const origin = `${parsed.protocol}//${parsed.host}`;
    if (parsed.protocol === "https:" && !loopback && !state.externalAllowedOrigins.includes(origin)) {
      return blocked("external_https_requires_opt_in", origin);
    }
    const sanitized = sanitizePreviewUrl(trimmed);
    const history = [
      ...state.history.slice(0, state.historyIndex + 1),
      { url: sanitized, visitedAt: FIXED_NOW },
    ];
    const next: PreviewTaskState = {
      ...state,
      url: sanitized,
      history,
      historyIndex: history.length - 1,
      status: "ready",
      blocked: null,
      lastError: null,
    };
    this.states.set(taskId, next);
    return next;
  }

  async open(taskId: string, input: PreviewOpenInput): Promise<PreviewTaskState> {
    this.log("open", taskId, input);
    this.failIfConfigured("open");
    const url =
      "port" in input && typeof input.port === "number"
        ? `http://127.0.0.1:${input.port}/`
        : String((input as { url: string }).url);
    const next = this.applyNavigation(taskId, url);
    this.emit({ type: "state", state: { ...next } });
    return { ...next };
  }

  async navigate(taskId: string, url: string): Promise<PreviewTaskState> {
    this.log("navigate", taskId, url);
    this.failIfConfigured("navigate");
    let next: PreviewTaskState;
    if (typeof url !== "string" || url.length === 0) {
      next = {
        ...this.stateOf(taskId),
        status: "blocked",
        blocked: {
          reason: "invalid_url",
          origin: null,
          attemptedUrl: "",
          at: FIXED_NOW,
        },
      };
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^https?:/i.test(url)) {
      next = {
        ...this.stateOf(taskId),
        status: "blocked",
        blocked: {
          reason: "scheme_not_allowed",
          origin: null,
          attemptedUrl: sanitizePreviewUrl(url),
          at: FIXED_NOW,
        },
      };
    } else {
      next = this.applyNavigation(taskId, url);
    }
    this.states.set(taskId, next);
    this.emit({ type: "state", state: { ...next } });
    return { ...next };
  }

  async reload(taskId: string): Promise<PreviewTaskState> {
    this.log("reload", taskId);
    this.failIfConfigured("reload");
    const state = this.stateOf(taskId);
    const next: PreviewTaskState = {
      ...state,
      status: state.url === null ? "blank" : "ready",
      blocked: null,
    };
    this.states.set(taskId, next);
    return { ...next };
  }

  async stop(taskId: string): Promise<PreviewTaskState> {
    this.log("stop", taskId);
    this.failIfConfigured("stop");
    const next: PreviewTaskState = {
      ...this.stateOf(taskId),
      status: "stopped",
    };
    this.states.set(taskId, next);
    return { ...next };
  }

  async back(taskId: string): Promise<PreviewTaskState> {
    this.log("back", taskId);
    this.failIfConfigured("back");
    const state = this.stateOf(taskId);
    if (state.historyIndex <= 0) return { ...state };
    const index = state.historyIndex - 1;
    const entry = state.history[index];
    const next: PreviewTaskState = {
      ...state,
      historyIndex: index,
      url: entry.url,
      status: "ready",
      blocked: null,
    };
    this.states.set(taskId, next);
    return { ...next };
  }

  async forward(taskId: string): Promise<PreviewTaskState> {
    this.log("forward", taskId);
    this.failIfConfigured("forward");
    const state = this.stateOf(taskId);
    if (state.historyIndex >= state.history.length - 1 || state.historyIndex < 0) {
      return { ...state };
    }
    const index = state.historyIndex + 1;
    const entry = state.history[index];
    const next: PreviewTaskState = {
      ...state,
      historyIndex: index,
      url: entry.url,
      status: "ready",
      blocked: null,
    };
    this.states.set(taskId, next);
    return { ...next };
  }

  async setDevice(taskId: string, device: PreviewDevicePreset): Promise<PreviewTaskState> {
    this.log("setDevice", taskId, device);
    this.failIfConfigured("setDevice");
    const next: PreviewTaskState = { ...this.stateOf(taskId), device };
    this.states.set(taskId, next);
    return { ...next };
  }

  async openExternal(taskId: string): Promise<void> {
    this.log("openExternal", taskId);
    this.failIfConfigured("openExternal");
  }

  async allowExternalOrigin(taskId: string, origin: string): Promise<PreviewTaskState> {
    this.log("allowExternalOrigin", taskId, origin);
    this.failIfConfigured("allowExternalOrigin");
    if (!/^https:\/\/[^/\s?#]+$/i.test(origin)) {
      throw new PreviewError("PREVIEW_INVALID_URL", "Origin must be an exact https origin.");
    }
    const state = this.stateOf(taskId);
    const allowed = [...new Set([...state.externalAllowedOrigins, origin])];
    const next: PreviewTaskState = {
      ...state,
      externalAllowedOrigins: allowed,
      blocked: null,
      status: state.url === null ? "blank" : state.status === "blocked" ? "ready" : state.status,
    };
    this.states.set(taskId, next);
    return { ...next };
  }

  async revokeExternalOrigin(taskId: string, origin: string): Promise<PreviewTaskState> {
    this.log("revokeExternalOrigin", taskId, origin);
    this.failIfConfigured("revokeExternalOrigin");
    const state = this.stateOf(taskId);
    const next: PreviewTaskState = {
      ...state,
      externalAllowedOrigins: state.externalAllowedOrigins.filter(item => item !== origin),
    };
    this.states.set(taskId, next);
    return { ...next };
  }

  async pickElement(taskId: string): Promise<PreviewPickResult> {
    this.log("pickElement", taskId);
    this.failIfConfigured("pickElement");
    const next = this.pickResults.shift();
    if (next !== undefined) {
      return typeof next === "function" ? next() : next;
    }
    return this.defaultPick;
  }

  async cancelPicker(taskId: string): Promise<void> {
    this.log("cancelPicker", taskId);
  }

  async showSurface(taskId: string, binding: PreviewSurfaceBinding): Promise<void> {
    this.log("showSurface", taskId, binding);
    this.failIfConfigured("showSurface");
  }

  async hideSurface(taskId: string): Promise<void> {
    this.log("hideSurface", taskId);
    this.failIfConfigured("hideSurface");
  }

  async releaseTask(taskId: string): Promise<void> {
    this.log("releaseTask", taskId);
  }

  onEvent(listener: (event: PreviewEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export const SURFACE_BOUNDS: PreviewRect = {
  x: 10,
  y: 20,
  width: 300,
  height: 400,
};

export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  await Promise.resolve();
}
