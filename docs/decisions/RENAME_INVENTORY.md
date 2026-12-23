# Rename Inventory — NOVAADE to Violette ADE

- **Recorded:** 2026-12-23, before any rename edit
- **Baseline:** `main` at `2916cf6` (Browser Preview 0.4.0; product source `6972680`)
- **Working branch:** `chore/violette-public`
- **Method:** every tracked text file at `HEAD` was scanned through `git show`; binary files (containing NUL) are excluded from content counts. Case-insensitive patterns: `novaade`, `nova ade`, `nova-ade`, `novaerror`, and any `nova` substring. Tokens are maximal identifier/path-like runs containing `nova` (case-insensitive).
- **Purpose:** pre-rename evidence inventory for this milestone. It intentionally contains the old names; it is excluded from the leftover scan per the milestone definition.

## Summary

- Tracked files: **964**
- Text files with at least one case-insensitive `nova` match: **542**

| Pattern (case-insensitive) | Total occurrences |
|---|---:|
| `novaade` | 2535 |
| `nova ade` | 878 |
| `nova-ade` | 91 |
| `novaerror` | 774 |
| `nova` | 4946 |

- Distinct `nova`-containing tokens: **446**
- Rename-excluded upstream tarball: `vendor/polycode-reference/**` (unmodified npm tarball contents); only the project-authored `vendor/polycode-reference/REFERENCE_ONLY.md` is updated.

## Rename mapping applied

| Old | New |
|---|---|
| `nova-ade-ci` | `violette-ade` |
| `NOVAADE-CANON-FRAME` | `VIOLETTE-CANON-FRAME` |
| `__NOVAADE_E2E_PROVIDER__` | `__VIOLETTE_E2E_PROVIDER__` |
| `dev.novaade.desktop` | `com.violette.ade` |
| `dev.novaade.*` | `dev.violette.*` |
| `NOVAADE_* env vars` | `VIOLETTE_* env vars` |
| `NOVA_GATE_* / NOVA_* env vars` | `VIOLETTE_GATE_* / VIOLETTE_* env vars` |
| `@novaade/*, @nova-ade/*` | `@violette/*` |
| `NovaErrorCode, NovaError, novaError, isNovaError, toNovaError, expectNovaError, rpcErrorToNovaError, novaErrorReason` | `VioletteErrorCode, VioletteError, violetteError, isVioletteError, toVioletteError, expectVioletteError, rpcErrorToVioletteError, violetteErrorReason` |
| `NovaadeRpcServer, NovaadeRpcServerOptions` | `VioletteRpcServer, VioletteRpcServerOptions` |
| `NovaGate, __novaGate, NovaGateWin32` | `VioletteGate, __violetteGate, VioletteGateWin32` |
| `NovaAde, createNovaAdeMcpServer, __novaAdeBoot, __novaAde` | `VioletteAde, createVioletteAdeMcpServer, __violetteAdeBoot, __violetteAde` |
| `Nova ADE` | `Violette ADE` |
| `NOVAADE` | `Violette ADE` |
| `nova-ade` | `violette-ade` |
| `novaade` | `violette` |
| `novatools` | `violette-tools` |
| `remaining Nova / nova tokens (case-preserving)` | `Violette / violette` |

Wire-level breaking renames (pre-1.0, semantics unchanged): Canon frame magic `NOVAADE-CANON-FRAME 2` to `VIOLETTE-CANON-FRAME 2`; proposal kind `novaade.tool-proposal` to `violette.tool-proposal`; JSON-RPC method namespace `novaade/*` to `violette/*`; schema `$defs/novaError` to `$defs/violetteError`; error class names `NovaError`/`NovaErrorCode` to `VioletteError`/`VioletteErrorCode`; storage paths `.novaade` to `.violette`, `<userData>/novaade` to `<userData>/violette`; keychain service `novaade.ade.provider` to `violette.ade.provider`; IPC paths `/services/novaade/*` to `/services/violette/*`; preview partition `novaade-preview-` to `violette-preview-`; automation pipe prefix `novaade-automation-` to `violette-automation-`; temp prefix `.novaade-tmp-` to `.violette-tmp-`; CLI flags `--novaade-*`/`--nova-*` to `--violette-*`; query params `novaTask`/`novaTest`/`novaTokenRefresh` to `violetteTask`/`violetteTest`/`violetteTokenRefresh`; E2E globals `__novaadeE2E` etc. to `__violetteE2E` etc.; CSS/test ids `nova-shell` to `violette-shell`. Contract semantic versions (2.0.0 / RPC 2.0 / Canon 2.0.0) and `schemaVersion` constants are unchanged.

## Distinct tokens and occurrence counts

| Token | Occurrences | Files |
|---|---:|---:|
| `Nova` | 827 | 96 |
| `novaError` | 456 | 45 |
| `@novaade/contracts` | 252 | 180 |
| `novatools` | 223 | 2 |
| `NovaError` | 165 | 53 |
| `novaade` | 159 | 48 |
| `nova-cleanroom` | 146 | 13 |
| `NOVAADE` | 91 | 73 |
| `@novaade/conformance` | 89 | 64 |
| `@novaade/verification` | 66 | 44 |
| `.novaade` | 60 | 33 |
| `novaade-e2e-local` | 56 | 18 |
| `@novaade/automation-api` | 53 | 38 |
| `novaade-preview-context` | 48 | 11 |
| `@novaade/execution` | 45 | 34 |
| `expectNovaError` | 45 | 12 |
| `novaade/command` | 39 | 19 |
| `@novaade/canon` | 37 | 26 |
| `novaade-automation` | 37 | 13 |
| `@novaade/client-sdk` | 34 | 28 |
| `@novaade/review` | 33 | 25 |
| `@novaade/runtime-core` | 32 | 26 |
| `@novaade/runtime-host` | 32 | 25 |
| `isNovaError` | 32 | 15 |
| `window.novaadePreview` | 32 | 9 |
| `novaade/event` | 30 | 17 |
| `NOVAADE_PACKAGED_APP` | 29 | 13 |
| `window.__novaadeE2E` | 29 | 21 |
| `toNovaError` | 27 | 7 |
| `@novaade/blob-store` | 26 | 20 |
| `@novaade/compile` | 25 | 19 |
| `novaade-project` | 25 | 19 |
| `novaade_events` | 24 | 7 |
| `NOVAADE-CANON-FRAME` | 24 | 16 |
| `@novaade/skeleton-composition` | 22 | 18 |
| `novaade_wait_event` | 20 | 7 |
| `novaade-automation-adapter-readonly` | 20 | 13 |
| `novaade-skeleton-composition` | 20 | 19 |
| `@novaade/mcp-adapter` | 19 | 16 |
| `nNova` | 19 | 7 |
| `NOVAADE_E2E` | 19 | 15 |
| `novaade_review` | 19 | 6 |
| `novaade/ping` | 19 | 10 |
| `novaade/subscription_failed` | 19 | 12 |
| `NOVA_GATE_NATIVE_PREBUILT` | 18 | 12 |
| `NOVAADE_ELECTRON_BIN` | 18 | 12 |
| `novaade_status` | 18 | 7 |
| `@novaade/automation-api/server` | 17 | 17 |
| `novaade_run` | 17 | 7 |
| `NOVAADE_STATE_DIR` | 17 | 11 |
| `novaade_task` | 17 | 7 |
| `novaade-real-composition` | 17 | 17 |
| `__novaadeE2E` | 16 | 10 |
| `@novaade/conformance-adversarial` | 16 | 14 |
| `NOVA_GATE_ALLOW_PREBUILT` | 16 | 13 |
| `novaade-ade` | 16 | 1 |
| `novaade-mcp` | 16 | 9 |
| `novaade/subscribe` | 16 | 13 |
| `NovaErrorCode` | 16 | 7 |
| `NOVAADE_AUTOMATION` | 14 | 7 |
| `NOVAADE_NORMAL_APP` | 14 | 9 |
| `novaade/initialize` | 14 | 12 |
| `novaade_errors` | 13 | 7 |
| `novaade_list_tasks` | 13 | 6 |
| `NOVAADE_REQUIRE_PACKAGED_APP` | 13 | 7 |
| `novaade_start_task` | 13 | 7 |
| `novaade/shutdown` | 13 | 12 |
| `novaade/unsubscribe` | 13 | 12 |
| `$defs/novaError` | 12 | 6 |
| `NOVAADE_TEST_KEYCHAIN_FILE` | 12 | 6 |
| `novaade-preview` | 12 | 8 |
| `novaade.tool-proposal` | 12 | 9 |
| `@novaade` | 11 | 9 |
| `node_modules/@novaade/contracts` | 11 | 11 |
| `NOVAADE_TEST_HOOKS` | 11 | 6 |
| `novaade-shell` | 11 | 4 |
| `@novaade/verification-tests` | 10 | 10 |
| `D:/Nova` | 10 | 4 |
| `novaade_processes` | 10 | 5 |
| `NOVAADE_REQUIRE_ARTIFACT_SCAN` | 10 | 6 |
| `process.env.NOVAADE_STATE_DIR` | 10 | 5 |
| `window.__novaGate.snapshot` | 10 | 5 |
| `window.__novaGate.start` | 10 | 4 |
| `window.__novaGate` | 9 | 7 |
| `__novaadeAutomationE2E` | 8 | 5 |
| `.novaade-tmp` | 8 | 6 |
| `@nova-ade/gate-task-shell` | 8 | 6 |
| `file:///D:/nova-cleanroom/app/dist/win-unpacked/resources/app.asar/lib/frontend/index.html` | 8 | 3 |
| `novaade-e2e-marker` | 8 | 6 |
| `novaErrorReason` | 8 | 1 |
| `process.env.NOVAADE_TEST_HOOKS` | 8 | 3 |
| `--novaade-e2e-provider` | 7 | 4 |
| `--novaade-e2e-root` | 7 | 3 |
| `data-novaade-picker-host` | 7 | 3 |
| `NOVA_GATE_CI_STANDARD_ONLY` | 7 | 3 |
| `NOVA_MSVC_VERSION` | 7 | 6 |
| `nova-ade` | 7 | 6 |
| `novaade_restart_sidecar` | 7 | 6 |
| `novaade/subscription_ended` | 7 | 7 |
| `novaade/task` | 7 | 4 |
| `services/novaade/preview` | 7 | 6 |
| `.novaade/ade` | 6 | 4 |
| `.novaade/blobs` | 6 | 6 |
| `abderrahimebenmessahel/nova-ade-ci` | 6 | 3 |
| `env.NOVAADE_E2E` | 6 | 3 |
| `globalThis.__novaadeE2E` | 6 | 1 |
| `NOVA_WINDOWS_SDK_VERSION` | 6 | 5 |
| `nova-ade-gate-task-console` | 6 | 3 |
| `NOVAADE_COMPOSITION_MODULE` | 6 | 4 |
| `novaade_decide_tool` | 6 | 6 |
| `novaade_execute_tool` | 6 | 6 |
| `novaade_provider_status` | 6 | 5 |
| `NOVAADE_RUNTIME_SIDECAR` | 6 | 4 |
| `NOVAADE_TEST_REAL_COMPOSITION` | 6 | 4 |
| `novaade-composition` | 6 | 2 |
| `novaade.ade.provider` | 6 | 5 |
| `novaade.walkingSkeletonComposition` | 6 | 4 |
| `novaTask` | 6 | 6 |
| `rpcErrorToNovaError` | 6 | 2 |
| `--novaade-automation` | 5 | 2 |
| `.novaade/canon` | 5 | 5 |
| `@novaade/automation-api/protocol` | 5 | 5 |
| `D:/novaade-userdata/novaade` | 5 | 1 |
| `dist-release2/win-unpacked/Nova` | 5 | 5 |
| `env.NOVAADE_E2E_PROVIDER` | 5 | 3 |
| `env.NOVAADE_E2E_ROOT` | 5 | 3 |
| `NOVA_ENFORCE_NATIVE_TOOLCHAIN` | 5 | 3 |
| `NOVA_GATE_JOURNAL` | 5 | 5 |
| `NOVA_GATE_RESULT` | 5 | 5 |
| `nova-ade-e2e-unsigned-package` | 5 | 5 |
| `nova-ade-normal-unsigned-package` | 5 | 5 |
| `nova-ade-packaged-restart-evidence` | 5 | 2 |
| `nova-ade-theia-spike@0.0.0` | 5 | 3 |
| `novaade_cancel_run` | 5 | 5 |
| `novaade_reconcile_tool` | 5 | 5 |
| `novaadePreview` | 5 | 4 |
| `NovaadeRpcServer` | 5 | 4 |
| `process.env.NOVA_GATE_ALLOW_PREBUILT` | 5 | 4 |
| `process.env.NOVA_GATE_JOURNAL` | 5 | 4 |
| `services/novaade/ade` | 5 | 5 |
| `window.__novaGate.bodyText` | 5 | 1 |
| `window.__novaGate.gateInfo` | 5 | 4 |
| `window.__novaGate.renderedEventCount` | 5 | 1 |
| `__novaadePickerActive` | 4 | 4 |
| `--define:__NOVAADE_E2E_PROVIDER__` | 4 | 2 |
| `--novaade-e2e` | 4 | 2 |
| `.NovaError` | 4 | 4 |
| `@novaade/ade-shell` | 4 | 3 |
| `createNovaAdeMcpServer` | 4 | 3 |
| `dist/node_modules/@novaade/contracts` | 4 | 4 |
| `dist/win-unpacked/Nova` | 4 | 4 |
| `globalThis.__novaadePickerActive` | 4 | 2 |
| `globalThis.__novaadePickerCancel` | 4 | 2 |
| `node_modules/@novaade/conformance` | 4 | 4 |
| `NOVA_GATE_PORT` | 4 | 4 |
| `NOVAADE_E2E_ROOT` | 4 | 4 |
| `NOVAADE_PARENT_PID` | 4 | 1 |
| `NOVAADE_REQUIRE_PREVIEW_ELECTRON` | 4 | 3 |
| `NOVAADE_TEST_SUBSCRIBER_PACING_MS` | 4 | 3 |
| `novaade-review` | 4 | 1 |
| `novaade-runtime-sidecar` | 4 | 4 |
| `novaade-test-runtime` | 4 | 3 |
| `novaade-userdata` | 4 | 1 |
| `novaade/projects` | 4 | 2 |
| `NovaGateWin32` | 4 | 1 |
| `process.env.NOVA_MSVC_VERSION` | 4 | 4 |
| `process.env.NOVA_WINDOWS_SDK_ROOT` | 4 | 4 |
| `process.env.NOVA_WINDOWS_SDK_VERSION` | 4 | 4 |
| `process.env.NOVAADE_TEST_KEYCHAIN_FILE` | 4 | 1 |
| `win-unpacked/Nova` | 4 | 2 |
| `__NOVAADE_E2E_PROVIDER__` | 3 | 2 |
| `__novaadePickerCancel` | 3 | 3 |
| `--nova-task` | 3 | 2 |
| `apps/ade/dist-release2b/win-unpacked/Nova` | 3 | 3 |
| `D:/novatools/electron-headers` | 3 | 2 |
| `D:/novatools/msvc` | 3 | 2 |
| `https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/48980277777` | 3 | 3 |
| `node_modules/@novaade/execution` | 3 | 3 |
| `NOVA_ADE_DRIVELIST_SHIM` | 3 | 3 |
| `NOVA_ADE_SAMPLE_ROOT` | 3 | 3 |
| `NOVA_ALLOW_PREBUILT` | 3 | 3 |
| `NOVA_GATE_` | 3 | 2 |
| `NOVA_GATE_ARTIFACT_DIR` | 3 | 3 |
| `NOVA_MSVC_ROOT` | 3 | 2 |
| `nova-ade-packaged-restart-unsigned` | 3 | 2 |
| `nova-ade-theia-desktop-gate` | 3 | 2 |
| `nova-ade-theia-packaged-restart` | 3 | 2 |
| `nova-native-prebuilt` | 3 | 1 |
| `nova-review` | 3 | 2 |
| `nova-shell` | 3 | 3 |
| `NOVAADE_E2E_PROVIDER` | 3 | 2 |
| `NovaadeRpcServerOptions` | 3 | 2 |
| `novaCode` | 3 | 1 |
| `process.env.NOVA_ADE_SAMPLE_ROOT` | 3 | 3 |
| `process.env.NOVA_ELECTRON_HEADERS` | 3 | 3 |
| `process.env.NOVA_GATE_ARTIFACT_DIR` | 3 | 2 |
| `process.env.NOVA_GATE_BACKEND_LOG` | 3 | 2 |
| `process.env.NOVA_GATE_NATIVE_PREBUILT` | 3 | 3 |
| `process.env.NOVA_GATE_PORT` | 3 | 3 |
| `process.env.NOVAADE_BACKEND_LOG` | 3 | 2 |
| `process.env.NOVAADE_LIFECYCLE_LOG` | 3 | 1 |
| `resources/runtime/novaade-runtime.js` | 3 | 3 |
| `window.__novaGate.openConsole` | 3 | 2 |
| `__novaAdeBoot` | 2 | 2 |
| `__novaadePreview` | 2 | 2 |
| `__novaGate` | 2 | 2 |
| `.__novaGate` | 2 | 2 |
| `.novaade-tmp-x` | 2 | 2 |
| `@nova-ade/spike-task-shell` | 2 | 2 |
| `@nova-ade/spike-task-shell@0.0.0` | 2 | 2 |
| `$env:NOVAADE_NORMAL_APP` | 2 | 1 |
| `$env:NOVAADE_PACKAGED_APP` | 2 | 1 |
| `3A/Nova` | 2 | 2 |
| `C:/Users/user/AppData/Local/Temp/nova-native-prebuilt` | 2 | 2 |
| `C:/Users/test/AppData/Local/novaade/projects/p/tasks` | 2 | 1 |
| `D:/nova-cleanroom/app` | 2 | 2 |
| `D:/nova-cleanroom/app/dist/win-unpacked/Nova` | 2 | 2 |
| `dist/node_modules/@novaade/contracts/src` | 2 | 2 |
| `env.NOVAADE_AUTOMATION` | 2 | 1 |
| `https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/48978867562` | 2 | 2 |
| `https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/49851491943` | 2 | 2 |
| `https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/50922747060` | 2 | 1 |
| `node_modules/@nova-ade/gate-task-shell` | 2 | 2 |
| `node_modules/@novaade/ade-shell` | 2 | 2 |
| `node_modules/@novaade/automation-api` | 2 | 2 |
| `node_modules/@novaade/canon` | 2 | 2 |
| `node_modules/@novaade/client-sdk` | 2 | 2 |
| `node_modules/@novaade/review` | 2 | 2 |
| `NOVA_ELECTRON_HEADERS` | 2 | 1 |
| `NOVA_GATE_RESTART_DELAY_MS` | 2 | 2 |
| `NOVA_GATE_SELFTEST` | 2 | 2 |
| `nova-ade-desktop-gate` | 2 | 2 |
| `nova-ade-gate:selftest.run` | 2 | 2 |
| `nova-ade-gate:task-console.open` | 2 | 2 |
| `nova-ade-gate:terminal.open` | 2 | 2 |
| `nova-ade-theia-desktop-gate@0.0.0` | 2 | 1 |
| `nova-gate-test` | 2 | 2 |
| `novaade_arm_fault` | 2 | 2 |
| `NOVAADE_PREVIEW_E2E` | 2 | 2 |
| `NOVAADE_REAL_PROVIDER_SMOKE` | 2 | 1 |
| `novaade_restart_backend` | 2 | 2 |
| `NOVAADE_RUNTIME_COMPOSITION` | 2 | 1 |
| `NOVAADE_TEST_` | 2 | 1 |
| `novaade-a1` | 2 | 2 |
| `novaade-data` | 2 | 2 |
| `novaade-keychain` | 2 | 2 |
| `novaade-reference-fakes` | 2 | 2 |
| `novaade-runtime-composition` | 2 | 2 |
| `novaade-state` | 2 | 1 |
| `novaadePreviewE2E` | 2 | 2 |
| `novaError.details` | 2 | 1 |
| `novaTest` | 2 | 2 |
| `process.env.NOVA_GATE_BUILD_ROOT` | 2 | 1 |
| `process.env.NOVA_GATE_EVIDENCE_DIR` | 2 | 1 |
| `process.env.NOVA_GATE_RESULT` | 2 | 2 |
| `process.env.NOVA_GATE_SELFTEST` | 2 | 2 |
| `process.env.NOVA_GATE_SOURCE_ROOT` | 2 | 1 |
| `process.env.NOVAADE_ELECTRON_BIN` | 2 | 2 |
| `process.env.NOVAADE_NORMAL_APP` | 2 | 1 |
| `services/nova-ade/gate-runtime` | 2 | 2 |
| `services/nova-ade/spike-task-runtime` | 2 | 2 |
| `userData/novaade` | 2 | 2 |
| `var/lib/novaade` | 2 | 2 |
| `window.__novaadeE2E.mtState` | 2 | 1 |
| `window.__novaGate.acceptWorkspaceTrust` | 2 | 2 |
| `window.__novaGate.approve` | 2 | 2 |
| `window.__novaGate.nativeInfo` | 2 | 2 |
| `window.__novaGate.openTerminal` | 2 | 2 |
| `window.__novaGate.ptyProbe` | 2 | 2 |
| `window.__novaGate.setActiveTask` | 2 | 1 |
| `window.__novaGate.transport` | 2 | 2 |
| `window.__novaGate.wait` | 2 | 1 |
| `__novaAde` | 1 | 1 |
| `__NOVAADE_EXIT_` | 1 | 1 |
| `--external:@novaade/conformance` | 1 | 1 |
| `--nova-test` | 1 | 1 |
| `:@novaade` | 1 | 1 |
| `.__novaAde` | 1 | 1 |
| `.__novaAdeBoot` | 1 | 1 |
| `.novaade-tmp-2acce07e-0a82-4f0f-bdc5-2065d857bfb6` | 1 | 1 |
| `.novaade-tmp-f4e33791-70ff-47d3-a837-315680e6ed4f` | 1 | 1 |
| `.novaade-tmp-test` | 1 | 1 |
| `.novaade-tmp-tool-1` | 1 | 1 |
| `.novaadePreview` | 1 | 1 |
| `@novaade/ade-shell/lib/common/preview` | 1 | 1 |
| `$env:NOVA_ALLOW_PREBUILT` | 1 | 1 |
| `$env:NOVA_GATE_ALLOW_PREBUILT` | 1 | 1 |
| `$env:NOVA_GATE_NATIVE_PREBUILT` | 1 | 1 |
| `$env:NOVAADE_ELECTRON_BIN` | 1 | 1 |
| `apps/ade/dist-release-normalb/win-unpacked/Nova` | 1 | 1 |
| `apps/ade/dist-release2/win-unpacked/Nova` | 1 | 1 |
| `C:/Users/example/AppData/Local/NOVAADE` | 1 | 1 |
| `C:/Users/example/AppData/Local/NOVAADE/blobs` | 1 | 1 |
| `C:/Users/example/AppData/Local/NOVAADE/canon` | 1 | 1 |
| `C:/Users/user/.zcode/worktrees/227c/Nova` | 1 | 1 |
| `C:/Users/user/.zcode/worktrees/8319/Nova` | 1 | 1 |
| `C:/Users/test/AppData/Local/novaade` | 1 | 1 |
| `D:/novaade-userdata` | 1 | 1 |
| `dev.novaade.desktop` | 1 | 1 |
| `dev.novaade.theia-desktop-gate` | 1 | 1 |
| `dev.novaade.theia-packaged-restart-gate` | 1 | 1 |
| `dist-release2-e2e/win-unpacked/Nova` | 1 | 1 |
| `env.NOVAADE_RUNTIME_COMPOSITION` | 1 | 1 |
| `env.NOVAADE_RUNTIME_SIDECAR` | 1 | 1 |
| `https://github.com/abderrahimebenmessahel/nova-ade-ci` | 1 | 1 |
| `https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/48980277777/attempts/1` | 1 | 1 |
| `https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/48980277777/attempts/2` | 1 | 1 |
| `https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/49999903988` | 1 | 1 |
| `mcp_servers.novaade` | 1 | 1 |
| `mt-e2e@novaade.invalid` | 1 | 1 |
| `mt-verification@novaade.invalid` | 1 | 1 |
| `node_modules/@novaade/blob-store` | 1 | 1 |
| `node_modules/@novaade/compile` | 1 | 1 |
| `node_modules/@novaade/conformance-adversarial` | 1 | 1 |
| `node_modules/@novaade/mcp-adapter` | 1 | 1 |
| `node_modules/@novaade/runtime-core` | 1 | 1 |
| `node_modules/@novaade/runtime-host` | 1 | 1 |
| `node_modules/@novaade/skeleton-composition` | 1 | 1 |
| `node_modules/@novaade/verification` | 1 | 1 |
| `node_modules/@novaade/verification-tests` | 1 | 1 |
| `NOVA` | 1 | 1 |
| `NOVA_GATE_/.test` | 1 | 1 |
| `NOVA_GATE_BACKEND_LOG` | 1 | 1 |
| `NOVA_GATE_BUILD_ROOT` | 1 | 1 |
| `NOVA_GATE_EVIDENCE_DIR` | 1 | 1 |
| `NOVA_GATE_KEEP_ALIVE` | 1 | 1 |
| `NOVA_GATE_RUN_DIR` | 1 | 1 |
| `NOVA_GATE_SOURCE_ROOT` | 1 | 1 |
| `NOVA_WINDOWS_SDK_ROOT` | 1 | 1 |
| `nova-ade-task-console` | 1 | 1 |
| `nova-ade:task-console.toggle` | 1 | 1 |
| `NOVA-LIVE-9247` | 1 | 1 |
| `NOVAADE_` | 1 | 1 |
| `NOVAADE_EXEC_TOKEN` | 1 | 1 |
| `NOVAADE_GIT_EXECUTABLE` | 1 | 1 |
| `novaade_not_a_tool` | 1 | 1 |
| `novaade_not_a_tool/.test` | 1 | 1 |
| `NOVAADE_STATE_DIR/last-project.json` | 1 | 1 |
| `NOVAADE_TOKEN` | 1 | 1 |
| `novaade-a1-conformance` | 1 | 1 |
| `novaade-a1-interrupt` | 1 | 1 |
| `novaade-a2` | 1 | 1 |
| `novaade-a2-blob` | 1 | 1 |
| `novaade-a2-compile-canon` | 1 | 1 |
| `novaade-a2-electron` | 1 | 1 |
| `novaade-a2-lease-child` | 1 | 1 |
| `novaade-a2-lease-process` | 1 | 1 |
| `novaade-a2-torn-process` | 1 | 1 |
| `novaade-a2-vendor` | 1 | 1 |
| `novaade-a3` | 1 | 1 |
| `novaade-a3-bp` | 1 | 1 |
| `novaade-a3-death` | 1 | 1 |
| `novaade-a3-electron` | 1 | 1 |
| `novaade-a3-frames` | 1 | 1 |
| `novaade-a4` | 1 | 1 |
| `novaade-a4-review` | 1 | 1 |
| `novaade-adv` | 1 | 1 |
| `novaade-append` | 1 | 1 |
| `novaade-auto-v11` | 1 | 1 |
| `novaade-automation-sidecar` | 1 | 1 |
| `novaade-backpressure` | 1 | 1 |
| `novaade-batch` | 1 | 1 |
| `NOVAADE-CANON-FRAME/.test` | 1 | 1 |
| `novaade-canon-measure` | 1 | 1 |
| `novaade-canon-read` | 1 | 1 |
| `novaade-e2e-provider` | 1 | 1 |
| `novaade-electron` | 1 | 1 |
| `novaade-eof` | 1 | 1 |
| `novaade-events` | 1 | 1 |
| `novaade-fake-sidecar` | 1 | 1 |
| `novaade-lifecycle` | 1 | 1 |
| `novaade-live-smoke-2-evidence` | 1 | 1 |
| `novaade-mcp-config` | 1 | 1 |
| `novaade-mcp-disabled` | 1 | 1 |
| `novaade-mcp-empty` | 1 | 1 |
| `novaade-mcp-env` | 1 | 1 |
| `novaade-mcp-fixture` | 1 | 1 |
| `novaade-mcp-not-running` | 1 | 1 |
| `novaade-mcp-real-sidecar` | 1 | 1 |
| `novaade-mcp-tasks` | 1 | 1 |
| `novaade-mcp-test-client` | 1 | 1 |
| `novaade-mcp-token-malformed` | 1 | 1 |
| `novaade-mcp-token-missing` | 1 | 1 |
| `novaade-mcp-userdata` | 1 | 1 |
| `novaade-mt-verification` | 1 | 1 |
| `novaade-nongit` | 1 | 1 |
| `novaade-normal-provider` | 1 | 1 |
| `NOVAADE-owned` | 1 | 1 |
| `NOVAADE-Owned` | 1 | 1 |
| `novaade-preview-context/g` | 1 | 1 |
| `novaade-preview-fixes` | 1 | 1 |
| `novaade-preview-manager` | 1 | 1 |
| `novaade-preview-state` | 1 | 1 |
| `novaade-probe` | 1 | 1 |
| `novaade-provider-settings` | 1 | 1 |
| `novaade-real-provider` | 1 | 1 |
| `novaade-runtime` | 1 | 1 |
| `novaade-runtime-core` | 1 | 1 |
| `novaade-schema` | 1 | 1 |
| `novaade-secret` | 1 | 1 |
| `novaade-security` | 1 | 1 |
| `novaade-shell-widget` | 1 | 1 |
| `novaade-state-test` | 1 | 1 |
| `novaade-storage-project` | 1 | 1 |
| `novaade-task-store` | 1 | 1 |
| `novaade-test-keychain` | 1 | 1 |
| `novaade://foo` | 1 | 1 |
| `novaade:open` | 1 | 1 |
| `novaade:open-project` | 1 | 1 |
| `novaade:terminal` | 1 | 1 |
| `novaade/t` | 1 | 1 |
| `novaade/task-cccccccccccccccc` | 1 | 1 |
| `novaade/task-new` | 1 | 1 |
| `novaTokenRefresh` | 1 | 1 |
| `out.novaadePreview` | 1 | 1 |
| `process.env.NOVA_GATE_BACKEND_READY_TIMEOUT_MS` | 1 | 1 |
| `process.env.NOVA_GATE_CHROME` | 1 | 1 |
| `process.env.NOVA_GATE_CI_STANDARD_ONLY` | 1 | 1 |
| `process.env.NOVA_GATE_KEEP_ALIVE` | 1 | 1 |
| `process.env.NOVA_GATE_MULTI_PORT` | 1 | 1 |
| `process.env.NOVA_GATE_NPM_VERSION` | 1 | 1 |
| `process.env.NOVA_GATE_RECONNECT_PORT` | 1 | 1 |
| `process.env.NOVA_GATE_RESTART_DELAY_MS` | 1 | 1 |
| `process.env.NOVA_GATE_RUN_DIR` | 1 | 1 |
| `process.env.NOVA_GATE_TERMINAL_PORT` | 1 | 1 |
| `process.env.NOVA_MSVC_ROOT` | 1 | 1 |
| `process.env.NOVAADE_BACKEND_READY_TIMEOUT_MS` | 1 | 1 |
| `process.env.NOVAADE_BRANCH_ID` | 1 | 1 |
| `process.env.NOVAADE_PACKAGED_APP` | 1 | 1 |
| `process.env.NOVAADE_RESTART_DELAY_MS` | 1 | 1 |
| `process.env.NOVAADE_TASK_ID` | 1 | 1 |
| `pv-e2e@novaade.invalid` | 1 | 1 |
| `result.bridgeProbe.novaadePreview` | 1 | 1 |
| `spec.env.NOVAADE_PARENT_PID` | 1 | 1 |
| `TaskHostError/NovaError/shaped` | 1 | 1 |
| `test-runtime/novaade-test-runtime.cjs` | 1 | 1 |
| `test@novaade.invalid` | 1 | 1 |
| `u003c/novaade-preview-context` | 1 | 1 |
| `window.__novaadePreviewBridge` | 1 | 1 |
| `window.__novaGate.bootMarker` | 1 | 1 |
| `window.__novaGate.cancel` | 1 | 1 |
| `window.__novaGate.dropTransport` | 1 | 1 |
| `window.__novaGate.renderedInterruptedCount` | 1 | 1 |
| `window.__novaGate.renderedMessageSeqs` | 1 | 1 |
| `window.__novaGate.restoreTransport` | 1 | 1 |
| `window.__novaGate.terminalUiProbe` | 1 | 1 |

## Files with case-insensitive matches

| File | Total `nova` matches | `novaade` | `nova ade` | `nova-ade` | `novaerror` |
|---|---:|---:|---:|---:|---:|
| `.github/workflows/walking-skeleton-verification.yml` | 36 | 21 | 4 | 2 | 0 |
| `.github/workflows/windows-packaged-lifecycle.yml` | 10 | 0 | 0 | 2 | 0 |
| `.npmrc` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/electron-builder.yml` | 4 | 2 | 2 | 0 | 0 |
| `apps/ade/evidence/normal-build-check.json` | 1 | 0 | 1 | 0 | 0 |
| `apps/ade/evidence/README.md` | 3 | 2 | 1 | 0 | 0 |
| `apps/ade/evidence/real-provider-ci.json` | 3 | 0 | 0 | 3 | 0 |
| `apps/ade/evidence/runs/2026-12-15T15-53-28-480Z-all/loop/model-loop.json` | 3 | 2 | 1 | 0 | 0 |
| `apps/ade/evidence/runs/2026-12-16T01-40-06-780Z-all/loop/model-loop.json` | 14 | 13 | 1 | 0 | 0 |
| `apps/ade/evidence/runs/2026-12-16T04-02-59-907Z-all/loop/model-loop.json` | 13 | 12 | 1 | 0 | 0 |
| `apps/ade/evidence/shell-integration-2026-12-15T15-53-28-480Z.json` | 67 | 21 | 46 | 0 | 0 |
| `apps/ade/evidence/shell-integration-2026-12-16T01-40-06-780Z.json` | 83 | 29 | 54 | 0 | 0 |
| `apps/ade/evidence/shell-integration-2026-12-16T04-02-59-907Z.json` | 82 | 28 | 54 | 0 | 0 |
| `apps/ade/package-lock.json` | 22 | 20 | 0 | 2 | 0 |
| `apps/ade/package.json` | 9 | 6 | 2 | 1 | 0 |
| `apps/ade/packages/ade-shell/e2e/browser/e2e-contribution.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/e2e/browser/e2e-control.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/e2e/common/e2e-build.ts` | 3 | 3 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/e2e/node/automation/e2e-control.ts` | 5 | 5 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/e2e/node/e2e/control.ts` | 13 | 13 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/package.json` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/client.ts` | 2 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/contribution.ts` | 12 | 8 | 3 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/frontend-module.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/multi-task-shell.tsx` | 3 | 3 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/preview/ipc-bridge.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/preview/preview-widgets.tsx` | 1 | 0 | 1 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/preview/theia-bridge.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/preview/types.ts` | 5 | 5 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/preview/view-model.ts` | 1 | 0 | 1 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/task-ui-service.ts` | 1 | 0 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/task-widgets.tsx` | 1 | 0 | 1 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/theia-adapters.ts` | 7 | 5 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/token-refresh-adapter.ts` | 1 | 0 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/browser/widget.tsx` | 11 | 7 | 2 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/common/contracts.ts` | 16 | 7 | 0 | 0 | 9 |
| `apps/ade/packages/ade-shell/src/common/preview-attachment.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/common/preview.ts` | 2 | 1 | 0 | 0 | 1 |
| `apps/ade/packages/ade-shell/src/common/rpc.ts` | 5 | 1 | 0 | 0 | 4 |
| `apps/ade/packages/ade-shell/src/common/task-view-model.ts` | 5 | 5 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/common/tasks.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/common/view-model.ts` | 3 | 0 | 0 | 0 | 3 |
| `apps/ade/packages/ade-shell/src/electron-main/preview/electron-adapter.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/electron-main/preview/partition.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/electron-main/preview/picker-script.ts` | 8 | 8 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/electron-main/preview/preview-ipc.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/electron-main/supervised-application.ts` | 20 | 15 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/automation/automation-service.ts` | 11 | 11 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/automation/e2e-control.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/automation/e2e-deps.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/automation/task-automation-backend.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/project-store.ts` | 4 | 4 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/provider/provider-service.ts` | 16 | 8 | 0 | 0 | 8 |
| `apps/ade/packages/ade-shell/src/node/review-service.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/runtime/client-sdk-adapter.ts` | 16 | 4 | 0 | 0 | 12 |
| `apps/ade/packages/ade-shell/src/node/runtime/host.ts` | 11 | 2 | 0 | 0 | 9 |
| `apps/ade/packages/ade-shell/src/node/runtime/resources.ts` | 6 | 6 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/runtime/storage.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/server.ts` | 31 | 22 | 0 | 0 | 9 |
| `apps/ade/packages/ade-shell/src/node/tasks/errors.ts` | 2 | 0 | 0 | 0 | 2 |
| `apps/ade/packages/ade-shell/src/node/tasks/git-port.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/tasks/storage-layout.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/tasks/task-supervisor.ts` | 3 | 1 | 0 | 0 | 2 |
| `apps/ade/packages/ade-shell/src/node/tasks/types.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/src/node/tasks/worktree-manager.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/contract-parity.test.ts` | 7 | 7 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/host/automation-v11.test.ts` | 5 | 5 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/host/startup-errors.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/host/supervisor.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/host/support/git-fixture.ts` | 3 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/host/task-store.test.ts` | 3 | 3 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/host/worktree.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/preview-attachment.test.ts` | 6 | 6 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/preview-context-chips.test.tsx` | 8 | 8 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/preview/fake-electron.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/preview/preview-fixes.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/preview/preview-manager.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/preview/selection.test.ts` | 3 | 3 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/preview/state-store.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/preview/url-policy.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/provider-service.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/real-sidecar.test.ts` | 20 | 20 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/review-service.test.ts` | 6 | 6 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/task-fixtures.ts` | 4 | 4 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/task-view-model.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/test/task-widgets.test.tsx` | 3 | 3 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/tsconfig.json` | 6 | 6 | 0 | 0 | 0 |
| `apps/ade/packages/ade-shell/tsconfig.test.json` | 6 | 6 | 0 | 0 | 0 |
| `apps/ade/README.md` | 15 | 14 | 1 | 0 | 0 |
| `apps/ade/scripts/build-e2e.mjs` | 2 | 2 | 0 | 0 | 0 |
| `apps/ade/scripts/build-prod.mjs` | 1 | 1 | 0 | 0 | 0 |
| `apps/ade/scripts/package-metrics.mjs` | 1 | 0 | 1 | 0 | 0 |
| `apps/ade/scripts/packaged-smoke.mjs` | 42 | 39 | 3 | 0 | 0 |
| `apps/ade/scripts/verify-no-gate-hacks.mjs` | 3 | 0 | 0 | 0 | 0 |
| `apps/ade/scripts/verify-unsigned.mjs` | 1 | 0 | 1 | 0 | 0 |
| `artifacts/verification/manifest.json` | 21 | 18 | 3 | 0 | 0 |
| `artifacts/verification/multitask/integration/manifest.json` | 21 | 19 | 2 | 0 | 0 |
| `artifacts/verification/multitask/integration/summary.md` | 2 | 2 | 0 | 0 | 0 |
| `artifacts/verification/multitask/manifest.json` | 5 | 1 | 4 | 0 | 0 |
| `artifacts/verification/multitask/packaged-smoke.json` | 93 | 31 | 62 | 0 | 0 |
| `artifacts/verification/multitask/packaged/manifest.json` | 21 | 19 | 2 | 0 | 0 |
| `artifacts/verification/multitask/packaged/summary.md` | 2 | 2 | 0 | 0 | 0 |
| `artifacts/verification/preview/logs/integration.log` | 2 | 2 | 0 | 0 | 0 |
| `artifacts/verification/preview/logs/packaged-e2e.log` | 12 | 12 | 0 | 0 | 0 |
| `artifacts/verification/preview/manifest.json` | 31 | 29 | 2 | 0 | 0 |
| `artifacts/verification/preview/summary.md` | 1 | 1 | 0 | 0 | 0 |
| `artifacts/verification/real-conformance/manifest.json` | 21 | 19 | 2 | 0 | 0 |
| `artifacts/verification/real-conformance/summary.md` | 2 | 2 | 0 | 0 | 0 |
| `artifacts/verification/real-integration/manifest.json` | 21 | 19 | 2 | 0 | 0 |
| `artifacts/verification/real-integration/summary.md` | 2 | 2 | 0 | 0 | 0 |
| `artifacts/verification/security-final/manifest.json` | 23 | 21 | 2 | 0 | 0 |
| `artifacts/verification/security-final/security.json` | 2 | 2 | 0 | 0 | 0 |
| `artifacts/verification/security-final/summary.md` | 3 | 3 | 0 | 0 | 0 |
| `artifacts/verification/security.json` | 1 | 0 | 1 | 0 | 0 |
| `artifacts/verification/summary.md` | 3 | 2 | 1 | 0 | 0 |
| `docs/adr/ADR-0001-polycode-pivot.md` | 6 | 6 | 0 | 0 | 0 |
| `docs/adr/ADR-0003-windows-first-runtime-sidecar-hypothesis.md` | 1 | 1 | 0 | 0 | 0 |
| `docs/adr/ADR-0004-task-isolation-and-worktrees.md` | 5 | 5 | 0 | 0 | 0 |
| `docs/adr/ADR-0005-browser-preview-and-element-context.md` | 7 | 6 | 0 | 0 | 1 |
| `docs/contracts/CONTRACTS.md` | 21 | 19 | 0 | 0 | 2 |
| `docs/contracts/ERRATA_2_0_1.md` | 6 | 6 | 0 | 0 | 0 |
| `docs/contracts/IMPLEMENTATION_GUIDE.md` | 2 | 2 | 0 | 0 | 0 |
| `docs/decisions/CONTRACTS_FREEZE_V2.md` | 3 | 2 | 0 | 1 | 0 |
| `docs/decisions/CONTRACTS_REVIEW.md` | 7 | 6 | 0 | 0 | 1 |
| `docs/decisions/ERRATA.md` | 1 | 1 | 0 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/logs/p1.log` | 1 | 0 | 1 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/logs/p2.log` | 1 | 0 | 1 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/logs/p3b.log` | 1 | 0 | 1 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/logs/p6.log` | 1 | 0 | 1 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/npm-test.log` | 1 | 0 | 1 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/probes/p2-headless.json` | 1 | 0 | 1 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/probes/p3a.json` | 11 | 0 | 11 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/probes/p3b.json` | 2 | 0 | 2 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/probes/p5.json` | 1 | 0 | 1 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/probes/p6.json` | 1 | 0 | 1 | 0 | 0 |
| `docs/decisions/evidence/polycode-rerun/probes/p7.json` | 2 | 0 | 2 | 0 | 0 |
| `docs/decisions/evidence/theia-rerun/build.log` | 4 | 0 | 0 | 4 | 0 |
| `docs/decisions/evidence/theia-rerun/protocol-tests.log` | 4 | 0 | 0 | 4 | 0 |
| `docs/decisions/evidence/theia-rerun/start.log` | 4 | 0 | 0 | 3 | 0 |
| `docs/decisions/FEASIBILITY_REVIEW.md` | 1 | 0 | 1 | 0 | 0 |
| `docs/decisions/SPIKE_BASELINE.md` | 4 | 0 | 4 | 0 | 0 |
| `docs/decisions/spikes/theia/INTEGRATION_MAP.md` | 3 | 0 | 1 | 2 | 0 |
| `docs/decisions/V2_REMEDIATION_REPORT.md` | 2 | 1 | 0 | 1 | 0 |
| `docs/implementation/A1_RUNTIME_CORE.md` | 6 | 6 | 0 | 0 | 0 |
| `docs/implementation/A2_CANON_COMPILE.md` | 20 | 18 | 1 | 0 | 1 |
| `docs/implementation/A3_RUNTIME_HOST.md` | 18 | 17 | 0 | 0 | 1 |
| `docs/implementation/A4_EXECUTION_REVIEW.md` | 8 | 8 | 0 | 0 | 0 |
| `docs/implementation/A5_THEIA_INTEGRATION.md` | 20 | 14 | 2 | 0 | 0 |
| `docs/implementation/A6_VERIFICATION.md` | 9 | 9 | 0 | 0 | 0 |
| `docs/integration/AUTOMATION_API.md` | 66 | 62 | 2 | 1 | 1 |
| `docs/integration/MCP_ADAPTER.md` | 90 | 80 | 9 | 1 | 0 |
| `docs/integration/MT_FINAL_VERIFICATION.md` | 6 | 5 | 0 | 0 | 0 |
| `docs/integration/MT_HOST.md` | 8 | 3 | 0 | 0 | 5 |
| `docs/integration/MT_UI.md` | 6 | 5 | 0 | 0 | 0 |
| `docs/integration/MT_VERIFICATION.md` | 12 | 10 | 2 | 0 | 0 |
| `docs/integration/MT_WIRING.md` | 3 | 2 | 0 | 0 | 1 |
| `docs/integration/MULTITASK_DECISIONS.md` | 1 | 1 | 0 | 0 | 0 |
| `docs/integration/MULTITASK_INTERFACE.md` | 4 | 3 | 0 | 0 | 1 |
| `docs/integration/PREVIEW_CORE.md` | 7 | 6 | 0 | 0 | 1 |
| `docs/integration/PREVIEW_DECISIONS.md` | 2 | 1 | 0 | 0 | 1 |
| `docs/integration/PREVIEW_INTERFACE.md` | 5 | 3 | 0 | 0 | 2 |
| `docs/integration/PREVIEW_UI.md` | 16 | 15 | 1 | 0 | 0 |
| `docs/integration/PRODUCT_LOOP.md` | 16 | 15 | 1 | 0 | 0 |
| `docs/integration/PROVIDER_ENABLEMENT_CI.md` | 38 | 27 | 2 | 5 | 0 |
| `docs/integration/PROVIDER_TOOL_BATCHES.md` | 1 | 1 | 0 | 0 | 0 |
| `docs/integration/PV_VERIFICATION.md` | 23 | 21 | 2 | 0 | 0 |
| `docs/integration/REAL_PROVIDER.md` | 10 | 5 | 2 | 3 | 0 |
| `docs/integration/RUNTIME_COMPOSITION.md` | 52 | 50 | 0 | 0 | 2 |
| `docs/integration/SHELL_INTEGRATION.md` | 19 | 17 | 2 | 0 | 0 |
| `docs/integration/SMOKE_PROTOCOL.md` | 2 | 1 | 0 | 0 | 0 |
| `docs/integration/VERIFICATION_HARDENING.md` | 21 | 19 | 2 | 0 | 0 |
| `docs/spikes/theia-packaged-restart/BUILD.md` | 7 | 0 | 0 | 0 | 0 |
| `docs/spikes/theia-packaged-restart/CI_RESULT.md` | 26 | 0 | 1 | 13 | 0 |
| `docs/spikes/theia-packaged-restart/EVIDENCE.md` | 2 | 0 | 1 | 0 | 0 |
| `docs/spikes/theia-packaged-restart/PACKAGED_LIFECYCLE_MEMO.md` | 7 | 0 | 1 | 2 | 0 |
| `docs/spikes/theia-packaged-restart/README.md` | 3 | 1 | 1 | 0 | 0 |
| `docs/spikes/theia-windows-desktop-gate/DESKTOP_DECISION_MEMO.md` | 1 | 0 | 1 | 0 | 0 |
| `docs/spikes/theia-windows-desktop-gate/EVIDENCE.md` | 1 | 0 | 1 | 0 | 0 |
| `docs/spikes/theia-windows-desktop-gate/NATIVE_DEPENDENCY_MATRIX.md` | 1 | 0 | 0 | 0 | 0 |
| `docs/spikes/theia-windows-desktop-gate/README.md` | 1 | 0 | 1 | 0 | 0 |
| `package-lock.json` | 77 | 77 | 0 | 0 | 0 |
| `package.json` | 4 | 4 | 0 | 0 | 0 |
| `packages/automation-api/package.json` | 3 | 3 | 0 | 0 | 0 |
| `packages/automation-api/src/cli.ts` | 12 | 10 | 1 | 1 | 0 |
| `packages/automation-api/src/client.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/automation-api/src/index.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/automation-api/src/paths.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/automation-api/src/protocol.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/automation-api/src/sanitize.ts` | 1 | 0 | 0 | 0 | 1 |
| `packages/automation-api/src/server/server.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/blob-store/package-lock.json` | 5 | 5 | 0 | 0 | 0 |
| `packages/blob-store/package.json` | 3 | 3 | 0 | 0 | 0 |
| `packages/blob-store/README.md` | 2 | 2 | 0 | 0 | 0 |
| `packages/blob-store/src/store.ts` | 8 | 3 | 0 | 0 | 5 |
| `packages/blob-store/test/blob-store.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/canon/package-lock.json` | 5 | 5 | 0 | 0 | 0 |
| `packages/canon/package.json` | 3 | 3 | 0 | 0 | 0 |
| `packages/canon/README.md` | 2 | 2 | 0 | 0 | 0 |
| `packages/canon/scripts/electron-node-smoke.mjs` | 2 | 2 | 0 | 0 | 0 |
| `packages/canon/scripts/measure-startup.mjs` | 2 | 2 | 0 | 0 | 0 |
| `packages/canon/src/framing.ts` | 9 | 1 | 0 | 0 | 8 |
| `packages/canon/src/lease.ts` | 5 | 2 | 0 | 0 | 3 |
| `packages/canon/src/store.ts` | 20 | 3 | 0 | 0 | 17 |
| `packages/canon/STORAGE_LAYOUT.md` | 9 | 8 | 0 | 0 | 1 |
| `packages/canon/test/canon-framing.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/canon/test/canon-lease-process.test.ts` | 4 | 4 | 0 | 0 | 0 |
| `packages/canon/test/canon-lease.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/canon/test/canon-repair.test.ts` | 7 | 7 | 0 | 0 | 0 |
| `packages/canon/test/canon-size-attestation.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/canon/test/control-event-schema.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/canon/test/electron-node.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/canon/test/reference-characterization.test.ts` | 10 | 10 | 0 | 0 | 0 |
| `packages/canon/test/support/helpers.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/canon/test/support/lease-process.mjs` | 1 | 1 | 0 | 0 | 0 |
| `packages/client-sdk/package-lock.json` | 5 | 5 | 0 | 0 | 0 |
| `packages/client-sdk/package.json` | 3 | 3 | 0 | 0 | 0 |
| `packages/client-sdk/README.md` | 3 | 3 | 0 | 0 | 0 |
| `packages/client-sdk/scripts/build.mjs` | 3 | 3 | 0 | 0 | 0 |
| `packages/client-sdk/src/client.ts` | 51 | 6 | 0 | 0 | 45 |
| `packages/client-sdk/src/index.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/client-sdk/src/subscription.ts` | 11 | 2 | 0 | 0 | 9 |
| `packages/client-sdk/test/client.test.ts` | 10 | 10 | 0 | 0 | 0 |
| `packages/client-sdk/test/subscription.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/client-sdk/tsconfig.contracts.json` | 1 | 1 | 0 | 0 | 0 |
| `packages/compile/package-lock.json` | 9 | 9 | 0 | 0 | 0 |
| `packages/compile/package.json` | 4 | 4 | 0 | 0 | 0 |
| `packages/compile/README.md` | 1 | 1 | 0 | 0 | 0 |
| `packages/compile/src/compiler.ts` | 34 | 2 | 0 | 0 | 32 |
| `packages/compile/test/compile-attestation.test.ts` | 4 | 4 | 0 | 0 | 0 |
| `packages/compile/test/compile-provenance.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/compile/test/support/helpers.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/conformance-adversarial/package-lock.json` | 9 | 9 | 0 | 0 | 0 |
| `packages/conformance-adversarial/package.json` | 4 | 4 | 0 | 0 | 0 |
| `packages/conformance-adversarial/probes/probe.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/conformance-adversarial/README.md` | 3 | 3 | 0 | 0 | 0 |
| `packages/conformance-adversarial/test/adjudications.test.ts` | 5 | 5 | 0 | 0 | 0 |
| `packages/conformance-adversarial/test/codes.test.ts` | 5 | 5 | 0 | 0 | 0 |
| `packages/conformance-adversarial/test/compile.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/conformance-adversarial/test/concurrency.test.ts` | 7 | 4 | 0 | 0 | 0 |
| `packages/conformance-adversarial/test/confinement.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/conformance-adversarial/test/lifecycle.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/conformance-adversarial/test/recovery.test.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/conformance-adversarial/test/surface.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/conformance-adversarial/test/util.ts` | 4 | 4 | 0 | 0 | 0 |
| `packages/conformance/package-lock.json` | 5 | 5 | 0 | 0 | 0 |
| `packages/conformance/package.json` | 3 | 3 | 0 | 0 | 0 |
| `packages/conformance/README.md` | 3 | 3 | 0 | 0 | 0 |
| `packages/conformance/src/index.ts` | 4 | 3 | 0 | 0 | 1 |
| `packages/conformance/src/kit/helpers.ts` | 10 | 3 | 0 | 0 | 7 |
| `packages/conformance/src/kit/target.ts` | 6 | 4 | 0 | 0 | 2 |
| `packages/conformance/src/reference/blob-store.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/conformance/src/reference/canon.ts` | 18 | 2 | 0 | 0 | 16 |
| `packages/conformance/src/reference/compiler.ts` | 17 | 2 | 0 | 0 | 15 |
| `packages/conformance/src/reference/file-mutator.ts` | 9 | 4 | 0 | 0 | 5 |
| `packages/conformance/src/reference/provider.ts` | 10 | 2 | 0 | 0 | 8 |
| `packages/conformance/src/reference/rpc-client.ts` | 29 | 9 | 0 | 0 | 20 |
| `packages/conformance/src/reference/rpc-server.ts` | 30 | 11 | 0 | 0 | 19 |
| `packages/conformance/src/reference/sidecar.ts` | 5 | 3 | 0 | 0 | 2 |
| `packages/conformance/src/reference/system.ts` | 76 | 6 | 0 | 0 | 70 |
| `packages/conformance/src/reference/target.ts` | 4 | 4 | 0 | 0 | 0 |
| `packages/conformance/src/reference/transport.ts` | 9 | 2 | 0 | 0 | 7 |
| `packages/conformance/src/scenarios/canon.ts` | 3 | 1 | 0 | 0 | 2 |
| `packages/conformance/src/scenarios/core.ts` | 12 | 2 | 0 | 0 | 10 |
| `packages/conformance/src/scenarios/crash.ts` | 7 | 1 | 0 | 0 | 6 |
| `packages/conformance/src/scenarios/durability.ts` | 6 | 0 | 0 | 0 | 6 |
| `packages/conformance/src/scenarios/provider.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/conformance/src/scenarios/transport.ts` | 4 | 1 | 0 | 0 | 3 |
| `packages/conformance/src/scenarios/v2-boundaries.ts` | 14 | 11 | 0 | 0 | 3 |
| `packages/conformance/src/scenarios/v2-runtime.ts` | 12 | 7 | 0 | 0 | 5 |
| `packages/conformance/test/contracts.test.ts` | 4 | 4 | 0 | 0 | 0 |
| `packages/conformance/test/schemas.test.ts` | 8 | 4 | 0 | 0 | 4 |
| `packages/conformance/test/security.test.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/contracts/package-lock.json` | 2 | 2 | 0 | 0 | 0 |
| `packages/contracts/package.json` | 2 | 2 | 0 | 0 | 0 |
| `packages/contracts/README.md` | 2 | 2 | 0 | 0 | 0 |
| `packages/contracts/schemas/v1/command.schema.json` | 1 | 1 | 0 | 0 | 0 |
| `packages/contracts/schemas/v1/common.schema.json` | 2 | 1 | 0 | 0 | 1 |
| `packages/contracts/schemas/v1/errors.schema.json` | 2 | 1 | 0 | 0 | 1 |
| `packages/contracts/schemas/v1/event.schema.json` | 4 | 1 | 0 | 0 | 3 |
| `packages/contracts/schemas/v1/ports.schema.json` | 5 | 3 | 0 | 0 | 2 |
| `packages/contracts/schemas/v2/command.schema.json` | 1 | 1 | 0 | 0 | 0 |
| `packages/contracts/schemas/v2/common.schema.json` | 2 | 1 | 0 | 0 | 1 |
| `packages/contracts/schemas/v2/errors.schema.json` | 2 | 1 | 0 | 0 | 1 |
| `packages/contracts/schemas/v2/event.schema.json` | 4 | 1 | 0 | 0 | 3 |
| `packages/contracts/schemas/v2/ports.schema.json` | 5 | 3 | 0 | 0 | 2 |
| `packages/contracts/src/agent.ts` | 3 | 0 | 0 | 0 | 3 |
| `packages/contracts/src/budget.ts` | 2 | 0 | 0 | 0 | 2 |
| `packages/contracts/src/canon-frame.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/contracts/src/envelope.ts` | 3 | 0 | 0 | 0 | 3 |
| `packages/contracts/src/errors.ts` | 11 | 0 | 0 | 0 | 11 |
| `packages/contracts/src/event-consumer.ts` | 4 | 0 | 0 | 0 | 4 |
| `packages/contracts/src/events.ts` | 4 | 0 | 0 | 0 | 4 |
| `packages/contracts/src/index.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/contracts/src/jsonrpc.ts` | 17 | 7 | 0 | 0 | 10 |
| `packages/contracts/src/paths.ts` | 7 | 0 | 0 | 0 | 7 |
| `packages/contracts/src/ports/provider.ts` | 2 | 0 | 0 | 0 | 2 |
| `packages/contracts/src/ports/tool-gateway.ts` | 2 | 0 | 0 | 0 | 2 |
| `packages/contracts/src/state-machines.ts` | 5 | 0 | 0 | 0 | 5 |
| `packages/contracts/src/tool-types.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/package-lock.json` | 5 | 5 | 0 | 0 | 0 |
| `packages/execution/package.json` | 3 | 3 | 0 | 0 | 0 |
| `packages/execution/README.md` | 5 | 4 | 0 | 0 | 1 |
| `packages/execution/src/blob-store.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/src/errors.ts` | 15 | 1 | 0 | 0 | 14 |
| `packages/execution/src/gateway.ts` | 6 | 1 | 0 | 0 | 5 |
| `packages/execution/src/mutator.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/execution/src/path-guard.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/src/projection.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/src/proposal.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/execution/src/read-range.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/src/reconciliation.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/src/types.ts` | 3 | 2 | 0 | 0 | 1 |
| `packages/execution/test/crash-recovery.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/test/durability.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/test/gateway.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/execution/test/helpers/fixture.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/execution/test/paths.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/test/projection.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/test/races.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/execution/test/read-range.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/mcp-adapter/DEPENDENCY_LICENSE_INVENTORY.md` | 7 | 6 | 1 | 0 | 0 |
| `packages/mcp-adapter/package.json` | 4 | 4 | 0 | 0 | 0 |
| `packages/mcp-adapter/src/automation.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/mcp-adapter/src/bin.ts` | 7 | 7 | 0 | 0 | 0 |
| `packages/mcp-adapter/src/config.ts` | 19 | 17 | 1 | 1 | 0 |
| `packages/mcp-adapter/src/index.ts` | 4 | 3 | 1 | 0 | 0 |
| `packages/mcp-adapter/src/server.ts` | 6 | 5 | 1 | 0 | 0 |
| `packages/mcp-adapter/src/tools.ts` | 35 | 18 | 17 | 0 | 0 |
| `packages/review/package-lock.json` | 9 | 9 | 0 | 0 | 0 |
| `packages/review/package.json` | 4 | 4 | 0 | 0 | 0 |
| `packages/review/README.md` | 3 | 3 | 0 | 0 | 0 |
| `packages/review/src/review-service.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/review/src/types.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/review/test/helpers/fixture.ts` | 4 | 4 | 0 | 0 | 0 |
| `packages/review/test/review.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/review/tsconfig.typecheck.json` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-core/build.mjs` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-core/package-lock.json` | 9 | 9 | 0 | 0 | 0 |
| `packages/runtime-core/package.json` | 4 | 4 | 0 | 0 | 0 |
| `packages/runtime-core/src/index.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/runtime-core/src/provider/batch.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-core/src/provider/openai-compatible.ts` | 26 | 2 | 0 | 0 | 24 |
| `packages/runtime-core/src/provider/openai-stream.ts` | 17 | 1 | 0 | 0 | 16 |
| `packages/runtime-core/src/provider/scripted.ts` | 8 | 1 | 0 | 0 | 7 |
| `packages/runtime-core/src/provider/tool-result.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-core/src/runtime-core.ts` | 100 | 3 | 0 | 0 | 97 |
| `packages/runtime-core/src/state/projection.ts` | 17 | 1 | 0 | 0 | 16 |
| `packages/runtime-core/src/types.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-core/test/agent-loop.test.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/runtime-core/test/conformance.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-core/test/dist-smoke.test.mjs` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-core/test/interruption.test.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/runtime-core/test/provider-hardening.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-core/test/provider-http.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-core/test/runtime.test.ts` | 4 | 4 | 0 | 0 | 0 |
| `packages/runtime-core/test/support/gateway.ts` | 12 | 3 | 0 | 0 | 9 |
| `packages/runtime-core/test/support/harness.ts` | 9 | 7 | 0 | 0 | 2 |
| `packages/runtime-core/test/support/target.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-core/tsconfig.test.json` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-host/package-lock.json` | 10 | 10 | 0 | 0 | 0 |
| `packages/runtime-host/package.json` | 5 | 5 | 0 | 0 | 0 |
| `packages/runtime-host/README.md` | 5 | 5 | 0 | 0 | 0 |
| `packages/runtime-host/scripts/build.mjs` | 4 | 4 | 0 | 0 | 0 |
| `packages/runtime-host/src/bin/sidecar.ts` | 3 | 1 | 0 | 0 | 2 |
| `packages/runtime-host/src/composition/compose.ts` | 17 | 2 | 0 | 0 | 15 |
| `packages/runtime-host/src/composition/types.ts` | 4 | 4 | 0 | 0 | 0 |
| `packages/runtime-host/src/config/host-config.ts` | 10 | 4 | 0 | 0 | 6 |
| `packages/runtime-host/src/config/secret-boundary.ts` | 4 | 1 | 0 | 0 | 3 |
| `packages/runtime-host/src/host/run-sidecar.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-host/src/index.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-host/src/rpc/sidecar-server.ts` | 34 | 12 | 0 | 0 | 22 |
| `packages/runtime-host/src/transport/durable-transport.ts` | 10 | 2 | 0 | 0 | 8 |
| `packages/runtime-host/src/transport/frame-writer.ts` | 7 | 2 | 0 | 0 | 5 |
| `packages/runtime-host/test/e2e/backpressure.test.ts` | 6 | 2 | 0 | 0 | 4 |
| `packages/runtime-host/test/e2e/electron-node.test.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/runtime-host/test/e2e/process-death.test.ts` | 6 | 6 | 0 | 0 | 0 |
| `packages/runtime-host/test/e2e/stdio-process.test.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/runtime-host/test/fixtures/reference-composition.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-host/test/fixtures/slow-consumer-composition.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-host/test/support/child-lines.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-host/test/support/fake-runtime.ts` | 4 | 2 | 0 | 0 | 2 |
| `packages/runtime-host/test/support/spawn-sidecar.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/runtime-host/test/unit/composition.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-host/test/unit/host-config.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-host/test/unit/provider-config.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-host/test/unit/server.test.ts` | 10 | 10 | 0 | 0 | 0 |
| `packages/runtime-host/test/unit/transport.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/runtime-host/tsconfig.contracts.json` | 1 | 1 | 0 | 0 | 0 |
| `packages/skeleton-composition/build.mjs` | 6 | 6 | 0 | 0 | 0 |
| `packages/skeleton-composition/package.json` | 13 | 13 | 0 | 0 | 0 |
| `packages/skeleton-composition/src/a6/index.ts` | 8 | 8 | 0 | 0 | 0 |
| `packages/skeleton-composition/src/a6/system.ts` | 8 | 8 | 0 | 0 | 0 |
| `packages/skeleton-composition/src/audit.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/skeleton-composition/src/blobs.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/skeleton-composition/src/canon.ts` | 12 | 3 | 0 | 0 | 9 |
| `packages/skeleton-composition/src/e2e-provider.ts` | 5 | 3 | 0 | 0 | 2 |
| `packages/skeleton-composition/src/factories.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/skeleton-composition/src/gateway.ts` | 12 | 3 | 0 | 0 | 9 |
| `packages/skeleton-composition/src/paths.ts` | 7 | 7 | 0 | 0 | 0 |
| `packages/skeleton-composition/src/provider-factory.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/skeleton-composition/src/runtime-composition.ts` | 17 | 15 | 0 | 0 | 2 |
| `packages/skeleton-composition/src/runtime.ts` | 4 | 4 | 0 | 0 | 0 |
| `packages/skeleton-composition/src/secret-boundary.ts` | 13 | 7 | 0 | 0 | 6 |
| `packages/skeleton-composition/src/streaming.ts` | 2 | 2 | 0 | 0 | 0 |
| `packages/skeleton-composition/test/append-uncertainty.test.mjs` | 7 | 7 | 0 | 0 | 0 |
| `packages/skeleton-composition/test/composition.test.mjs` | 1 | 1 | 0 | 0 | 0 |
| `packages/skeleton-composition/test/e2e-provider.test.mjs` | 6 | 6 | 0 | 0 | 0 |
| `packages/skeleton-composition/test/electron.test.mjs` | 5 | 5 | 0 | 0 | 0 |
| `packages/skeleton-composition/test/provider-batches.test.mjs` | 3 | 3 | 0 | 0 | 0 |
| `packages/skeleton-composition/test/real-provider.test.mjs` | 4 | 4 | 0 | 0 | 0 |
| `packages/skeleton-composition/test/security.test.mjs` | 3 | 3 | 0 | 0 | 0 |
| `packages/skeleton-composition/test/sidecar-lifecycle.test.mjs` | 4 | 4 | 0 | 0 | 0 |
| `packages/skeleton-composition/test/streaming.test.mjs` | 8 | 8 | 0 | 0 | 0 |
| `packages/skeleton-composition/tsconfig.typecheck.json` | 10 | 10 | 0 | 0 | 0 |
| `packages/verification/package.json` | 3 | 3 | 0 | 0 | 0 |
| `packages/verification/src/cases.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/verification/src/cli/verify.ts` | 6 | 6 | 0 | 0 | 0 |
| `packages/verification/src/composition/load.ts` | 9 | 9 | 0 | 0 | 0 |
| `packages/verification/src/composition/reference.ts` | 9 | 9 | 0 | 0 | 0 |
| `packages/verification/src/conformance.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/verification/src/e2e.ts` | 24 | 24 | 0 | 0 | 0 |
| `packages/verification/src/manifest.ts` | 1 | 1 | 0 | 0 | 0 |
| `packages/verification/src/performance.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/verification/src/pipe-client.ts` | 15 | 15 | 0 | 0 | 0 |
| `packages/verification/src/security.ts` | 29 | 27 | 0 | 0 | 0 |
| `packages/verification/src/types.ts` | 3 | 3 | 0 | 0 | 0 |
| `packages/verification/src/workspaces.ts` | 3 | 3 | 0 | 0 | 0 |
| `RELEASE_NOTES.md` | 14 | 6 | 3 | 5 | 0 |
| `scripts/build-host-for-tests.mjs` | 1 | 1 | 0 | 0 | 0 |
| `scripts/check-windows-toolchain.mjs` | 9 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/app/electron-builder.yml` | 3 | 1 | 2 | 0 | 0 |
| `spikes/theia-packaged-restart/app/package-lock.json` | 5 | 0 | 0 | 5 | 0 |
| `spikes/theia-packaged-restart/app/package.json` | 4 | 0 | 2 | 2 | 0 |
| `spikes/theia-packaged-restart/app/packages/gate-task-shell/package.json` | 1 | 0 | 0 | 1 | 0 |
| `spikes/theia-packaged-restart/app/packages/gate-task-shell/src/browser/contribution.ts` | 8 | 0 | 3 | 3 | 0 |
| `spikes/theia-packaged-restart/app/packages/gate-task-shell/src/browser/task-console-widget.tsx` | 4 | 0 | 2 | 2 | 0 |
| `spikes/theia-packaged-restart/app/packages/gate-task-shell/src/common/protocol.ts` | 3 | 0 | 0 | 1 | 0 |
| `spikes/theia-packaged-restart/app/packages/gate-task-shell/src/electron-main/supervised-application.ts` | 10 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/app/packages/gate-task-shell/src/node/native-probe.ts` | 1 | 0 | 0 | 1 | 0 |
| `spikes/theia-packaged-restart/app/packages/gate-task-shell/src/node/server.ts` | 9 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/app/packages/gate-task-shell/test/gate-core.test.mjs` | 1 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/app/scripts/check-prerequisites.mjs` | 12 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/app/scripts/ci-assert-standard-toolchain.mjs` | 7 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/app/scripts/clean-build.mjs` | 12 | 0 | 2 | 0 | 0 |
| `spikes/theia-packaged-restart/app/scripts/package-metrics.mjs` | 1 | 0 | 1 | 0 | 0 |
| `spikes/theia-packaged-restart/app/scripts/packaged-lifecycle-smoke.mjs` | 39 | 0 | 3 | 0 | 0 |
| `spikes/theia-packaged-restart/app/scripts/prepare-native.mjs` | 13 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/app/scripts/verify-no-shims.mjs` | 2 | 0 | 1 | 0 | 0 |
| `spikes/theia-packaged-restart/app/scripts/verify-unsigned.mjs` | 1 | 0 | 1 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/budgets.json` | 1 | 0 | 1 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/clean-build.json` | 2 | 0 | 1 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/multi-window.backend-log.log` | 2 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/multi-window.json` | 26 | 0 | 8 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/multi-window.lifecycle.jsonl` | 13 | 0 | 4 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/native-build.log` | 6 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/native-prepare.json` | 12 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/packaged-lifecycle.json` | 75 | 0 | 20 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/prerequisites.json` | 1 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/reopen.backend-log.log` | 2 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/reopen.json` | 24 | 0 | 6 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/reopen.lifecycle.jsonl` | 13 | 0 | 4 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/restart.backend-log.log` | 2 | 0 | 0 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/restart.json` | 23 | 0 | 5 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/restart.lifecycle.jsonl` | 10 | 0 | 3 | 0 | 0 |
| `spikes/theia-packaged-restart/evidence/unsigned.json` | 2 | 0 | 1 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/electron-builder.yml` | 3 | 1 | 2 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/package-lock.json` | 5 | 0 | 0 | 5 | 0 |
| `spikes/theia-windows-desktop-gate/app/package.json` | 4 | 0 | 2 | 2 | 0 |
| `spikes/theia-windows-desktop-gate/app/packages/gate-task-shell/package.json` | 1 | 0 | 0 | 1 | 0 |
| `spikes/theia-windows-desktop-gate/app/packages/gate-task-shell/src/browser/contribution.ts` | 8 | 0 | 3 | 3 | 0 |
| `spikes/theia-windows-desktop-gate/app/packages/gate-task-shell/src/browser/task-console-widget.tsx` | 4 | 0 | 2 | 2 | 0 |
| `spikes/theia-windows-desktop-gate/app/packages/gate-task-shell/src/common/protocol.ts` | 2 | 0 | 0 | 1 | 0 |
| `spikes/theia-windows-desktop-gate/app/packages/gate-task-shell/src/node/native-probe.ts` | 1 | 0 | 0 | 1 | 0 |
| `spikes/theia-windows-desktop-gate/app/packages/gate-task-shell/src/node/server.ts` | 6 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/packages/gate-task-shell/test/gate-core.test.mjs` | 1 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/backend-harness.mjs` | 4 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/browser-diagnose.mjs` | 1 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/collect-evidence.mjs` | 1 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/electron-dev-smoke.mjs` | 18 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/multi-window-smoke.mjs` | 9 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/packaged-smoke.mjs` | 7 | 0 | 3 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/prepare-native.mjs` | 14 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/reconnect-smoke.mjs` | 9 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/screenshot.ps1` | 4 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/start.mjs` | 6 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/terminal-smoke.mjs` | 7 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/transport-diagnose.mjs` | 3 | 0 | 0 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/app/scripts/verify-no-shims.mjs` | 2 | 0 | 1 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/build-electron.log` | 2 | 0 | 2 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/electron-dev.json` | 12 | 0 | 12 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/electron-native-probe.json` | 6 | 0 | 6 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/multi-window.json` | 1 | 0 | 1 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/native-build.log` | 583 | 0 | 365 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/native-prepare.json` | 12 | 0 | 5 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/native-prepare.out` | 4 | 0 | 4 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/package-win.log` | 7 | 0 | 7 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/packaged-app.log` | 6 | 0 | 3 | 2 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/packaged.json` | 16 | 0 | 16 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/protocol-tests.log` | 2 | 0 | 0 | 2 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/reconnect.json` | 7 | 0 | 7 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/SUMMARY.json` | 1 | 0 | 1 | 0 | 0 |
| `spikes/theia-windows-desktop-gate/evidence/terminal.json` | 9 | 0 | 9 | 0 | 0 |
| `tests/e2e/automation.ts` | 12 | 11 | 1 | 0 | 0 |
| `tests/e2e/index.ts` | 1 | 1 | 0 | 0 | 0 |
| `tests/e2e/multitask.ts` | 12 | 10 | 1 | 0 | 0 |
| `tests/e2e/packaged.ts` | 7 | 7 | 0 | 0 | 0 |
| `tests/e2e/preview.ts` | 19 | 18 | 1 | 0 | 0 |
| `tests/integration/canon-fencing.ts` | 5 | 3 | 0 | 0 | 2 |
| `tests/integration/crash.ts` | 9 | 5 | 0 | 0 | 4 |
| `tests/integration/flows.ts` | 12 | 12 | 0 | 0 | 0 |
| `tests/integration/index.ts` | 1 | 1 | 0 | 0 | 0 |
| `tests/integration/multitask-delivery.ts` | 17 | 17 | 0 | 0 | 0 |
| `tests/integration/multitask.ts` | 2 | 2 | 0 | 0 | 0 |
| `tests/integration/pipe.ts` | 7 | 7 | 0 | 0 | 0 |
| `tests/integration/preview.ts` | 31 | 31 | 0 | 0 | 0 |
| `tests/integration/recovery.ts` | 5 | 3 | 0 | 0 | 2 |
| `tests/package.json` | 12 | 12 | 0 | 0 | 0 |
| `tests/support/common.ts` | 9 | 8 | 0 | 0 | 1 |
| `tests/support/mcp-client.ts` | 1 | 1 | 0 | 0 | 0 |
| `tests/support/mcp-fixture.ts` | 4 | 4 | 0 | 0 | 0 |
| `tests/support/mcp-task-fixture.ts` | 5 | 5 | 0 | 0 | 0 |
| `tests/support/multitask.ts` | 4 | 4 | 0 | 0 | 0 |
| `tests/support/paced-subscriber-composition.ts` | 5 | 5 | 0 | 0 | 0 |
| `tests/support/preview-electron-probe.cjs` | 13 | 13 | 0 | 0 | 0 |
| `tests/support/preview.ts` | 4 | 4 | 0 | 0 | 0 |
| `tests/support/real-sidecar-backend.ts` | 6 | 6 | 0 | 0 | 0 |
| `tests/tsconfig.host.json` | 6 | 6 | 0 | 0 | 0 |
| `tests/unit/automation-protocol.test.ts` | 7 | 7 | 0 | 0 | 0 |
| `tests/unit/automation-real-sidecar.test.ts` | 5 | 5 | 0 | 0 | 0 |
| `tests/unit/automation-surface.test.ts` | 11 | 11 | 0 | 0 | 0 |
| `tests/unit/composition.test.ts` | 9 | 9 | 0 | 0 | 0 |
| `tests/unit/e2e-discovery.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `tests/unit/manifest.test.ts` | 2 | 2 | 0 | 0 | 0 |
| `tests/unit/mcp-adapter-protocol.test.ts` | 46 | 46 | 0 | 0 | 0 |
| `tests/unit/mcp-adapter-real-sidecar.test.ts` | 24 | 24 | 0 | 0 | 0 |
| `tests/unit/mcp-adapter-security.test.ts` | 37 | 37 | 0 | 0 | 0 |
| `tests/unit/mcp-adapter-surface.test.ts` | 9 | 8 | 1 | 0 | 0 |
| `tests/unit/mcp-adapter-tasks.test.ts` | 54 | 54 | 0 | 0 | 0 |
| `tests/unit/traceability.test.ts` | 1 | 1 | 0 | 0 | 0 |
| `tests/unit/verification-hardening.test.ts` | 6 | 6 | 0 | 0 | 0 |
| `tests/unit/workspaces.test.ts` | 6 | 6 | 0 | 0 | 0 |
| `vendor/polycode-reference/REFERENCE_ONLY.md` | 3 | 3 | 0 | 0 | 0 |
