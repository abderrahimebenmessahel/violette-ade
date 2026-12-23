# Theia packaged restart gate

This gate owns **build reproducibility and the packaged application lifecycle**
for Violette ADE. It is still a gate: the runtime is a deterministic fake, and there
is no Polycode, Canon, browser preview, MCP, or agent bash integration.

**Branch:** `task/build-repro-and-packaged-restart` (not merged into `main`).

## What is in this directory

```
spikes/theia-packaged-restart/
  app/                     Theia 1.77.1 + Electron 45.4.1 application
    packages/gate-task-shell/
      src/common/          journal, engine, accumulator, wire protocol
      src/node/            RPC backend, per-connection sessions, probes
      src/browser/         task console, runtime client, token adapter
      src/electron-main/   supervised ElectronMainApplication
    scripts/               build, native prepare, packaged lifecycle smoke
    package-lock.json      committed lockfile
  evidence/                committed JSON/log/screenshot evidence
docs/spikes/theia-packaged-restart/
  PACKAGED_LIFECYCLE_MEMO.md  decision memo (demonstrated/inconclusive/release-only)
  EVIDENCE.md                 claim-by-claim evidence index
  TOKEN_ADAPTER.md            exactly what stock Theia behavior the adapter compensates for
  BUILD.md                    contributor prerequisites, native toolchain, CI
```

## Reproduce

Prerequisites are scripted, not prose-only:

```bash
cd spikes/theia-packaged-restart/app
npm run check:prereqs       # Node/npm pin, VS Build Tools, Windows SDK
npm ci --ignore-scripts
npm run prepare:native      # real PE addons against Electron 45 headers
npm run build:electron:prod
npm run package:win         # unsigned dist/win-unpacked
npm run verify:unsigned
npm run test:unit
npm run test:packaged       # packaged restart, multi-window, reopen
```

The standard native path needs **Visual Studio 2022 Build Tools** with the
Desktop C++ workload and **Windows SDK 10.0.26100.0**. This machine has neither
Visual Studio nor administrator rights, so the local lifecycle evidence used
`VIOLETTE_GATE_ALLOW_PREBUILT=1` with real PE addons from the prior gate. That is
explicitly recorded as `prebuilt-fallback` and is **not** a pass of the native
toolchain gate. CI runs the standard path; see
`.github/workflows/windows-packaged-lifecycle.yml`.

## Run the packaged lifecycle test alone

```bash
npm run test:restart        # kill the packaged backend; afterSeq replay
npm run test:multi-window   # two BrowserWindows, per-window socket drop
npm run test:reopen         # close all windows, restart backend, relaunch
npm run test:packaged       # all three; writes packaged-lifecycle.json
```

The harness launches `dist/win-unpacked/Violette ADE Packaged Restart Gate.exe`
through Playwright's Electron driver, kills the forked backend with
`taskkill /PID ... /F`, and reads the real journal, lifecycle log, backend log,
renderer snapshots and screenshots.

## Boundaries

- Fake runtime only. No production runtime, Canon, MCP, browser preview or
  agent-controlled general bash tool.
- No global `Module._load` patch, fake native binary, or drivelist shim. The
  native files are real PE addons; `verify:no-shims` and the package metrics
  assert that.
- The packaged executable is unsigned (`signAndEditExecutable: false`) and the
  harness checks Authenticode status `NotSigned`.
