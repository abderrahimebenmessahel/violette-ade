# Theia Integration Spike — Decision Memo

**Recommendation: THEIA GO** — conditional on the packaging gate in §4. Theia is a
practical shell for a task-centric agentic development environment, but this spike does
**not** prove an installable desktop build.

- Date: 2026-12-11
- Worktree/branch: `spike/theia-shell` (assigned worktree, not merged)
- Theia: **1.77.1** (exact); TypeScript 5.9.3; Node 26.13.1; Windows 10.0.26300 x64
- Scope: browser-target Theia app, one custom task widget, deterministic FakeRuntime
  backend. **No Theia AI orchestrator. No real Polycode. No production code.**

Evidence index: `docs/spikes/theia/INTEGRATION_MAP.md`, plus
`docs/spikes/theia/evidence/` (install/build/start/test logs, UI assertions,
six screenshots).

---

## 1. What works, with evidence

| Requirement | Result | Evidence |
| --- | --- | --- |
| **T1 Reproducible shell** | Clean `npm ci` (774 packages, 49 s) and `theia build --mode production` with 0 errors; app serves on `127.0.0.1:3100`. All `@theia/*` pinned to 1.77.1; lockfile committed. | `evidence/install.log`, `evidence/build.log`, `evidence/start.log`, `spikes/theia-shell/package.json`, `package-lock.json` |
| **T2 Custom task widget** | `ReactWidget` registered through a Theia extension and DI. Shows task title, run state, streamed messages, seq/event badges, and one interactive approval request. No generated-file edits, no private internals. | `src/browser/task-console-widget.tsx`, `task-frontend-module.ts`, `evidence/01-approval.png`, UI check "T2/T3 streamed messages + approval request" in `ui-smoke.json` |
| **T3 Fake streaming backend** | `RpcConnectionHandler` + client proxy over Theia's websocket RPC. Events carry `eventId`, `seq`, `taskId`. `subscribe(taskId, afterSeq)` replays gaps. Measured: 3 events dropped while offline, 3 replayed, **0 duplicate renders**, rendered messages 1 → 3. | `src/node/task-backend-module.ts`, `fake-runtime-engine.ts`, `src/browser/task-runtime-client.ts`, `evidence/03-reconnect.png`, `evidence/ui-smoke.log`, `evidence/protocol-tests.log` |
| **T4 Editor and diff** | `greeter.ts` opens automatically in unchanged Monaco. `DiffUris.encode(original, proposed)` renders a real side-by-side Monaco diff of `greeter.ts` vs `greeter.proposed.ts`. No editor or diff code written. | `src/browser/task-console-contribution.ts`, `task-console-widget.tsx`, `evidence/00-shell.png`, `evidence/02-diff.png` |
| **T5 Cancellation and switching** | Cancel stops the script and reaches `cancelled`. Alpha and Beta keep separate transcripts; a Beta event is absent from the Alpha view and vice versa. | `evidence/05-cancel.png`, `evidence/04-switch.png`, UI check "T5 task switching isolates transcripts", protocol tests "cancellation stops the stream" and "two tasks stream independently" |
| **T6 Build evidence** | Clean production build passes; full UI smoke passes **8/8** against the production bundle. Desktop/Electron packaging is **INCONCLUSIVE** (see §2). | `evidence/build.log`, `evidence/start.log`, `evidence/ui-smoke.log`, `evidence/ui-smoke.json` |

Protocol tests: **7/7 pass** (`evidence/protocol-tests.log`). They cover deterministic
sequencing, approval approve/deny, cancellation, task isolation, `afterSeq` gap replay,
duplicate-suppression under at-least-once re-delivery, and out-of-order buffering so a
live push cannot jump ahead of a reconnect backlog.

Custom implementation size: **1,478 lines** TS/TSX plus 475 lines of tests/scripts. This
is a small, well-contained extension surface.

## 2. What failed or remains inconclusive

1. **Desktop/Electron packaging — INCONCLUSIVE.** No Electron target, installer, or
   packaged smoke launch was produced. Remaining work: `@theia/electron`, Electron binary,
   `theia package`, and native rebuilds (`drivelist`, `keytar`, later `node-pty`). The
   only smoke launch was the browser shell. Packaging readiness must not be claimed.
2. **Real transport reconnect — INCONCLUSIVE.** The reconnect proof simulates an offline
   client (live pushes ignored) and replays with `afterSeq`; it does not kill the
   websocket or restart the backend. `onDidOpenConnection` resync is wired but not
   exercised by a real drop. Backend restart also loses the in-memory event log; durable
   replay was out of scope.
3. **Terminal — NOT ATTEMPTED.** Expected reuse path is `@theia/terminal` +
   `@theia/process` + `node-pty`; native-module risk applies.
4. **Native dependency blocker (environment).** `drivelist@12.0.2` has no
   `win32-x64` N-API prebuild and cannot compile without Visual Studio, yet
   `@theia/core` imports it eagerly. The spike uses a documented runtime shim for its
   non-essential drive list (`scripts/drivelist-shim.js`, `prepare-native-stub.mjs`).
   This is **not** production-safe; a shipped desktop build needs real binaries.
5. **Cosmetic 404.** The browser requests `/favicon.ico`, which the spike does not serve.
   It appears as `PASS_WITH_WARNINGS` in `ui-smoke.json`; it does not affect
   functionality.
6. **Out of scope by instruction:** no Theia AI, no real Polycode, no production
   integration, no merge.

## 3. Expected maintenance burden

- **API surface:** The extension uses public Theia mechanisms, but via deep imports
  (`@theia/core/lib/...`). One used API is explicitly deprecated in 1.77.1:
  `WebSocketConnectionProvider` (migration target: `RemoteConnectionProvider` /
  `ServiceConnectionProvider`). The RPC call site must be migrated on a near-term
  upgrade.
- **Upgrade cadence:** Theia releases monthly. Expect lockstep bumps of all `@theia/*`
  packages and occasional deep-import churn. For this ~1.5k-line surface, a normal
  upgrade should be measured in hours to a few days, not weeks — but that estimate is
  **unverified**; only 1.77.1 was tested.
- **Packaging/native matrix:** Windows + Node/Electron ABI combinations are the largest
  recurring cost (`drivelist`, `keytar`, `node-pty`). Budget for prebuilt binaries or a
  build-tools pipeline per supported OS.
- **Weight:** 774 packages and ~343 MB dev `node_modules`; production frontend bundle
  **12.1 MB raw / 3.2 MB gzip** (plus 1.15 MB gzip CSS), dominated by Theia/Monaco. That
  is normal for an IDE shell but material for an ADE installer.
- **Debugging:** Build errors are esbuild-based and fast (production build < 2 s here),
  which helps. DI binding failures are the main trap; adding `@theia/preferences` was
  required to make Monaco open at all.

## 4. Recommendation and gates

### THEIA GO

Rationale, from evidence rather than preference:

1. Every interactive requirement in this spike maps to a supported Theia mechanism:
   widget/DI, full-duplex RPC, editor opening, Monaco diff, commands, layout.
2. The parts that would be expensive to build from scratch — Monaco, diff, layout,
   file system, preferences, theming — came for free and worked without modification.
3. Integration friction was modest and local: ~1.5k lines, no private API hacks, no
   generated-file edits. The one hard failure (`PreferenceProvider`) was a missing
   package, not a shell limitation.
4. The remaining failures are packaging/environment problems that a custom shell would
   also face (Electron, native modules, installers). They do not justify a pivot now.

**Mandatory gate before production commitment — Packaging Spike P1:**

1. Create/switch an Electron target with `@theia/electron`.
2. Build a Windows installer (`theia package`), including native binaries for
   `drivelist`, `keytar`, and later `node-pty`.
3. Launch the packaged app and repeat T2–T5 against it.
4. If P1 succeeds, **THEIA GO stands**. If P1 fails irrecoverably under the time box,
   revisit with the pivot constraints below.

Additional conditions:

- **P2:** Prove terminal reuse with `node-pty` on Windows before relying on it.
- **P3:** Migrate off deprecated `WebSocketConnectionProvider` during the next upgrade.
- **P4:** Remove the drivelist shim for any shipped build; keep it only as a documented
  local-development workaround if absolutely necessary.
- **P5:** Force at least one real socket drop and one backend-restart scenario; add
  durable event logging if backend restarts must be survivable.

### Constraints that would justify a SHELL PIVOT

Do **not** start an alternative shell now. Pivot only if evidence later shows one or more
of the following:

1. A signed/installable desktop build cannot be produced on the target OS within the
   gate budget because of native-module or Theia packaging limits.
2. The task-centric UX requires replacing Theia shell areas (layout, editor, diff)
   instead of extending them, erasing the reuse advantage measured here.
3. A required Theia upgrade breaks the public extension/RPC APIs used here more than
   once per release cycle, making the maintenance surface unpredictable.
4. The packaged app's footprint/startup (12 MB+ bundle, IDE-scale dependency tree) is
   unacceptable for the product's distribution constraints.

Until then, the evidence supports building the minimal ADE workbench on Theia rather than
pivoting to a hand-built shell.
