# Theia Windows Desktop Gate — Results

- **Status:** Complete (within the five-day box)
- **Date:** 2026-12-11
- **Branch:** `task/theia-windows-desktop-gate`
- **Baseline commit:** `fdd80a2`
- **Governing decision:** [ADR-0002](../../adr/ADR-0002-theia-conditional-shell.md)
- **Recommendation:** [THEIA WALKING-SKELETON GO](DESKTOP_DECISION_MEMO.md)
- **Machine-readable roll-up:** [SUMMARY.json](../../../spikes/theia-windows-desktop-gate/evidence/SUMMARY.json)

This gate re-tested the browser-shell evidence as a **real Windows Electron
desktop application** and closed the four gaps ADR-0002 called out: packaging,
native modules, real transport restart, and terminal integration. It also
replaced the spike's single client proxy with per-connection routing.

## Scope

In scope: G1–G6 from the gate brief. Out of scope and not claimed: real
Polycode/runtime integration, production Canon, browser preview, MCP, general
bash agent tools, signing, notarization, auto-update, installer branding, a
Theia upgrade cycle, and an alternative shell.

## Pinned toolchain

| Component | Version | Notes |
| --- | --- | --- |
| Node (build/browser backend) | 22.24.0 | npm 10.9.9 |
| Theia | 1.77.1 | All `@theia/*` packages pinned |
| Electron | 45.4.1 | Node 24.22.3, module ABI 150, N-API 10 |
| TypeScript | 5.9.3 | |
| electron-builder | 26.18.0 | `--dir` unsigned package |
| Playwright | playwright-core 1.66.0 | Chromium via installed Edge |
| MSVC | 14.44.35207 | Windows SDK 10.0.26100.0 |
| Electron headers | v45.4.1 + `win-x64/node.lib` | V8 ABI for `native-keymap` |

The install is reproducible from `app/package-lock.json` with
`npm ci --ignore-scripts` ([log](../../../spikes/theia-windows-desktop-gate/evidence/npm-ci.log)).
The gate intentionally does not use the previous spike's global
`Module._load` patch, fake native binaries, or `drivelist` shim; see
[no-shims.json](../../../spikes/theia-windows-desktop-gate/evidence/no-shims.json).

## Reproduce

All commands run in `spikes/theia-windows-desktop-gate/app` with Node 22.24.0:

```bash
npm ci --ignore-scripts
node scripts/prepare-native.mjs
node scripts/build-target.mjs browser
node scripts/reconnect-smoke.mjs
node scripts/multi-window-smoke.mjs
node scripts/terminal-smoke.mjs
node scripts/build-target.mjs electron
node scripts/electron-dev-smoke.mjs
node node_modules/electron-builder/cli.js --win --dir --config electron-builder.yml
node scripts/packaged-smoke.mjs
node scripts/verify-no-shims.mjs
node scripts/inventory.mjs
```

Build logs are archived in `evidence/`:
[build-browser.log](../../../spikes/theia-windows-desktop-gate/evidence/build-browser.log),
[build-electron.log](../../../spikes/theia-windows-desktop-gate/evidence/build-electron.log),
[package-win.log](../../../spikes/theia-windows-desktop-gate/evidence/package-win.log).

## G1 — Windows Electron application: PASS

**Demonstrated**

- Electron development app launches and opens the workbench + custom task
  console; alpha run reaches approval and completes. All 9 development checks
  pass: [electron-dev.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-dev.json),
  [electron-dev.png](../../../spikes/theia-windows-desktop-gate/evidence/electron-dev.png).
- Unsigned packaged app builds and launches:
  `dist/win-unpacked/Violette ADE Desktop Gate.exe`, built with
  `signAndEditExecutable: false`. The packaged in-app self-test repeats the
  workbench, console, approval/completion, Monaco diff and beta isolation:
  all 14 self-test checks pass in [packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json),
  screenshot [packaged.png](../../../spikes/theia-windows-desktop-gate/evidence/packaged.png).
- Packaged metrics: **583,896,275 bytes** unpacked / **193,641,251 bytes**
  `app.asar`; frontend ready **3.784 s** after backend start; backend listening
  **0.494 s**; launch-to-selftest-result **25.4 s** including the full UI,
  native, terminal and pty probes; 6 processes, **1,039,572,992 bytes** combined
  working set / **857,145,344 bytes** private.
- Signing/notarization/auto-update are **not** part of this gate.

## G2 — Native dependency matrix: PASS

All five modules are real binaries and load under **Electron 45.4.1 / ABI 150**,
both in development and from the packaged app:

`node-pty`, `keytar`, `drivelist`, `native-keymap`, `@theia/ffmpeg`.

Full details and commands: [NATIVE_DEPENDENCY_MATRIX.md](NATIVE_DEPENDENCY_MATRIX.md).
Evidence: [native-prepare.json](../../../spikes/theia-windows-desktop-gate/evidence/native-prepare.json),
[native-build.log](../../../spikes/theia-windows-desktop-gate/evidence/native-build.log),
[electron-native-probe.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-native-probe.json),
packaged hashes in [packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json).

No fake native binary and no global loader patch is present in the packaged
result ([no-shims.json](../../../spikes/theia-windows-desktop-gate/evidence/no-shims.json)).

## G3 — Real transport reconnect / backend restart: PASS

The browser target of the same app was used because Electron's main process does
not restart a killed forked backend. The test is still a real process restart,
not an app flag:

1. A real Chromium client starts alpha.
2. The client's network stack is taken offline and the real backend process is
   killed (`taskkill /T /F`).
3. With the backend down, a runtime-side journal writer appends three events
   (`origin: "offline-runtime"`).
4. A new backend process starts on the same journal and port.
5. The client reconnects and replays from its `lastSeq`.

Results ([reconnect.json](../../../spikes/theia-windows-desktop-gate/evidence/reconnect.json),
[reconnect.png](../../../spikes/theia-windows-desktop-gate/evidence/reconnect.png),
[reconnect-journal.sha256](../../../spikes/theia-windows-desktop-gate/evidence/reconnect-journal.sha256)):

- Transport offline and reconnect observed.
- Backend PID and boot ID changed.
- 3 downtime events replayed exactly once; `offlineRuntimeReplayed = 3`,
  `duplicatesIgnored = 0`; sequence 1..7 with no duplicates.
- The interrupted run is marked `interrupted` with a durable
  `run-interrupted` event; it was **not** resumed.
- All 12 G3 checks pass.

**Important finding:** Theia 1.77.1's browser backend rotates a random
`theia-connection-token` on every start. A restarted backend rejects the stale
cookie with **403** and stock Theia expects a page reload. A reload would discard
the in-memory transcript and defeat `afterSeq` replay. The gate client therefore
adds a small transport supervisor: while offline it issues a same-origin HTTP
request to refresh the cookie, then lets socket.io reconnect. This is real
network recovery, not a simulated disconnect. The packaged Electron restart was
**not** exercised and is marked INCONCLUSIVE in [EVIDENCE.md](EVIDENCE.md).

## G4 — Multi-window / per-connection routing: PASS

Two independent browser clients against one backend:

- Client A subscribes to **alpha only**; client B subscribes to **alpha + beta**.
- Alpha events reach both; beta events reach B only; A never gains a beta model
  or transcript.
- A is taken offline; B stays online and receives a new alpha run.
- A reconnects, replays the gap (`replayedEvents = 5`, duplicates 0) and catches
  up to B; B remains online and unaffected. A's summary is in
  [multi-window.json](../../../spikes/theia-windows-desktop-gate/evidence/multi-window.json);
  screenshots: [A](../../../spikes/theia-windows-desktop-gate/evidence/multi-window-a.png),
  [B](../../../spikes/theia-windows-desktop-gate/evidence/multi-window-b.png).
- All 17 G4 checks pass.

This replaces the prior spike's single overwritten client proxy with one
subscription set per RPC connection. Packaged Electron multi-window was not
exercised (see [EVIDENCE.md](EVIDENCE.md)).

## G5 — Terminal: PASS

**Development/browser** ([terminal.json](../../../spikes/theia-windows-desktop-gate/evidence/terminal.json),
[terminal.png](../../../spikes/theia-windows-desktop-gate/evidence/terminal.png)):

- The supported Theia `TerminalService` / `TerminalWidget` is used, not a custom
  terminal.
- Create/start → `echo THEIA_UI_OK` → read the real xterm buffer → close →
  create a second terminal → `echo THEIA_REOPEN_OK` → read buffer.
- Raw `node-pty` probe: spawn, command output, stdin via `set /p`, terminate,
  reopen. All 14 checks pass.
- No agent-controlled general bash tool was added or tested.

**Packaged app:** terminal opened, terminal UI probe passed, node-pty probe
passed, and all four required native modules plus `@theia/ffmpeg` loaded
([packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json)).
A backend restart kills terminal processes; the terminal widget reports the dead
id and opens a new terminal. This is expected and recorded, not presented as
durable terminal sessions.

## G6 — API hygiene, metrics, evidence: PASS

- **Deprecated symbol replaced:** `RemoteConnectionProvider` /
  `ServiceConnectionProvider` are used; **0** code references to
  `WebSocketConnectionProvider` ([inventory.json](../../../spikes/theia-windows-desktop-gate/evidence/inventory.json)).
- **Deep imports inventoried:** 15 distinct `@theia/*` import specifiers across
  2 packages; all 15 are deep (`@theia/core/lib/...`, `@theia/terminal/lib/...`).
  They are Theia's normal extension convention but not a semver-stable public
  façade.
- **No shims:** [no-shims.json](../../../spikes/theia-windows-desktop-gate/evidence/no-shims.json)
  passes `noForbiddenPatterns` and `allNativeBinariesReal`.
- **Protocol tests:** 5/5 pass on the clean install
  ([protocol-tests.log](../../../spikes/theia-windows-desktop-gate/evidence/protocol-tests.log)).
- **Dependency/license inventory:** 865 packages scanned; 4 review items
  (`buffers` unknown, `union` unknown, `jschardet` LGPL-2.1+, `@theia/bundle-plugin`
  EPL-2.0 OR GPL-2.0 WITH Classpath-exception). Factual inventory only:
  [DEPENDENCY_LICENSE_INVENTORY.md](../../../spikes/theia-windows-desktop-gate/evidence/DEPENDENCY_LICENSE_INVENTORY.md),
  [inventory.json](../../../spikes/theia-windows-desktop-gate/evidence/inventory.json).
- **Warnings observed, not blockers:** backend stopwatch initialization over its
  50 ms target; the custom console did not take focus within 2 s; the gate
  contribution's `onStart` took 2.3 s because it waits for the backend. No
  terminal-attach or native-load warnings in the final isolated run
  ([packaged-app.log](../../../spikes/theia-windows-desktop-gate/evidence/packaged-app.log)).

## Evidence index

| File | Contents |
| --- | --- |
| [SUMMARY.json](../../../spikes/theia-windows-desktop-gate/evidence/SUMMARY.json) | Machine-readable gate roll-up |
| [npm-ci.log](../../../spikes/theia-windows-desktop-gate/evidence/npm-ci.log) | Clean lockfile install |
| [native-prepare.json](../../../spikes/theia-windows-desktop-gate/evidence/native-prepare.json) | Native build actions, hashes |
| [electron-native-probe.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-native-probe.json) | Electron 45 ABI probe |
| [reconnect.json](../../../spikes/theia-windows-desktop-gate/evidence/reconnect.json) | G3 checks and counters |
| [multi-window.json](../../../spikes/theia-windows-desktop-gate/evidence/multi-window.json) | G4 checks and client snapshots |
| [terminal.json](../../../spikes/theia-windows-desktop-gate/evidence/terminal.json) | G5 terminal/pty checks |
| [electron-dev.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-dev.json) | Development Electron launch |
| [packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json) | Packaged launch, self-test, metrics |
| [no-shims.json](../../../spikes/theia-windows-desktop-gate/evidence/no-shims.json) | Forbidden-pattern and PE checks |
| [inventory.json](../../../spikes/theia-windows-desktop-gate/evidence/inventory.json) | Deep imports and licenses |
| Screenshots | `packaged.png`, `electron-dev.png`, `reconnect.png`, `multi-window-a.png`, `multi-window-b.png`, `terminal.png` |

## Corrections to the prior evidence

- The prior spike's T3 reconnect is not cited as transport resilience; this gate
  provides the real socket/backend test instead.
- `drivelist` is no longer faked or shimmed; it is compiled for Electron 45 and
  enumerated one real drive.
- The prior single client proxy is gone; routing is per connection.
- Deep imports remain, now counted and documented, and the deprecated symbol is
  removed from code.
