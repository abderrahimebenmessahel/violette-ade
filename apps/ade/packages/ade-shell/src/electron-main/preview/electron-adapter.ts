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
    for (const key of ["NOVAADE_EXEC_TOKEN", "NOVAADE_TOKEN", "ELECTRON_SECURITY_TOKEN"]) {
      const value = process.env[key];
      if (typeof value === "string" && value.length >= 8) values.push(value);
    }
    return values;
  }
}
