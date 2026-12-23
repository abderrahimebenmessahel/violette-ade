# Packaged Lifecycle Memo — build reproducibility and restart

**Date:** 2026-12-12

**Branch:** `task/build-repro-and-packaged-restart` (from decision baseline `fdd80a2`)
**Scope:** D1–D5 of the build-reproducibility/packaged-lifecycle gate. Fake runtime only; no Polycode, Canon, browser preview, MCP or agent bash integration.

---

## 0. Bottom line

| Gate | Result | Strength / caveat |
|---|---|---|
| **D1 — reproducible build** | **PASS on the standard toolchain and in CI; INCONCLUSIVE for byte-for-byte rebuilds.** | The standard path was executed for real on `windows-latest` (VS 2026, pinned MSVC `14.44.35207`, SDK `10.0.26100.0`): all three source-only addons compiled, the package is unsigned, 12/12 unit tests and 58/58 packaged checks passed. See [CI_RESULT.md](CI_RESULT.md). The earlier local clean rebuild (92.7 s) used an explicit `prebuilt-fallback` and is local evidence only. Recompiled addons are not byte-identical across CI attempts (§9 of CI_RESULT). |
| **D2 — packaged backend restart** | **PASS** | Real `taskkill` of the forked backend in the packaged app; same-port supervisor restart; transcript survived; resubscribe used `afterSeq=5`; 3 downtime events replayed; state `interrupted`; 0 duplicates; no reload. Also passes with all windows closed and reopened. 58/58 packaged checks across the three scenarios. |
| **D3 — token rotation** | **PASS for the adapter and packaged no-op; INCONCLUSIVE for browser rotation under proxies/multi-tab.** | Adapter isolated and unit-tested (6 cases). Packaged restart observes `electron-security-token`, no fetch, no 403. Stock behavior documented in [TOKEN_ADAPTER.md](TOKEN_ADAPTER.md). |
| **D4 — packaged multi-window** | **PASS** | Two real `BrowserWindow`s: A scoped to alpha, B to alpha+beta. A's socket was closed while B stayed live and streamed beta; A reconnected with `afterSeq=5`; both survived a backend kill; no cross-task leakage. |
| **D5 — budgets** | **PASS against all proposed budgets** | See §6. Measurements are from the clean-built unsigned package. |

The critical desktop question — *does the packaged app recover from backend loss without a manual reload and without duplicating the transcript?* — is now **demonstrated**, not inferred from a browser target.

---

## 1. What was built

The application is a Theia 1.77.1 Electron app with a deterministic fake task runtime and a durable JSONL journal. The gate adds only the lifecycle pieces:

1. **Backend supervisor** (`packages/gate-task-shell/src/electron-main/supervised-application.ts`). Subclasses Theia's `ElectronMainApplication`, rebinding it through the supported extension container module.
   - The initial child may bind port 0 (Electron default). The learned port is stored and passed as `--port <port>` on every restart, so existing windows keep the same origin.
   - Detects child exit, restarts with bounded backoff, and records a JSONL lifecycle log (spawn, ready, exit, restart, quit).
   - Reuses the Electron security token and the already-installed localhost header hook.
   - `--gate-keep-alive` keeps the process alive when the last window closes.
   - `--gate-tasks=<ids>` opens a window scoped to those tasks.
2. **Journal-backed fake runtime** (existing gate code, retained): seq is monotonic per task for the journal lifetime; an event is appended before it is pushed or acknowledged; a restart appends `run-interrupted` instead of resuming.
3. **Token adapter** (`src/browser/token-refresh-adapter.ts`): browser mode performs a cache-busting same-origin request before reconnect; Electron mode is an explicit no-op.
4. **Packaged lifecycle harness** (`scripts/packaged-lifecycle-smoke.mjs`): Playwright drives the packaged `.exe`, kills the real backend process, appends downtime events to the journal from a separate process, and asserts renderer state, journal, lifecycle and backend logs.
5. **Build path** (`scripts/check-prerequisites.mjs`, `prepare-native.mjs`, `clean-build.mjs`, `verify-unsigned.mjs`, `package-metrics.mjs`) and `.github/workflows/windows-packaged-lifecycle.yml`.

No global `Module._load` patch, fake native binary, or drivelist shim was carried forward. `verify:no-shims` and the package metrics check that the addons are real PE files.

---

## 2. D1 — reproducible build

### 2.1 Pinned toolchain

| Component | Pin |
|---|---|
| Node | **22.24.0** |
| npm | **10.9.9** |
| Electron | **45.4.1** (embedded Node 24.22.3, ABI 150) |
| Theia | **1.77.1** |
| TypeScript | 5.9.3 |
| electron-builder | 26.18.0 |
| MSVC | 14.44.35207 (VS 2022 Build Tools) |
| Windows SDK | 10.0.26100.0 |

`npm run check:prereqs` prints the observed versions and fails on a Node/npm mismatch or a missing native toolchain. `evidence/prerequisites.json` records the local run.

### 2.2 Clean rebuild and unsigned artifact

`node scripts/clean-build.mjs` deletes `node_modules`, `lib`, `src-gen`, `dist` and the extension's compiled `lib`, runs `npm ci --ignore-scripts` from the committed `package-lock.json`, prepares native addons, builds production Electron, packages, verifies Authenticode `NotSigned`, and records metrics.

| Phase | Time |
|---|---:|
| clean (fresh copy) | 0.01 s |
| `npm ci --ignore-scripts` | 58.7 s |
| prerequisites | 0.4 s |
| native prepare | 2.4 s |
| production build | 6.3 s |
| package (`--win --dir`) | 22.4 s |
| unsigned check | 1.6 s |
| **total** | **92.7 s (1 m 33 s)** |

Artifact:

- `<cleanroom>/app/dist/win-unpacked/Violette ADE Packaged Restart Gate.exe` (clean-room copy), **249,978,368 B**, SHA-256 `0a88dff2…2687`.
- Unpacked package **546,156,564 B** (520.8 MiB); `app.asar` **155,901,540 B** (148.7 MiB); 300 files.
- Authenticode status **`NotSigned`** (`evidence/unsigned.json`).
- `signAndEditExecutable: false`; no signing material in the package.

Evidence: [clean-build.json](../../../spikes/theia-packaged-restart/evidence/clean-build.json), [package-metrics.json](../../../spikes/theia-packaged-restart/evidence/package-metrics.json), [unsigned.json](../../../spikes/theia-packaged-restart/evidence/unsigned.json), [no-shims.json](../../../spikes/theia-packaged-restart/evidence/no-shims.json).

`clean-build.json` records the clean-room source copy and `gitCommit: 5bc818d`; the working tree also contains the review fixes committed immediately after. The host process held a read handle on the old `node_modules/electron/dist/resources/default_app.asar`, so the clean build ran from an identical fresh source copy at `<cleanroom>/app` rather than deleting the locked directory in place. The build/package/unsigned phases are the same scripts; `cleanRoomCopy: true` and `cleanRoomReason` record the substitution.

### 2.3 Native toolchain: standard path executed in CI

This machine has:

- no Visual Studio or VS Build Tools,
- no Windows SDK,
- no administrator rights,
- no Windows container support (Docker is Linux-only; Windows 11 Home).

The standard path is implemented: `prepare-native.mjs` finds VS Build Tools through `vswhere`, downloads the Electron 45.4.1 headers/`node.lib`, and invokes the installed `cl.exe`/`link.exe` (the same toolchain node-gyp would use; direct invocation is required for `NOMINMAX` and the Windows delay-load hook). It refuses to run if that toolchain is missing.

For local lifecycle evidence only, it was run with:

```
VIOLETTE_GATE_ALLOW_PREBUILT=1
VIOLETTE_GATE_NATIVE_PREBUILT=<dir with real drivelist.node, keymapping.node, ffmpeg.node>
```

`native-prepare.json` records `mode: prebuilt-fallback`, `reproducible: false`. The addons are real PE files compiled from source against Electron 45 by the prior gate; they are **not** a pass of the standard-toolchain gate.

**Resolved in CI.** The standard path has now been executed for real: CI downloaded the Electron 45.4.1 headers/`node.lib`, compiled `drivelist`, `native-keymap` and `@theia/ffmpeg` with `cl.exe`/`link.exe` from MSVC `14.44.35207`, and hash-bound the packaged addons to that compile. The prebuilt path is refused by CI. Full result: [CI_RESULT.md](CI_RESULT.md).

### 2.4 CI: executed on windows-latest — `STANDARD_WINDOWS_BUILD_PASS`

`.github/workflows/windows-packaged-lifecycle.yml` (branch `task/ci-standard-toolchain`, commit `db2726a`) runs:

```
npm run ci:preflight           # toolchain inventory + prebuilt rejection
npm ci --ignore-scripts
npm run check:prereqs          # pinned MSVC/SDK must be installed
npm run prepare:native         # standard VS Build Tools path
npm run build:electron:prod
npm run package:win
npm run verify:unsigned        # PE security dir + Authenticode NotSigned
npm run verify:no-shims        # Module._load patch / shim / fake binary scan
npm run ci:assert-standard     # compiled-here provenance + packaged hash match
npm run test:unit
npm run test:packaged          # all three packaged scenarios
npm run metrics:package
```

**It was run**, twice, on `windows-latest` (image `win25-vs2026`, VS 2026 Enterprise):

- run [48980277777](https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/48980277777) attempt 1 and attempt 2: **success** on commit `db2726a`;
- run [48978867562](https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/48978867562) failed once in `verify:unsigned` because of a Windows PowerShell module-autoload defect in the check itself (the compile/package phases had already passed); the fix and the full evidence are in [CI_RESULT.md](CI_RESULT.md).

The repository was private when this gate ran (it is public after the Violette ADE rename), and both the unsigned package and the evidence were uploaded as CI artifacts. The two CI attempts are not byte-identical (recompiled native addons differ; no `/Brepro`); the gate therefore proves the standard toolchain path, addon provenance and lifecycle behaviour, not bit-for-bit rebuilds.

---

## 3. D2 — packaged backend restart

**Scenario:** `npm run test:restart` against the unsigned packaged `.exe`.
**Evidence:** [restart.json](../../../spikes/theia-packaged-restart/evidence/restart.json), [restart.journal.jsonl](../../../spikes/theia-packaged-restart/evidence/restart.journal.jsonl), [restart.lifecycle.jsonl](../../../spikes/theia-packaged-restart/evidence/restart.lifecycle.jsonl), [restart.backend-log.log](../../../spikes/theia-packaged-restart/evidence/restart.backend-log.log), [packaged-restart.png](../../../spikes/theia-packaged-restart/evidence/packaged-restart.png).

### 3.1 How the backend is killed

The renderer is not reloaded and no in-page flag is set. The harness reads `gateInfo().serverPid` from the running packaged app and executes:

```
taskkill /PID <serverPid> /T /F
```

That is the forked Node backend process; the Electron main process detects the exit. While the backend is dead, a separate Node process appends three `origin: offline-runtime` messages to the same journal. The supervisor restarts the child on the **same learned port** (`--port 52490` in the recorded run), so the existing window's `?port=` remains valid.

### 3.2 Demonstrated checks (24/24)

- `transportDropped`: renderer observed the real socket close.
- `recoveredWithoutReload`: renderer came back online with a reconnect summary.
- `backendPidChanged`, `backendBootIdChanged`: a new backend process/boot.
- `supervisorDetectedExit`: lifecycle log has `backend-exit` for the killed PID.
- `supervisorRestartedSamePort`: lifecycle `backend-restarted` has the pre-kill port and the new PID.
- `reconnectUsedAfterSeq`: reconnect summary `fromSeqByTask.alpha === 5` (pre-kill `lastSeq = 5`).
- `resubscribeAfterSeqLogged`: backend log has `subscribe task=alpha afterSeq=5 ... pid=<new pid>`.
- `gapReplayReported`: 4 events replayed (3 downtime + 1 interrupted).
- `threeDowntimeEventsReplayed`, `offlineCounterIsThree`.
- `runMarkedInterrupted`, `interruptedEventPresent` (`previousState: waiting-approval`).
- `transcriptSurvived`: every pre-kill event ID is still present.
- `noDuplicateSeq`, `noDuplicateRendering`: unique seqs; DOM event count 9 = model events 9; 3 downtime messages rendered exactly once; `duplicatesIgnored = 0`.
- `downtimeRenderedOnce`.
- `noManualReload`: the boot marker (`at`, `performance.timeOrigin`) is unchanged; a reload would replace it.
- `electronTokenMode`: `authMode = electron-security-token`.
- `electronTokenRefreshIsNoOp`: `fetched = false`, reason `electron-token-is-main-process-scoped`.
- `journalClean`: 0 corrupt lines, 0 duplicate events.
- `noUnexpectedRendererErrors`: no renderer error outside the expected connection-refused/reconnect set.

The backend also polls the journal every 750 ms and merges late external appends into the in-memory records (`refreshFromJournal`), so a runtime-side write that lands after boot is not invisible until the next process restart. The gate still assumes a single journal writer: two writers allocating the same seq concurrently is not serialized.

The run did **not** resume the interrupted run. The restarted backend appended `run-interrupted` (seq 9) and the UI shows `State: interrupted`.

### 3.3 All windows closed and reopened — PASS

**Scenario:** `npm run test:reopen`.
**Evidence:** [reopen.json](../../../spikes/theia-packaged-restart/evidence/reopen.json), [reopen.lifecycle.jsonl](../../../spikes/theia-packaged-restart/evidence/reopen.lifecycle.jsonl), [packaged-reopen.png](../../../spikes/theia-packaged-restart/evidence/packaged-reopen.png).

1. Window opens, alpha reaches `waiting-approval` (lastSeq 5).
2. All windows are closed through the main process. `window-all-closed` is logged as `all-windows-closed-keep-alive`; the process stays alive.
3. The backend is killed while **no window exists**; the supervisor restarts it on the same port (`backendRestartedWithNoWindows`, 2.28 s).
4. Two downtime events are appended while headless.
5. Relaunching the packaged `.exe` hits the single-instance lock; the running process opens a new window.
6. The new window subscribes `afterSeq=0`, replays the full journal (5 pre-kill + 2 downtime + 1 interrupted = 8 events), shows `interrupted`, and renders each event once. `reopenToReadyMs = 3.59 s`.

This is the "all windows closed and reopened" proof: the backend and journal survived with no UI, and a fresh window came back to the correct state without starting a new run.

### 3.4 Packaged Electron token behavior

The packaged app does **not** use the browser's rotating `theia-connection-token`. The Electron main process creates one `THEIA_ELECTRON_TOKEN`, passes it to the forked backend through the environment, and injects it as a localhost request header from the `file://` renderer. Restarting the child reuses the same token, so no 403 is observed. The browser target's rotation (and the 403 that requires a refresh) is the divergence this gate had to account for; see §4 and [TOKEN_ADAPTER.md](TOKEN_ADAPTER.md).

---

## 4. D3 — connection-token refresh adapter

The adapter is a small class with no Theia/Electron imports in its core logic:

- **Browser mode:** `GET <pathname>?gateTokenRefresh=<ts>` with `cache: no-store`, `credentials: same-origin`, then `socket.connect()`. This makes the restarted backend reissue the rotated `theia-connection-token` cookie before socket.io retries.
- **Electron mode:** no fetch; returns `electron-token-is-main-process-scoped`; the supervisor still asks socket.io to reconnect. The token belongs to the unchanged main process.

Unit tests (6/6, `npm run test:unit`) cover: Electron no-op, browser success and request shape, existing-query preservation, 403 rejection, fetch failure while the backend is down, and renderer-mode detection.

Packaged proof: the restart evidence records `authMode = electron-security-token`, `lastTokenRefresh.fetched = false`, no auth failure in the backend log, and a successful reconnect. The browser path is unit-tested and was demonstrated by the prior gate, but **rotation under proxies, caches, multiple tabs, or a token change mid-flight remains INCONCLUSIVE**.

The exact stock behavior being compensated for, with source locations and an upgrade checklist, is in [TOKEN_ADAPTER.md](TOKEN_ADAPTER.md).

---

## 5. D4 — packaged multi-window

**Scenario:** `npm run test:multi-window`.
**Evidence:** [multi-window.json](../../../spikes/theia-packaged-restart/evidence/multi-window.json), [A screenshot](../../../spikes/theia-packaged-restart/evidence/packaged-multi-window-a.png), [B screenshot](../../../spikes/theia-packaged-restart/evidence/packaged-multi-window-b.png).

Two real `BrowserWindow`s in one packaged process:

- **Window A:** `--gate-tasks=alpha`; its frontend creates accumulators only for alpha.
- **Window B:** `--gate-tasks=alpha,beta`; it sees the alpha journal and can run beta.

Demonstrated (21/21 checks):

- `twoPackagedWindows`, `windowAScopedToAlpha`, `windowBScopedToAlphaAndBeta`.
- B sees the alpha journal; A does not acquire beta.
- Beta runs only in B; A's snapshot never contains beta.
- **Per-window drop:** window A's real socket is closed and its Chromium target is put offline through CDP. B remains online and receives a **new live beta run** while A is down. The backend log shows A's session close, then a new session and `subscribe task=alpha afterSeq=5 replayed=0`; B's session stays open and has no reconnect summary.
- **Shared backend kill:** both windows detect the loss, both replay the same 3 downtime events into their own task scope, both show `interrupted`, and both render each event once.
- No cross-task leakage in either direction; DOM transcript counts equal model event counts; screenshots A/B.
- Both windows keep their original boot markers (no reload).
- Both report `electron-security-token`.

The per-window drop is a real socket close plus a CDP offline condition, initiated by the gate harness. It is not a physical NIC partition; that remains release-only.

---

## 6. D5 — budgets and lifecycle metrics

Measured on the clean-built unsigned package (`--scenario all`):

| Metric | Proposed budget | Measured | Pass? |
|---|---|---:|---|
| Rebuild from clean (lockfile install + build + package) | ≤ 20 min | **1 m 33 s** (native fallback) | **PASS**, native caveat |
| Package size, unpacked | ≤ 700 MB | **520.8 MiB** (546,156,564 B) | **PASS** |
| `app.asar` size | ≤ 250 MB | **148.7 MiB** (155,901,540 B) | **PASS** |
| Launch-to-ready (packaged, single window) | ≤ 10 s | **4.29 / 3.10 / 3.59 s** (restart / multi / reopen) | **PASS** |
| Backend-ready (spawn → IPC port) | ≤ 5 s | **0.51–0.54 s** | **PASS** |
| Idle working set, one window | ≤ 1.5 GB | **0.87 GiB** (933,228,544 B) | **PASS** |
| Idle working set, two windows | ≤ 2.0 GB | **1.14 GiB** (1,221,378,048 B) | **PASS** |
| Restart recovery (kill → replay rendered) | ≤ 15 s | **2.57–4.53 s** | **PASS** |
| Reopen-to-ready (relaunch → new window ready) | ≤ 10 s | **3.59 s** | **PASS** |
| Headless backend restart (no windows) | ≤ 10 s | **2.25 s** | **PASS** |

Observations:

- The package is large because it keeps the full prior-gate Theia stack (terminal, Monaco, filesystem, process). A lifecycle-only shell could be trimmed substantially; that is a product decision, not a gate failure.
- The first `launchToReadyMs` includes Playwright's launch and the first-window wait. The backend itself is ready in ~0.51–0.54 s and the frontend paints in a few seconds.
- Memory is a single idle sample, not a soak. Two windows add ~0.27 GiB working set.
- Restart recovery is dominated by the deliberate 1.5 s supervisor delay (to allow the offline journal writer to append) plus socket.io reconnect/replay. A production backoff can be shorter.

Machine-readable pass/fail: [budgets.json](../../../spikes/theia-packaged-restart/evidence/budgets.json).

---

## 7. Demonstrated, inconclusive, release-only

### Demonstrated

- Clean install from the committed lockfile, production build, unsigned packaging, and packaged launch.
- A real packaged backend kill/restart on the same port, journal survival, `afterSeq` resubscription, downtime replay, `interrupted` marking, no duplicates, no reload.
- The same recovery with all windows closed and reopened.
- Two packaged windows with task-scoped routing, a per-window transport drop while the other stays live, and no cross-task leakage.
- Electron token mode is stable across backend restart; the refresh adapter is a no-op there and is unit-tested for the browser path.
- Budgets in §6.

### Inconclusive

1. **Standard native toolchain locally.** No VS Build Tools/SDK/admin on this machine. The local artifact uses `prebuilt-fallback`; `prepare-native.mjs` implements and requires the standard path.
2. **CI execution.** No git remote; workflow committed but not run. Exact blocker in §2.4.
3. **Browser token rotation under adverse conditions.** Proxies, cached 304s, multiple tabs, token change mid-flight. The adapter handles the single-backend restart case; the prior gate demonstrated that case.
4. **Physical network partition in the packaged app.** D4 uses a real socket close + CDP offline, not a NIC/route drop.
5. **Long-run stability / memory soak.** One idle sample per scenario; no leak or multi-hour churn test.
6. **`@theia/ffmpeg` codec behavior.** The addon is built/loaded; no playback matrix.
7. **Repeated crash loops.** The supervisor has bounded backoff, but only one restart per scenario was exercised.
8. **Concurrent journal writers.** The runtime-side writer is assumed to append while the shell backend is down (or to be the only writer). The 750 ms merge poll handles late appends, but two writers allocating the same `seq` concurrently is not serialized; that needs a defined single-writer/runtime protocol before production.

### Release-only

- Code signing, certificate management, SmartScreen/EV reputation, notarization.
- Installer (NSIS/MSI), icons/branding, upgrade/uninstall, per-user vs per-machine.
- Auto-update, delta updates, channels, rollback.
- Crash reporting, telemetry, privacy review, license notices for the packaged dependency set.
- Tray/background UX, single-instance UX, deep links, OS sleep/resume, firewall prompts.
- Real runtime/Canon/Polycode, MCP, browser preview, agent bash tool (explicitly out of scope).
- Hardening the supervisor for proxies, multi-user machines, and adversarial local processes.

---

## 8. Top three maintenance risks

1. **The supervisor subclasses a protected Theia internal.**
   `SupervisedElectronMainApplication` overrides `startBackend`, `onWillQuit`, `onWindowAllClosed`, `onSecondInstance`, `handleMainCommand` and relies on `this.globals`, `this.processArgv`, `getForkOptions()`, `createWindowUri()` and the token field. These are protected implementation details, not a public contract. A Theia upgrade can silently change the fork contract, port handling, window creation, or token injection. Mitigation: pin Theia, diff these methods on every upgrade, and keep the packaged restart harness as the acceptance test.

2. **Native addon build/ABI coupling.**
   `drivelist` and `native-keymap` have no usable win32 prebuilds for Electron 45; `native-keymap` is a raw V8 addon and must match Electron's V8 ABI. The standard build needs VS Build Tools 14.44 + Windows SDK 10.0.26100 + the Electron 45.4.1 headers, and uses a direct `cl/link` invocation for `NOMINMAX` and the delay-load hook. An Electron upgrade changes the headers, ABI and possibly the compile flags; an MSVC/SDK upgrade changes the toolchain. The local `prebuilt-fallback` is explicitly non-reproducible and must not become the default.

3. **Lifecycle assumptions: stable port, token and journal writer.**
   Restart only works because the supervisor pins the learned port and reuses the main-process `THEIA_ELECTRON_TOKEN`. If Theia changes how the Electron backend port is allocated, how the token is injected (header vs cookie vs IPC), or how it validates WebSocket upgrades, existing windows can fail to reconnect. The journal merge poll assumes one writer allocating `seq`; a real sidecar needs a defined single-writer or sequenced publish protocol. The browser adapter is a compatibility shim for a rotating server token; if Theia changes that mechanism, the adapter could become unnecessary or wrong. Mitigation: keep [TOKEN_ADAPTER.md](TOKEN_ADAPTER.md)'s source checklist, and rerun the packaged scenarios after every Theia/Electron bump.

---

## 9. Re-run

```bash
cd spikes/theia-packaged-restart/app
npm run check:prereqs
npm ci --ignore-scripts
npm run prepare:native
npm run build:electron:prod
npm run package:win
npm run verify:unsigned
npm run test:unit
npm run test:packaged
```

`test:packaged` writes `evidence/restart.json`, `multi-window.json`, `reopen.json` and `packaged-lifecycle.json`, plus journals, lifecycle logs, backend logs, screenshots and SHA-256s. Each scenario uses a fresh run directory and Electron `--user-data-dir`, so scenarios do not share locks or caches.
