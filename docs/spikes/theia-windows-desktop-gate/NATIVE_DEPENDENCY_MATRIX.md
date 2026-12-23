# Native Dependency Matrix

Gate: [Theia Windows Desktop Gate](README.md). Tested on Windows x64 with
Electron **45.4.1** (Node 24.22.3, module ABI **150**, N-API **10**) and build
Node **22.24.0** (module ABI 127).

All modules below are **real binaries**. The packaged result contains no global
`Module._load` patch, no fake native binary, and no `drivelist` stub. Verified by
[no-shims.json](../../../spikes/theia-windows-desktop-gate/evidence/no-shims.json)
and the packaged hashes in [packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json).

## Matrix

| Dependency | Resolved | Native type | Artifact used | Build / source | Electron 45 load | Packaged load | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `drivelist` | 12.0.2 | N-API (`node-addon-api` 7.1.1), `NAPI_VERSION=8` | `build/Release/drivelist.node`, 88,064 B, PE | **Compiled** with MSVC 14.44.35207 against Electron 45 headers + `node.lib` | yes, enumerated 1 drive | yes | PASS |
| `native-keymap` | 2.5.0 | Raw V8 addon (not N-API) | `build/Release/keymapping.node`, 46,080 B, PE | **Compiled** with MSVC 14.44.35207, C++20, Electron 45 headers + `node.lib` | yes, `getKeyMap()` returned 155 entries | yes | PASS |
| `keytar` | 7.9.0 | N-API v3 | `build/Release/keytar.node`, 707,584 B, PE | Official `atom/node-keytar` v7.9.0 `napi-v3-win32-x64` prebuild via `prebuild-install` | yes, Windows Credential Manager set/get/delete round-trip | yes | PASS |
| `@theia/ffmpeg` | 1.77.1 | N-API 2 (C addon) | `build/Release/ffmpeg.node`, 16,384 B, PE | **Compiled** from `native/ffmpeg.c` + `native/win-ffmpeg.c` | yes, exports and path resolution | yes | PASS |
| `node-pty` | 1.2.0-beta.12 | N-API, platform prebuilds | `prebuilds/win32-x64/conpty.node` 312,320 B + `conpty_console_list.node`, `conpty.dll`, `OpenConsole.exe` | Shipped in the npm package (real prebuild) | yes, pty probe command/input/terminate/reopen | yes | PASS |

Optional Theia dependencies observed, not part of the required matrix:

- `@parcel/watcher-win32-x64` — real `watcher.node` prebuild was installed.
- `@msgpackr-extract` — has a win32-x64 N-API prebuild; the gate did not exercise
  its fast path.

## Electron ABI and rebuild requirements

| Fact | Value | Evidence |
| --- | --- | --- |
| Electron | 45.4.1 | [electron-native-probe.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-native-probe.json) |
| Embedded Node | 24.22.3 | same |
| Module ABI (`process.versions.modules`) | 150 | same |
| N-API | 10 | same |
| Build Node | 22.24.0, ABI 127 | same / [npm-ci.log](../../../spikes/theia-windows-desktop-gate/evidence/npm-ci.log) |
| V8 | 15.6.75.57-electron | same |

Consequences:

- **N-API modules** (`drivelist`, `keytar`, `@theia/ffmpeg`, `node-pty`) are
  ABI-stable across Node/Electron versions; no rebuild was needed for Electron 45.
- **`native-keymap` is V8-ABI** and must be compiled against the **Electron 45
  headers**, not the build Node headers. That is what this gate did.
- Any Electron major upgrade requires re-running the native build and the
  Electron probe. `native-keymap` is the most fragile dependency.
- The addons use `/MD` (dynamic CRT). The packaged app ran on this machine; a
  distribution build must either rely on the VC++ runtime being present or link
  the CRT statically. This is a release-only item.

## Build mechanics

npm 12 blocks dependency install scripts unless allowlisted. The gate uses:

```bash
npm ci --ignore-scripts
node scripts/prepare-native.mjs
```

`prepare-native.mjs`:

1. Downloads Electron 45.4.1 if `electron/dist` is missing.
2. Downloads the official keytar N-API prebuild with `prebuild-install`.
3. Verifies the node-pty win32-x64 prebuilds.
4. Compiles `drivelist`, `native-keymap`, and `@theia/ffmpeg` with MSVC.
5. Records every output size and SHA-256 in
   [native-prepare.json](../../../spikes/theia-windows-desktop-gate/evidence/native-prepare.json).

### Delay-load hook (required, not a shim)

A normal Windows addon links `node.lib`, which imports the host executable as
`node.exe`. Under Electron the host is `electron.exe`, so static imports crash.
The gate uses the standard node-gyp mechanism:

- `/DELAYLOAD:node.exe`
- `delayimp.lib`
- the node-gyp `win_delay_load_hook.cc` mapping `node.exe` to the current process
  image ([local copy](../../../spikes/theia-windows-desktop-gate/app/scripts/native/win_delay_load_hook.cc)).

This is a linker/runtime convention used by real addons. It is **not** the
prohibited global `Module._load` monkey-patch. `dumpbin /dependents` shows
`node.exe` under "delay load dependencies" for the compiled addons.

### Windows toolchain

The standard prerequisite is:

- Visual Studio 2022 Build Tools 17.14.x with the **Desktop development with C++**
  workload
- Windows SDK 10.0.26100
- Electron 45.4.1 headers and `win-x64/node.lib`:
  - `https://artifacts.electronjs.org/headers/dist/v45.4.1/node-v45.4.1-headers.tar.gz`
  - `https://artifacts.electronjs.org/headers/dist/v45.4.1/win-x64/node.lib`

`scripts/prepare-native.mjs` auto-detects a standard VS Build Tools install via
`vswhere` (and the standard Windows Kits path), or accepts a combined user-local
tree through `VIOLETTE_MSVC_ROOT`. The standard VS path was **not executed on this
machine** because Visual Studio was absent; the fallback below was used.

This machine had **no admin rights and no Visual Studio installation**. To still
produce real binaries, the gate created an official Microsoft layout
(`vs_BuildTools.exe --layout ...`) and extracted the MSVC 14.44.35207 compiler,
CRT headers/libs, and Windows SDK 10.0.26100.0 from Microsoft payloads
(`Microsoft.Windows.SDK.CPP[.x64]` NuGet packages). The build used `cl.exe` /
`link.exe` directly with the same headers and libraries node-gyp would use.

**Caveat:** the standard `node-gyp`-with-VS-Build-Tools path was not executed on
this machine. The compiler and SDK are the same Microsoft versions; the binaries
are real and load under Electron 45. A CI machine with VS Build Tools should run
the same script and produce equivalent artifacts. This toolchain-path caveat is
tracked in [EVIDENCE.md](EVIDENCE.md).

### Build flags that mattered

- Electron 45 V8 headers require **C++20** (`v8config.h` errors otherwise).
- `native-keymap` needs `NOMINMAX` and `WIN32_LEAN_AND_MEAN`; `windows.h`
  otherwise collides with V8's `std::min`/`std::max`.
- `drivelist` needs `Ole32.lib` (`CoTaskMemFree`).
- `native-keymap` needs `Ole32.lib` / `OleAut32.lib` (`CoCreateInstance`) and
  `Imm32.lib` / `User32.lib`.
- `@theia/ffmpeg` needs both `native/ffmpeg.c` and `native/win-ffmpeg.c`.

## Verification commands

```bash
# Real Electron ABI probe (no window)
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe scripts/electron-native-probe.cjs

# Packaged app: native modules are exercised by the in-app self-test
node scripts/packaged-smoke.mjs

# No shims / no text placeholders
node scripts/verify-no-shims.mjs
```

Observed probe result: all five modules `loaded: true`; `drivelist` enumerated
1 drive; `native-keymap` returned 155 entries
([electron-native-probe.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-native-probe.json)).

## Dependency risks

| Risk | Detail | Disposition |
| --- | --- | --- |
| `drivelist` 12.0.2 has no win32 prebuild | GitHub release has no assets; install script falls back to node-gyp | Keep explicit native build in CI; pin MSVC/SDK |
| `native-keymap` 2.5.0 is source-only and V8-ABI | Must be rebuilt per Electron major | Treat as the ABI canary; probe on every Electron change |
| `keytar` 7.9.0 is archived | Last release 2022; package is deprecated upstream | Plan a credential-storage replacement before production |
| npm 12 blocks install scripts | Silent missing binaries if `npm ci` is run without a policy | Document `--ignore-scripts` + `prepare-native`; keep an `allowScripts` audit |
| Dynamic CRT | Addons import MSVCP140/VCRUNTIME140 | Release build: bundle or require VC++ runtime; decide explicitly |
| Optional native packages | `@parcel/watcher`, `msgpackr-extract` | Verify after dependency upgrades; not gate blockers |

No legal conclusion is drawn here; license review is in
[DEPENDENCY_LICENSE_INVENTORY.md](../../../spikes/theia-windows-desktop-gate/evidence/DEPENDENCY_LICENSE_INVENTORY.md).
