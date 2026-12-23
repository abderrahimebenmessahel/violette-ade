/**
 * Real Electron 45 adapter for the preview manager.
 *
 * This is the only preview module that imports `electron`. Preview
 * WebContentsViews are created with an explicit sandboxed, context-isolated,
 * Node-disabled, no-preload WebPreferences object and a per-task in-memory
 * partition (never `session.defaultSession`, never `persist:`).
 */
import { randomUUID } from "node:crypto";
import { BrowserWindow, WebContentsView, session, shell } from "electron";
import type {
  PreviewElectronPort,
  PreviewSessionLike,
  PreviewViewLike,
  PreviewWebPreferencesOptions,
  PreviewWindowLike,
} from "./electron-port";

export class ElectronPreviewPort implements PreviewElectronPort {
  createView(options: { webPreferences: PreviewWebPreferencesOptions }): PreviewViewLike {
    const view = new WebContentsView({
      webPreferences: options.webPreferences as unknown as Electron.WebPreferences,
    });
    return view as unknown as PreviewViewLike;
  }

  sessionForPartition(partition: string): PreviewSessionLike {
    if (typeof partition !== "string" || partition.length === 0 || partition.startsWith("persist:")) {
      throw new Error(`Refusing an invalid preview session partition: ${String(partition)}`);
    }
    const previewSession = session.fromPartition(partition);
    if (previewSession === session.defaultSession) {
      throw new Error("Refusing to use the default Electron session for preview.");
    }
    return previewSession as unknown as PreviewSessionLike;
  }

  resolveHostWindow(): PreviewWindowLike | null {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && !focused.isDestroyed()) return focused as unknown as PreviewWindowLike;
    const windows = BrowserWindow.getAllWindows();
    for (const window of windows) {
      if (!window.isDestroyed()) return window as unknown as PreviewWindowLike;
    }
    return null;
  }

  resolveWindowForSender(sender: unknown, senderFrame?: unknown): PreviewWindowLike | null {
    if (sender === null || typeof sender !== "object") return null;
    const webContents = sender as Electron.WebContents;
    try {
      if (typeof webContents.isDestroyed === "function" && webContents.isDestroyed()) {
        return null;
      }
      if (
        typeof webContents.getType === "function" &&
        webContents.getType() !== "window"
      ) {
        return null;
      }
      // event.senderFrame must be the main frame when supplied.
      if (senderFrame !== undefined && senderFrame !== null) {
        const mainFrame = webContents.mainFrame;
        if (senderFrame !== mainFrame) {
          const expected = mainFrame as unknown as {
            processId?: number;
            routingId?: number;
          };
          const actual = senderFrame as {
            processId?: number;
            routingId?: number;
          };
          const sameFrame =
            typeof expected?.processId === "number" &&
            typeof expected?.routingId === "number" &&
            expected.processId === actual?.processId &&
            expected.routingId === actual?.routingId;
          if (!sameFrame) return null;
        }
      }
      const window = BrowserWindow.fromWebContents(webContents);
      if (window === null || window.isDestroyed()) return null;
      // Only the app window's own trusted main renderer may call the preview
      // service. Preview WebContentsViews (attached child views) are refused
      // even if they somehow reached IPC (they have no preload).
      const ownContents = window.webContents;
      if (
        ownContents !== webContents &&
        (ownContents === null ||
          ownContents === undefined ||
          ownContents.id !== webContents.id)
      ) {
        return null;
      }
      return window as unknown as PreviewWindowLike;
    } catch {
      return null;
    }
  }

  async openExternal(url: string): Promise<void> {
    await shell.openExternal(url);
  }

  nowIso(): string {
    return new Date().toISOString();
  }

  newId(): string {
    return randomUUID();
  }

  extraSecrets(): readonly string[] {
    const values: string[] = [];
    for (const key of ["VIOLETTE_EXEC_TOKEN", "VIOLETTE_TOKEN", "ELECTRON_SECURITY_TOKEN"]) {
      const value = process.env[key];
      if (typeof value === "string" && value.length >= 8) values.push(value);
    }
    return values;
  }
}
