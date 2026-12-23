/**
 * Theia wiring for the multi-task UI.
 *
 * Probes the shell backend for the documented multi-task state shape; if
 * present, switches the runtime client into multi-task mode, constructs one
 * `MultiTaskUiController` for this window, wires per-task event delivery and
 * emits sanitized notifications through Theia's MessageService. If the backend
 * is still the single-task walking skeleton, the existing legacy console is
 * kept unchanged.
 */
import { inject, injectable, optional } from "inversify";
import { MessageService } from "@theia/core/lib/common/message-service";
import { AdeRuntimeClient } from "./client";
import { MultiTaskUiController } from "./task-ui-controller";
import { PreviewBridgeProvider } from "./preview/theia-bridge";
import { resolvePreviewBridge, type PreviewService } from "./preview/types";
import type {
  AdeMultiTaskService,
  TaskNotification,
} from "../common/tasks";
import {
  isMultiTaskShellState,
  sanitizeFailureReason,
  taskNotificationMessage,
} from "../common/task-view-model";

export type ShellUiMode = "probing" | "multi" | "legacy" | "error";

@injectable()
export class MultiTaskUiService {
  protected modeInternal: ShellUiMode = "probing";
  protected controllerInternal: MultiTaskUiController | null = null;
  protected initPromise: Promise<ShellUiMode> | null = null;
  protected readonly listeners = new Set<() => void>();
  protected observerDisposable: { dispose(): void } | null = null;
  protected focusDisposer: (() => void) | null = null;
  protected errorInternal: string | null = null;
  protected previewBridgeCache: PreviewService | null | undefined = undefined;

  constructor(
    @inject(AdeRuntimeClient) protected readonly client: AdeRuntimeClient,
    @inject(MessageService) protected readonly messages: MessageService,
    @optional()
    @inject(PreviewBridgeProvider)
    protected readonly previewBridgeProvider?: PreviewBridgeProvider,
  ) {}

  get mode(): ShellUiMode {
    return this.modeInternal;
  }

  get controller(): MultiTaskUiController | null {
    return this.controllerInternal;
  }

  /**
   * PreviewService for this window: existing preload global, else the
   * renderer-side Theia Electron IPC adapter (Electron apps), else null.
   */
  get previewBridge(): PreviewService | null {
    if (this.previewBridgeCache === undefined) {
      this.previewBridgeCache =
        this.previewBridgeProvider !== undefined
          ? this.previewBridgeProvider.createBridge()
          : resolvePreviewBridge();
    }
    return this.previewBridgeCache;
  }

  get error(): string | null {
    return this.errorInternal;
  }

  onChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  initialize(): Promise<ShellUiMode> {
    if (this.modeInternal === "multi" || this.modeInternal === "legacy") {
      return Promise.resolve(this.modeInternal);
    }
    if (this.initPromise !== null) return this.initPromise;
    this.initPromise = this.doInitialize().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  protected async doInitialize(): Promise<ShellUiMode> {
    const probe = await this.resolveService();
    if (probe.kind === "multi") {
      this.client.setMultiTaskMode(true);
      // Notifications are delivered by the backend supervisor as sanitized
      // TaskNotification values through this client's delivery callback; the
      // controller still keeps its bounded sanitized notification log.
      const controller = new MultiTaskUiController({
        service: probe.service,
      });
      this.controllerInternal = controller;
      this.observerDisposable?.dispose();
      this.observerDisposable = this.client.addTaskEventObserver({
        taskEvent: (taskId, event) => {
          this.controllerInternal?.deliverTaskEvent(taskId, event);
        },
        taskStream: (taskId, frame) => {
          this.controllerInternal?.deliverTaskStream(taskId, frame);
        },
        taskNotification: notification => {
          this.notify(notification);
        },
        stateChanged: () => {
          void this.controllerInternal?.refresh().catch(() => undefined);
        },
      });
      this.attachFocusReporting();
      await controller.initialize();
      const routeTask = readQuery("violetteTask");
      if (
        routeTask !== null &&
        controller.state?.tasks.some(task => task.record.taskId === routeTask) === true &&
        controller.selectedTaskId !== routeTask
      ) {
        await controller.selectTask(routeTask);
      }
      this.modeInternal = "multi";
      this.errorInternal = null;
      this.client.markMultiTaskProbeComplete();
      this.emit();
      return "multi";
    }
    if (probe.kind === "legacy") {
      this.modeInternal = "legacy";
      this.errorInternal = null;
      this.client.markMultiTaskProbeComplete();
      this.emit();
      return "legacy";
    }
    this.modeInternal = "error";
    this.errorInternal = `Multi-task shell unavailable: ${probe.message}`;
    this.client.markMultiTaskProbeComplete();
    this.emit();
    return "error";
  }

  protected async resolveService(): Promise<
    | { kind: "multi"; service: AdeMultiTaskService }
    | { kind: "legacy" }
    | { kind: "error"; message: string }
  > {
    // The documented multi-task RPC surface is exposed on the existing shell
    // service path/proxy. Reusing `client.backend` avoids opening a second
    // channel for the same path. Legacy backends answer getState with the
    // single-task ShellState shape (no `tasks` array).
    const service = this.client.backend as unknown as AdeMultiTaskService & {
      getState(): Promise<unknown>;
    };
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const state = await service.getState();
        if (isMultiTaskShellState(state)) {
          return { kind: "multi", service };
        }
        return { kind: "legacy" };
      } catch (error) {
        lastError = error;
      }
      await delay(250);
    }
    return {
      kind: "error",
      message: sanitizeFailureReason(
        lastError ?? "The shell backend did not become ready.",
      ),
    };
  }

  async refresh(): Promise<void> {
    if (this.controllerInternal !== null) {
      await this.controllerInternal.refresh();
    }
  }

  protected notify(notification: TaskNotification): void {
    const message = taskNotificationMessage(notification);
    try {
      const pending =
        notification.kind === "run_finished"
          ? this.messages.info(message)
          : this.messages.warn(message);
      void Promise.resolve(pending).catch(() => undefined);
    } catch {
      // A notification failure must never affect event routing.
    }
  }

  /**
   * Report window focus to the backend so supervisor notification suppression
   * applies only while the focused window shows that task.
   */
  protected attachFocusReporting(): void {
    if (this.focusDisposer !== null || typeof window === "undefined") return;
    const report = (): void => {
      const focused =
        typeof document !== "undefined" && typeof document.hasFocus === "function"
          ? document.hasFocus()
          : true;
      this.client.reportWindowFocus(focused);
    };
    window.addEventListener("focus", report);
    window.addEventListener("blur", report);
    this.focusDisposer = () => {
      window.removeEventListener("focus", report);
      window.removeEventListener("blur", report);
    };
    report();
  }

  protected emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Listener failures are isolated.
      }
    }
  }

  dispose(): void {
    const bridge = this.previewBridgeCache;
    if (bridge !== null && bridge !== undefined) {
      const disposable = bridge as { dispose?: unknown };
      if (typeof disposable.dispose === "function") {
        try {
          (disposable.dispose as () => void).call(bridge);
        } catch {
          // Bridge disposal is best-effort.
        }
      }
    }
    this.previewBridgeCache = undefined;
    this.observerDisposable?.dispose();
    this.observerDisposable = null;
    this.focusDisposer?.();
    this.focusDisposer = null;
    this.controllerInternal?.dispose();
    this.controllerInternal = null;
    this.listeners.clear();
  }
}

function readQuery(name: string): string | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get(name);
  return value === null || value.length === 0 ? null : value;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
