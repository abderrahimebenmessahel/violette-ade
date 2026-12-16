# Connection-token adapter — what stock Theia does, and what we compensate for

**Stock version:** Theia **1.77.1** (pinned).

**Adapter:** `spikes/theia-packaged-restart/app/packages/gate-task-shell/src/browser/token-refresh-adapter.ts`.
**Integration:** `TaskRuntimeClient.startTransportRecovery()` calls `adapter.refresh()` while the transport is down; on success it asks socket.io to reconnect. The adapter never fakes `online` or a connection.

---

## 1. Two different auth mechanisms in one version

Theia 1.77.1 ships two mutually exclusive connection-auth paths. Which one runs is decided by `environment.electron.is()`.

### 1.1 Browser target — rotating `theia-connection-token`

File: `@theia/core/lib/node/hosting/browser-connection-token.js`.

| Behavior | Location (1.77.1) |
|---|---|
| Token is a fresh UUID **at every backend start** | `createBrowserConnectionToken()` at line 147; contribution is instantiated per backend process |
| Electron skips this contribution entirely | `if (environment.electron.is()) return;` at lines 51, 62, 78 |
| On any HTTP request, a missing/stale cookie is **reissued** | `expressMiddleware()` at line 91 |
| WebSocket upgrades are rejected without a valid cookie | `allowWsUpgrade()` at line 61 |
| Routes that opt in get `403` without a valid cookie | `res.sendStatus(403)` at line 89 |
| Cookie is HttpOnly + `SameSite=Strict` | `expressMiddleware()` cookie options |

Consequence: after a backend restart, an existing page still holds the **old** token. Its next socket.io handshake gets `403`. Stock Theia's recovery path is a page reload when `reloadOnReconnect` is true (or the user reloads); a reload destroys the in-memory transcript and makes `afterSeq` replay meaningless. Even with `reloadOnReconnect: false`, the page needs an HTTP request to receive the new cookie before the handshake can succeed.

**What the adapter does (browser mode):**

```ts
GET <current pathname>?gateTokenRefresh=<timestamp>
    cache: 'no-store'
    credentials: 'same-origin'
```

The request reaches `expressMiddleware`, which sees the stale cookie and sends `Set-Cookie` with the new token. The adapter returns `refreshed: true` only on `response.ok`; then the client calls `socket.connect()`. It does **not** reload and does **not** touch the transcript.

### 1.2 Electron target — stable `THEIA_ELECTRON_TOKEN`

Files: `@theia/core/lib/electron-main/electron-main-application-module.js`, `electron-main-application.js`, `electron-security-token-service.js`, `electron-node/token/electron-token-validator.js`, `electron-common/electron-token.js`.

| Behavior | Location (1.77.1) |
|---|---|
| One token object is created when the main module loads | `const electronSecurityToken = { value: generateUuid() };` module line 33 |
| Forked backend receives it through the environment | `getForkOptions()` line 713: `[ElectronSecurityToken]: JSON.stringify(this.electronSecurityToken)` |
| Cookie is set for `http://localhost:<port>` | `setElectronSecurityTokenCookie()` service lines 26–35 |
| Since Electron 45, the `file://` renderer no longer sends that cookie, so a request header is injected instead | `addElectronSecurityTokenHeader()` lines 40–53; comment lines 22–24 |
| Header is added only for the backend port and a trusted initiator | line 45: `url.port === String(port) && this.isTrustedInitiator(...)` |
| Trusted initiators are `file://`, same-origin, or no initiator | `isTrustedInitiator()` lines 57–59 |
| Backend validator reads the env token once at startup and timing-safe-compares | `ElectronTokenValidator.getToken()` lines 72–78; `isTokenValid()` line 61 |

Consequence: restarting the **backend child** does not change the token. The Electron main process keeps the same token object and the same `webRequest.onBeforeSendHeaders` hook, so the restarted child receives the same env value and the renderer keeps sending a valid header. There is no cookie rotation and no `403` to compensate for.

**What the adapter does (Electron mode):** nothing network-visible. It returns:

```json
{
  "mode": "electron-security-token",
  "refreshed": true,
  "fetched": false,
  "reason": "electron-token-is-main-process-scoped"
}
```

The recovery loop still calls `socket.connect()` if the socket is down. The packaged restart evidence records `authMode = electron-security-token`, `lastTokenRefresh.fetched = false`, no 403 in the backend log, and a successful replay.

---

## 2. Why the adapter exists at all

The same frontend code runs in browser and packaged targets. The adapter keeps the **token-specific** behavior in one small, unit-tested place and makes the packaged no-op explicit, instead of leaving a browser-only fetch in the reconnect loop. It also prevents a future change from silently turning the packaged path into a cookie-refresh path that cannot work (the `file://` renderer does not send the cookie).

The packaged app additionally needs the backend **port** to remain stable. That is the supervisor's job, not the adapter's: `?port=<port>` is fixed in each window URL, and the supervisor restarts the child with `--port <learned port>`. If the port changed, the header hook's `url.port === String(port)` check and the renderer's RPC endpoint would both be wrong.

---

## 3. Failure modes and what the adapter does not fix

| Failure | Adapter behavior | Mitigation / status |
|---|---|---|
| Browser backend restarts, stale cookie → 403 | One same-origin GET reissues the cookie, then reconnect | Demonstrated for a single restart by the prior gate; proxies/caches/multi-tab are **inconclusive** |
| Browser request is served from a proxy cache / 304 without `Set-Cookie` | Request is cache-busted with a query and `cache: no-store` | Stock Theia also strips `If-None-Match`/`If-Modified-Since`; proxy variants untested |
| Electron backend restarts | No-op; same main-process token | Demonstrated in the packaged restart scenario |
| Electron backend restarts on a different port | Adapter cannot help; header hook and window URL are stale | Supervisor pins the learned port; if binding fails it retries with backoff |
| Token changes mid-flight (future Theia) | Adapter has no push/IPC channel for a new token | **Inconclusive**; upgrade checklist below |
| Multiple tabs/windows with different backends | Each renderer has its own adapter instance | Packaged multi-window uses one backend; browser multi-tab not tested |

---

## 4. Upgrade checklist (Theia / Electron)

Before accepting a Theia or Electron upgrade, verify each of these in the new version:

1. **Browser token creation.** Does `createBrowserConnectionToken()` still generate a token per backend process? Is the cookie still `theia-connection-token` and `SameSite=Strict`? Is it still reissued by an early middleware on any request?
2. **Browser enforcement.** Does the WebSocket upgrade still reject a missing/stale token? Does the HTTP route still return 403? Is the Electron skip still based on `environment.electron.is()`?
3. **Electron token creation.** Is `THEIA_ELECTRON_TOKEN` still created once in the main process? Is it still passed to the forked backend via the fork environment?
4. **Electron injection.** Since Electron 45 the cookie is not sent from `file://`; is the `webRequest.onBeforeSendHeaders` header still installed for the backend port and `file://` initiator? Does the URL/port filter still match?
5. **Electron validation.** Does the backend still read the token from the environment at startup and timing-safe-compare it?
6. **Reconnect semantics.** Does `WebSocketConnectionSource` still use socket.io with `reconnection: true`, `Infinity` attempts, and `onSocketDidClose`? Does `reloadOnReconnect: false` still avoid a page reload?
7. **Port allocation.** Does the Electron backend still bind port 0 by default, and does the port still arrive over the fork IPC message? If a fixed port becomes standard, the supervisor's pinning is still correct but may be redundant.
8. **Reload behavior.** Does a failed reconnect still avoid `window.location.reload()` when `reloadOnReconnect` is false? If not, the transcript guarantee is lost regardless of the adapter.
9. **Internal APIs used by the supervisor.** Diff `backend-restart`-relevant methods: `startBackend`, `getForkOptions`, `attachElectronSecurityToken`, `onWillQuit`, `onWindowAllClosed`, `onSecondInstance`, `handleMainCommand`, `createWindowUri`, `createWindow`, and the protected fields `globals`, `processArgv`, `electronSecurityToken`.

If any item changes, update the adapter **and** rerun `npm run test:packaged`. The packaged scenarios are the acceptance test; the unit tests only cover the adapter's own contract.
