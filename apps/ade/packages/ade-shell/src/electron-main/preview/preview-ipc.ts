/**
 * Typed preview IPC service exposed from Electron main to the trusted Theia
 * renderer over the existing Theia Electron IPC RPC channel
 * (`ElectronConnectionHandler` <-> `ElectronIpcConnectionProvider`).
 *
 * The renderer creates a proxy with its own client target:
 *
 *   ElectronIpcConnectionProvider.createProxy<PreviewIpcService>(
 *     container, PREVIEW_IPC_PATH, { onPickResult: event => ... })
 *
 * Every connection gets a per-session facade so picker results are delivered
 * only to the renderer that started the picker. Main never exposes this API
 * to preview pages (no preload on preview WebContentsViews).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { app } from "electron";
import { ElectronSecurityToken } from "@theia/core/lib/electron-common/electron-token";
import type {
  PreviewIpcClient,
  PreviewIpcService,
  PreviewOpenInput,
  PreviewPickResultEvent,
  PreviewRect,
  PreviewTaskState,
  PreviewDevicePreset,
  TaskId,
} from "../../common/preview";
import { previewError } from "../../common/preview";
import { deriveProjectId } from "../../node/project-store";
import { ElectronPreviewPort } from "./electron-adapter";
import type { PreviewElectronPort, PreviewWindowLike } from "./electron-port";
import { PreviewManager } from "./preview-manager";
import { PreviewStateStore } from "./state-store";

export function resolvePreviewStateDir(): string {
  return (
    process.env.VIOLETTE_STATE_DIR ??
    path.join(app.getPath("userData"), "violette")
  );
}

export function resolvePreviewProjectId(stateDir: string): string {
  try {
    const raw = fs.readFileSync(path.join(stateDir, "last-project.json"), "utf8");
    const parsed = JSON.parse(raw) as { root?: unknown };
    if (typeof parsed.root === "string" && path.isAbsolute(parsed.root)) {
      const root = fs.existsSync(parsed.root)
        ? fs.realpathSync.native(parsed.root)
        : parsed.root;
      return deriveProjectId(path.basename(root) || root, root);
    }
  } catch {
    // No project opened yet; preview state is stored under a neutral key.
  }
  return "unopened";
}

/**
 * Per-connection sender binding. When `sender` is supplied (the Electron
 * WebContents of the app window's main frame), every preview IPC call resolves
 * and validates that sender's owning application window and scopes view
 * operations to it. Connections without a sender retain the legacy focused-host
 * window resolution for direct tests/early wiring.
 */
export interface PreviewIpcConnectionOptions {
  sender?: unknown;
  senderFrame?: unknown;
  resolveSenderWindow?: (sender: unknown, senderFrame?: unknown) => PreviewWindowLike | null;
}

export interface PreviewIpcServerOptions {
  port?: PreviewElectronPort;
  resolveSenderWindow?: (sender: unknown, senderFrame?: unknown) => PreviewWindowLike | null;
}

export class PreviewIpcServer {
  protected manager: PreviewManager | null = null;
  protected managerPromise: Promise<PreviewManager> | null = null;
  protected port: PreviewElectronPort | null;
  protected readonly options: PreviewIpcServerOptions;

  constructor(options: PreviewIpcServerOptions = {}) {
    this.options = options;
    this.port = options.port ?? null;
  }

  async getManager(): Promise<PreviewManager> {
    if (this.manager !== null) return this.manager;
    if (this.managerPromise === null) {
      this.managerPromise = this.createManager().finally(() => {
        this.managerPromise = null;
      });
    }
    return this.managerPromise;
  }

  protected async createManager(): Promise<PreviewManager> {
    const stateDir = resolvePreviewStateDir();
    const projectId = resolvePreviewProjectId(stateDir);
    let stateStore: PreviewStateStore | null = null;
    try {
      stateStore = new PreviewStateStore({ stateDir, projectId });
    } catch {
      stateStore = null;
    }
    const extraSecrets: string[] = [];
    const tokenHolder = (globalThis as unknown as Record<string, unknown>)[ElectronSecurityToken];
    if (
      typeof tokenHolder === "object" &&
      tokenHolder !== null &&
      typeof (tokenHolder as { value?: unknown }).value === "string"
    ) {
      extraSecrets.push((tokenHolder as { value: string }).value);
    }
    const port: PreviewElectronPort = this.options.port ?? new ElectronPreviewPort();
    this.port = port;
    const manager = new PreviewManager({
      port,
      projectId,
      stateStore,
      extraSecrets,
    });
    this.manager = manager;
    app.once("before-quit", () => {
      void manager.shutdown().catch(() => undefined);
    });
    return manager;
  }

  protected resolveSenderWindow(
    options: PreviewIpcConnectionOptions,
    sender: unknown,
    senderFrame: unknown,
  ): PreviewWindowLike | null {
    const resolver =
      options.resolveSenderWindow ??
      this.options.resolveSenderWindow ??
      ((candidate: unknown, frame?: unknown) =>
        this.port?.resolveWindowForSender?.(candidate, frame) ?? null);
    try {
      const window = resolver(sender, senderFrame);
      if (window === null || window === undefined) return null;
      if (window.isDestroyed?.() === true) return null;
      return window;
    } catch {
      return null;
    }
  }

  connect(
    client: PreviewIpcClient,
    connection: PreviewIpcConnectionOptions = {},
  ): PreviewIpcService {
    const deliver = (event: PreviewPickResultEvent): void => {
      try {
        void Promise.resolve(client.onPickResult(event)).catch(() => undefined);
      } catch {
        // The renderer connection may have closed.
      }
    };
    const manager = (): Promise<PreviewManager> => this.getManager();
    const hasSender = Object.prototype.hasOwnProperty.call(connection, "sender");
    const resolveCallWindow = async (): Promise<PreviewWindowLike | undefined> => {
      // Always ensure the manager (and real port) exists first so the sender
      // can be resolved against the live window list.
      await manager();
      if (!hasSender) return undefined;
      const window = this.resolveSenderWindow(connection, connection.sender, connection.senderFrame);
      if (window === null) {
        throw previewError(
          "PREVIEW_NOT_READY",
          "The preview IPC sender is not a valid application window.",
          true,
        );
      }
      return window;
    };
    return {
      create: async (taskId: TaskId, input?: PreviewOpenInput | null): Promise<PreviewTaskState> => {
        const window = await resolveCallWindow();
        const m = await manager();
        return m.create(taskId, (input ?? null) as { url?: string; port?: number } | null, window);
      },
      setBounds: async (taskId: TaskId, rect: PreviewRect): Promise<void> => {
        const window = await resolveCallWindow();
        await (await manager()).setBounds(taskId, rect, window);
      },
      show: async (taskId: TaskId): Promise<PreviewTaskState> => {
        const window = await resolveCallWindow();
        return (await manager()).show(taskId, window);
      },
      hide: async (taskId: TaskId): Promise<void> => {
        const window = await resolveCallWindow();
        await (await manager()).hide(taskId, window);
      },
      destroy: async (taskId: TaskId): Promise<void> => {
        await resolveCallWindow();
        await (await manager()).destroy(taskId);
      },
      navigate: async (taskId: TaskId, url: string): Promise<PreviewTaskState> => {
        const window = await resolveCallWindow();
        return (await manager()).navigate(taskId, url, window);
      },
      reload: async (taskId: TaskId): Promise<PreviewTaskState> => {
        const window = await resolveCallWindow();
        return (await manager()).reload(taskId, window);
      },
      stop: async (taskId: TaskId): Promise<PreviewTaskState> => {
        const window = await resolveCallWindow();
        return (await manager()).stop(taskId, window);
      },
      back: async (taskId: TaskId): Promise<PreviewTaskState> => {
        const window = await resolveCallWindow();
        return (await manager()).back(taskId, window);
      },
      forward: async (taskId: TaskId): Promise<PreviewTaskState> => {
        const window = await resolveCallWindow();
        return (await manager()).forward(taskId, window);
      },
      openExternal: async (taskId: TaskId): Promise<void> => {
        const window = await resolveCallWindow();
        await (await manager()).openExternal(taskId, window);
      },
      setDevice: async (
        taskId: TaskId,
        device: PreviewDevicePreset,
      ): Promise<PreviewTaskState> => {
        const window = await resolveCallWindow();
        return (await manager()).setDevice(taskId, device, window);
      },
      pickStart: async (taskId: TaskId): Promise<void> => {
        const window = await resolveCallWindow();
        return (await manager()).pickStart(taskId, deliver, window);
      },
      pickCancel: async (taskId: TaskId): Promise<void> => {
        const window = await resolveCallWindow();
        await (await manager()).pickCancel(taskId, window);
      },
      setExternalOptIn: async (
        taskId: TaskId,
        origin: string,
        allowed: boolean,
      ): Promise<PreviewTaskState> => {
        await resolveCallWindow();
        return (await manager()).setExternalOptIn(taskId, origin, allowed);
      },
      getState: async (taskId: TaskId): Promise<PreviewTaskState> => {
        await resolveCallWindow();
        return (await manager()).getState(taskId);
      },
    };
  }

  /** Convenience for a bridge that validated `sender` from Electron IPC. */
  connectFromSender(
    client: PreviewIpcClient,
    sender: unknown,
    senderFrame?: unknown,
  ): PreviewIpcService {
    return this.connect(client, { sender, senderFrame });
  }

  async shutdown(): Promise<void> {
    if (this.manager !== null) {
      await this.manager.shutdown();
      this.manager = null;
    }
  }
}
