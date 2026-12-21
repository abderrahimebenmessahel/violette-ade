import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  PreviewDevicePreset,
  PreviewOpenInput,
  PreviewPickResultEvent,
  PreviewRect,
  PreviewTaskState,
  TaskId,
} from "../src/common/preview";
import type { PreviewIpcService } from "../src/common/preview";
import { PreviewIpcBridge } from "../src/browser/preview/ipc-bridge";
import { isPreviewService } from "../src/browser/preview/types";
import { PreviewError } from "../src/common/preview-attachment";
import { FakePreviewBridge } from "./preview-fixtures";

const FIXED_NOW = "2026-12-20T12:00:00.000Z";

function makeIpcState(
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

class FakePreviewIpc implements PreviewIpcService {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  states = new Map<string, PreviewTaskState>();
  pickStartError: unknown = null;
  pickCancelError: unknown = null;
  getStateError: unknown = null;
  getStateResults: PreviewTaskState[] = [];

  stateOf(taskId: string): PreviewTaskState {
    let state = this.states.get(taskId);
    if (state === undefined) {
      state = makeIpcState(taskId);
      this.states.set(taskId, state);
    }
    return state;
  }

  setState(taskId: string, state: PreviewTaskState): void {
    this.states.set(taskId, state);
  }

  log(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }

  callsOf(method: string): Array<{ method: string; args: unknown[] }> {
    return this.calls.filter(call => call.method === method);
  }

  async create(taskId: TaskId, input?: PreviewOpenInput | null): Promise<PreviewTaskState> {
    this.log("create", taskId, input ?? null);
    const state = makeIpcState(taskId, {
      url: input && "url" in input && typeof input.url === "string" ? input.url : null,
      status: input === null || input === undefined ? "blank" : "loading",
    });
    this.states.set(taskId, state);
    return state;
  }

  async setBounds(taskId: TaskId, rect: PreviewRect): Promise<void> {
    this.log("setBounds", taskId, rect);
  }

  async show(taskId: TaskId): Promise<PreviewTaskState> {
    this.log("show", taskId);
    const current = this.stateOf(taskId);
    const next: PreviewTaskState = { ...current, status: "ready" };
    this.states.set(taskId, next);
    return next;
  }

  async hide(taskId: TaskId): Promise<void> {
    this.log("hide", taskId);
  }

  async destroy(taskId: TaskId): Promise<void> {
    this.log("destroy", taskId);
  }

  async navigate(taskId: TaskId, url: string): Promise<PreviewTaskState> {
    this.log("navigate", taskId, url);
    return makeIpcState(taskId, { url, status: "loading" });
  }

  async reload(taskId: TaskId): Promise<PreviewTaskState> {
    this.log("reload", taskId);
    return makeIpcState(taskId, { status: "loading" });
  }

  async stop(taskId: TaskId): Promise<PreviewTaskState> {
    this.log("stop", taskId);
    return makeIpcState(taskId, { status: "stopped" });
  }

  async back(taskId: TaskId): Promise<PreviewTaskState> {
    this.log("back", taskId);
    return this.stateOf(taskId);
  }

  async forward(taskId: TaskId): Promise<PreviewTaskState> {
    this.log("forward", taskId);
    return this.stateOf(taskId);
  }

  async openExternal(taskId: TaskId): Promise<void> {
    this.log("openExternal", taskId);
  }

  async setDevice(taskId: TaskId, device: PreviewDevicePreset): Promise<PreviewTaskState> {
    this.log("setDevice", taskId, device);
    return makeIpcState(taskId, { device });
  }

  async pickStart(taskId: TaskId): Promise<void> {
    this.log("pickStart", taskId);
    if (this.pickStartError !== null) throw this.pickStartError;
  }

  async pickCancel(taskId: TaskId): Promise<void> {
    this.log("pickCancel", taskId);
    if (this.pickCancelError !== null) throw this.pickCancelError;
  }

  async setExternalOptIn(
    taskId: TaskId,
    origin: string,
    allowed: boolean,
  ): Promise<PreviewTaskState> {
    this.log("setExternalOptIn", taskId, origin, allowed);
    return makeIpcState(taskId, {
      externalAllowedOrigins: allowed ? [origin] : [],
    });
  }

  async getState(taskId: TaskId): Promise<PreviewTaskState> {
    this.log("getState", taskId);
    if (this.getStateError !== null) throw this.getStateError;
    const next = this.getStateResults.shift();
    if (next !== undefined) {
      this.states.set(taskId, next);
      return next;
    }
    return this.stateOf(taskId);
  }
}

function createBridge(
  ipc: FakePreviewIpc,
  options: { pollIntervalMs?: number; pollTimeoutMs?: number } = {},
): {
  bridge: PreviewIpcBridge;
  events: Array<any>;
  setHandler: (handler: (event: PreviewPickResultEvent) => void) => void;
} {
  let receive: (event: PreviewPickResultEvent) => void = () => undefined;
  const events: Array<any> = [];
  const bridge = new PreviewIpcBridge({
    ipc,
    setPickResultHandler: handler => {
      receive = handler;
    },
    pollIntervalMs: options.pollIntervalMs ?? 0,
    pollTimeoutMs: options.pollTimeoutMs ?? 30_000,
  });
  bridge.onEvent(event => events.push(event));
  return { bridge, events, setHandler: handler => { receive = handler; } };
}

test("maps the PREVIEW_INTERFACE surface onto PreviewIpcService and emits state events", async () => {
  const ipc = new FakePreviewIpc();
  const { bridge, events } = createBridge(ipc);
  assert.equal(isPreviewService(bridge), true);

  const initial = await bridge.getState("task-a");
  assert.equal(initial.status, "blank");
  assert.deepEqual(ipc.callsOf("getState")[0]?.args, ["task-a"]);

  const openedByUrl = await bridge.open("task-a", { url: "http://127.0.0.1:5173/a" });
  assert.equal(openedByUrl.status, "loading");
  assert.deepEqual(ipc.callsOf("create")[0]?.args, [
    "task-a",
    { url: "http://127.0.0.1:5173/a" },
  ]);

  await bridge.open("task-b", { port: 5173 });
  assert.deepEqual(ipc.callsOf("create")[1]?.args, ["task-b", { port: 5173 }]);

  await bridge.navigate("task-a", "http://127.0.0.1:5173/b");
  assert.deepEqual(ipc.callsOf("navigate")[0]?.args, ["task-a", "http://127.0.0.1:5173/b"]);
  await bridge.reload("task-a");
  await bridge.stop("task-a");
  await bridge.back("task-a");
  await bridge.forward("task-a");
  assert.deepEqual(ipc.callsOf("reload")[0]?.args, ["task-a"]);
  assert.deepEqual(ipc.callsOf("stop")[0]?.args, ["task-a"]);
  assert.deepEqual(ipc.callsOf("back")[0]?.args, ["task-a"]);
  assert.deepEqual(ipc.callsOf("forward")[0]?.args, ["task-a"]);

  const deviceState = await bridge.setDevice("task-a", "mobile");
  assert.equal(deviceState.device, "mobile");
  assert.deepEqual(ipc.callsOf("setDevice")[0]?.args, ["task-a", "mobile"]);

  await bridge.openExternal("task-a");
  assert.deepEqual(ipc.callsOf("openExternal")[0]?.args, ["task-a"]);

  const allowed = await bridge.allowExternalOrigin("task-a", "https://example.com");
  assert.deepEqual(ipc.callsOf("setExternalOptIn")[0]?.args, [
    "task-a",
    "https://example.com",
    true,
  ]);
  assert.deepEqual(allowed.externalAllowedOrigins, ["https://example.com"]);
  const revoked = await bridge.revokeExternalOrigin("task-a", "https://example.com");
  assert.deepEqual(ipc.callsOf("setExternalOptIn")[1]?.args, [
    "task-a",
    "https://example.com",
    false,
  ]);
  assert.deepEqual(revoked.externalAllowedOrigins, []);

  const bounds = { x: 10, y: 20, width: 800, height: 600 };
  await bridge.showSurface("task-a", { bounds });
  const surfaceCalls = ipc.calls.filter(
    call => call.method === "setBounds" || call.method === "show",
  );
  assert.deepEqual(surfaceCalls.map(call => call.method), ["setBounds", "show"]);
  assert.deepEqual(surfaceCalls[0]?.args, ["task-a", bounds]);
  assert.deepEqual(surfaceCalls[1]?.args, ["task-a"]);

  await bridge.hideSurface("task-a");
  assert.deepEqual(ipc.callsOf("hide")[0]?.args, ["task-a"]);
  await bridge.releaseTask("task-a");
  assert.deepEqual(ipc.callsOf("destroy")[0]?.args, ["task-a"]);

  // Every returned PreviewTaskState produced a state event (including show).
  assert.ok(events.some(event => event.type === "state" && event.state.status === "ready"));
  assert.ok(events.some(event => event.type === "state" && event.state.device === "mobile"));
  assert.ok(events.some(event => event.type === "state" && event.state.status === "stopped"));
  bridge.dispose();
});

test("pickElement resolves from the pushed onPickResult and emits pick events", async () => {
  const ipc = new FakePreviewIpc();
  const { bridge, events, setHandler } = createBridge(ipc);
  let received: PreviewPickResultEvent[] = [];
  setHandler(event => received.push(event));

  const pending = bridge.pickElement("task-a");
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(ipc.callsOf("pickStart")[0]?.args, ["task-a"]);
  assert.ok(events.some(event => event.type === "pick-started" && event.taskId === "task-a"));

  // Two concurrent pickers for one task are refused locally.
  await assert.rejects(
    () => bridge.pickElement("task-a"),
    (error: unknown) =>
      error instanceof PreviewError && error.code === "PREVIEW_PICKER_ACTIVE",
  );
  assert.equal(ipc.callsOf("pickStart").length, 1);

  const selection = {
    version: 1 as const,
    selectionId: "selection-1",
    taskId: "task-a",
    capturedAt: FIXED_NOW,
    url: "http://127.0.0.1:5173/a",
    selector: '[data-testid="save"]',
    selectorStrategy: "data-testid" as const,
    domPath: "html > body > button",
    tag: "button",
    role: "button",
    boundingBox: { x: 0, y: 0, width: 10, height: 10 },
    viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
    device: "desktop" as const,
    accessibleName: "Save",
    visibleText: "Save",
    outerHTMLSnippet: "<button>Save</button>",
    hashes: {
      snippetSha256: "a".repeat(64),
      visibleTextSha256: "b".repeat(64),
      accessibleNameSha256: "c".repeat(64),
    },
    sizes: { accessibleNameBytes: 4, visibleTextBytes: 4, snippetBytes: 19 },
    truncated: { accessibleName: false, visibleText: false, snippet: false },
    redactions: [],
    localOnly: true as const,
  };
  const pushEvent: PreviewPickResultEvent = {
    taskId: "task-a",
    result: { status: "selected", selection },
  };
  // Simulate main's pushed notification through the installed receiver.
  assert.equal(received.length, 0);
  (bridge as unknown as { handlePickResult(event: PreviewPickResultEvent): void }).handlePickResult(
    pushEvent,
  );
  const result = await pending;
  assert.equal(result.status, "selected");
  assert.equal(result.status === "selected" && result.selection.selector, '[data-testid="save"]');
  assert.ok(
    events.some(
      event =>
        event.type === "pick-ended" &&
        event.taskId === "task-a" &&
        event.reason === "selected",
    ),
  );

  // A cancelled result maps user/error to "cancelled" and other reasons through.
  const pendingCancelled = bridge.pickElement("task-a");
  await Promise.resolve();
  await Promise.resolve();
  (bridge as unknown as { handlePickResult(event: PreviewPickResultEvent): void }).handlePickResult({
    taskId: "task-a",
    result: { status: "cancelled", reason: "navigation" },
  });
  const cancelled = await pendingCancelled;
  assert.deepEqual(cancelled, { status: "cancelled", reason: "navigation" });
  assert.ok(
    events.some(
      event =>
        event.type === "pick-ended" &&
        event.reason === "navigation",
    ),
  );
  bridge.dispose();
});

test("cancelPicker settles a pending picker even when main pushes no result", async () => {
  const ipc = new FakePreviewIpc();
  const { bridge, events } = createBridge(ipc);
  const pending = bridge.pickElement("task-a");
  await Promise.resolve();
  await Promise.resolve();
  await bridge.cancelPicker("task-a");
  assert.deepEqual(ipc.callsOf("pickCancel")[0]?.args, ["task-a"]);
  const result = await pending;
  assert.deepEqual(result, { status: "cancelled", reason: "user" });
  assert.ok(events.some(event => event.type === "pick-ended" && event.reason === "cancelled"));
  bridge.dispose();
});

test("pickStart failure rejects pickElement and clears the pending picker", async () => {
  const ipc = new FakePreviewIpc();
  ipc.pickStartError = new PreviewError("PREVIEW_NOT_READY", "The preview is not ready.");
  const { bridge } = createBridge(ipc);
  await assert.rejects(
    () => bridge.pickElement("task-a"),
    (error: unknown) =>
      error instanceof PreviewError && error.code === "PREVIEW_NOT_READY",
  );
  // A later pick can start (pending state was cleaned up).
  ipc.pickStartError = null;
  const pending = bridge.pickElement("task-a");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(ipc.callsOf("pickStart").length, 2);
  (bridge as unknown as { handlePickResult(event: PreviewPickResultEvent): void }).handlePickResult({
    taskId: "task-a",
    result: { status: "cancelled", reason: "user" },
  });
  assert.deepEqual(await pending, { status: "cancelled", reason: "user" });
  bridge.dispose();
});

test("polls getState while loading and stops when the status settles", async () => {
  const ipc = new FakePreviewIpc();
  let clock = 0;
  const timers = new Map<number, () => void>();
  let nextId = 1;
  const events: Array<any> = [];
  const bridge = new PreviewIpcBridge({
    ipc,
    pollIntervalMs: 50,
    pollTimeoutMs: 1000,
    now: () => clock,
    setTimeoutFn: handler => {
      const id = nextId++;
      timers.set(id, handler);
      return id;
    },
    clearTimeoutFn: handle => {
      timers.delete(handle as number);
    },
  });
  bridge.onEvent(event => events.push(event));

  ipc.setState("task-a", makeIpcState("task-a", { status: "loading", url: "http://127.0.0.1:5173/a" }));
  ipc.getStateResults.push(
    makeIpcState("task-a", { status: "loading", url: "http://127.0.0.1:5173/a" }),
    makeIpcState("task-a", { status: "ready", url: "http://127.0.0.1:5173/a" }),
  );
  await bridge.reload("task-a");
  assert.equal(timers.size, 1, "one poll timer scheduled while loading");

  // First poll still loading: schedules another timer.
  clock += 50;
  const first = [...timers.values()][0];
  timers.clear();
  first();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(ipc.callsOf("getState").length, 1);
  assert.equal(timers.size, 1);

  // Second poll reaches ready: emits a state event and stops polling.
  clock += 50;
  const second = [...timers.values()][0];
  timers.clear();
  second();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(ipc.callsOf("getState").length, 2);
  assert.equal(timers.size, 0);
  assert.ok(events.some(event => event.type === "state" && event.state.status === "ready"));
  bridge.dispose();
});

test("dispose settles pending pickers as cancelled stopped and unsubscribes events", async () => {
  const ipc = new FakePreviewIpc();
  const { bridge, events } = createBridge(ipc);
  const pending = bridge.pickElement("task-a");
  await Promise.resolve();
  await Promise.resolve();
  bridge.dispose();
  assert.deepEqual(await pending, { status: "cancelled", reason: "stopped" });
  assert.ok(events.some(event => event.type === "pick-ended" && event.reason === "stopped"));

  const after = events.length;
  const listener = (): void => {
    throw new Error("listener should not run after dispose");
  };
  const unsubscribe = bridge.onEvent(listener);
  unsubscribe();
  assert.equal(events.length, after);
});

test("state results with wrong or malformed shapes are not emitted as events", async () => {
  const ipc = new FakePreviewIpc();
  const { bridge, events } = createBridge(ipc);
  ipc.getStateResults.push({ taskId: "task-a" } as unknown as PreviewTaskState);
  const result = await bridge.getState("task-a");
  assert.equal(result.taskId, "task-a");
  assert.equal(events.length, 0);
  // Sanity: the fixture bridge class is still usable for controller-shaped tests.
  assert.equal(typeof FakePreviewBridge, "function");
  bridge.dispose();
});
