/**
 * Renderer-side adapter between the PREVIEW_INTERFACE `PreviewService`
 * consumed by the UI controller and the Electron-main preview IPC surface
 * (`PreviewIpcService` on `/services/violette/preview`).
 *
 * This module is intentionally free of Theia/Electron/DOM imports so the
 * mapping can be unit-tested with a fake IPC transport. The Theia wiring that
 * creates the IPC proxy lives in `theia-bridge.ts`.
 *
 * Mapping notes:
 *  - The owning BrowserWindow is implicit in the IPC sender; no window id is
 *    carried on this surface.
 *  - `open` -> `create`, `showSurface` -> `setBounds` then `show`,
 *    `hideSurface` -> `hide`, `releaseTask` -> `destroy`,
 *    `allowExternalOrigin`/`revokeExternalOrigin` -> `setExternalOptIn`.
 *  - `pickElement` registers a pending picker for the task, calls `pickStart`,
 *    and resolves from the pushed `onPickResult` notification (or a local
 *    cancellation fallback when `pickCancel` completes without a push).
 *  - State events are synthesized from every returned `PreviewTaskState`;
 *    while a task is `loading`, the adapter polls `getState` until the status
 *    changes (bounded timeout). This keeps the UI updated on navigation
 *    transitions without requiring a main-process event channel.
 */
import type {
  PreviewIpcService,
  PreviewPickResultEvent,
  PreviewPickCancelReason as IpcPickCancelReason,
} from "../../common/preview";
import { PreviewError } from "../../common/preview-attachment";
import {
  isPreviewTaskState,
  type PreviewDevicePreset,
  type PreviewEvent,
  type PreviewOpenInput,
  type PreviewPickResult,
  type PreviewService,
  type PreviewTaskState,
} from "./types";

/** Pick result reason -> PREVIEW_INTERFACE `pick-ended` event reason. */
function pickEndedReason(result: PreviewPickResult): "selected" | "cancelled" | "navigation" | "task_changed" | "stopped" | "blocked" {
  if (result.status === "selected") return "selected";
  const reason: IpcPickCancelReason = result.reason;
  if (reason === "user" || reason === "error") return "cancelled";
  return reason;
}

interface PendingPick {
  resolve: (result: PreviewPickResult) => void;
}

export interface PreviewIpcBridgeOptions {
  ipc: PreviewIpcService;
  /**
   * Hook to install the pushed pick-result receiver on the IPC client target.
   * Optional for tests that invoke `handlePickResult` directly.
   */
  setPickResultHandler?: (
    handler: (event: PreviewPickResultEvent) => void,
  ) => (() => void) | void;
  /** Polling interval for `loading` states; 0 disables polling. */
  pollIntervalMs?: number;
  /** Maximum time to poll one loading transition before giving up. */
  pollTimeoutMs?: number;
  now?: () => number;
  setTimeoutFn?: (handler: () => void, timeoutMs: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_POLL_TIMEOUT_MS = 30_000;

export class PreviewIpcBridge implements PreviewService {
  protected readonly ipc: PreviewIpcService;
  protected readonly listeners = new Set<(event: PreviewEvent) => void>();
  protected readonly pendingPicks = new Map<string, PendingPick>();
  protected readonly pollTimers = new Map<string, unknown>();
  protected readonly pollStarted = new Map<string, number>();
  protected readonly pollIntervalMs: number;
  protected readonly pollTimeoutMs: number;
  protected readonly now: () => number;
  protected readonly setTimeoutFn: (handler: () => void, timeoutMs: number) => unknown;
  protected readonly clearTimeoutFn: (handle: unknown) => void;
  protected readonly pickHandlerDisposer: (() => void) | null = null;
  protected disposed = false;

  constructor(options: PreviewIpcBridgeOptions) {
    this.ipc = options.ipc;
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.pollTimeoutMs = Math.max(
      1,
      options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS,
    );
    this.now = options.now ?? (() => Date.now());
    this.setTimeoutFn =
      options.setTimeoutFn ??
      ((handler, timeoutMs) => setTimeout(handler, timeoutMs) as unknown);
    this.clearTimeoutFn =
      options.clearTimeoutFn ??
      (handle => {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      });
    if (options.setPickResultHandler !== undefined) {
      const disposer = options.setPickResultHandler(event => {
        this.handlePickResult(event);
      });
      if (typeof disposer === "function") {
        this.pickHandlerDisposer = disposer;
      }
    }
  }

  // -- PreviewService -------------------------------------------------------

  async getState(taskId: string): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.getState(taskId));
  }

  async open(taskId: string, input: PreviewOpenInput): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.create(taskId, input));
  }

  async navigate(taskId: string, url: string): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.navigate(taskId, url));
  }

  async reload(taskId: string): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.reload(taskId));
  }

  async stop(taskId: string): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.stop(taskId));
  }

  async back(taskId: string): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.back(taskId));
  }

  async forward(taskId: string): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.forward(taskId));
  }

  async setDevice(
    taskId: string,
    device: PreviewDevicePreset,
  ): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.setDevice(taskId, device));
  }

  async openExternal(taskId: string): Promise<void> {
    await this.ipc.openExternal(taskId);
  }

  async allowExternalOrigin(
    taskId: string,
    origin: string,
  ): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.setExternalOptIn(taskId, origin, true));
  }

  async revokeExternalOrigin(
    taskId: string,
    origin: string,
  ): Promise<PreviewTaskState> {
    return this.publishState(await this.ipc.setExternalOptIn(taskId, origin, false));
  }

  pickElement(taskId: string): Promise<PreviewPickResult> {
    if (this.disposed) {
      return Promise.reject(
        new PreviewError("PREVIEW_NOT_READY", "The preview bridge is disposed."),
      );
    }
    if (this.pendingPicks.has(taskId)) {
      return Promise.reject(
        new PreviewError(
          "PREVIEW_PICKER_ACTIVE",
          "An element picker is already active for this task.",
        ),
      );
    }
    return new Promise<PreviewPickResult>((resolve, reject) => {
      const pending: PendingPick = { resolve };
      this.pendingPicks.set(taskId, pending);
      void (async () => {
        try {
          await this.ipc.pickStart(taskId);
        } catch (error) {
          if (this.pendingPicks.get(taskId) === pending) {
            this.pendingPicks.delete(taskId);
          }
          reject(error);
          return;
        }
        if (this.pendingPicks.get(taskId) !== pending) return;
        this.emit({ type: "pick-started", taskId });
      })();
    });
  }

  async cancelPicker(taskId: string): Promise<void> {
    await this.ipc.pickCancel(taskId);
    // If main did not push a result (for example a concurrent cancel already
    // resolved it, or no picker was active), settle locally so pickElement
    // cannot hang.
    if (this.pendingPicks.has(taskId)) {
      this.settlePick(taskId, { status: "cancelled", reason: "user" });
    }
  }

  async showSurface(
    taskId: string,
    binding: { bounds: { x: number; y: number; width: number; height: number } },
  ): Promise<void> {
    await this.ipc.setBounds(taskId, {
      x: binding.bounds.x,
      y: binding.bounds.y,
      width: binding.bounds.width,
      height: binding.bounds.height,
    });
    const state = await this.ipc.show(taskId);
    this.publishState(state);
  }

  async hideSurface(taskId: string): Promise<void> {
    await this.ipc.hide(taskId);
  }

  async releaseTask(taskId: string): Promise<void> {
    try {
      await this.ipc.destroy(taskId);
    } finally {
      this.stopPoll(taskId);
      if (this.pendingPicks.has(taskId)) {
        this.settlePick(taskId, { status: "cancelled", reason: "stopped" });
      }
    }
  }

  onEvent(listener: (event: PreviewEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // -- Pushed events --------------------------------------------------------

  /** Called by the IPC client target when main pushes a picker result. */
  handlePickResult(event: PreviewPickResultEvent): void {
    if (
      this.disposed ||
      event === null ||
      typeof event !== "object" ||
      typeof event.taskId !== "string" ||
      event.result === null ||
      typeof event.result !== "object"
    ) {
      return;
    }
    const { status } = event.result;
    if (status !== "selected" && status !== "cancelled") return;
    this.settlePick(event.taskId, event.result);
  }

  /** Stop polling/listeners and settle any pending picker locally. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.pickHandlerDisposer?.();
    } catch {
      // Ignore unsubscribe failures.
    }
    for (const taskId of [...this.pollTimers.keys()]) {
      this.stopPoll(taskId);
    }
    for (const taskId of [...this.pendingPicks.keys()]) {
      this.settlePick(taskId, { status: "cancelled", reason: "stopped" });
    }
    this.listeners.clear();
  }

  // -- Internals ------------------------------------------------------------

  protected settlePick(taskId: string, result: PreviewPickResult): void {
    const pending = this.pendingPicks.get(taskId);
    if (pending === undefined) return;
    this.pendingPicks.delete(taskId);
    pending.resolve(result);
    this.emit({ type: "pick-ended", taskId, reason: pickEndedReason(result) });
  }

  protected publishState(state: PreviewTaskState): PreviewTaskState {
    if (isPreviewTaskState(state)) {
      this.emit({ type: "state", state });
      if (state.status === "loading") {
        this.schedulePoll(state.taskId);
      } else {
        this.stopPoll(state.taskId);
      }
    }
    return state;
  }

  protected schedulePoll(taskId: string): void {
    if (this.pollIntervalMs <= 0 || this.disposed) return;
    if (this.pollTimers.has(taskId)) return;
    const now = this.now();
    const started = this.pollStarted.get(taskId);
    if (started === undefined) {
      this.pollStarted.set(taskId, now);
    } else if (now - started >= this.pollTimeoutMs) {
      this.pollStarted.delete(taskId);
      return;
    }
    const handle = this.setTimeoutFn(() => {
      this.pollTimers.delete(taskId);
      void this.pollOnce(taskId);
    }, this.pollIntervalMs);
    this.pollTimers.set(taskId, handle);
  }

  protected async pollOnce(taskId: string): Promise<void> {
    if (this.disposed) return;
    try {
      const state = await this.ipc.getState(taskId);
      if (this.disposed) return;
      this.publishState(state);
    } catch {
      // Stop polling on transport/task errors; the user can retry explicitly.
      this.stopPoll(taskId);
    }
  }

  protected stopPoll(taskId: string): void {
    const handle = this.pollTimers.get(taskId);
    if (handle !== undefined) {
      this.pollTimers.delete(taskId);
      try {
        this.clearTimeoutFn(handle);
      } catch {
        // Ignore timer cleanup failures.
      }
    }
    this.pollStarted.delete(taskId);
  }

  protected emit(event: PreviewEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Listener failures are isolated from the adapter.
      }
    }
  }
}
