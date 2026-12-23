# Theia Integration Map — Violette ADE Spike

Status: **evidence gathered** for a browser-target Theia shell with a custom task console
and a deterministic FakeRuntime backend. Desktop/Electron packaging is **INCONCLUSIVE**
(see §7).

- Date: 2026-12-11
- Theia: **1.77.1** (exact, all `@theia/*` packages)
- Node used for evidence: **26.13.1** (npm 12.2.2)
- Host: Windows 10.0.26300 x64
- App root: `spikes/theia-shell`
- Spike branch: `spike/theia-shell` (assigned worktree)

Evidence index:

| Evidence | Location |
| --- | --- |
| Clean install log (`npm ci`) | `docs/spikes/theia/evidence/install.log` |
| Production build log | `docs/spikes/theia/evidence/build.log` |
| Smoke/start log | `docs/spikes/theia/evidence/start.log` |
| Protocol test log | `docs/spikes/theia/evidence/protocol-tests.log` |
| UI smoke log | `docs/spikes/theia/evidence/ui-smoke.log` |
| UI assertions JSON | `docs/spikes/theia/evidence/ui-smoke.json` |
| Shell screenshot | `docs/spikes/theia/evidence/00-shell.png` |
| Approval screenshot | `docs/spikes/theia/evidence/01-approval.png` |
| Diff screenshot | `docs/spikes/theia/evidence/02-diff.png` |
| Reconnect screenshot | `docs/spikes/theia/evidence/03-reconnect.png` |
| Task switch screenshot | `docs/spikes/theia/evidence/04-switch.png` |
| Cancel screenshot | `docs/spikes/theia/evidence/05-cancel.png` |

---

## 1. Required Theia extension points

A custom Theia application is an application package plus one or more **extension
packages**. The app is not modified after generation; the extension is discovered through
its own `package.json`.

| Requirement | Theia mechanism used | File |
| --- | --- | --- |
| App manifest, pinned deps, Theia target | `package.json` with `"theia": { "target": "browser" }`, exact versions | `spikes/theia-shell/package.json` |
| Extension discovery | `"theiaExtensions": [{ "frontend": ..., "backend": ... }]` | `packages/task-shell/package.json` |
| Frontend DI | Inversify `ContainerModule` binding widget, client, contributions | `src/browser/task-frontend-module.ts` |
| Backend DI | Inversify `ContainerModule` binding service + `ConnectionHandler` | `src/node/task-backend-module.ts` |
| Startup/layout hook | `FrontendApplicationContribution.initializeLayout` + `onStart` | `src/browser/task-console-contribution.ts` |
| Command palette entry | `CommandContribution` (`violette-ade:task-console.toggle`) | same |
| Custom widget | `ReactWidget` subclass | `src/browser/task-console-widget.tsx` |
| Frontend/backend service | `RpcConnectionHandler` + `WebSocketConnectionProvider.createProxy` | backend module / `task-runtime-client.ts` |
| Editor opening | `OpenerService` + `open(uri)` | contribution, widget |
| Diff | `DiffUris.encode(left, right)` + `OpenerService` | `task-console-widget.tsx` |

**Minimal working dependency set** (the rest came transitively): `@theia/core`,
`@theia/editor`, `@theia/filesystem`, `@theia/monaco`, `@theia/workspace`,
`@theia/preferences`. Omitting `@theia/preferences` produced a hard startup failure:
`No matching bindings found for serviceIdentifier: Symbol(PreferenceProvider)` when
opening the Monaco editor.

The app contains **no edits to generated files** (`src-gen/**` is generated and
git-ignored). Custom code lives only in `packages/task-shell` and is compiled by `tsc`
into `lib/` before `theia build`.

## 2. Frontend/backend DI and IPC boundaries

```
Browser (Theia frontend)                         Node (Theia backend)
─────────────────────────                        ────────────────────
TaskConsoleWidget (React)                        FakeRuntimeServer (singleton)
  │  uses                                          │  owns FakeRuntimeEngine
  ▼                                               │  (deterministic script, timers,
TaskRuntimeClient ── RpcProxy<FakeRuntimeService> ─┤   event log, approval state)
  │    WebSocketConnectionProvider.createProxy(     │
  │      '/services/violette-ade/spike-task-runtime',   │
  │      this  ← FakeRuntimeClient target)          │
  │                                                │
  └── deliverEvent(event) ◄── client proxy ◄───────┘  RpcConnectionHandler factory
```

- Shared wire contract: `src/common/task-protocol.ts`.
  - `FakeRuntimeService`: `listTasks`, `subscribe(taskId, afterSeq)`, `startRun`,
    `cancelRun`, `resolveApproval`, `getSampleFiles`.
  - `FakeRuntimeClient`: `deliverEvent(event)` push channel.
  - Every event carries `eventId`, `seq`, `taskId`, `at`.
- Server side binds `ConnectionHandler` to `RpcConnectionHandler<FakeRuntimeClient>`.
  For each connection the factory receives the client proxy, stores it via
  `FakeRuntimeServer.setClient`, and exposes the singleton service. A reconnect creates a
  new client proxy while the service (and its event log) survives.
- Client side calls `connection.createProxy<FakeRuntimeService>(path, this)`. The returned
  `RpcProxy` exposes `onDidOpenConnection`; the client uses it to resync active tasks.
- Serialization is Theia's JSON-RPC over `ws`, not a custom protocol. No HTTP endpoints
  were added.

### Reconnect semantics implemented

1. Client tracks `lastSeq` **per task** in `TaskEventAccumulator`.
2. Backend retains every event per task for the process lifetime.
3. `subscribe(taskId, afterSeq)` returns only `seq > afterSeq`.
4. Client ignores duplicate `seq`/`eventId` even if a backlog is delivered twice.
5. Out-of-order arrivals are buffered by `seq` and materialized in order, so a live push
   that overtakes a reconnect backlog cannot drop the earlier replayed events.
6. UI `Simulate disconnect` stops applying live pushes (they are counted as dropped).
   `Reconnect (afterSeq)` fetches the gap and renders only the missing events.

Measured UI run (see `ui-smoke.json`): `live: 2`, `replayed: 3`,
`dropped while offline: 3`, `duplicates ignored: 0`, rendered messages `1 -> 3`.
The protocol test independently re-delivers the same backlog and asserts the message
count does not change (`protocol-tests.log`, test
`T3: subscribe(afterSeq) replays the exact gap...`). A second test proves out-of-order
delivery is buffered and rendered in seq order.

**INCONCLUSIVE:** an actual websocket drop was not forced. The `onDidOpenConnection`
resync path is wired but was exercised only by the application-level simulation, not by
killing the socket or restarting the backend. Backend restart would also lose the
in-memory event log; durable replay is out of scope for this spike.

## 3. Custom widget complexity

Measured custom source: **1,478 lines** TypeScript/TSX across 9 files.

| Layer | Lines | Complexity notes |
| --- | ---: | --- |
| Shared protocol + accumulator | 274 | Pure TS; unit-tested without Theia |
| FakeRuntime engine + server | 403 | Timers, approval pause, cancellation, replay log |
| Backend module | 21 | Standard `RpcConnectionHandler` wiring |
| Frontend client | 295 | DI, RPC proxy, per-task models, reconnect, counters |
| Widget + contribution + module | 485 | ReactWidget UI, layout hook, commands, file/diff actions |

What was easy: `ReactWidget`, DI bindings, command registration, opening editor/diff.
What was non-trivial: per-task client state and reconnect bookkeeping (ours, not Theia's);
the shell's default right-panel width required `ApplicationShell.resize(380, 'right')`.

Not built in this spike: composer, markdown rendering, transcript virtualization,
keybindings/focus management, accessibility pass, multi-run persistence. A production
task console should expect materially more UI code than this proof.

## 4. Editor and diff reuse

- On `onStart`, the app opens `sample-workspace/src/greeter.ts` with
  `open(openerService, new URI(fileUri))`. Monaco loaded unchanged; no editor code was
  written. Screenshot `00-shell.png`.
- Diff is created with **`DiffUris.encode(originalUri, proposedUri, label)`** from
  `@theia/core/lib/browser/diff-uris` and opened through the same `OpenerService`.
  Monaco's own diff editor renders it; no diff algorithm or custom editor exists.
  Screenshot `02-diff.png` shows side-by-side highlighting of
  `greeter.ts` vs `greeter.proposed.ts`.
- The sample file pair is static; FakeRuntime does not produce patches. This is
  deliberate: T4 proves reuse, not a patch format.

## 5. Terminal reuse (expected later)

Not attempted in this spike. Expected path: add `@theia/terminal` (plus
`@theia/process`) as an app dependency and create terminal widgets through Theia's
terminal frontend services; the backend uses `node-pty`.

Packaging impact to expect: `node-pty` is a native module and `@theia/process` is not in
this spike. On Windows it requires either a shipped prebuild matching the runtime or
Visual Studio Build Tools — the same class of problem as `drivelist` (§7). Mark terminal
feasibility **INCONCLUSIVE** until exercised.

## 6. Reliance on private or unstable APIs

No private internals, no generated-file edits, no monkey-patching of Theia.

However, several imports are **deep package paths** (`@theia/core/lib/...`), which is
Theia's normal convention but not a semver-stable public façade. One is explicitly
deprecated in 1.77.1:

- `WebSocketConnectionProvider` (used for `createProxy`) is marked **`@deprecated`** in
  `@theia/core/lib/browser/messaging/ws-connection-provider.d.ts`: "use
  `RemoteConnectionProvider` as the injection symbol and `ServiceConnectionProvider` as
  the type instead." The spike pins Theia 1.77.1, so this works; upgrading should migrate
  this call site.
- Also used: `RpcConnectionHandler`, `ReactWidget`, `DiffUris`, `ApplicationShell.resize`,
  `ApplicationShell.addWidget`. All are public exports but deep-path imports.
- `ApplicationShell.resize(size, area)` is a public method; layout width behavior may
  change across releases.

Expected upgrade cost: low-to-moderate for this extension (≈1.5k lines), dominated by
RPC client refresh and widget API changes, not by build scaffolding.

## 7. Packaging requirements and blockers

### Proven: browser target

- Clean install: `npm ci` from the committed `package-lock.json`, **49 s** on a warm npm
  cache (log: `evidence/install.log`; 774 packages).
- Production build: `npm run build:prod` → `theia build --mode production`
  (log: `evidence/build.log`).- Launch: `npm start` → `scripts/start.mjs` → `theia start --port 3100`.
- UI smoke against the production bundle: `node scripts/ui-smoke.mjs` — **8/8 checks
  pass** (log/assertions: `evidence/ui-smoke.log`, `evidence/ui-smoke.json`).
- Production frontend weight: **12.1 MB** raw `bundle.js` (3.2 MB gzip) plus
  **1.15 MB** gzip CSS, dominated by Theia/Monaco. Build time is not the issue; artifact
  size is.
- The only browser console warning is a **404 for `/favicon.ico`** (cosmetic; the spike
  serves no favicon). Recorded as `PASS_WITH_WARNINGS` in `ui-smoke.json`.

### Native-module blocker (documented, worked around)

`drivelist@12.0.2` is imported eagerly by `@theia/core`'s `EnvVariablesServer` backend
service. On this host:

- `prebuild-install` 404s: no `drivelist-v12.0.2-napi-v8-win32-x64` artifact exists.
- Fallback `node-gyp rebuild` fails: no Visual Studio installation.
- npm 12 blocks untrusted install scripts by default; approving `drivelist` would make
  `npm ci` fail rather than fix it.

Workaround in the spike (does not patch Theia or generated files):
`scripts/prepare-native-stub.mjs` creates the `.node` path expected by Theia's esbuild
bundler; `scripts/drivelist-shim.js` intercepts `require(...drivelist.node)` at runtime
and returns `{ list(cb) { cb(null, []) } }`. It feeds only Theia's drive enumeration; the
task runtime never uses it. `scripts/start.mjs` passes the shim by **absolute** path
because Node 26 does not resolve a relative `--require` preload and Theia's backend fork
inherits `process.execArgv`.

Consequence: the spike runs on a stock dependency graph with one stubbed, non-essential
native module. Any production desktop build must ship/build `drivelist` for the target
runtime, or keep an equivalent documented shim.

### Not proven: Electron/desktop packaging (INCONCLUSIVE)

No Electron target was created. Exact remaining work/blockers:

1. Add `@theia/electron` (and Electron itself) and switch/add an electron target.
2. Run `theia rebuild electron` / `theia package`; this requires native binaries for the
   Electron ABI (`drivelist`, `keytar`, likely `node-pty` later).
3. Installer signing/notarization is platform-specific and was not attempted.
4. The browser shell was the only smoke launch available in this environment.

Therefore: the **shell** is proven; **installable desktop packaging** is not. Do not
claim packaging readiness from this spike.

## 8. Reproduction commands

```bash
cd spikes/theia-shell
npm ci
npm run test:protocol
npm run build:prod
npm start                 # terminal 1, http://127.0.0.1:3100
node scripts/ui-smoke.mjs # terminal 2, writes docs/spikes/theia/evidence/*
```

Environment pins: Theia 1.77.1, TypeScript 5.9.3, playwright-core 1.66.0, Node 26.13.1
(evidence host), Edge Chromium for UI automation. `package-lock.json` is committed.

## 9. File inventory (custom code)

```
spikes/theia-shell/
  package.json, package-lock.json
  packages/task-shell/
    package.json                     # theiaExtensions
    src/common/task-protocol.ts
    src/common/event-accumulator.ts
    src/browser/task-runtime-client.ts
    src/browser/task-console-widget.tsx
    src/browser/task-console-contribution.ts
    src/browser/task-frontend-module.ts
    src/node/fake-runtime-engine.ts
    src/node/fake-runtime-server.ts
    src/node/task-backend-module.ts
    test/fake-runtime.test.mjs
  sample-workspace/src/greeter.ts
  sample-workspace/src/greeter.proposed.ts
  scripts/{start,drivelist-shim,prepare-native-stub,clean-extension,ui-smoke}.*
```
