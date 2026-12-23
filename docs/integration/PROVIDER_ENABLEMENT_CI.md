# Provider Enablement — Consolidated CI Verification

- **CI-tested product commit:** `7fd29c3132bb43a6ab64d9c521207ed69027a1c2`
  (`feat(automation): add versioned automation API for diagnostics and E2E control`)
- **Branch:** `task/real-provider-enablement`
- **Workflow run:** `49999903988`, attempt `1`, conclusion **success**
  (`workflow_dispatch`, `run_packaged=true`, `strict=false`)
  — <https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/49999903988>
- **Repository:** `abderrahimebenmessahel/violette-ade` (public after the Violette ADE rename)
- **Toolchain:** Node `22.24.0`, npm `10.9.9`, MSVC `14.44.35207`,
  Windows SDK `10.0.26100.0`, Electron `45.4.1`, Theia `1.77.1`

This document records the consolidated verification of provider enablement
(tool-call batches plus the versioned Automation API). The live external-provider
smoke was **not** run and external-provider verification is **not** claimed.

---

## 1. Tree verification

The branch is linear with no merge commits between `main` (`26a7253`) and the
tested tip:

```text
7fd29c3 feat(automation): add versioned automation API for diagnostics and E2E control
9e9bae0 feat(provider): serialize bounded tool-call batches
954e859 docs: record real-provider CI evidence
d57280e fix(provider): keep timeout timers referenced until cleared
1e5e3de feat(provider): enable explicit OpenAI-compatible provider with keychain boundary
26a7253 merge: accept product-loop walking-skeleton baseline at CI commit c81fbd2
```

- **Worktree:** clean at verification start; `git status --porcelain` empty.
- **Combined tip:** `7fd29c3` contains both the bounded provider tool-call batch
  serializer (`packages/runtime-core/src/provider/batch.ts`,
  `openai-compatible.ts`, `openai-stream.ts`,
  `packages/skeleton-composition/test/provider-batches.test.mjs`) and the
  Automation API (`packages/automation-api/**`, Theia adapter under
  `apps/ade/packages/ade-shell/src/node/automation/`, `tests/unit/automation-*.test.ts`,
  `tests/e2e/automation.ts`).
- **Frozen surface unchanged:** `git diff --name-status 26a7253 7fd29c3 -- packages/contracts packages/canon packages/conformance packages/conformance-adversarial`
  is empty. Contract version remains `2.0.0`; no frozen JSON schema, JSON-RPC
  method/version, Canon framing, or durable event catalog changed. The shell-side
  contract-parity checks ("the shell did not add a JSON-RPC method") pass.
- **Normal composition bundle:** `packages/skeleton-composition/build.mjs` builds
  `dist/index.js` with `--define:__VIOLETTE_E2E_PROVIDER__=false`; the E2E provider
  module is only in `dist-e2e/index.js` via `src/index.e2e.ts`, staged solely by
  `stage-runtime.mjs --e2e` from `build-e2e.mjs`. Normal `stage-runtime` writes
  `variant: "production"`. The normal composition refuses a `fake` provider
  configuration; the normal bundle contains no deterministic E2E provider, no
  in-process model loop, and no test runtime. Packaged artifact profile for the
  normal package: variant `production`, read-only automation adapter marker
  present, `__violetteAutomationE2E`/`armNamedFault`/`restartBackend`/
  `restartSidecar`/`sidecar.crash` absent, `testRuntimeInPackage: false`.
- **Automation package dependency:** `@violette/automation-api` is a
  **devDependency** of `apps/ade` (`apps/ade/package.json` devDependencies;
  `apps/ade/package-lock.json` link entry `dev: true`). It is not shipped in the
  normal `app.asar`; the packaged artifact marker scan and
  `REAL:E2E-AUTO-ARTIFACT` verify the normal/E2E surface separation.

---

## 2. Local full regression (pinned toolchain)

Run on Node `22.24.0` / npm `10.9.9` at clean `7fd29c3`. Local logs were kept
outside the repository; CI run `49999903988` is the authoritative record.

| Command | Result |
|---|---|
| `npm run clean:install` (root clean + `npm ci`) | PASS (44 packages installed) |
| `npm run typecheck` | PASS (15 workspaces) |
| `npm run build` | PASS (15 workspaces) |
| `npm run test:unit` (root A6/automation/traceability self-tests) | **41/41 PASS** |
| `npm run test:conformance` (frozen main + adversarial) | **71/71 + 30/30 PASS** |
| `node packages/verification/dist/cli/verify.js --only conformance --mode real --reporter human --out artifacts/verification/tmp/local-conformance` | **Real 46/46 PASS**, 0 fail |
| `node packages/verification/dist/cli/verify.js --only integration --mode real --reporter human --out artifacts/verification/tmp/local-integration` | **Real 16/16 PASS**, 0 fail (including corrected INT-14) |
| `npm run -w @violette/runtime-core test` | **41/41 PASS** |
| `npm run -w @violette/runtime-host test` | 38 tests: **37 pass**, 1 skip, 0 fail (Electron-env skip) |
| `npm run -w @violette/skeleton-composition test` | 31 tests: **30 pass**, 1 skip, 0 fail; **13/13 provider-batch cases PASS** |
| `npm run -w @violette/client-sdk test` | **9/9 PASS** |
| `npm --prefix apps/ade run test:unit` | **38/38 PASS** on this exact commit |
| `node packages/verification/dist/cli/verify.js --only security --reporter human --out artifacts/verification/tmp/local-security` | runtime-production PASS (101 files / 32 exclusions / 0 findings); shell-production PASS (54 files / 13 exclusions / 142 allowances / 0 findings); `SEC-SECRET-HYGIENE` PASS; artifact initially FAIL against a stale pre-automation local package (see below) |
| `node packages/verification/dist/cli/verify.js --only conformance,integration,security,performance --out artifacts/verification/tmp/local-full --reporter human` | **139 PASS, 0 FAIL, 2 NOT_RUN (0 blocking), 1 NOT_APPLICABLE**; `TRACEABILITY-REPORT` PASS: 153 frozen rows, 10 partial/uncovered recorded, **103 verified by real evidence**, 0 failed |

Corrected **INT-14** passed locally and in CI. Observed: `BACKPRESSURE`,
`lastDeliveredSeq` 14 (first subscription 0..14), resync after seq 14 replays
15..724 (710 events), 725 durable events / 725 merged events, 0 gaps,
0 duplicate event IDs, 240/240 notes exactly once, `osPipePauseCount` 0;
`osWriteBackpressure` remains `NOT_CLAIMED`.

Provider tool-call batch cases (all 13 passed locally and in CI):
two ordered reads; read+write approval pause/resume; two distinct write
approvals; same-path conflict pre-execution rejection; over-limit
`batch_too_large` before side effects; cancellation mid-batch; denial;
definitive failure; `outcome_unknown`; crash with unprocessed calls; batch
diagnostics/durable-evidence secret hygiene; final assistant text after batch;
single-call behavior preserved.

The local `SEC-PROFILE:artifact` failure in the static-only run came from a
stale ignored `apps/ade/dist-release2b` package built before the Automation API
existed; it was not product source. Fresh local packages were built and both
artifact scans passed (next section).

---

## 3. Local packaged evidence

Local host caveat: this machine has no Visual Studio/Windows SDK, so local
packaging used the accepted cached Electron-45 native addons (verified as PE
binaries; `npm --prefix apps/ade run verify:no-gate-hacks` reported `ok: true`).
This is **not** standard-toolchain evidence; the standard-toolchain compile is
proven by CI below. Two locked stale `app.asar` files under old ignored output
directories were left untouched, so local packages were written to fresh
`dist-local-e2e` and `dist-local-normal` output directories and selected with
`VIOLETTE_PACKAGED_APP` / `VIOLETTE_NORMAL_APP`.

Commands (run in `apps/ade` unless noted):

```bash
npm run build:e2e
npm run package:win -- --config.directories.output=dist-local-e2e
npm run build:prod
npm run package:win -- --config.directories.output=dist-local-normal
```

Both executables are Authenticode `NotSigned` (`signed: false`). Manifest hashes
match the staged runtime files; variants are `e2e` and `production`.

| Local package | Executable SHA-256 (bytes) | `app.asar` SHA-256 (bytes) | Runtime manifest SHA-256 | Variant | Sidecar / composition SHA-256 |
|---|---|---|---|---|---|
| Normal | `df8f355372a6b70ad74f42ab92ce500605b0b8f814eae2942759d0ae501a96b2` (249,978,368) | `df130726188187ff2b6bd4780ed65cabee44f61a502c419b21579b35ace5358b` (156,344,056) | `29937f3a750dc3e88930e8be130da0703a7a399176ffada1ee91b2ebcbbb7652` | `production` | sidecar `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7`; composition `7330dd0bb079a54d648fa9d90696eb82e460a4089e64fa4ae2481fdc11aa1250` |
| E2E | `b9d8c53db0dc6295495bd06adbc3223cbab985c26b7aac57501213007197ab0c` (249,978,368) | `c5108259890b86f20a6407ad3dcd644dc65eb015bb44f8ba57a9b17491a1e7dd` (156,361,691) | `99a95501b92832727a638e6d0b47a032de7bc0e515b28a89e8d82267237128b0` | `e2e` | sidecar `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7`; composition `3b89f4608f90efe6be0bed170eff748eddea03d69332ee8fc6f545fbaf62cc9c` |

Local packaged results:

- **Packaged smoke regression** (`npm --prefix apps/ade run test:packaged`,
  `--scenario all`): **172/172 scored checks pass** across all 14 scenarios
  (`launch`, `loop`, `loop-cancel`, `approval`, `sequential`, `cancel`, `stale`,
  `restart`, `sidecar`, `race`, `replay`, `terminal`, `normal` 9/9,
  `normal-provider` 36/36).
- **Packaged E2E + security** (`verify.js --only e2e,security --mode real
  --strict` with both `VIOLETTE_PACKAGED_APP` and `VIOLETTE_NORMAL_APP` set, plus
  `VIOLETTE_REQUIRE_PACKAGED_APP=1` / `VIOLETTE_REQUIRE_ARTIFACT_SCAN=1`):
  **22 PASS, 0 FAIL, 1 NOT_RUN (0 blocking)**. 15 real PASS =
  `E2E-01..E2E-09` + `E2E-AUTO-01..05` + `E2E-AUTO-ARTIFACT`.
- **Artifact profile, E2E package:** PASS — variant `e2e`, 12,263 `app.asar`
  entries (12,265 scanned), 0 findings, read-only + E2E markers present, no
  test runtime, manifest hash-bound.
- **Artifact profile, normal package**
  (`VIOLETTE_PACKAGED_APP=<normal exe> verify.js --only security`): PASS —
  variant `production`, 12,263 `app.asar` entries (12,265 scanned), 0 findings,
  read-only marker present, E2E markers absent, no test runtime, manifest
  hash-bound.

Note: the local E2E verification requires `VIOLETTE_NORMAL_APP` because the
normal package is at `dist-local-normal` rather than the default
`dist-release2` discovery path used in CI.

---

## 4. Standard CI gate — run `49999903988` (attempt 1)

Workflow `.github/workflows/walking-skeleton-verification.yml`, dispatched on
`task/real-provider-enablement` at
`7fd29c3132bb43a6ab64d9c521207ed69027a1c2` with `run_packaged=true`. The
repository was private at the time of this run (it is public after the Violette
ADE rename). No prebuilt fallback, shim, or gate variable was used.

| Job | Result | Window (UTC) | Detail |
|---|---|---|---|
| Workspace verification | **success** | 07:21:04–07:27:31 | 139 PASS, 0 FAIL, 18 NOT_RUN (0 blocking), 1 NOT_APPLICABLE; manifest `gitHead=7fd29c3`, `dirty=false` |
| Packaged Windows E2E (final integrated app) | **success** | 07:27:33–07:40:33 | 22 PASS, 0 FAIL, 1 NOT_RUN (0 blocking) in packaged verification; packaged smoke 172/172; manifest `gitHead=7fd29c3`, `dirty=true` (job-generated build/smoke outputs present in the workspace; the product source is commit `7fd29c3`) |

### 4.1 Workspace verification details

- Run id `3dd5c797-1701-46fc-b5dd-7a5fe574d05e`; mode `auto`; real composition.
- Totals: **139 PASS, 0 FAIL, 18 NOT_RUN (0 blocking), 1 NOT_APPLICABLE**
  (baseline 67 pass + 1 N/A; real 66 pass + 1 NOT_RUN; static 6 pass + 1
  NOT_RUN).
- Frozen contract suites: **71/71 main + 30/30 adversarial**, 0 fail, 0 skipped.
- Root unit self-tests (`npm run test:unit`): **41/41 pass**; includes
  `automation-protocol`, `automation-surface`, `automation-real-sidecar`, and
  traceability tests.
- Runtime-core provider/policy tests: **41/41 pass**.
- Skeleton-composition secret-boundary/composition tests: **31 tests — 30 pass,
  1 skip, 0 fail**; the 13 provider-batch cases all pass (multi-call cases
  confirmed in CI logs).
- Runtime-host configuration tests: **38 tests — 37 pass, 1 skip, 0 fail**.
- Real integration: **16/16 pass** (`INT-01..INT-16`, corrected `INT-14`
  confirmed in CI logs: 18 pass incl. 2 static checks).
- Real conformance: **46/46 pass**; baseline conformance **46/46 pass**
  (48 PASS entries incl. 2 static checks).
- Security profiles: runtime-production **PASS** (101 files, 32 exclusions,
  18 allowances, 0 findings); shell-production **PASS** (48 files, 3
  exclusions, 135 classified allowances, 0 findings); `SEC-SECRET-HYGIENE`
  **PASS** (38 files); artifact NOT_RUN in this job by design (no package
  built here; artifact profile runs in the packaged job);
  `SEC-REAL-PROVIDER-SMOKE` NOT_RUN — `LIVE_PROVIDER_SMOKE=NOT_RUN` (no
  external-provider credentials supplied).
- `TRACEABILITY-REPORT` **PASS**: 153 frozen rows, 10 partial/uncovered
  recorded (expected set unchanged), **103 verified by real evidence**,
  0 failed.
- CI logs confirm the automation suites and batch multi-call cases executed
  inside CI (including `automation transport uses a state-derived local
  endpoint and never opens TCP`, `the normal build automation stub contains no
  E2E control methods or fault adapter`, and the 13 `provider-batches` tests).

### 4.2 Packaged job details

- Native toolchain: `check:prereqs` observed pinned Node/npm/Electron/Theia/
  TypeScript; `check-windows-toolchain.mjs` reported
  `[native-toolchain] PASS: MSVC 14.44.35207 ..., Windows SDK 10.0.26100.0, no
  prebuilt fallback`.
- `prepare:native` rebuilt dependencies from source: `rebuilt dependencies
  successfully`; all four addons present as PE binaries (`drivelist`,
  `native-keymap`, `@theia/ffmpeg`, `keytar`); Electron `45.4.1`.
- `verify:no-gate-hacks` passed with all prebuilt/gate variables explicitly
  empty (`VIOLETTE_GATE_ALLOW_PREBUILT`, `VIOLETTE_GATE_NATIVE_PREBUILT`,
  `VIOLETTE_ALLOW_PREBUILT`, `VIOLETTE_ENFORCE_NATIVE_TOOLCHAIN=1`).
- Both packages were built from the same commit, unsigned (`authenticodeStatus:
  NotSigned`, `signed: false`), and hash-bound in
  `packaged-artifact.json` (`commit=7fd29c3`, `runId=49999903988`,
  `runAttempt=1`, `builtFromSource=true`, `prebuiltFallback=false`).
- **Shell unit and real-sidecar tests (`npm --prefix apps/ade run test:unit`)
  ran in the packaged job and passed 38/38** (0 fail, 0 skipped).
- Packaged smoke regression: **172/172 checks pass** across all 14 scenarios,
  including `normal` 9/9 and `normal-provider` 36/36.
- Packaged verification (`verify.js --only e2e,security --mode real --strict`,
  with `VIOLETTE_PACKAGED_APP`, `VIOLETTE_REQUIRE_PACKAGED_APP=1`,
  `VIOLETTE_REQUIRE_ARTIFACT_SCAN=1`): run id
  `21ac3b49-ee82-4a4a-9cce-aee3385886ba`; **22 PASS, 0 FAIL, 1 NOT_RUN
  (0 blocking)**. Real cases **15/15**: `E2E-01..E2E-09`,
  `E2E-AUTO-01..05`, `E2E-AUTO-ARTIFACT`. Static/security entries PASS:
  runtime-production 101 files / 32 exclusions / 18 allowances / 0 findings;
  shell-production 54 files / 12 exclusions / 142 allowances / 0 findings;
  secret hygiene 37 files; artifact profile PASS for the E2E package (variant
  `e2e`, 12,314 `app.asar` entries, 12,316 scanned, 0 findings, read-only +
  E2E markers present, no test runtime, manifest hash-bound); traceability
  report PASS.
- CI package hashes are recorded in `packaged-artifact.json`
  (`packaged-e2e-evidence` CI artifact, id `17091457970`). Package artifacts
  retained 7 days: `violette-ade-normal-unsigned-package` (id `17092142849`,
  216,031,100 bytes), `violette-ade-e2e-unsigned-package` (id `17092321137`,
  216,037,993 bytes).

**CI-built package hashes:**

| CI package | Executable SHA-256 (bytes) | `app.asar` SHA-256 (bytes) | Runtime manifest SHA-256 | Variant | Sidecar / composition SHA-256 |
|---|---|---|---|---|---|
| Normal | `81c697c0ec518d72dbc496e1be42bde6a9df6dbdffc1920bd951a81d77a1eccf` (249,978,368) | `814db689754e30a0f2c19f4ab964c36234600c3c8f749dc70eb98c45bff25ed1` (156,357,620) | `09650ad92655470a0183005cfc7209bb8c13dc09e75ba1fcba63a61d108f515a` | `production` | sidecar `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7`; composition `7330dd0bb079a54d648fa9d90696eb82e460a4089e64fa4ae2481fdc11aa1250` |
| E2E | `f6456a24339ed93c2cf36fdd25844e67f3ba254a6493c428195f016bb801f7a9` (249,978,368) | `6eaaee90801b859a70bc6281a5fae0cefea3e754f53e2fe05dbf214eb1e73c90` (156,375,255) | `2545e91240ab687b73c1e25e749cdf51f9ebda56acba3804203ef923f865411a` | `e2e` | sidecar `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7`; composition `3b89f4608f90efe6be0bed170eff748eddea03d69332ee8fc6f545fbaf62cc9c` |

Local and CI package bytes/hashes differ because they are separate local and CI
builds; the CI hashes above are the authoritative CI artifacts for the
CI-tested commit.

---

## 5. Required confirmations

- **`apps/ade test:unit` ran and passed on this exact commit:** locally 38/38 at
  `7fd29c3`; in CI packaged job step “Shell unit and real-sidecar tests” 38/38
  pass, 0 fail, 0 skipped.
- **Batch and automation suites ran inside CI:** workspace job ran root unit
  tests 41/41 (including all three automation test suites) and
  skeleton-composition 30 pass / 1 Electron skip (including all 13
  provider-batch cases, with multi-call tests confirmed in the CI log); packaged
  job ran all six packaged automation cases (`E2E-AUTO-01..05` and
  `E2E-AUTO-ARTIFACT`) to PASS.
- **Both unsigned packages built from the same commit and hash-bound:** yes —
  `packaged-artifact.json` binds both to `7fd29c3` / run `49999903988`.
- **Normal package read-only stub only, no E2E surface:** verified by the
  normal artifact profile (production variant, read-only marker present, E2E
  markers absent, no test runtime, manifest hash-bound) and `E2E-AUTO-01/02/05`
  + `E2E-AUTO-ARTIFACT` packaged cases.
- **No product source, runtime behavior, schemas, or test assertions were
  modified by this verification task.**

---

## 6. Remaining non-blocking NOT_RUN / skips

| Item | Jobs / location | Reason |
|---|---|---|
| `SEC-REAL-PROVIDER-SMOKE` | Workspace and packaged manifests | `LIVE_PROVIDER_SMOKE=NOT_RUN` — no external-provider credentials supplied; deterministic local mock provider only. Non-blocking. External-provider verification is not claimed and the live smoke was not run in this task. |
| `SEC-PROFILE:artifact` | Workspace job only | No packaged Windows artifact is built in the workspace job; the artifact profile is run and PASS in the packaged job against the E2E package, and locally against both packages. Non-blocking in the workspace job. |
| `REAL:E2E-01..09`, `REAL:E2E-AUTO-01..05`, `REAL:E2E-AUTO-ARTIFACT`, `E2E-PACKAGED-APP` | Workspace job only | No packaged executable in the workspace job; all 15 E2E cases run and PASS in the packaged job. Non-blocking in the workspace job. |
| Skeleton-composition Electron embedded-Node test and runtime-host Electron embedded-Node test | Workspace job (1 skip each; also local) | `VIOLETTE_ELECTRON_BIN` is not set in the workspace job; skipped, not failed. Packaged Electron coverage is provided by the packaged E2E and smoke jobs. |
| `BASE:INT-14` | Workspace job | `NOT_APPLICABLE` — frozen reference server has no bounded subscriber queue (unchanged from Verification Hardening). |

No FAIL entries remain. Product-defect ownership is unchanged; the accepted
batch crash/recovery limitation is documented in
`docs/integration/PROVIDER_TOOL_BATCHES.md` and
`docs/integration/AUTOMATION_API.md`.

---

## 7. Commit separation and next live smoke

- **CI-tested product commit:** `7fd29c3132bb43a6ab64d9c521207ed69027a1c2`
  — single commit containing both the bounded tool-call batch serializer
  (`9e9bae0`) and the Automation API (`7fd29c3`), CI-verified by run
  `49999903988` attempt 1. This is the commit suitable for the next live
  provider smoke.
- **Evidence/docs tip commit:** this document is committed as a docs/evidence-only
  child of `7fd29c3`; it does not change product source or verification
  behavior. Record it separately from the CI-tested product commit.

---

## 8. Reproduction commands

```bash
# pinned toolchain: Node 22.24.0 / npm 10.9.9
npm run clean:install
npm run typecheck
npm run build

npm run test:conformance          # 71 + 30
npm run test:unit                 # 41
npm run -w @violette/runtime-core test
npm run -w @violette/runtime-host test
npm run -w @violette/skeleton-composition test
npm run -w @violette/client-sdk test
npm --prefix apps/ade run test:unit   # 38

node packages/verification/dist/cli/verify.js --only conformance --mode real --reporter human
node packages/verification/dist/cli/verify.js --only integration --mode real --reporter human
node packages/verification/dist/cli/verify.js --only security --reporter human
node packages/verification/dist/cli/verify.js --only conformance,integration,security,performance --reporter human

# local packaging (CI standard path builds both unsigned packages from source):
#   apps/ade: npm run build:e2e && npm run package:win
#   apps/ade: npm run build:prod && npm run package:win
# packaged verification:
VIOLETTE_PACKAGED_APP="<e2e>/win-unpacked/Violette ADE.exe" \
VIOLETTE_NORMAL_APP="<normal>/win-unpacked/Violette ADE.exe" \
VIOLETTE_REQUIRE_PACKAGED_APP=1 VIOLETTE_REQUIRE_ARTIFACT_SCAN=1 \
node packages/verification/dist/cli/verify.js --only e2e,security --mode real --strict --reporter human

# CI dispatch:
gh workflow run walking-skeleton-verification.yml \
  --repo abderrahimebenmessahel/violette-ade \
  --ref task/real-provider-enablement -f run_packaged=true
```
