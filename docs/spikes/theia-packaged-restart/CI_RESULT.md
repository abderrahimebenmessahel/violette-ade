# CI result — standard Windows toolchain gate

**Verdict: `STANDARD_WINDOWS_BUILD_PASS`**

The packaged application was built from source with the installed Visual Studio
Build Tools toolset on GitHub-hosted `windows-latest` (`win25-vs2026`), packaged
unsigned, and driven through all three packaged lifecycle scenarios. No
prebuilt fallback, fake native binary, shim or `Module._load` patch was present
or accepted anywhere in the run.

This document records a **real executed run**, not a committed workflow file.

## 1. Repository and revision

| item | value |
|---|---|
| repository | <https://github.com/abderrahimebenmessahel/violette-ade> |
| visibility | **PRIVATE** (`gh repo view` → `isPrivate: true`; never made public) |
| remote branches | `integration/walking-skeleton-base` (`45cdafe`), `task/ci-standard-toolchain` (`db2726a`) — nothing else |
| branch tested | `task/ci-standard-toolchain` |
| commit tested | `db2726aceee2e8a96c78632cde3082845901e8c9` |
| workflow | `.github/workflows/windows-packaged-lifecycle.yml` (`windows-packaged` job) |
| runner | `windows-latest` → image `win25-vs2026`, `ImageVersion 20261207.335.1` |

Only the integration branch and the CI branch were pushed. No secrets, local
configuration, `node_modules`, build output or user files were committed: the
pushed tree is about 4.2 MiB of source, docs and evidence.

## 2. Runs

| run | attempt | commit | result | wall clock | URL |
|---|---|---|---|---|---|
| `48978867562` | 1 | `af3e3c3` | failure — CI tooling defect in `verify:unsigned` | 3 m 33 s | <https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/48978867562> |
| `48980277777` | 1 | `db2726a` | **success** | 3 m 50 s | <https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/48980277777/attempts/1> |
| `48980277777` | 2 | `db2726a` | **success** (same-commit determinism rerun) | 5 m 01 s | <https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/48980277777/attempts/2> |

Run `48978867562` is the only failed run and it failed at the *verification*
step, after the standard native compile and packaging had already succeeded on
the same runner image. Its logs and evidence were preserved as CI artifacts.
The failure and the fix are in §8.

Passing job steps, in order (attempt 1 and 2 both):

1. Checkout
2. Pin Node 22.24.0
3. Start run evidence (move the committed baseline aside)
4. Record runner toolchain and reject prebuilt configuration
5. Clean install (`npm ci --ignore-scripts`)
6. Verify prerequisite toolchain (`check:prereqs`)
7. Rebuild native addons against Electron 45.4.1 (`prepare:native`)
8. Production Electron build (`build:electron:prod`)
9. Package unsigned `win-unpacked` (`package:win`)
10. Assert artifact is unsigned (`verify:unsigned`)
11. Reject shims, fake binaries and `Module._load` patches (`verify:no-shims`)
12. Assert standard toolchain — compiled here, not prebuilt (`ci:assert-standard`)
13. Unit tests — 12/12
14. Packaged lifecycle smoke — restart, multi-window, reopen
15. Package metrics
16. Run summary
17. Upload unsigned package
18. Upload lifecycle evidence

## 3. Toolchain actually used

From `evidence/ci-preflight.json`, `evidence/prerequisites.json` and
`evidence/native-prepare.json` of the passing run:

| component | value |
|---|---|
| Node | `v22.24.0` (pinned, `actions/setup-node`) |
| npm | `10.9.9` (bundled with Node 22.24.0) |
| Visual Studio | `Visual Studio Enterprise 2026`, `18.12.12412.261`, at `C:\Program Files\Microsoft Visual Studio\18\Enterprise` |
| MSVC toolset used | **`14.44.35207`** (pinned through `VIOLETTE_MSVC_VERSION`) |
| MSVC also installed on image | `14.29.30133`, `14.52.37025` |
| Windows SDK used | **`10.0.26100.0`** (pinned through `VIOLETTE_WINDOWS_SDK_VERSION`; the only SDK installed) |
| compilers | `…\MSVC\14.44.35207\bin\Hostx64\x64\cl.exe`, `…\link.exe` |
| Electron headers | `https://electronjs.org/headers/v45.4.1/node-v45.4.1-headers.tar.gz` (349,884 B) |
| Electron import lib | `https://electronjs.org/headers/v45.4.1/win-x64/node.lib` (1,338,352 B) |
| Electron | `45.4.1` |
| Theia | `1.77.1` |
| TypeScript | `5.9.3` |
| electron-builder | `26.18.0` |
| playwright-core | `1.66.0` |

`check:prereqs` passed with `nodePinned`, `npmPinned`,
`visualStudioBuildTools`, `msvcCompiler`, `msvcPinned`, `windowsSdk`,
`windowsSdkPinned`, `strictStandardOnly` all `true` and
`prebuiltFallback: ""`. `msvcVersion` (newest installed) is `14.52.37025` while
the pinned `14.44.35207` is what `prepare:native` invokes; the check verifies
the pinned version is installed rather than assuming it is the newest.

## 4. What CI explicitly rejects

The workflow is not trusted to "just not set" the fallback; every shortcut is a
failing assertion.

**Prebuilt fallback**

- Job env sets `VIOLETTE_GATE_ALLOW_PREBUILT: ''` and `VIOLETTE_GATE_NATIVE_PREBUILT: ''`
  and `VIOLETTE_GATE_CI_STANDARD_ONLY: '1'`.
- `ci:preflight` fails if either variable is non-empty or if a fallback marker
  directory exists (`noPrebuiltAllowFlag`, `noPrebuiltSource`,
  `noPrebuiltFallbackFiles`).
- `check:prereqs` with `VIOLETTE_GATE_CI_STANDARD_ONLY=1` cannot be satisfied by the
  prebuilt path at all; it requires the standard toolchain.
- `ci:assert-standard` fails unless `native-prepare.json` has
  `mode: standard-vs-build-tools`, `reproducible: true`, a Visual Studio path,
  a pinned MSVC/SDK, and **`build` actions for `drivelist`, `keymapping` and
  `ffmpeg`** — and no `copy-prebuilt` action.

**Fake native binaries**

- `prepare:native` checks `MZ` + size for every output before recording it.
- `verify:no-shims` requires real `MZ`, >4096-byte binaries for the five
  packaged addons.
- `ci:assert-standard` parses the PE COFF header and requires machine
  **`0x8664` (x64)** for the six packaged addons, and requires the packaged
  `drivelist.node`, `keymapping.node` and `ffmpeg.node` to be **byte-identical
  to the binaries this run compiled** (`packagedMatchesCompiled:*`).

**Global `Module._load` patch / drivelist shim**

- `verify:no-shims` scans `packages/gate-task-shell/src`, `scripts`, `lib`,
  `src-gen` and `dist/win-unpacked/resources` for
  `Module._load =`, `VIOLETTE_ADE_DRIVELIST_SHIM`, `drivelist-shim`,
  `prepare-native-stub` and the old spike placeholder text.
- Observed: `noForbiddenPatterns: true`, `findings: []`.
- `ci:assert-standard` consumes `no-shims.json` and fails if it did not pass.

## 5. Native compilation evidence

From `evidence/native-build.log` (passing run) — all three addons were compiled
from source in the run:

- `cl.exe /nologo /c /EHsc /MD /O2 /DNDEBUG /std:c++20 /Zc:__cplusplus ...`
  against `…\.gate-data\toolchain\electron-headers-45.4.1\node_headers\include\node`
- `link.exe /nologo /DLL /DELAYLOAD:node.exe … node.lib Delayimp.lib …`
  including `scripts/native/win_delay_load_hook.cc`
- `native-keymap` adds `NOMINMAX`, `WIN32_LEAN_AND_MEAN`, `USING_V8_SHARED`;
  `@theia/ffmpeg` uses `NAPI_VERSION=2`.

| addon | mode | size | source |
|---|---|---|---|
| `drivelist@12.0.2` | compiled here | 88,064 B | `drivelist.cpp`, `device-descriptor.cpp`, `windows/list.cpp` |
| `native-keymap@2.5.0` | compiled here | 46,080 B | `keymapping.cc`, `keyboard_win.cc`, `string_conversion.cc` |
| `@theia/ffmpeg` | compiled here | 16,384 B | `ffmpeg.c`, `win-ffmpeg.c` |
| `keytar@7.9.0` | package prebuild (`prebuild-install --runtime napi`) | 707,584 B | not a fallback: the package ships a real N-API prebuild |
| `node-pty@1.2.0-beta.12` | package prebuild (verified PE) | 312,320 B | not a fallback: the package ships real win32-x64 prebuilds |

`native-prepare.json`: `mode: standard-vs-build-tools`, `reproducible: true`,
`ok: true`. Two addons use their package's own prebuild by design; the three
addons that had no usable prebuild were compiled by this run and are the ones
the guard hash-binds into the package.

## 6. Test results

**Unit tests** (`npm run test:unit`, Node test runner): `tests 12`, `pass 12`,
`fail 0`, `cancelled 0`, `skipped 0`, duration ≈ 762 ms.

**Packaged lifecycle** (`npm run test:packaged`, `--scenario all`) against the
packaged unsigned exe, launching the real packaged Electron application through
Playwright and killing the forked backend as a real OS process:

| scenario | checks | all pass |
|---|---|---|
| `restart` | 24 | yes |
| `multi-window` | 21 | yes |
| `reopen` | 13 | yes |

Representative restart checks: `transportDropped`, `recoveredWithoutReload`,
`backendPidChanged`, `backendBootIdChanged`, `reconnectUsedAfterSeq`,
`gapReplayReported`, `threeDowntimeEventsReplayed`, `transcriptSurvived`,
`noDuplicateSeq`, `noDuplicateRendering`, `electronTokenMode`,
`electronTokenRefreshIsNoOp`, `supervisorRestartedSamePort`, `journalClean`.

Observed timings (attempt 1 of the passing run): restart `launchToReadyMs 5,432`,
`restartRecoveryMs 3,248`; multi-window `restartRecoveryMs 3,856`; reopen
`headlessRestartMs 2,138`, `reopenToReadyMs 3,443`.

No lifecycle assertion was relaxed, deleted or skipped to obtain the pass; the
scenario script is unchanged from the committed gate.

## 7. Artifacts

Both artifacts were uploaded by the run as CI artifacts. Retention: package 7
days, evidence 14 days.

| attempt | artifact | id | size | zip SHA-256 |
|---|---|---|---|---|
| 1 | `violette-ade-packaged-restart-unsigned` | 16618354319 | 214,188,518 B | `3f89b5755479c624e803d230105064498789e05f266b88d5df95d81309b780e2` |
| 1 | `violette-ade-packaged-restart-evidence` | 16618454114 | 400,669 B | `7da731613beb090ea9012d38269ecaf240880121e5479925189aa726c58596bc` |
| 2 | `violette-ade-packaged-restart-unsigned` | 16620144358 | 214,188,521 B | `dad1cdb0735c20ad49fcbd1cf3ab5c572cfff1d0004b06c320cf55c44cb5c478` |
| 2 | `violette-ade-packaged-restart-evidence` | 16620688485 | 400,769 B | `e6703ac68e2532b1ac4edc59b3fadaa8fe6be1625e0b22a9862598794a6b3483` |

`win-unpacked`: **546,160,327 B**, 300 files, `app.asar` **155,905,276 B**.

The evidence files cited throughout this document (`ci-preflight.json`,
`run-context.json`, `prerequisites.json`, `native-build.log`,
`native-prepare.json`, `unsigned.json`, `no-shims.json`,
`ci-standard-toolchain.json`, `packaged-lifecycle.json`, `package-metrics.json`,
the scenario journals/logs and the screenshots) are the ones inside the
`violette-ade-packaged-restart-evidence` artifact of that run. The repository keeps
the pre-CI local evidence in `spikes/theia-packaged-restart/evidence`; each CI
evidence artifact also carries that baseline under
`evidence/committed-baseline/`, moved aside so it cannot be mistaken for a
result of the run.

Packaged executable SHA-256:

| attempt | `Violette ADE Packaged Restart Gate.exe` |
|---|---|
| 1 | `3382a891bae7835cc590803ac9d0611d4ff56b1ef64d3311cb5fd971895f27fb` |
| 2 | `ca86b4d56f3d39e4deaaee324642136f3c158fd082adb836b2472b9a847121ed` |

The downloaded attempt-1 artifact was re-hashed locally and matches the recorded
evidence (`3382a891…`), so the uploaded package is the one that was tested.

**Unsigned, observed two ways** (`evidence/unsigned.json`):
`embeddedSignature: { present: false, offset: 0, size: 0 }` from the PE security
directory, and `Get-AuthenticodeSignature` → `NotSigned` (queried via `pwsh`).
No `.pfx/.p12/.cer/.crt/.key` material is inside the package.

## 8. Failure history and fixes

**Run `48978867562` (commit `af3e3c3`) — failed at `verify:unsigned`.**

The standard compile, production build, packaging and unsigned-artifact
creation had already succeeded on `windows-latest`. `verify:unsigned` then
failed because it invoked `powershell` (Windows PowerShell 5.1), which inherited
`PSModulePath` from the hosting `pwsh` and could not autoload
`Microsoft.PowerShell.Security`:

```
Get-AuthenticodeSignature : The 'Get-AuthenticodeSignature' command was found in
the module 'Microsoft.PowerShell.Security', but the module could not be loaded.
```

The run also exposed a second defect: the run summary read the committed local
evidence and reported packaged-lifecycle passes that the run had not produced.

Fixes (commit `db2726a`, build/CI only, no lifecycle assertion changed, no
fallback introduced):

- `verify:unsigned` now parses the PE security directory directly (a
  tool-independent check) and queries Authenticode through `pwsh` first, with a
  `PSModulePath` reset fallback for 5.1.
- The workflow moves the committed local evidence to
  `evidence/committed-baseline` before the run and writes
  `evidence/run-context.json`, so every root evidence file is produced by that
  run; the summary marks unrun sections instead of showing stale passes.
- `check:prereqs` reads the same `VIOLETTE_MSVC_VERSION` / `VIOLETTE_WINDOWS_SDK_VERSION`
  pins as `prepare:native` and verifies the pinned MSVC/SDK are installed; the
  previous code compared against the newest installed toolset, which on this
  image is `14.52.37025` and would have rejected a correctly pinned build.

Both subsequent attempts of `db2726a` passed.

## 9. Reproducibility observations (not a gate failure)

The two attempts of the same commit on the same runner image produced the same
package size, `app.asar` size and file count, but **not the same bytes**:

- compiled addon SHA-256 differ between attempts
  (`drivelist` `124d49…` → `9d3ebe…`, `keymapping` `6c2bf0…` → `f3cfd8a5…`,
  `ffmpeg` `027fca…` → `e33634…`);
- package prebuilds are stable (`keytar` `90e35de8…` in both);
- the packaged exe SHA-256 also differs (`3382a891…` vs `ca86b4d5…`).

The native scripts invoke `link.exe` without `/Brepro`, so MSVC records a
per-link PE timestamp and an absolute PDB path; that alone is enough to make
each compile byte-different. The packaged exe is content-bound: a local control
test that changed only `package.json` changed the exe hash deterministically,
and re-packaging unchanged input reproduced the same hash twice.

Consequence for the gate's wording: this run proves the **standard toolchain
path, provenance of the compiled addons and behavioural lifecycle**, and it
proves packaging is deterministic for fixed inputs. It does **not** prove
byte-for-byte reproducibility of the recompiled native addons. Making the
compile bit-reproducible (`/Brepro`, deterministic PDB paths) is a separate
change and was out of scope here; it should not be claimed until measured.

## 10. Remaining limitations

- **Runner toolchain drift is a hard failure by design.** The gate pins MSVC
  `14.44.35207` and SDK `10.0.26100.0`. This image (`win25-vs2026`, VS 2026
  Enterprise) happens to still carry MSVC 14.44; a future image that drops it
  will fail `check:prereqs` until the pin is deliberately updated. That is the
  intended behaviour, but it is runner-image-specific.
- **No byte-reproducibility claim** for the compiled addons across runs (§9).
- The packaged lifecycle runs headful on the hosted Windows runner. It observes
  real packaged windows, real backend kills and real reconnect behaviour, but it
  is not a GPU/display-fidelity or long-soak test.
- Artifact upload is ~214 MB per run; retention is 7/14 days. The evidence
  artifact also carries `evidence/committed-baseline` (the historical local
  prebuilt-fallback run) for provenance.
- `electron-builder` logs an implicit-publish warning in CI; the packaged target
  is `--dir`, nothing is published.
- The browser token-rotation caveat from the earlier gate (proxies, caches,
  multiple tabs, token change mid-flight) is unchanged and still INCONCLUSIVE;
  this CI run only re-confirms the packaged Electron token no-op path.
- This is not a release artifact: unsigned, `dir` target only, no installer and
  no signing.

## 11. How to reproduce

Manual prerequisites: `gh` authenticated with `repo` + `workflow` scopes. Then:

```bash
git push origin integration/walking-skeleton-base task/ci-standard-toolchain
gh run list --repo abderrahimebenmessahel/violette-ade
gh run view <run-id> --repo abderrahimebenmessahel/violette-ade --log
gh run download <run-id> --repo abderrahimebenmessahel/violette-ade \
  -n violette-ade-packaged-restart-evidence
```

Local equivalent of the CI path (needs the Visual Studio Build Tools and SDK):

```bash
cd spikes/theia-packaged-restart/app
npm ci --ignore-scripts
VIOLETTE_GATE_CI_STANDARD_ONLY=1 npm run check:prereqs
VIOLETTE_GATE_CI_STANDARD_ONLY=1 npm run prepare:native
npm run build:electron:prod
npm run package:win
npm run verify:unsigned
npm run verify:no-shims
VIOLETTE_GATE_CI_STANDARD_ONLY=1 npm run ci:assert-standard
npm run test:unit
npm run test:packaged
```

The `prebuilt-fallback` path remains available for local lifecycle evidence
only, is refused by CI, and still records
`mode: prebuilt-fallback, reproducible: false`.
