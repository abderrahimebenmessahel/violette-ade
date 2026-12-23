/**
 * Theia renderer wiring for the browser-preview bridge.
 *
 * The trusted app renderer uses Theia's existing Electron IPC client provider
 * (`ElectronMainConnectionProvider` from `electron-messaging-frontend-module`)
 * to reach the preview IPC endpoint registered by Electron main at
 * `PREVIEW_IPC_PATH`. No new preload script, Electron-main change, or security
 * setting is introduced.
 *
 * In a non-Electron frontend the provider is absent and `createBridge()`
 * returns null, so the UI keeps its explicit "unavailable in this build" state.
 * If a dedicated preload global (`window.violettePreview`) is present it is
 * preferred, preserving the original PREVIEW_UI fallback contract.
 */
import { inject, injectable, optional } from "inversify";
import type { ServiceConnectionProvider } from "@theia/core/lib/browser/messaging/service-connection-provider";
import { ElectronMainConnectionProvider } from "@theia/core/lib/electron-browser/messaging/electron-ipc-connection-source";
import {
  PREVIEW_IPC_PATH,
  type PreviewIpcClient,
  type PreviewIpcService,
  type PreviewPickResultEvent,
} from "../../common/preview";
import { PreviewIpcBridge } from "./ipc-bridge";
import { resolvePreviewBridge, type PreviewService } from "./types";

function electronIpcTransportPresent(): boolean {
  if (typeof window === "undefined") return false;
  const core = (window as unknown as { electronTheiaCore?: unknown }).electronTheiaCore;
  if (core === null || typeof core !== "object") return false;
  const record = core as { sendData?: unknown; onData?: unknown };
  return typeof record.sendData === "function" && typeof record.onData === "function";
}

/**
 * Create a PREVIEW_INTERFACE `PreviewService` over the Electron IPC provider.
 * Returns null when the provider or Electron IPC transport is unavailable.
 */
export function createTheiaPreviewBridge(
  provider: ServiceConnectionProvider | null | undefined,
): PreviewService | null {
  if (provider === null || provider === undefined) return null;
  if (!electronIpcTransportPresent()) return null;
  let receive: (event: PreviewPickResultEvent) => void = () => undefined;
  const client: PreviewIpcClient = {
    onPickResult: event => {
      receive(event);
    },
  };
  try {
    const ipc = provider.createProxy<PreviewIpcService>(PREVIEW_IPC_PATH, client);
    return new PreviewIpcBridge({
      ipc,
      setPickResultHandler: handler => {
        receive = handler;
      },
    });
  } catch {
    return null;
  }
}

@injectable()
export class PreviewBridgeProvider {
  constructor(
    @optional()
    @inject(ElectronMainConnectionProvider)
    protected readonly connectionProvider?: ServiceConnectionProvider,
  ) {}

  /**
   * Resolve the preview bridge for this window: existing preload global first,
   * then the renderer-side Theia IPC adapter in Electron, else null.
   */
  createBridge(): PreviewService | null {
    const preload = resolvePreviewBridge();
    if (preload !== null) return preload;
    return createTheiaPreviewBridge(this.connectionProvider ?? null);
  }
}
