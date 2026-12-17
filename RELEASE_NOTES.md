# NOVAADE Release Notes — Real Provider 0.2.0

## Release identity

| Field | Value |
|---|---|
| Release name | **Real Provider 0.2.0** |
| Release tag | `walking-skeleton-v0.2.0` |
| Repository | `abderrahimebenmessahel/nova-ade-ci` (**private**) |
| Branch verified by CI | `task/real-provider-enablement` |
| **Exact CI-tested commit** | `7fd29c3132bb43a6ab64d9c521207ed69027a1c2` |
| Workflow | **Walking skeleton verification** |
| **Workflow run** | [49999903988](https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/49999903988), attempt **1**, event `workflow_dispatch` (`run_packaged=true`) |
| Run conclusion | **success** (both jobs) |
| Job 1 | Workspace verification — success (`154123403151`) |
| Job 2 | Packaged Windows E2E (final integrated app) — success (`154126611934`) |
| Host toolchain | Windows runner, Node `22.24.0`, npm `10.9.9`, MSVC `14.44.35207`, Windows SDK `10.0.26100.0`, Electron `45.4.1` |
| Evidence / docs tip | `92aefd1519a50b210819688f69a7377637f12ea0` |
| Integration merge on `main` | `24383e5558865c7eaa64db401bdaaf4e133a3faf` (`--no-ff`, history preserved) |

This release integrates `task/real-provider-enablement` into `main` with merge
history preserved. The product source tree is the tree at the CI-tested commit
`7fd29c3132bb43a6ab64d9c521207ed69027a1c2`; commits after it on the branch are
documentation/evidence only (`789227f` adds
`docs/integration/PROVIDER_ENABLEMENT_CI.md`; `92aefd1` adds
`docs/integration/SMOKE_PROTOCOL.md` and
`apps/ade/evidence/LIVE_PROVIDER_SMOKE_V2_1.json`). This release-notes file is a
documentation-only addition on `main`.

Contracts remain frozen at `2.0.0` (RPC `2.0`, Canon format `2.0.0`); no frozen
schema, JSON-RPC method/version, Canon framing, or durable event catalog was
changed. The shell-only provider settings RPC is internal to the shell adapter;
contract-parity and "the shell did not add a JSON-RPC method" checks pass.

## Product capabilities demonstrated

### Explicit OS-keychain provider

- One explicit OpenAI-compatible provider in the normal app. The API key is
  stored **only** in the OS keychain via `keytar`
  (`service: novaade.ade.provider`); non-secret metadata (label, base URL,
  model, network flags) lives in `userData/novaade/provider-config.json`. Save
  or update rotates the non-secret credential handle; delete removes both
  metadata and the keychain secret.
- The renderer receives only configured/not-configured metadata; the API-key
  password field clears after submit and the key never enters project files,
  preferences, Canon, events, logs, argv, or renderer state.
- The sidecar resolves the existing `SecretRef` handle inside the real
  composition (`KeytarSecretBoundary`); argv carries only the explicit provider
  JSON with the secret-ref handle. A test-only file keychain adapter is
  selected only under `NOVAADE_TEST_HOOKS=1` + `NOVAADE_TEST_KEYCHAIN_FILE`;
  keytar/credential absence fails closed. No network request occurs until the
  user clicks **Test connection** or starts a run.
- Endpoint policy (shared by runtime-core and shell): HTTPS default, `http://`
  only for explicitly enabled loopback, private/local needs an explicit
  exception, link-local and cloud-metadata always blocked, `redirect: "manual"`
  (no credential forwarding), typed `PROVIDER_FAILED` reasons, 30 s timeout, no
  auto-retry.
- The normal package still contains no E2E surface, no deterministic provider,
  no in-process model loop, and no test runtime; the composer is enabled only
  after the user explicitly saves a provider.

### Bounded multi-call batches (and live proof)

- OpenAI-compatible assistant turns with multiple ordered tool calls are
  supported with a hard bound of **8 calls per assistant turn**
  (`MAX_PROVIDER_BATCH_TOOL_CALLS = 8`); exceeding it fails with
  `PROVIDER_FAILED` reason `batch_too_large` before any tool proposal or
  filesystem side effect. The existing `maxToolIterations` limit still bounds
  provider turns.
- Calls execute strictly sequentially in provider order with at most one
  outstanding runtime tool; every write/edit gets its own proposal and separate
  user approval. Same-path mutating calls in one batch fail pre-execution with
  `conflicting_batch_mutations`. Denial, cancellation, definitive failure, and
  `outcome_unknown` stop later calls without fabricated results or a next
  provider request.
- The next provider request carries the original assistant `tool_calls` message
  followed by ordered `role: "tool"` results with `tool_call_id` equal to the
  provider tool-call id. Batch diagnostics are sanitized and in-memory.
- **Live proof (CI normal package, external provider, real UI):** the second
  prompt produced a **multi-call batch — two writes in one assistant turn**,
  serialized with **separate approvals** (one per write) and **one completion**
  (`provider.started`/`provider.message_completed` count 1 for iteration 1; two
  ordered `tool.proposed` rows with distinct `providerToolCallId`s and
  `origin: provider`). The runtime serialized them: write A proposed, approved
  by the user once, executed once and projected (seqs 41–51) before write B was
  proposed (seq 53), approved once, executed once and projected (seqs 53–63);
  one `provider.message_completed` and exactly one `run.completed` (seq 66);
  final message exactly `BATCH_SMOKE_OK`. No `conflicting_batch_mutations`
  occurred. See `apps/ade/evidence/LIVE_PROVIDER_SMOKE_V2_1.json` and
  `docs/integration/PROVIDER_TOOL_BATCHES.md`.

### Versioned Automation API with read-only / E2E separation

- `@novaade/automation-api` (protocol `1.0`) provides the canonical local
  programmatic surface: typed client, `novaade-automation` CLI, sanitizers, and
  `@novaade/automation-api/server` core. Transport is a state-derived local
  named pipe (Unix socket fallback) with a capability token read only from a
  protected token file; there is no TCP listener and the CLI has no `--token`.
- Automation is **disabled by default**. `NOVAADE_AUTOMATION=read-only` (or
  `--novaade-automation=read-only`) in a normal build exposes only sanitized
  read-only diagnostics (status, provider, task, run, events, review,
  processes, errors, subscriptions). The `e2e` control profile requires the
  designated E2E build (`E2E_BUILD === true`) **and** runtime
  `NOVAADE_E2E=1` + root **and** `NOVAADE_AUTOMATION=e2e`; the normal stub
  returns `null` and has no control method names or fault adapter.
- The API never imports `RuntimeCore`, never hosts an in-process runtime, never
  writes Canon or allocates `seq`, and never adds provider-turn or
  run-completion RPCs; every product action goes through the existing Theia
  backend → client SDK → real out-of-process sidecar.
- `@novaade/automation-api` is a build-time **devDependency** of `apps/ade` and
  is not shipped in the normal `app.asar`. Artifact marker inspection confirms
  the normal package carries only the read-only marker and none of
  `__novaadeAutomationE2E`, `armNamedFault`, `restartBackend`,
  `restartSidecar`, or `sidecar.crash`; the designated E2E package carries both
  surfaces. Packaged cases `E2E-AUTO-01..05` and `E2E-AUTO-ARTIFACT` verify the
  separation end to end.

### Verification-spec erratum (recorded as such, not a product failure)

- During live-provider smoke v2, scenario 2 was initially marked FAIL because
  the verification expectation required a trailing LF on `smoke-a.txt` and
  `smoke-b.txt` (8/7 bytes), but the prompt actually submitted asked only for
  `ALPHA-1` and `BETA-1` and did not request a trailing newline.
- The primary prompt explicitly requested a new line containing `WRITE_OK` and
  produced exactly 24 bytes ending in LF (`NOVA-LIVE-9247\nWRITE_OK\n`),
  proving the write tool preserves requested trailing newlines.
- **Erratum:** scenario-2 prompt-derived expected bytes were corrected from
  8/7 to **7/6** (`ALPHA-1`, `BETA-1`, no trailing LF); the product result was
  accepted; **no mutation was retried**, no file was rewritten, no model was
  switched, and no product assertion was weakened. The original v2 FAIL
  evidence remains preserved; amended acceptance was completed in a separate
  documented task (v2.1) on the same package/user-data/project. Rules and the
  erratum entry are in `docs/integration/SMOKE_PROTOCOL.md`.

## Test totals

### Offline local verification (pinned Node `22.24.0` / npm `10.9.9`, clean `7fd29c3`)

| Check | Result |
|---|---|
| Root clean install (`npm run clean:install`), typecheck, build | PASS (15 workspaces) |
| Root unit suite (`npm run test:unit`) | **41/41 PASS** |
| Frozen contract main suite | **71/71 PASS** |
| Frozen contract adversarial suite | **30/30 PASS** |
| Baseline conformance (`CONF-BASE`) | **46/46 PASS** |
| Real conformance (`CONF-REAL`, real composition) | **46/46 PASS** |
| Real integration (`REAL:INT-01..INT-16`) | **16/16 PASS** (corrected INT-14 included) |
| Runtime-core provider/policy tests | **41/41 PASS** |
| Runtime-host suite | 38 tests: **37 pass**, 1 Electron-env skip, 0 fail |
| Skeleton-composition suite | 31 tests: **30 pass**, 1 Electron-env skip, 0 fail; **13/13 provider-batch cases PASS** |
| Client SDK suite | **9/9 PASS** |
| `apps/ade test:unit` | **38/38 PASS** |
| Static security profiles | runtime-production PASS (101 files), shell-production PASS, secret hygiene PASS |
| Full local verification matrix | **139 PASS, 0 FAIL, 2 NOT_RUN (0 blocking), 1 NOT_APPLICABLE** |
| Traceability derivation | 153 frozen rows; 10 partial/uncovered recorded; **103 verified by real evidence**; 0 failed |
| Local unsigned packaged smoke | **172/172 checks** across 14 scenarios incl. `normal` 9/9 and `normal-provider` 36/36 |
| Local packaged E2E + artifact profiles | E2E 15/15 real PASS; normal and E2E artifact profiles PASS |

### Standard-native CI gate — run `49999903988`, attempt 1 (both jobs success)

- **Workspace verification (job `154123403151`):**
  - Totals: **139 PASS, 0 FAIL, 18 NOT_RUN (0 blocking), 1 NOT_APPLICABLE**;
    manifest `gitHead=7fd29c3…`, `dirty=false`.
  - Frozen suites **71/71 + 30/30**; root unit/automation self-tests **41/41**;
    runtime-core **41/41**; skeleton-composition **30 pass / 1 Electron skip**
    (all 13 batch cases pass, including multi-call cases); runtime-host
    **37 pass / 1 Electron skip**.
  - Baseline and real conformance **46/46 each**; real integration **16/16**,
    including corrected INT-14 (BACKPRESSURE, resync, 0 gaps/dups,
    `osPipePauseCount` 0, `osWriteBackpressure` `NOT_CLAIMED`).
  - Security profiles: runtime-production **PASS** (101 files, 32 exclusions,
    18 allowances, 0 findings); shell-production **PASS** (48 files, 3
    exclusions, 135 allowances, 0 findings); secret hygiene **PASS** (38 files).
  - Traceability **PASS**: 153 rows, 10 partial/uncovered recorded, 103
    verified, 0 failed.
  - The 18 workspace-job `NOT_RUN` entries are non-blocking: the packaged E2E
    cases and `E2E-PACKAGED-APP` (no package in that job; exercised in the
    packaged job), the workspace-job artifact profile (same reason), and
    `SEC-REAL-PROVIDER-SMOKE`.
- **Packaged Windows E2E (job `154126611934`):**
  - Standard MSVC `14.44.35207` / Windows SDK `10.0.26100.0`; `prepare:native`
    rebuilt `drivelist`, `native-keymap`, `@theia/ffmpeg`, and `keytar` from
    source (`rebuilt dependencies successfully`); no prebuilt fallback, shim,
    or gate variable (`verify:no-gate-hacks` OK with all prebuilt/gate
    variables empty).
  - Both unsigned packages built from the same commit and hash-bound
    (`signed: false`, `builtFromSource: true`, `prebuiltFallback: false`).
  - `apps/ade test:unit` ran in CI and passed **38/38** (0 fail, 0 skipped).
  - Packaged smoke regression **172/172 checks** across all 14 scenarios including
    `normal` 9/9 and `normal-provider` 36/36.
  - Packaged verification **22 PASS, 0 FAIL, 1 NOT_RUN (0 blocking)**:
    `E2E-01..09` (9), `E2E-AUTO-01..05` (5), `E2E-AUTO-ARTIFACT` (1); security
    runtime-production 101 files / 0 findings, shell-production 54 files / 142
    classified allowances / 0 findings, secret hygiene 37 files; artifact
    profile **PASS** for the E2E package (variant `e2e`, 12,314 `app.asar`
    entries inspected, manifest hash-bound, no test runtime); traceability
    report PASS.
  - `SEC-REAL-PROVIDER-SMOKE` remains `NOT_RUN` in CI (`LIVE_PROVIDER_SMOKE=NOT_RUN`,
    no external credentials supplied to CI); live verification is recorded
    separately below.

### Live-provider smoke v2.1 (external provider, CI normal package)

- **Evidence:** `apps/ade/evidence/LIVE_PROVIDER_SMOKE_V2_1.json` — status
  **PASS**; SHA-256
  `7c13f1e283ec61af4b87d52e1997fcd814f5c45dc30437bec84565bd5f7f3cc5`.
- **Package identity:** normal unsigned CI package from run `49999903988`
  at `7fd29c3`; `Nova ADE.exe` SHA-256
  `81c697c0ec518d72dbc496e1be42bde6a9df6dbdffc1920bd951a81d77a1eccf`
  (matches CI `packaged-artifact.json`); production variant; no E2E surface or
  test runtime; real packaged sidecar; Automation API profile `read-only`
  (`controlMethodInvoked: false`); credentials entered by the human only in the
  application UI and stored in the OS keychain.
- **Primary scenario:** real provider streaming observed in the renderer;
  `read` proposal and bounded 15/15-byte projection; `write` proposal with
  proposal/base hashes; exactly one rendered approval request approved once
  through the UI; write executed exactly once; `run.completed` exactly once;
  `provider.failed`/`run.failed` zero; final assistant message exactly
  `LIVE_SMOKE_OK`; `smoke-output.txt` exactly 24 bytes
  (`NOVA-LIVE-9247\nWRITE_OK\n`, SHA-256 `bfe92cd5…76849`); input unchanged;
  A4 review opened with exact empty-before and two-line-after content.
- **Second scenario (batch-oriented):** multi-call batch as described above;
  each write had its own approval request and one execute; `smoke-a.txt`
  exactly 7 bytes `ALPHA-1` and `smoke-b.txt` exactly 6 bytes `BETA-1`
  (corrected prompt-derived expectation); one `run.completed`; final message
  exactly `BATCH_SMOKE_OK`; no same-path conflict.
- **Restart and persistence:** same user-data directory and read-only
  automation flag; provider remained configured; API-key field empty (password
  type, no secret visible in renderer); both run transcripts replayed with
  contiguous seqs `0..67`, zero duplicates/gaps, all 67 pre-restart rows
  unchanged (same ids/hashes); only a `runtime.restarted` row added at seq 67;
  no new run started automatically; read-only automation status/task/run/events
  answered; project files unchanged; secret scan clean across logs, Canon,
  blobs, provider-config, argv, renderer text, and evidence.

## CI package content hashes (from `packaged-artifact.json`)

| Item | Normal (`production`) | Designated E2E (`e2e`) |
|---|---|---|
| `Nova ADE.exe` SHA-256 | `81c697c0ec518d72dbc496e1be42bde6a9df6dbdffc1920bd951a81d77a1eccf` | `f6456a24339ed93c2cf36fdd25844e67f3ba254a6493c428195f016bb801f7a9` |
| Executable bytes | 249,978,368 | 249,978,368 |
| `resources/app.asar` SHA-256 | `814db689754e30a0f2c19f4ab964c36234600c3c8f749dc70eb98c45bff25ed1` | `6eaaee90801b859a70bc6281a5fae0cefea3e754f53e2fe05dbf214eb1e73c90` |
| `app.asar` bytes | 156,357,620 | 156,375,255 |
| `resources/runtime/manifest.json` SHA-256 | `09650ad92655470a0183005cfc7209bb8c13dc09e75ba1fcba63a61d108f515a` | `2545e91240ab687b73c1e25e749cdf51f9ebda56acba3804203ef923f865411a` |
| Staged sidecar SHA-256 | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` |
| Staged composition SHA-256 | `7330dd0bb079a54d648fa9d90696eb82e460a4089e64fa4ae2481fdc11aa1250` | `3b89f4608f90efe6be0bed170eff748eddea03d69332ee8fc6f545fbaf62cc9c` |
| Variant | `production` | `e2e` |
| Signed / built from source / prebuilt fallback | `false` / `true` / `false` | `false` / `true` / `false` |

Private workflow artifacts (7-day package retention, private run only):

| Artifact | ID | Size |
|---|---|---|
| `nova-ade-normal-unsigned-package` | `17092142849` | 216,031,100 B |
| `nova-ade-e2e-unsigned-package` | `17092321137` | 216,037,993 B |
| `walking-skeleton-verification` (workspace evidence) | `17092020247` | 174,829 B |
| `packaged-e2e-evidence` | `17091457970` | 15,289 B |

The normal package archive downloaded for the live smoke was verified as
216,031,100 bytes, zip SHA-256
`2a81e91c322aad944b36e0c7fe0c7f0b3a3dbc983ecbab3244527a434b4fa4b8`;
its extracted `Nova ADE.exe` matched the CI normal hash above. The normal
package hashes were also re-verified against the extracted manifest before the
live smoke (runtime manifest SHA-256
`09650ad92655470a0183005cfc7209bb8c13dc09e75ba1fcba63a61d108f515a`,
`app.asar` SHA-256
`814db689754e30a0f2c19f4ab964c36234600c3c8f749dc70eb98c45bff25ed1`).

## Accepted non-claims

This release does **not** claim any of the following:

- **No MCP yet.** The Automation API is the canonical local surface and is
  MCP-agnostic; no MCP server is implemented or shipped.
- **No signing, installer, or auto-update.** Artifacts are unsigned unpacked
  Windows packages kept as private CI artifacts; no signing, installer,
  auto-update, public release, or public artifacts are produced.
- **No power-loss durability claim.** Windows directory durability is reported
  honestly as `unsupported_platform`; no power-loss guarantee is claimed.
- **No multi-task/worktrees orchestration.** One project, one task, sequential
  runs; no multi-task orchestration or git worktree feature is claimed.
- **No Browser preview.**
- **No agent bash.** The agent tool surface is exactly `read`, `write`, and
  `edit`; the user terminal is separate and not connected to agent execution.
- **No external-provider verification beyond this smoke.** The only
  external-provider evidence is the single live smoke on the CI normal package
  above; `SEC-REAL-PROVIDER-SMOKE` remains `NOT_RUN` in CI and no broader
  provider/matrix compatibility claim is made.

## Evidence locations

- Private workflow run and artifacts:
  <https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/49999903988>
- Consolidated local/CI verification and hashes:
  `docs/integration/PROVIDER_ENABLEMENT_CI.md`
- Live-provider smoke protocol and erratum:
  `docs/integration/SMOKE_PROTOCOL.md`
- Sanitized live-provider evidence:
  `apps/ade/evidence/LIVE_PROVIDER_SMOKE_V2_1.json`
  (SHA-256 `7c13f1e283ec61af4b87d52e1997fcd814f5c45dc30437bec84565bd5f7f3cc5`)
- Real provider design and offline/CI evidence:
  `docs/integration/REAL_PROVIDER.md`,
  `apps/ade/evidence/real-provider-offline.json`,
  `apps/ade/evidence/real-provider-ci.json`
- Provider tool-call batches: `docs/integration/PROVIDER_TOOL_BATCHES.md`
- Automation API: `docs/integration/AUTOMATION_API.md`
- Earlier baseline release notes and capabilities:
  `walking-skeleton-v0.1.0` at `26a725305874734c047814d5bd5ff18aa32ceee8`.
