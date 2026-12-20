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
import { deriveProjectId } from "../../node/project-store";
import { ElectronPreviewPort } from "./electron-adapter";
import { PreviewManager } from "./preview-manager";
import { PreviewStateStore } from "./state-store";

export function resolvePreviewStateDir(): string {
  return (
    process.env.NOVAADE_STATE_DIR ??
    path.join(app.getPath("userData"), "novaade")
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

export class PreviewIpcServer {
  protected manager: PreviewManager | null = null;
  protected managerPromise: Promise<PreviewManager> | null = null;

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
    const manager = new PreviewManager({
      port: new ElectronPreviewPort(),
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

  connect(client: PreviewIpcClient): PreviewIpcService {
    const deliver = (event: PreviewPickResultEvent): void => {
      try {
        void Promise.resolve(client.onPickResult(event)).catch(() => undefined);
      } catch {
        // The renderer connection may have closed.
      }
    };
    const manager = (): Promise<PreviewManager> => this.getManager();
    return {
      create: async (taskId: TaskId, input?: PreviewOpenInput | null): Promise<PreviewTaskState> => {
        const m = await manager();
        return m.create(taskId, (input ?? null) as { url?: string; port?: number } | null);
      },
      setBounds: async (taskId: TaskId, rect: PreviewRect): Promise<void> => {
        await (await manager()).setBounds(taskId, rect);
      },
      show: async (taskId: TaskId): Promise<PreviewTaskState> => {
        return (await manager()).show(taskId);
      },
      hide: async (taskId: TaskId): Promise<void> => {
        await (await manager()).hide(taskId);
      },
      destroy: async (taskId: TaskId): Promise<void> => {
        await (await manager()).destroy(taskId);
      },
      navigate: async (taskId: TaskId, url: string): Promise<PreviewTaskState> => {
        return (await manager()).navigate(taskId, url);
      },
      reload: async (taskId: TaskId): Promise<PreviewTaskState> => {
        return (await manager()).reload(taskId);
      },
      stop: async (taskId: TaskId): Promise<PreviewTaskState> => {
        return (await manager()).stop(taskId);
      },
      back: async (taskId: TaskId): Promise<PreviewTaskState> => {
        return (await manager()).back(taskId);
      },
      forward: async (taskId: TaskId): Promise<PreviewTaskState> => {
        return (await manager()).forward(taskId);
      },
      openExternal: async (taskId: TaskId): Promise<void> => {
        await (await manager()).openExternal(taskId);
      },
      setDevice: async (
        taskId: TaskId,
        device: PreviewDevicePreset,
      ): Promise<PreviewTaskState> => {
        return (await manager()).setDevice(taskId, device);
      },
      pickStart: async (taskId: TaskId): Promise<void> => {
        return (await manager()).pickStart(taskId, deliver);
      },
      pickCancel: async (taskId: TaskId): Promise<void> => {
        await (await manager()).pickCancel(taskId);
      },
      setExternalOptIn: async (
        taskId: TaskId,
        origin: string,
        allowed: boolean,
      ): Promise<PreviewTaskState> => {
        return (await manager()).setExternalOptIn(taskId, origin, allowed);
      },
      getState: async (taskId: TaskId): Promise<PreviewTaskState> => {
        return (await manager()).getState(taskId);
      },
    };
  }

  async shutdown(): Promise<void> {
    if (this.manager !== null) {
      await this.manager.shutdown();
      this.manager = null;
    }
  }
}
