# Build prerequisites and reproducible commands

The gate pins **Node 22.24.0**, **npm 10.9.9**, **Electron 45.4.1**, **Theia
1.77.1**, **TypeScript 5.9.3**, **electron-builder 26.18.0**, **MSVC
14.44.35207** and **Windows SDK 10.0.26100.0**.

## 1. Contributor machine

| Prerequisite | Why | Scripted check |
|---|---|---|
| Git | checkout | — |
| Node **22.24.0** (includes npm **10.9.9**) | build, Theia CLI, node-gyp/prebuild-install | `npm run check:prereqs` (`nodePinned`, `npmPinned`) |
| Visual Studio 2022 Build Tools + **Desktop development with C++** | `cl.exe`, `link.exe`, MSVC 14.44 | `visualStudioBuildTools`, `msvcCompiler` |
| Windows SDK **10.0.26100.0** | UCRT/UM headers and libs | `windowsSdk` |
| Network access on first build | Electron 45.4.1 binary, Electron headers, keytar prebuild | `prepare:native` logs |

Install examples (administrator shell for the Visual Studio installer):

```powershell
winget install Schniz.fnm
fnm install 22.24.0
fnm use 22.24.0

winget install Microsoft.VisualStudio.2022.BuildTools --override `
  "--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

Select **Windows SDK 10.0.26100.0** in the Visual Studio Installer if it is not
selected by the workload. No Python is required: this build invokes the
installed `cl.exe`/`link.exe` directly (the same compiler node-gyp would use)
because `native-keymap` needs `NOMINMAX` and the Windows delay-load hook.

Verify:

```bash
cd spikes/theia-packaged-restart/app
npm run check:prereqs
```

`evidence/prerequisites.json` is rewritten on each run. On a correctly
provisioned machine it has `"ok": true` and `"reproducible": true`.

## 2. Clean build

```bash
cd spikes/theia-packaged-restart/app
node scripts/clean-build.mjs
```

This removes `node_modules`, `lib`, `src-gen` and `dist`, then runs:

```
npm ci --ignore-scripts
npm run prepare:native
npm run build:electron:prod
npm run package:win
npm run verify:unsigned
npm run package-metrics
```

`evidence/clean-build.json` records every phase duration, the tool versions,
the package size and the executable SHA-256. `evidence/unsigned.json` asserts
the Authenticode status is `NotSigned`.

If a host process holds a read handle on the old `node_modules` (this machine's
editor held `electron/dist/resources/default_app.asar`), copy the app source
without `node_modules` to a fresh directory and run the same script there with
`VIOLETTE_GATE_BUILD_ROOT`, `VIOLETTE_GATE_SOURCE_ROOT` and `VIOLETTE_GATE_EVIDENCE_DIR` so
the report still names the task source and lands in the repository's evidence
directory.

## 3. Native addons

`prepare:native` handles five modules:

| Module | How | Why |
|---|---|---|
| `drivelist@12.0.2` | compile from source (N-API) | no usable win32 prebuild for Electron 45 |
| `native-keymap@2.5.0` | compile from source (raw V8) | must match Electron's V8 ABI; needs `NOMINMAX` |
| `@theia/ffmpeg` | compile from source (N-API) | Theia CLI replaces/loads Electron's ffmpeg |
| `keytar@7.9.0` | package prebuild (`prebuild-install --runtime napi`) | real N-API prebuild |
| `node-pty@1.2.0-beta.12` | package prebuilds | real win32-x64 prebuilds |

The script downloads `https://electronjs.org/headers/v45.4.1/node-v45.4.1-headers.tar.gz`
and `https://electronjs.org/headers/v45.4.1/win-x64/node.lib`, compiles against
those headers, links with `/DELAYLOAD:node.exe` + `Delayimp.lib`, and includes
`scripts/native/win_delay_load_hook.cc`. A static `node.lib` import crashes
under `electron.exe`; the delay-load hook is required.

Every output is checked for the `MZ` PE magic and recorded with size and
SHA-256 in `evidence/native-prepare.json`.

## 4. Local lifecycle evidence without Visual Studio

This machine has no VS/SDK and no admin rights. For local lifecycle evidence
only:

```bash
export VIOLETTE_GATE_ALLOW_PREBUILT=1
export VIOLETTE_GATE_NATIVE_PREBUILT=/path/to/dir-with-real-addons
```

The directory must contain real PE addons named `drivelist.node`,
`keymapping.node` and `ffmpeg.node` (for example from a prior successful
standard build). `native-prepare.json` then records
`"mode": "prebuilt-fallback", "reproducible": false`. This is **not** a pass of
the standard toolchain gate and must not be used for release.

## 5. CI

`.github/workflows/windows-packaged-lifecycle.yml` runs the same standard path on
`windows-latest`, plus `verify:unsigned`, `verify:no-shims`,
`ci:assert-standard`, the unit tests, all three packaged lifecycle scenarios and
the package metrics, then uploads the unsigned package and the evidence as
artifacts. It rejects `VIOLETTE_GATE_ALLOW_PREBUILT` / `VIOLETTE_GATE_NATIVE_PREBUILT`
and refuses any packaged addon that does not match the binary compiled by that
run.

**It has been executed.** On 2026-12-12 the workflow ran on GitHub Actions
(`win25-vs2026`, Visual Studio 2026 Enterprise, pinned MSVC `14.44.35207`,
Windows SDK `10.0.26100.0`), compiled the three source-only addons with
`cl.exe`/`link.exe`, packaged the app unsigned and passed 12/12 unit tests and
58/58 packaged lifecycle checks. Two attempts of the tested commit passed; one
earlier run failed in the unsigned assertion because of a PowerShell
module-autoload defect in the check, which was fixed. Repository, commit, run
URLs, artifact SHA-256 values and the remaining limitations are recorded in
[CI_RESULT.md](CI_RESULT.md).
