# Preview Core (B1) — Electron-Main Browser Preview

- **Owner:** B1 (`task/pv-core`; verification fixes on `task/pv-fix-core`)
- **Baseline:** `integration/preview-base` (`b2dbd65`); fixes branched from
  `task/pv-verification` (`4218abc`)
- **Binding design:** [ADR-0005](../adr/ADR-0005-browser-preview-and-element-context.md),
  [PREVIEW_INTERFACE](PREVIEW_INTERFACE.md),
  [PREVIEW_DECISIONS](PREVIEW_DECISIONS.md). Where they conflict,
  `PREVIEW_DECISIONS.md` controls.
- **Scope:** Electron-main preview core only: `WebContentsView` and session
  lifecycle, navigation policy, per-task non-Canon state, isolated-world
  element picker, redaction/bounding, and the typed Electron IPC surface.
  `common/preview.ts` holds the shared preview types and re-exports the
  canonical context helpers from `common/preview-attachment.ts`.
- **Non-goals (not added):** screenshots/capture, dev-server spawning, OS
  terminal launch, renderer widgets (B2), verification harness (B3), runtime
  wire/schema changes. No release-readiness claim.

Wire neutrality is preserved: contract `2.0.0`, RPC `2.0`, Canon `2.0.0`;
nothing under `packages/contracts`, `packages/conformance*`, or
`docs/contracts` was modified. `PreviewError` codes are shell/Electron-main
internal only.

## 1. Files

| Path | Responsibility |
|---|---|
| `src/common/preview.ts` | Shared types, constants, `PREVIEW_IPC_PATH`, `PreviewIpcService`/`PreviewIpcClient`, pure URL/state shapes; re-exports the canonical `ElementSelection`/`ContextAttachment` helpers from `common/preview-attachment.ts` (no duplicate implementation) |
| `src/electron-main/preview/url-policy.ts` | `DefaultPreviewUrlPolicy`: loopback/external-https/blocked navigation rules, sanitization, external-origin parsing, port normalization |
| `src/electron-main/preview/partition.ts` | Per-project/per-task in-memory partition name (`violette-preview-<sha256(projectId NUL taskId)[:32]>`) and assertion |
| `src/electron-main/preview/redaction.ts` | Control/bidi stripping, whitespace normalization, secret-pattern redaction, UTF-8 code-point truncation, SHA-256 |
| `src/electron-main/preview/selection.ts` | Main-side validation/redaction/bounding/hashing/clamping of raw picker output into `ElementSelection` |
| `src/electron-main/preview/picker-script.ts` | Isolated-world picker source (world `1001`), closed-shadow overlay, selector priority, DOM path, geometry, snippet sanitization, cancel hook |
| `src/electron-main/preview/state-store.ts` | Atomic non-Canon `preview-state.json` persistence, load re-validation |
| `src/electron-main/preview/electron-port.ts` | Minimal Electron port interfaces used by the manager |
| `src/electron-main/preview/electron-adapter.ts` | Real Electron 45 adapter (`WebContentsView`, `session.fromPartition`, `BrowserWindow`, `shell.openExternal`) |
| `src/electron-main/preview/preview-manager.ts` | Core lifecycle, navigation/permission/popup/download policy, history/device state, picker management |
| `src/electron-main/preview/preview-ipc.ts` | Typed IPC facade + project/state-dir resolution + lazy manager/live-token redaction |
| `src/electron-main/electron-main-module.ts` | Binds `PreviewIpcServer` and registers the `ElectronConnectionHandler` for `PREVIEW_IPC_PATH` |
| `test/preview/**` | 35 B1 unit tests (policy, sessions, navigation, permission/popup/download denial, opt-in, lifecycle/task switch, picker bounds, blank-surface emulation deferral, exact device viewports, state events, per-window view ownership) |
| `test/preview/real-electron-fixes-probe.cjs` | Real Electron 45 B1 regression probe (`blank-surface`, device preset CSS viewports, state events, sender validation) |

## 2. IPC surface

The preview service is exposed over **Theia's existing Electron IPC RPC channel**
(renderer <-> Electron main): `ElectronConnectionHandler` on the main side and
`ElectronIpcConnectionProvider.createProxy` on the renderer side, multiplexed
over `CHANNEL_IPC_CONNECTION` (`window.electronTheiaCore.sendData/onData`). No
new preload and no new IPC transport were added.

```ts
// Trusted Theia renderer (B2):
import { ElectronIpcConnectionProvider } from
  "@theia/core/lib/electron-browser/messaging/electron-ipc-connection-source";
import {
  PREVIEW_IPC_PATH,
  type PreviewIpcClient,
  type PreviewIpcService,
} from "@violette/ade-shell/lib/common/preview";

const client: PreviewIpcClient = {
  onPickResult: event => { /* { taskId, result: PreviewPickResult } */ },
};
const preview = ElectronIpcConnectionProvider.createProxy<PreviewIpcService>(
  container, PREVIEW_IPC_PATH, client,
);
```

`PREVIEW_IPC_PATH = "/services/violette/preview"`. Every connection gets a
per-connection facade so `onPickResult` is delivered only to the renderer that
called `pickStart`.

### 2.1 Methods (required work-item names)

| Method | Semantics |
|---|---|
| `create(taskId, input?)` | Ensures a `WebContentsView` for `taskId` in the target window (a task switch in that window destroys only that window's previous view), attaches it hidden, restores the task's persisted URL (loopback) or navigates `input` (`{url}` or `{port}`). Returns `PreviewTaskState`. |
| `setBounds(taskId, rect)` | Validates finite, non-negative position and positive size; clamps to the target window content bounds; applies bounds and device emulation only if the view already has a loaded document. `PREVIEW_SURFACE_INVALID` on invalid/zero-area bounds. |
| `show(taskId)` | Ensures the view exists/attached/visible; restores a blank/stopped task's saved URL. |
| `hide(taskId)` | Hides and detaches the view without destroying it or its state; cancels an active picker. |
| `destroy(taskId)` | Destroys the task's view, clears its in-memory session partition (`clearStorageData`, `clearCache`, `closeAllConnections`), revokes session opt-ins, and persists the sanitized state. |
| `navigate(taskId, url)` | Runs `PreviewUrlPolicy`; blocked navigations return `status: "blocked"` with `blocked` set (no throw). Allowed loads go through history rules. |
| `reload(taskId)` | Re-validates the current/live URL; uses `webContents.reload()` when live, or re-loads the saved sanitized URL after stop. |
| `stop(taskId)` | Stops loading, unloads to internal `about:blank` (allowed only while `status === "stopped"`), keeps the last URL, returns `status: "stopped"`. |
| `back(taskId)` / `forward(taskId)` | Moves within the bounded history (max 50) through the same URL policy. |
| `openExternal(taskId)` | User-triggered app-chrome action; validates the sanitized current URL with the exact same scheme/opt-in policy before `shell.openExternal`. Never available to page content. |
| `setDevice(taskId, device)` | Fixed preset `desktop` (1280×800) / `tablet` (768×1024) / `mobile` (390×844); persists device and applies device emulation to loaded views (deferred until `did-finish-load` for blank views). |
| `pickStart(taskId)` | User-initiated picker start in isolated world `1001`; requires a visible, `ready` view; one picker per task (`PREVIEW_PICKER_ACTIVE`). Result arrives via `onPickResult`. |
| `pickCancel(taskId)` | Cancels the active picker with reason `"user"` and injects the isolated-world cancel hook. |
| `onPickResult(event)` | Renderer client-target notification: `{ taskId, result: PreviewPickResult }` (`selected` with bounded `ElementSelection`, or `cancelled` with reason `user`/`navigation`/`task_changed`/`stopped`/`blocked`/`error`). |
| `setExternalOptIn(taskId, origin, allowed)` | Validates an exact `https://host[:port]` origin and adds/removes it from this task's in-memory opt-in set. Never navigates and never persists. |
| `getState(taskId)` | Returns the current `PreviewTaskState` (default blank state for a valid task with no record). |

`PreviewManager` also provides PREVIEW_INTERFACE-shaped helpers used internally
and directly testable: `open`, `showSurface`, `hideSurface`, `releaseTask`,
`allowExternalOrigin`, `revokeExternalOrigin`, `pickElement`, `cancelPicker`,
and `onEvent`.

### 2.2 Errors

Thrown values are plain `PreviewError` objects `{ code, message, retryable }`
(not runtime `VioletteError`s and never sent on the runtime wire):
`PREVIEW_TASK_NOT_FOUND`, `PREVIEW_TASK_INACTIVE`, `PREVIEW_INVALID_URL`,
`PREVIEW_NAVIGATION_BLOCKED`, `PREVIEW_EXTERNAL_OPT_IN_REQUIRED`, `PREVIEW_NOT_READY`,
`PREVIEW_PICKER_ACTIVE`, `PREVIEW_SURFACE_INVALID`, `PREVIEW_CONTEXT_INVALID`,
`PREVIEW_CONTEXT_TASK_MISMATCH`, `PREVIEW_CONTEXT_TOO_LARGE`.

## 3. Security settings

### 3.1 Preview `WebContentsView` / session

Every preview view is created by Electron main with:

```ts
webPreferences: {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  partition: "violette-preview-<sha256(projectId NUL taskId)[:32]>",
  // no preload property at all
}
```

- Partition has **no `persist:` prefix** and is distinct per `(projectId, taskId)`.
  `session.defaultSession` is refused (`ElectronPreviewPort.sessionForPartition`).
- No app cookies, provider credentials, `Authorization` headers, or custom
  headers are attached to preview requests; no `webRequest` header injection
  exists.
- `webContents.setWindowOpenHandler` always returns `{ action: "deny" }`;
  `will-attach-webview` calls `preventDefault()`.
- Both `setPermissionRequestHandler` (callback `false`) and
  `setPermissionCheckHandler` (returns `false`) are installed on the task
  partition session: camera/mic/media, geolocation, notifications,
  clipboard-read, display-capture, fullscreen, openExternal, USB, serial, MIDI,
  pointer lock, persistent storage, unknown, etc. are all denied.
- `session.on("will-download")` calls `event.preventDefault()` and
  `item.cancel()`, then records `blocked.reason = "download_blocked"`.
- On `destroy`/`releaseTask`: view removed/stopped/closed, then
  `clearStorageData()`, `clearCache()`, `closeAllConnections()` for that task's
  partition only; in-memory external opt-ins are revoked. No other task's
  partition is touched.
- No `capturePage`/screenshot call exists anywhere in the preview core.

### 3.2 Navigation policy

`DefaultPreviewUrlPolicy` is fail-closed:

| Destination | Result |
|---|---|
| `http(s)://localhost…`, `http(s)://127.0.0.1…`, `http(s)://[::1]…` | Allowed (`loopback`); exact host match only |
| non-loopback `https://…` in the task's opt-in set | Allowed (`external-https-opted-in`); exact normalized origin |
| non-loopback `https://…` not opted in | Blocked `external_https_requires_opt_in`; emits opt-in event |
| non-loopback `http://…` | Blocked `external_http_not_allowed` |
| `file:`, `javascript:`, `data:`, `blob:`, `about:`, `chrome:`, `ftp:`, `ws:`, `wss:`, custom | Blocked `scheme_not_allowed` |
| URL with username/password | Blocked `credentials_not_allowed` |
| invalid URL / empty / >2048 chars | Blocked `invalid_url` |
| popup (`window.open`/`target=_blank`) | Denied; `popup_blocked` |
| download | Cancelled; `download_blocked` |

- `will-navigate` and `will-redirect` run the same policy and call
  `event.preventDefault()` on block; previous document stays in place.
- `about:blank` is allowed only as the host-internal `stop()` unload while
  `status === "stopped"`; page-initiated `about:blank` is blocked.
- External opt-in is exact-origin, per-task, in-memory only. It never navigates
  by itself; the UI issues a fresh `navigate` after the user allows. It is not
  written to `preview-state.json` and is dropped on restart/destroy.
- Display/state sanitization is `scheme://lowercased-host[:port]+pathname`;
  userinfo, query, and fragment are stripped. Non-http(s) display forms are
  reduced to their scheme (`data:`, `javascript:`, `file:`). The live view may
  load the user-typed URL (including query/fragment); state, history, picker
  `url`, and `openExternal` use the sanitized form.
- Host suffix tricks (`localhost.evil.test`, `127.0.0.1.nip.io`, `0.0.0.0`)
  are not loopback.
- Credentials in URLs are rejected before load; `openExternal` refuses blocked
  schemes with `PREVIEW_NAVIGATION_BLOCKED` and records
  `external_open_blocked` without invoking the OS browser.

### 3.3 Element picker

- Injected only by `pickStart`/`pickElement` on user request; never on
  navigation or background timer. Requires a visible, `ready` view; concurrent
  start → `PREVIEW_PICKER_ACTIVE`; hidden/not-ready → `PREVIEW_NOT_READY`.
- `webContents.executeJavaScriptInIsolatedWorld(1001, [{ code }])`; no preload,
  no Node/Electron, no app bridge; page main world cannot reach the isolated
  cancel global or any app API.
- Closed-shadow overlay attached to `document.documentElement`; capture-phase
  `pointermove`/`click`/`keydown`; selecting click is `preventDefault` +
  `stopPropagation` + `stopImmediatePropagation`; Escape resolves
  `cancelled/user`.
- Navigation, stop, block, and task switch cancel an active picker with
  `navigation` / `stopped` / `blocked` / `task_changed`.
- Selector priority: unique `[data-testid]` → unique `#id` → unique
  `tag[name]` for form controls → bounded CSS path (depth cap 12, length cap
  512). `domPath` records shadow boundaries as ` >>> `. Clicking inside an
  iframe selects the `iframe` element (main frame only).
- Returned local fields: `selector`, `selectorStrategy`, `domPath`, `tag`,
  `role` (explicit attr or small implicit heuristic; `null` if unmatched),
  `accessibleName` (aria-label → aria-labelledby → label → alt → title →
  visible text), `boundingBox` (clamped to viewport), `viewport`
  `{width,height,devicePixelRatio}`, `device`, `visibleText`,
  `outerHTMLSnippet`, hashes, sizes, truncation flags, redactions,
  `localOnly: true`, provenance `selectionId`/`taskId`/`capturedAt`/sanitized
  `url`.
- Page-side bounded extraction: UTF-8 byte truncation at code-point boundaries
  (outer HTML 8 KiB, visible text 2 KiB, accessible name 512 B; selector 512
  chars; DOM path 1024 chars; tag/role 64 chars); snippet removes comments,
  replaces script/style/noscript/template content with `[omitted:tag]`, omits
  hidden inputs, redacts `value` attributes/textarea/user-password values, and
  reports counts in `pageRedactions`.
- Main-side re-validation/redaction: strips C0/C1 and bidi controls, normalizes
  line endings, collapses whitespace, redacts PEM private keys, `sk-…` keys,
  `Bearer` values, `Authorization`/`api_key`/`token`/`secret`/`password`
  assignments, URL userinfo/query/fragment, and exact extra secrets (the live
  Theia Electron security token is passed from `PreviewIpcServer`, plus any
  explicit secrets). Hashes and `sizes` cover the **final redacted/truncated
  UTF-8 bytes**. Nothing is captured automatically and no screenshot exists.

## 4. Per-task lifecycle and state persistence

- Live views are keyed by `(windowId, taskId)` and each application window
  owns at most one live preview view, for the task shown in that window's
  Browser tab. Opening or showing task B in window 2 never destroys task A's
  live view in window 1; a task switch in one window destroys only that
  window's previous view (cancel picker → detach → stop/close webContents →
  persist that task's state). Task state (URL, history, device, session
  partition) stays shared per task. `releaseTask`/`destroy` disposes every view
  for that task across all windows and clears its partition once.
- `create/show/hide/destroy`, `setBounds`, navigation/picker operations are
  keyed by `taskId` with an optional target window; `show`/`hide` attach/detach
  + `setVisible`; `hide` keeps the view/webContents alive. When no explicit
  window is supplied (direct calls, legacy Theia RPC connection), the focused
  host window is used for surface operations and an existing live view's window
  is preferred for task operations.
- Device presets are fixed: Desktop 1280×800, Tablet 768×1024, Mobile 390×844.
  `enableDeviceEmulation` is **never** called before the view has a loaded
  document (Electron 45.4.1 terminates the process if it runs before the first
  load); the selected preset is applied on `did-finish-load` and re-applied when
  the document is replaced (`did-navigate`). Destroyed webContents are guarded.
  Emulation uses desktop-style view metrics (`screenPosition: "desktop"`) with
  the exact preset `viewSize` for every preset and a fit scale computed from the
  panel bounds, so the CSS viewport equals the preset exactly (1280×800 /
  768×1024 / 390×844). Chromium's mobile layout-viewport fallback (980px) is
  not used; mobile layout-viewport emulation is not performed.
- Navigation status transitions (`loading`, `ready`, `error`, `blocked`,
  `stopped`) emit a `state` `PreviewEvent` with the updated `PreviewTaskState`
  so the trusted UI leaves `loading` and enables the picker when the page is
  ready. `blocked` still emits `navigation-blocked` (and
  `external-opt-in-required` when relevant) before the state event.
- Persisted non-Canon UI state:
  - Path: `<stateDir>/projects/<storageKey(projectId)>/preview-state.json`
    (`<stateDir>` = `VIOLETTE_STATE_DIR`, else `<userData>/violette`).
  - Atomic write: temp file + retrying rename (EPERM/EACCES/EBUSY/ENOTEMPTY).
  - Fields per task (`PersistedPreviewTaskState`): sanitized `url`, bounded
    `history` (max 50, sanitized URLs + `visitedAt`), `historyIndex`, `device`,
    `updatedAt`. File envelope: `{schemaVersion: 1, projectId, tasks}`.
  - Only loopback URLs are persisted in `url`/`history`; external HTTPS URLs are
    excluded so session-only external usage never leaks into the state file.
    Cookies/storage/service workers are never persisted (in-memory partition),
    nor are opt-ins, selections, excerpts, errors, status/blocked notices, or
    screenshots.
  - Load re-validates every URL against the policy with an empty opt-in set;
    blocked/non-loopback entries are dropped (`url` → `null`, bad history
    entries dropped; invalid task ids dropped). Corrupt files are discarded.
  - Restore on task switch and app restart; external URLs require a fresh
    opt-in.

## 5. Deviations / implementation notes vs PREVIEW_INTERFACE

1. **IPC names.** The work item specifies `create`, `setBounds`, `show`, `hide`,
   `destroy`, `navigate`, `reload`, `stop`, `back`, `forward`, `openExternal`,
   `setDevice`, `pickStart`, `pickCancel`, `onPickResult`, `setExternalOptIn`,
   `getState`. These are exposed on `PreviewIpcService` over Theia's existing
   Electron IPC RPC channel (not a new preload bridge). The PREVIEW_INTERFACE
   names (`open`, `showSurface`, `hideSurface`, `releaseTask`,
   `allowExternalOrigin`, `revokeExternalOrigin`, `pickElement`,
   `cancelPicker`) exist on `PreviewManager`; the IPC facade maps the work-item
   names onto them. `pickStart` returns immediately and the result is pushed via
   `PreviewIpcClient.onPickResult({taskId, result})`; `onEvent` is not exposed
   over IPC (blocked/opt-in information is carried in returned
   `PreviewTaskState`s and `onEvent` remains available on the manager).
2. **Window binding.** Live views are owned per `(windowId, taskId)`; each app
   window has at most one live preview view (for the task in that window's
   Browser tab). `PreviewManager` methods take an optional target window;
   `PreviewIpcServer.connect(client, { sender, senderFrame })` (and
   `connectFromSender`) resolves that window from the validated IPC sender via
   `ElectronPreviewPort.resolveWindowForSender`, rejecting preview
   `WebContentsView`s, non-main frames, destroyed senders, and senders not owned
   by the app window's own renderer. `PreviewIpcServer` also supports a
   `resolveSenderWindow` seam for tests. The legacy Theia
   `ElectronConnectionHandler` binding still calls `connect(client)` without a
   sender (theia's `RpcConnectionHandler` does not expose the channel/sender), so
   that path falls back to the focused host window until a sender-aware preload
   bridge is wired; the per-window implementation itself is complete and
   independently verified.
3. **Task gate.** `PreviewTaskGate` is supported and injectable on
   `PreviewManager`, but the Electron-main wiring currently uses the default
   gate (task-id slug grammar accepted; `taskExists`/`isActive` true). Electron
   main does not have the backend's task registry in B1; wiring a live
   host-injected gate is left to integration. Invalid ids reject with
   `PREVIEW_TASK_NOT_FOUND`; a rejecting gate maps to
   `PREVIEW_TASK_NOT_FOUND`/`PREVIEW_TASK_INACTIVE`.
4. **Project id for the state path.** `PreviewIpcServer` resolves the project id
   from `<stateDir>/last-project.json` (`deriveProjectId(root basename,
   realpath)`) when the manager is first used; if no project is recorded it uses
   `"unopened"`. A project change after the manager was created is not
   re-keyed automatically in B1.
5. **Bounds zoom.** `setBounds(taskId, rect)` accepts a `PreviewRect` in
   app-renderer CSS pixels (assumed zoom 1). `PreviewSurfaceBinding.zoomFactor`
   is accepted by `showSurface` but not applied; the renderer should pass
   already-DIP bounds.
6. **Role heuristic.** `role` is `null` when neither an explicit `role`
   attribute nor an implicit heuristic matches; the ADR's list mentions `none`.
   Explicit and matched implicit roles (`button`, `link`, `textbox`, `checkbox`,
   `radio`, `heading`, `img`, `list`, `listitem`, `navigation`, `main`,
   `dialog`) are returned.
7. **Picker redaction extras.** `outerHTMLSnippet` page sanitization
   also emits `omitted-content` and `password-value` redaction kinds in
   addition to `comment`, `value-attribute`, `textarea-value`, `hidden-field`.
8. **Context helpers.** `common/preview.ts` re-exports the canonical
   `createContextAttachment`, `serializeContextAttachment`,
   `parseContextAttachments`, `composeRunMessage`, header/trailer/notice
   constants, and `ElementSelection`/`ContextAttachment` types from
   `common/preview-attachment.ts` (the single implementation, including
   PREVIEW_DECISIONS §1's bounded/redacted excerpt and metadata-only mode).
   This module keeps no second metadata-only implementation.
9. **Opt-in event wording.** External HTTPS opt-in is exposed through
   `setExternalOptIn(taskId, origin, boolean)`; the manager's `PreviewEvent`
   stream includes `external-opt-in-required` and `navigation-blocked`, while
   IPC callers see the blocked state returned from `navigate`/`open`/history
   operations and in `getState`.
10. **Stop internal page.** `stop()` unloads to `about:blank` via an internal
    allowed path only while `status === "stopped"`; policy still blocks
    page-initiated `about:blank`.

## 6. Tests

Command (in `apps/ade`, Node `--test` on compiled `lib-test`):

```bash
npx tsc -p packages/ade-shell/tsconfig.test.json
node --test packages/ade-shell/lib-test/test/preview/url-policy.test.js \
  packages/ade-shell/lib-test/test/preview/state-store.test.js \
  packages/ade-shell/lib-test/test/preview/selection.test.js \
  packages/ade-shell/lib-test/test/preview/preview-manager.test.js \
  packages/ade-shell/lib-test/test/preview/preview-fixes.test.js
```

Real Electron 45 regression probe (after `node scripts/build-host-for-tests.mjs`):

```bash
apps/ade/node_modules/electron/dist/electron.exe \
  apps/ade/packages/ade-shell/test/preview/real-electron-fixes-probe.cjs \
  .tmp/probe-fixes.json
```

Result at fix time: **35/35 B1 preview tests pass**; `tsc -p
packages/ade-shell/tsconfig.json --noEmit` and `tsconfig.test.json --noEmit`
pass. Real Electron 45.4.1 probe passed: blank-surface `showSurface` returns
without crash (`emulationCalls: 0`); responsive-fixture viewports are exactly
Desktop 1280×800, Tablet 768×1024, Mobile 390×844; navigation emitted state
events `loading` → `ready` → `blocked` → `stopped`; adapter sender validation
accepted the app window main frame and refused the preview view, null sender.
The B3 verification cases PV-FUN-01, PV-FUN-02, PV-FUN-04, PV-FUN-06 pass in
real mode (PV-FUN-05 still routes to B2's transcript rendering). The manager
tests use a deterministic fake Electron port (`test/preview/fake-electron.ts`)
that models Electron 45 views, sessions, permission/popup/download handlers,
isolated-world execution, window attachment, and multiple windows; the real
probe covers Electron-binary behavior, not packaged E2E.

Coverage map to required cases:

- Session isolation: distinct per-task partitions, no `persist:`, no
  `defaultSession`, per-task session cleanup on `destroy`, other task untouched.
- Navigation blocking: `file:`, `javascript:`, `data:`, `blob:`, `about:`,
  non-loopback `http`, credentials, invalid URLs, host suffix tricks, external
  HTTPS opt-in requirement/exactness; `will-navigate` and `will-redirect`
  prevention.
- Permission denial: both request and check handlers deny camera/media,
  geolocation, notifications, clipboard-read, fullscreen, USB/serial/MIDI,
  pointer lock, openExternal, unknown.
- Popup/download denial: `setWindowOpenHandler` denies and records
  `popup_blocked`; `will-download` prevents/cancels and records
  `download_blocked`.
- Opt-in session-only: exact origin/task scope, subdomain/other-origin/plaintext
  blocked, revoked opt-in, new manager after restart blocks again, state file
  contains no external origin/URL.
- Task switch destroys view: old view removed/closed before new view creation;
  state/URL/history/device restored; persisted restore across restart.
- Blank-surface/emulation: `showSurface` on a blank task records bounds without
  calling `enableDeviceEmulation`; the preset is applied on `did-finish-load`
  and on document replacement; destroyed views are guarded.
- Device presets: desktop-style view metrics yield exact 1280×800 / 768×1024 /
  390×844 CSS viewports (no 980px mobile layout fallback).
- State events: navigation transitions emit `state` events for loading, ready,
  error, blocked, and stopped.
- Per-window ownership: two windows keep simultaneous live views for different
  tasks; a task switch destroys only that window's previous view; explicit
  window scoping and sender validation; `releaseTask` disposes all views for a
  task across windows and clears its partition once.
- Picker bounded fields: isolated world 1001, closed-shadow script, no
  injection before user `pickStart`, requires visible/ready, bounded
  UTF-8/char fields, clamped geometry, redaction of secrets + live extra
  secrets, hashes over redacted bytes, truncation flags, cancel/Escape/
  navigation/task-switch/stop reasons, no screenshot surface.
- Policy/persistence/picker script unit tests also cover URL sanitization,
  external-origin parsing, partition naming, WebPreferences flags, atomic state
  file shape/re-validation/50-entry cap, UTF-8 truncation, context
  serialization/parsing/composition.
