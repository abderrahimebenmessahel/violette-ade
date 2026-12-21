/**
 * Minimal Electron port used by the preview manager.
 *
 * Keeping Electron behind this interface lets the manager's security and
 * lifecycle logic be unit-tested with a deterministic fake while the real
 * adapter in `electron-adapter.ts` is the only module that imports `electron`.
 */
import type { PreviewRect } from "../../common/preview";

export interface PreviewWebPreferencesOptions {
  sandbox: boolean;
  contextIsolation: boolean;
  nodeIntegration: boolean;
  nodeIntegrationInSubFrames: boolean;
  nodeIntegrationInWorker: boolean;
  webSecurity: boolean;
  allowRunningInsecureContent: boolean;
  webviewTag: boolean;
  partition: string;
}

export type PreviewPermissionRequestHandler = (
  webContents: unknown,
  permission: string,
  callback: (granted: boolean) => void,
  details?: unknown,
) => void;

export type PreviewPermissionCheckHandler = (
  webContents: unknown,
  permission: string,
  requestingOrigin: string,
  details?: unknown,
) => boolean;

export interface PreviewDownloadEvent {
  preventDefault(): void;
}

export interface PreviewDownloadItem {
  cancel?(): void;
}

export interface PreviewSessionLike {
  setPermissionRequestHandler(handler: PreviewPermissionRequestHandler | null): void;
  setPermissionCheckHandler(handler: PreviewPermissionCheckHandler | null): void;
  on(
    event: "will-download",
    listener: (
      event: PreviewDownloadEvent,
      item?: PreviewDownloadItem,
      webContents?: unknown,
    ) => void,
  ): unknown;
  clearStorageData(): Promise<void>;
  clearCache(): Promise<void>;
  closeAllConnections(): Promise<void>;
}

export interface PreviewWindowOpenHandlerDetails {
  url: string;
  [key: string]: unknown;
}

export interface PreviewWebContentsLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  setWindowOpenHandler(
    handler: (details: PreviewWindowOpenHandlerDetails) => { action: "deny" | "allow" },
  ): void;
  loadURL(url: string): Promise<void>;
  reload(): void;
  stop(): void;
  getURL(): string;
  executeJavaScriptInIsolatedWorld(
    worldId: number,
    scripts: { code: string }[],
    userGesture?: boolean,
  ): Promise<unknown>;
  enableDeviceEmulation?(parameters: Record<string, unknown>): void;
  disableDeviceEmulation?(): void;
  close?(options?: unknown): void;
  isDestroyed?(): boolean;
  id?: number;
}

export interface PreviewViewLike {
  readonly webContents: PreviewWebContentsLike;
  setBounds(bounds: PreviewRect): void;
  setVisible(visible: boolean): void;
  getBounds?(): PreviewRect;
}

export interface PreviewContentViewLike {
  addChildView(view: PreviewViewLike): void;
  removeChildView(view: PreviewViewLike): void;
}

export interface PreviewWindowLike {
  readonly id?: number | string;
  readonly contentView: PreviewContentViewLike;
  getContentBounds(): PreviewRect;
  isDestroyed?(): boolean;
}

export interface PreviewElectronPort {
  createView(options: { webPreferences: PreviewWebPreferencesOptions }): PreviewViewLike;
  sessionForPartition(partition: string): PreviewSessionLike;
  resolveHostWindow(): PreviewWindowLike | null;
  openExternal(url: string): Promise<void>;
  nowIso(): string;
  newId(): string;
  extraSecrets?(): readonly string[];
  /**
   * Resolve the validated app window that owns an IPC sender. Must reject
   * preview WebContentsViews (child views) and non-main frames; returns null
   * when the sender is not a trusted application window main frame.
   */
  resolveWindowForSender?(sender: unknown, senderFrame?: unknown): PreviewWindowLike | null;
}
