# Evidence, Inconclusive Results, and Risks

This page separates what the gate **demonstrated**, what remained
**inconclusive**, what is **release-only**, and what the **maintenance risks**
are. Claims link to the archived evidence in
[`spikes/theia-windows-desktop-gate/evidence/`](../../../spikes/theia-windows-desktop-gate/evidence/).

## 1. Demonstrated results

These are backed by a command, log, JSON result, screenshot, or packaged hash.

### D1. Unsigned Windows Electron application

- Development Electron app launches the workbench and the custom task console;
  alpha reaches approval and completes; node-pty and all native modules load;
  the Theia terminal renders.
  [electron-dev.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-dev.json),
  [electron-dev.png](../../../spikes/theia-windows-desktop-gate/evidence/electron-dev.png).
- Packaged unsigned app
  (`dist/win-unpacked/Violette ADE Desktop Gate.exe`, built with
  `signAndEditExecutable: false`) launches and repeats the UI smoke: task
  console, alpha approval/completion, Monaco side-by-side diff, beta
  start/cancel with no transcript mixing, terminal, pty, native probes.
  [packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json),
  [packaged.png](../../../spikes/theia-windows-desktop-gate/evidence/packaged.png).
- All 14 in-app self-test checks and all 10 packaged checks are true.

### D2. Real native modules on Electron 45

All five modules load under Electron 45.4.1 / ABI 150 and in the packaged app:
`drivelist` (enumerated 1 drive), `native-keymap` (155 keymap entries),
`keytar` (Credential Manager set/get/delete), `@theia/ffmpeg`, `node-pty`
(command/input/terminate/reopen).
[electron-native-probe.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-native-probe.json),
[native-prepare.json](../../../spikes/theia-windows-desktop-gate/evidence/native-prepare.json),
[no-shims.json](../../../spikes/theia-windows-desktop-gate/evidence/no-shims.json).
Full matrix: [NATIVE_DEPENDENCY_MATRIX.md](NATIVE_DEPENDENCY_MATRIX.md).

### D3. Real transport drop, backend restart, and afterSeq replay

A real Chromium client's network stack was taken offline and the real backend
process was killed; a separate runtime-side writer appended three events while
the backend was down; a new backend process started on the same journal/port;
the client reconnected and replayed. Counters: `replayed = 5`,
`offlineRuntimeReplayed = 3`, `duplicatesIgnored = 0`; sequence 1..7; state
`interrupted`; no duplicate rendering. All 12 checks pass.
[reconnect.json](../../../spikes/theia-windows-desktop-gate/evidence/reconnect.json),
[reconnect.png](../../../spikes/theia-windows-desktop-gate/evidence/reconnect.png),
[reconnect-journal.sha256](../../../spikes/theia-windows-desktop-gate/evidence/reconnect-journal.sha256).

The run did **not** resume the interrupted run. The backend records a durable
`run-interrupted` event instead.

### D4. Per-connection routing and single-client reconnect

Two browser clients: A subscribes only to alpha; B subscribes to alpha + beta.
Alpha reaches both, beta reaches only B. A goes offline while B stays online and
receives a new alpha run; A reconnects, replays 5 events with 0 duplicates, and
catches up; B is unaffected. All 17 checks pass.
[multi-window.json](../../../spikes/theia-windows-desktop-gate/evidence/multi-window.json),
[A screenshot](../../../spikes/theia-windows-desktop-gate/evidence/multi-window-a.png),
[B screenshot](../../../spikes/theia-windows-desktop-gate/evidence/multi-window-b.png).

### D5. Theia terminal and node-pty

The supported `TerminalService`/`TerminalWidget` path creates and starts a
terminal, sends a command, reads the real xterm buffer, closes it, creates a
second terminal, sends a command, and reads its buffer. A raw node-pty probe
also covers command output, stdin via `set /p`, termination, and reopening.
All 14 G5 checks pass in the browser target; the packaged self-test reports
`terminal-opened`, `terminal-ui-probe`, and `pty-probe-ok` all true.
[terminal.json](../../../spikes/theia-windows-desktop-gate/evidence/terminal.json),
[terminal.png](../../../spikes/theia-windows-desktop-gate/evidence/terminal.png),
[packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json).
No agent-controlled general bash tool was added or tested.

### D6. API hygiene and evidence

- 0 code references to deprecated `WebSocketConnectionProvider`; the gate uses
  `RemoteConnectionProvider` / `ServiceConnectionProvider`.
- 15/15 Theia import specifiers are deep imports across 2 packages, inventoried
  by file.
- 0 forbidden shim patterns and 0 non-PE "native" files in the packaged app.
- 5/5 journal/engine/accumulator tests pass on the clean install.
- 865 packages scanned for licenses; 4 review items identified.
[inventory.json](../../../spikes/theia-windows-desktop-gate/evidence/inventory.json),
[DEPENDENCY_LICENSE_INVENTORY.md](../../../spikes/theia-windows-desktop-gate/evidence/DEPENDENCY_LICENSE_INVENTORY.md),
[no-shims.json](../../../spikes/theia-windows-desktop-gate/evidence/no-shims.json),
[protocol-tests.log](../../../spikes/theia-windows-desktop-gate/evidence/protocol-tests.log).

### D7. Clean reproducibility and metrics

- `npm ci --ignore-scripts` from `package-lock.json`: 983 packages in 49 s.
- Native modules rebuilt from source/prebuilds after that clean install; Electron
  probe passes again.
- Packaged: **583,896,275 B** unpacked, **193,641,251 B** `app.asar`; frontend
  ready **3.784 s** after backend start; backend listening **0.494 s**;
  launch-to-result **25.4 s** (includes the full self-test); 6 processes,
  **1,039,572,992 B** working set, **857,145,344 B** private.
[npm-ci.log](../../../spikes/theia-windows-desktop-gate/evidence/npm-ci.log),
[packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json),
[packaged-app.log](../../../spikes/theia-windows-desktop-gate/evidence/packaged-app.log),
[SUMMARY.json](../../../spikes/theia-windows-desktop-gate/evidence/SUMMARY.json).

## 2. Inconclusive results

These are **not** claimed as proven. They do not invalidate the demonstrated
results, but the walking skeleton must resolve them.

### I1. Packaged Electron reconnect after a backend restart

**Status: INCONCLUSIVE.**

The real socket-drop/backend-restart/replay proof was run in the **browser
target** of the same app ([reconnect.json](../../../spikes/theia-windows-desktop-gate/evidence/reconnect.json)).
Why the packaged Electron target was not used:

- Theia's Electron main forks the backend but does **not** restart it when it
  exits; the app has no built-in backend supervisor.
- Electron uses a separate `ElectronSecurityToken`; manually relaunching the
  forked backend requires reproducing that token and the main process's port
  handling.

The browser proof exercises the same backend code, journal, RPC contract and
frontend reducer. But Electron's token/lifecycle path is different. The walking
skeleton must either add an explicit backend supervisor/restart contract or test
the Electron restart path directly. Until then, **desktop-shell restart
recovery is unproven**.

Related demonstrated limitation (browser): Theia 1.77.1 rotates a random
`theia-connection-token` on backend start. A restarted backend rejects the stale
cookie with **403**; stock Theia expects a reload. A reload would discard the
transcript. The gate adds a transport supervisor that refreshes the cookie with
a same-origin HTTP request and then reconnects. This is demonstrated in
[reconnect.json](../../../spikes/theia-windows-desktop-gate/evidence/reconnect.json),
but token rotation under proxies, multiple tabs, and Electron's token path is
not.

### I2. Standard VS Build Tools path

**Status: INCONCLUSIVE for the exact standard path; the native code itself is
demonstrated.**

The machine had no admin rights and no Visual Studio installation. The gate
built real binaries with the same Microsoft MSVC 14.44.35207 compiler and
Windows SDK 10.0.26100 extracted from official Microsoft payloads. The exact
`node-gyp` + VS Build Tools flow was not executed here. See
[NATIVE_DEPENDENCY_MATRIX.md](NATIVE_DEPENDENCY_MATRIX.md) for the toolchain
caveat. A CI image with VS Build Tools should reproduce the same artifacts.

### I3. Multi-window in the packaged Electron shell

**Status: INCONCLUSIVE.**

G4 used two browser clients, which is explicitly allowed by the brief
("two windows/clients"). Per-connection routing is host-agnostic, but a packaged
Electron multi-`BrowserWindow` launch was not exercised. This is a walking-
skeleton test, not a demonstrated desktop multi-window result.

### I4. `@theia/ffmpeg` media behavior

**Status: INCONCLUSIVE beyond build-time replacement/loading.**

Theia's build replaced Electron's `ffmpeg.dll` with the free-codec artifact and
`checkFfmpeg` reported 13 codecs, no proprietary codecs
([build-electron.log](../../../spikes/theia-windows-desktop-gate/evidence/build-electron.log)).
The packaged `ffmpeg.node` loads. No audio/video playback or codec matrix was
tested.

### I5. Long-run stability and memory

**Status: INCONCLUSIVE.**

Memory was sampled once in the packaged self-test (6 processes, ~1.04 GB working
set). No soak, leak, or long-run terminal churn test was performed. The number
is observational, not a budget.

### I6. Production reconnect supervisor hardening

**Status: INCONCLUSIVE.**

The token-refresh supervisor is gate code. It was tested once per reconnect
scenario, not under proxy caches, slow networks, repeated restarts, or token
rotation mid-flight. The walking skeleton needs a hardened version.

### I7. Real runtime / Polycode integration

**Status: OUT OF SCOPE BY THE GATE.**

The app uses a deterministic FakeRuntime. No Polycode, production Canon, MCP,
browser preview, or agent bash tool is integrated or tested.

## 3. Release-only limitations

These are intentionally outside this gate. They are not reasons to fail the
walking-skeleton decision, but they must not be mistaken for completed work.

- Code signing, notarization, certificate management, SmartScreen/EV reputation.
- Installer (NSIS/MSI) creation, branding, icons, upgrade/uninstall behavior.
- Auto-update, delta updates, update channels, rollback.
- Crash reporting, telemetry, privacy controls, enterprise policy.
- Proxy/authentication/TLS enterprise configuration.
- Distribution review of the 4 flagged license items and the dynamic VC runtime.
- Package size/pruning (~557 MiB / 583.9 MB unpacked), code splitting, asset trimming.
- Terminal durability across backend restart (processes are killed; the widget
  reopens a terminal).
- Real runtime sidecar process model, persistence and reconciliation.

## 4. Maintenance risks

| Risk | Why it matters | Evidence / mitigation |
| --- | --- | --- |
| Deep Theia imports | 15/15 imports are `@theia/*/lib/...`; not semver-stable | [inventory.json](../../../spikes/theia-windows-desktop-gate/evidence/inventory.json); pin Theia and budget an upgrade cycle |
| `native-keymap` is V8-ABI | Every Electron major may need a rebuild; most fragile native piece | [matrix](NATIVE_DEPENDENCY_MATRIX.md); probe on every Electron change |
| `drivelist` has no win32 prebuild | Install fails unless compiled | Keep explicit `prepare-native` in CI |
| `keytar` is archived | Upstream last release 2022; credential storage may rot | Plan replacement before production |
| npm 12 install-script blocking | Silent missing binaries if scripts are assumed | `npm ci --ignore-scripts` + explicit prep is documented |
| Browser connection-token rotation | Stock Theia expects reload; reload loses state | Gate supervisor demonstrated; production hardening needed |
| Electron/Forge-less packaging | We drive `electron-builder --dir` directly; installer/update not set up | Release gate |
| FakeRuntime only | The task console protocol is gate-only | Do not treat it as production Canon/runtime |
| Package size / memory | 558 MB unpacked; ~1.0 GB working set in one sample | Profile and prune in walking skeleton |
| Cosmetic warnings | Backend stopwatch >50 ms, console focus warning, `onStart` 2.3 s | Recorded, not blockers; [packaged-app.log](../../../spikes/theia-windows-desktop-gate/evidence/packaged-app.log) |

## 5. What would change the recommendation

The recommendation to proceed to a Theia walking skeleton would be revisited if:

- The standard VS Build Tools path cannot reproduce the native matrix in CI.
- Electron packaged restart cannot be made reliable without a page reload.
- A production requirement needs a shell capability Theia cannot support under
  its deep-import/upgrade model.
- The license/distribution review rejects a required dependency (for example
  `keytar` or a flagged LGPL/unknown package).

None of these conditions is currently demonstrated.
