# NOVAADE Release Notes — Offline Walking Skeleton 0.1.0

## Release identity

| Field | Value |
|---|---|
| Release name | **Offline Walking Skeleton 0.1.0** |
| Release tag | `walking-skeleton-v0.1.0` |
| Repository | `abderrahimebenmessahel/nova-ade-ci` (**private**) |
| Branch verified by CI | `task/product-loop-integration` |
| **Exact CI-tested commit** | `c81fbd2ed6b76b61100050af92f8560e0d3d077e` |
| Workflow | **Walking skeleton verification** |
| **Workflow run** | [49749283565](https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/49749283565), attempt **1**, event `workflow_dispatch` |
| Run conclusion | **success** (both jobs) |
| Job 1 | Workspace verification — success (`153256409540`) |
| Job 2 | Packaged Windows E2E (final integrated app) — success (`153259231202`) |
| Host toolchain | Windows runner, Node `22.24.0`, npm `10.9.9`, MSVC `14.44.35207`, Windows SDK `10.0.26100.0`, Electron `45.4.1` |
| Product Loop source gate | `70c23c9869942855cad62514b0ca325859d13871` |
| Evidence / docs tip | `e3e94cc77471e4529106ba1a768a3d809efda120` |

This release is the accepted offline walking-skeleton baseline. It merges
`task/product-loop-integration` into `main` with history preserved (no
fast-forward squash, no rewritten branches). The release-notes file is a
documentation-only addition; the product source tree at the tag is identical to
the tree at the CI-tested commit `c81fbd2ed6b76b61100050af92f8560e0d3d077e`.

### Source-identity check

- `70c23c9..e3e94cc` contains **only** documentation, reports and generated
  evidence: `docs/integration/PRODUCT_LOOP.md`, `apps/ade/evidence/**`, and
  `artifacts/verification/**`.
- `e3e94cc..c81fbd2` is **not** a product change. It changes only the CI and
  verification harness:
  - `.github/workflows/walking-skeleton-verification.yml`
  - `apps/ade/scripts/packaged-smoke.mjs`
  - `apps/ade/scripts/verify-unsigned.mjs`
  - `packages/verification/src/e2e.ts`
  - `packages/verification/src/performance.ts`
  - `packages/verification/src/powershell.ts` (new helper)

  These commits build and bind both unsigned packages in the packaged job, add
  the shell unit + real-sidecar test step, prefer PowerShell 7 with a clean
  Windows PowerShell 5.1 module-path fallback for Authenticode/CIM probes, and
  parse both quoted and unquoted OS command-line argument values in the smoke
  probe. No product source, runtime behavior, wire schema, contract, or
  assertion semantics were changed or relaxed.

## Product capabilities demonstrated

- **Packaged Windows desktop shell over the real composed runtime.** The
  unsigned Electron/Theia application launches, starts the real A3 sidecar over
  JSON-RPC stdio, and runs the real A1–A4 composition; durable events originate
  from the sidecar PID, never the shell backend.
- **Sidecar-hosted agent driver.** In the designated E2E package, the real A1
  `runAgentLoop` runs inside the real sidecar with the explicit deterministic
  local provider: composer-submitted prompt → policy-approved `read` → bounded
  tool-result projection → proposed `write` → user approval → exactly one
  execution → resumed turn → final `provider.message_completed` and exactly
  one `run.completed` → A4 Monaco review with exact pre/post images and hashes.
- **Frozen command/event semantics.** Existing commands only (`task.start`,
  `run.cancel`, `tool.decide`, `tool.execute`, `tool.reconcile`); no new
  command/event types, no wire/schema change (contracts `2.0.0`, RPC `2.0`,
  Canon `2.0.0`).
- **Cancellation, racing and recovery semantics.** Single-use approval bound to
  exact `proposalHash`, stale-base rejection, cancel/complete races, crash
  matrix (before `tool.started`, after `tool.started`, after rename),
  reconciliation/re-entry, torn-Canon repair, lease fencing, seq continuity and
  exact replay, bounded subscriber queue BACKPRESSURE with `resync`.
- **Normal build has no provider.** The normal package reports “Provider not
  configured”, disables the composer and Send, passes no `--provider` in sidecar
  argv, contains no E2E control surface (`__novaadeE2E`), no in-process model
  loop and no old test runtime.
- **Designated E2E build is gated.** The E2E package uses the separate
  `src/index.e2e.ts` composition bundle with the deterministic local provider
  and the E2E-only control surface; it is built and exercised separately from
  the normal package.
- **Standard-toolchain native build and unsigned packaging.** Native addons
  were compiled from source with MSVC/Windows SDK with prebuilt fallbacks
  rejected; both packages were produced unsigned (`Authenticode: NotSigned`).

## Test totals (from workflow run 49749283565)

| Check | Result |
|---|---|
| Workspace typecheck | 14/14 workspaces PASS |
| Frozen contract main suite | **71/71** PASS (0 fail, 0 skipped) |
| Frozen contract adversarial suite | **30/30** PASS (0 fail, 0 skipped) |
| Baseline conformance (`CONF-BASE`, frozen reference) | **46/46** PASS |
| Real conformance (`CONF-REAL`, real composition) | **46/46** PASS |
| Real integration (`REAL:INT-01..INT-16`) | **16/16** PASS |
| Corrected INT-14 (real paced subscriber, BACKPRESSURE + exact resync) | PASS |
| A6 unit tests | **25/25** PASS |
| Workspace verification matrix summary | **139 PASS, 0 FAIL, 12 NOT_RUN (0 blocking), 1 NOT_APPLICABLE** |
| Shell unit + real-sidecar tests (packaged job) | **31/31** PASS |
| Packaged E2E catalog (`REAL:E2E-01..E2E-09`) | **9/9** PASS |
| Packaged smoke scenarios (13 scenarios: launch, loop, loop-cancel, approval, sequential, cancel, stale, restart, sidecar, race, replay, terminal, normal) | **143 check records: 136/136 scored checks PASS, 0 FAIL, 7 informational records all ok** |
| Packaged verification/security scan | **16 PASS, 0 FAIL, 1 NOT_RUN (0 blocking), 0 NOT_APPLICABLE** |
| Blocking `NOT_RUN` | **0** |

Non-blocking `NOT_RUN` entries are the verify-job packaged E2E cases (no app in
that job — exercised by the packaged job instead), the verify-job artifact
profile (same reason), and `SEC-REAL-PROVIDER-SMOKE` (accepted non-claim below).

## Normal vs designated E2E packages

Both packages were built from the same commit `c81fbd2ed6b76b61100050af92f8560e0d3d077e`
on the standard toolchain, unsigned, from source, with no prebuilt fallback.
They are **private workflow artifacts**, not public release assets.

- **Normal package** — `build:prod` / `package:win`, runtime variant
  `production`, built from the normal composition bundle with no deterministic
  provider, no E2E control surface and no test runtime. Used for normal-build
  provider-gating and package-content checks. Uploaded as
  `nova-ade-normal-unsigned-package`.
- **Designated E2E package** — `build:e2e` / `package:win`, runtime variant
  `e2e`, built from the separate E2E composition bundle with the deterministic
  local provider factory and the gated E2E-only control surface. Used for the
  packaged smoke scenarios, the 9/9 packaged E2E catalog and the artifact
  security profile. Uploaded as `nova-ade-e2e-unsigned-package`.

### Content hashes (from `packaged-artifact.json`)

| Item | Normal (`production`) | Designated E2E (`e2e`) |
|---|---|---|
| `Nova ADE.exe` SHA-256 | `cb832758630b55858503b6bd3bdd32cb96ac145186dd868fb1829723ba5bb3a6` | `ce063c041c03f3e9a8ab4701c0642cc7af415cf8a100da9b3bed930528519c7d` |
| Executable bytes | 249,978,368 | 249,978,368 |
| `resources/app.asar` SHA-256 | `e9c587ed15116e823ced960406e970bcce05fdaf62a70301c65684ffd0756353` | `7e8c80ad9a6d69993c7d95904ab2ac303763ae32b5d988de7631c6daa4f6e7d2` |
| `app.asar` bytes | 156,280,893 | 156,294,326 |
| `resources/runtime/manifest.json` SHA-256 | `0abcaf871082dee7243871f694930b8db8216b4d12342c316ece2901685acea9` | `3a6a4274f7b703339e9197d4dc5f2d7adae2c1796ef299baf716979a2399f002` |
| Staged sidecar SHA-256 | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` |
| Staged composition SHA-256 | `b65dfeb04ef40fafaa9cdf4358d7941f260ddc8fbbca5e8ccca2b9c8c5e08cf2` | `18b925b26d8c098999a2e408193933c4e4faec29d721a058173bded344aeae7e` |
| Variant | `production` | `e2e` |
| Signed / built from source / prebuilt fallback | `false` / `true` / `false` | `false` / `true` / `false` |

### Private GitHub artifact archive digests

| Artifact | Artifact ID | Zip SHA-256 | Size |
|---|---|---|---|
| `nova-ade-normal-unsigned-package` | `16977495283` | `0ef0ed4724b49184d47b5709fc6652561b273aeb85b209ca2652d583eb4fd21c` | 216,001,644 B |
| `nova-ade-e2e-unsigned-package` | `16976113468` | `7fc4eeefc17b0e62248559595bae5837b0376124e31990c59cf70710d2f28b71` | 216,006,117 B |
| `walking-skeleton-verification` (evidence) | `16976148384` | `74aadbca21432e8794cce1eadf09287f075b0da78f344bd3fa0300f3d2eef552` | 173,889 B |
| `packaged-e2e-evidence` (evidence) | `16977470111` | `de9b21ab8b612e0b947bbd537765ac95461fad17d78652d79599c52b203249ed` | 13,179 B |

All four artifacts are attached to the private workflow run only (no public
release, no public attachments). Package artifacts use the configured 7-day
retention; evidence artifacts use 90-day retention.

## Security and packaging evidence

- **Unsigned by design.** `verify:unsigned` and the packaged smoke
  `authenticode NotSigned` check passed; Authenticode status is `NotSigned` and
  no signing configuration was enabled. No signing, installer, auto-update or
  public release was produced.
- **Built from source.** Gate/prebuilt environment variables were empty,
  `verify:no-gate-hacks` passed, and the native toolchain check reported MSVC
  `14.44.35207` + Windows SDK `10.0.26100.0` with “no prebuilt fallback”.
  Native addons (`drivelist`, `native-keymap`, `@theia/ffmpeg`, `keytar`) were
  compiled from source on the runner.
- **Security profiles (workspace job):** runtime production profile scanned 100
  files in 9 production packages (31 documented exclusions), 0 findings; shell
  production profile scanned 42 files under `apps/ade` (113 classified
  allowances, 3 documented exclusions), 0 findings; secret-hygiene scan passed
  (34 files).
- **Packaged artifact scan:** runtime production 100 files, 0 findings; shell
  production 48 files (120 classified allowances, 12 documented exclusions), 0
  findings; secret-hygiene scan passed (33 files); artifact profile **PASS** —
  executable, `app.asar`, runtime manifest, staged sidecar and staged
  composition hash-bound and matching the manifest, 12,314 `app.asar` entries
  inspected, staged runtime files present, no test runtime, no in-process model
  loop, 0 findings.
- **Provenance of manifests:** the workspace verification manifest records
  `gitHead: c81fbd2…`, `dirty: false`. The packaged scan manifest records
  `gitHead: c81fbd2…`, `dirty: true` because packaged smoke wrote generated
  evidence files under `apps/ade/evidence` before the scan; the checkout was at
  `c81fbd2` and no product source was edited.

## Accepted non-claims

This release does **not** claim any of the following:

- **No external provider smoke.** `SEC-REAL-PROVIDER-SMOKE` is `NOT_RUN`
  (non-blocking): no externally supplied provider credentials/adapter; the
  deterministic local provider is the only model path exercised.
- **No configured provider in the normal app.** The normal package has no
  provider configuration, default endpoint, environment credential fallback or
  `--provider` argument; its composer is intentionally gated by “Provider not
  configured”.
- **No signing, installer, auto-update, or public release.** Artifacts are
  unsigned unpacked Windows packages kept as private CI artifacts. The
  repository stays private and no E2E package is attached to a public release.
- **No full ZCode parity.**
- **No Windows power-loss durability claim.** Windows directory durability is
  reported honestly as `unsupported_platform`; no power-loss guarantee is
  claimed.
- **No Browser preview, MCP, multi-task/worktree orchestration, or agent bash.**
  The agent tool surface in the verified build is exactly `read`, `write`, and
  `edit`.

## Evidence locations

- Private workflow run and artifacts:
  <https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/49749283565>
- Checked-in evidence at the evidence/docs tip `e3e94cc`:
  `artifacts/verification/manifest.json`, `artifacts/verification/summary.md`,
  `artifacts/verification/security.json`, `artifacts/verification/traceability.json`,
  `artifacts/verification/performance*.json`, and `apps/ade/evidence/**`.
- Product-loop design and results: `docs/integration/PRODUCT_LOOP.md`.
