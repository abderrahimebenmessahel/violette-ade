/**
 * Isolated Theia connection-auth adapter.
 *
 * Theia 1.77.1 uses a rotating cookie in the browser target and a stable
 * main-process token in the Electron target. A backend restart keeps the
 * Electron token, so the packaged path is a documented no-op. In a browser
 * target the adapter performs one cache-busting same-origin request so the new
 * backend reissues its cookie before socket.io retries. It never reports a
 * connection that is not there and never reloads the page.
 *
 * The rest of the shell calls only `refresh()` while the transport is down.
 */
import { injectable, unmanaged } from "inversify";

export type ConnectionAuthMode = "browser-connection-token" | "electron-security-token";

export interface TokenRefreshResult {
  mode: ConnectionAuthMode;
  refreshed: boolean;
  fetched: boolean;
  status?: number;
  reason: string;
  at: number;
}

export interface TokenRefreshAdapterOptions {
  mode?: ConnectionAuthMode;
  pathname?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

@injectable()
export class ConnectionTokenRefreshAdapter {
  readonly mode: ConnectionAuthMode;
  protected readonly pathname: string;
  protected readonly fetchFn: typeof fetch | undefined;
  protected readonly now: () => number;
  protected readonly timeoutMs: number;

  constructor(@unmanaged() options: TokenRefreshAdapterOptions = {}) {
    this.mode = options.mode ?? detectConnectionAuthMode();
    this.pathname = options.pathname ?? defaultPathname();
    this.fetchFn = options.fetchFn ?? (typeof fetch === "function" ? fetch.bind(globalThis) : undefined);
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? 4000;
  }

  async refresh(): Promise<TokenRefreshResult> {
    const at = this.now();
    if (this.mode === "electron-security-token") {
      return {
        mode: this.mode,
        refreshed: true,
        fetched: false,
        reason: "electron-token-is-main-process-scoped",
        at,
      };
    }
    if (this.fetchFn === undefined) {
      return { mode: this.mode, refreshed: false, fetched: false, reason: "fetch-unavailable", at };
    }
    const url = `${this.pathname}${this.pathname.includes("?") ? "&" : "?"}violetteTokenRefresh=${at}`;
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : undefined;
    try {
      const response = await this.fetchFn(url, {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        signal: controller?.signal,
      });
      return {
        mode: this.mode,
        refreshed: response.ok,
        fetched: true,
        status: response.status,
        reason: response.ok ? "browser-token-reissued" : "browser-token-refresh-rejected",
        at: this.now(),
      };
    } catch (error) {
      return {
        mode: this.mode,
        refreshed: false,
        fetched: true,
        reason: `fetch-failed:${error instanceof Error ? error.message : String(error)}`,
        at: this.now(),
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

export function detectConnectionAuthMode(candidate: unknown = globalThis): ConnectionAuthMode {
  const global = candidate as {
    electron?: unknown;
    navigator?: { userAgent?: string };
    process?: { versions?: { electron?: string } };
  };
  if (global.process?.versions?.electron) return "electron-security-token";
  if (global.electron) return "electron-security-token";
  if ((global.navigator?.userAgent ?? "").includes("Electron")) return "electron-security-token";
  return "browser-connection-token";
}

function defaultPathname(): string {
  if (typeof window !== "undefined" && window.location) {
    return `${window.location.pathname || "/"}${window.location.search || ""}`;
  }
  return "/";
}
