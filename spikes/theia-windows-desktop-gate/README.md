# Theia Windows Desktop Gate — Spike Artifacts

This directory is the executable artifact for the gate authorized by
[ADR-0002](../../docs/adr/ADR-0002-theia-conditional-shell.md). It is
disposable feasibility work, not production code.

- **Application:** [`app/`](app/) — Theia 1.77.1 / Electron 45.4.1 gate app.
- **Evidence:** [`evidence/`](evidence/) — JSON results, logs, and screenshots.
- **Gate report:** [`docs/spikes/theia-windows-desktop-gate/`](../../docs/spikes/theia-windows-desktop-gate/README.md).
- **Decision memo:** [`DESKTOP_DECISION_MEMO.md`](../../docs/spikes/theia-windows-desktop-gate/DESKTOP_DECISION_MEMO.md).

## Result

All six required gates were demonstrated:

| Gate | Result | Primary evidence |
| --- | --- | --- |
| G1 Windows Electron app | **PASS** (development + unsigned packaged launch) | [`packaged.json`](evidence/packaged.json), [`packaged.png`](evidence/packaged.png), [`electron-dev.json`](evidence/electron-dev.json) |
| G2 Native dependency matrix | **PASS** (real binaries, Electron 45 ABI) | [`native-prepare.json`](evidence/native-prepare.json), [`electron-native-probe.json`](evidence/electron-native-probe.json), [`NATIVE_DEPENDENCY_MATRIX.md`](../../docs/spikes/theia-windows-desktop-gate/NATIVE_DEPENDENCY_MATRIX.md) |
| G3 Real reconnect / restart | **PASS** (real socket drop, backend restart, journal replay) | [`reconnect.json`](evidence/reconnect.json), [`reconnect.png`](evidence/reconnect.png) |
| G4 Multi-window routing | **PASS** (two clients, per-connection routing, single-client reconnect) | [`multi-window.json`](evidence/multi-window.json), [`multi-window-a.png`](evidence/multi-window-a.png), [`multi-window-b.png`](evidence/multi-window-b.png) |
| G5 Terminal | **PASS** (Theia terminal + node-pty, dev and packaged) | [`terminal.json`](evidence/terminal.json), [`terminal.png`](evidence/terminal.png), packaged checks in [`packaged.json`](evidence/packaged.json) |
| G6 API hygiene / evidence | **PASS** (0 deprecated usages, 0 shims, inventories complete) | [`no-shims.json`](evidence/no-shims.json), [`inventory.json`](evidence/inventory.json), [`DEPENDENCY_LICENSE_INVENTORY.md`](evidence/DEPENDENCY_LICENSE_INVENTORY.md) |

Machine-readable roll-up: [`evidence/SUMMARY.json`](evidence/SUMMARY.json).

## Reproduce

Prerequisites:

- Windows x64.
- Node 22.24.0 (pinned; `.node-version` is not used, but all commands were run with it).
- Visual Studio 2022 Build Tools 17.14.x + Windows SDK 10.0.26100, **or** the
  user-local MSVC/SDK layout documented in
  [`NATIVE_DEPENDENCY_MATRIX.md`](../../docs/spikes/theia-windows-desktop-gate/NATIVE_DEPENDENCY_MATRIX.md).
- Electron 45.4.1 headers and `win-x64/node.lib` for the V8-ABI `native-keymap`
  build:
  - `https://artifacts.electronjs.org/headers/dist/v45.4.1/node-v45.4.1-headers.tar.gz`
  - `https://artifacts.electronjs.org/headers/dist/v45.4.1/win-x64/node.lib`

From `app/`:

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
node scripts/collect-evidence.mjs
```

`--ignore-scripts` is deliberate: npm 12 blocks dependency install scripts and
the two source-only native modules are built explicitly. See the matrix.

## Scope

Not included in this gate: real Polycode integration, production Canon, browser
preview, MCP, general bash agent tools, signed installers, auto-update, a Theia
upgrade cycle, or an alternative shell.
