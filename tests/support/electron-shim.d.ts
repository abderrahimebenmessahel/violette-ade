/**
 * Minimal Electron declarations for compiling B1's `electron-adapter.ts` into
 * the test host-build. No product code imports this file; it only supplies the
 * few Electron 45 symbols the adapter references so the adapter can be loaded
 * inside the real Electron probe process.
 */
declare namespace Electron {
  interface WebPreferences {
    [key: string]: unknown;
  }
}

declare module "electron" {
  export class WebContentsView {
    constructor(options?: { webPreferences?: Record<string, unknown> });
    readonly webContents: any;
    setBounds(bounds: unknown): void;
    setVisible(visible: boolean): void;
  }

  export class BrowserWindow {
    static getFocusedWindow(): BrowserWindow | null;
    static getAllWindows(): BrowserWindow[];
    isDestroyed(): boolean;
    readonly contentView: any;
  }

  export const session: {
    fromPartition(partition: string): any;
    defaultSession: unknown;
  };

  export const shell: {
    openExternal(url: string): Promise<void>;
  };
}
