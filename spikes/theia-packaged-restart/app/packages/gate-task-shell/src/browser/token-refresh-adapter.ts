/**
 * Isolated connection-token refresh adapter.
 *
 * Stock Theia 1.77.1 has two different connection-auth mechanisms:
 *
 *  Browser target:
 *    `BrowserConnectionTokenBackendContribution` creates a random
 *    `theia-connection-token` at *every backend start*. It is issued as an
 *    HttpOnly, SameSite=Strict cookie on the next HTTP request and validated on
 *    WebSocket upgrades. A restarted backend therefore rejects the old cookie
 *    with 403 until the page performs an HTTP request. Stock Theia reacts to a
 *    failed reconnect with `window.location.reload()` when
 *    `reloadOnReconnect` is true; a reload destroys the in-memory transcript.
 *
 *  Electron target:
 *    `ElectronSecurityToken` is created once in the Electron main process and
 *    passed to the forked backend through `THEIA_ELECTRON_TOKEN`. Since
 *    Electron 45, `ElectronSecurityTokenService.addElectronSecurityTokenHeader`
 *    adds it to requests from the trusted `file://` initiator. Restarting the
 *    backend child reuses the same token, so no cookie rotation happens.
 *
 * This adapter compensates for the browser rotation and is an explicit no-op in
 * Electron. It is deliberately small and pure so the behavior can be unit
 * tested without Theia, Electron or a live backend.
 */
import { injectable, unmanaged } from 'inversify';

export type ConnectionAuthMode = 'browser-connection-token' | 'electron-security-token';

export interface TokenRefreshResult {
    readonly mode: ConnectionAuthMode;
    /** True when the transport may retry its handshake. */
    readonly refreshed: boolean;
    /** Whether a network request was actually made. */
    readonly fetched: boolean;
    readonly status?: number;
    readonly reason: string;
    readonly at: number;
}

export interface TokenRefreshAdapterOptions {
    readonly mode?: ConnectionAuthMode;
    readonly pathname?: string;
    readonly fetchFn?: typeof fetch;
    readonly now?: () => number;
    readonly timeoutMs?: number;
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
        this.fetchFn = options.fetchFn ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : undefined);
        this.now = options.now ?? (() => Date.now());
        this.timeoutMs = options.timeoutMs ?? 4000;
    }

    /**
     * In Electron this is a documented no-op: the token is scoped to the main
     * process, not to one backend child. In the browser it performs a
     * cache-busting same-origin request so the restarted backend reissues the
     * rotated cookie before socket.io retries.
     */
    async refresh(): Promise<TokenRefreshResult> {
        const at = this.now();
        if (this.mode === 'electron-security-token') {
            return {
                mode: this.mode,
                refreshed: true,
                fetched: false,
                reason: 'electron-token-is-main-process-scoped',
                at
            };
        }
        if (!this.fetchFn) {
            return {
                mode: this.mode,
                refreshed: false,
                fetched: false,
                reason: 'fetch-unavailable',
                at
            };
        }

        const url = `${this.pathname}${this.pathname.includes('?') ? '&' : '?'}gateTokenRefresh=${at}`;
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
        const timer = controller
            ? setTimeout(() => controller.abort(), this.timeoutMs)
            : undefined;
        try {
            const response = await this.fetchFn(url, {
                method: 'GET',
                cache: 'no-store',
                credentials: 'same-origin',
                signal: controller?.signal
            });
            return {
                mode: this.mode,
                refreshed: response.ok,
                fetched: true,
                status: response.status,
                reason: response.ok ? 'browser-token-reissued' : 'browser-token-refresh-rejected',
                at: this.now()
            };
        } catch (error) {
            return {
                mode: this.mode,
                refreshed: false,
                fetched: true,
                reason: `fetch-failed:${errorMessage(error)}`,
                at: this.now()
            };
        } finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }
}

/**
 * Renderer-side detection. Theia does not expose a frontend environment flag,
 * so use the two signals available in a packaged Electron renderer: the
 * `window.electron` preload bridge and Chromium's Electron user agent.
 */
export function detectConnectionAuthMode(candidate: unknown = globalThis): ConnectionAuthMode {
    const global = candidate as {
        electron?: unknown;
        navigator?: { userAgent?: string };
        process?: { versions?: { electron?: string } };
    };
    if (global.process?.versions?.electron) {
        return 'electron-security-token';
    }
    if (global.electron) {
        return 'electron-security-token';
    }
    if ((global.navigator?.userAgent ?? '').includes('Electron')) {
        return 'electron-security-token';
    }
    return 'browser-connection-token';
}

function defaultPathname(): string {
    if (typeof window !== 'undefined' && window.location) {
        return `${window.location.pathname || '/'}${window.location.search || ''}`;
    }
    return '/';
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
