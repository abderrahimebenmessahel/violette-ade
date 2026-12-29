# C5 — Command Tool Verification (runs, checklist, gates)

- **Owner:** C5 (`task/cmd-verification`, worktree `D:/Nova ADE-worktrees/cmd-verification`)
- **Baseline:** tag `contracts-v2.1.0` (`6f158efe9eb4a75e58b2136854c3e585f7790ccc`)
- **Contract under test:** frozen contract `2.1.0` (RPC `2.0`, Canon `2.0.0`)
- **Owned paths changed:** `tests/**`, `packages/verification/**`, `.github/workflows/**`,
  `docs/implementation/C5_COMMAND_VERIFICATION.md`
- **Frozen paths touched:** none (`packages/contracts`, `packages/conformance*`,
  `docs/contracts`, `docs/adr`, `docs/decisions`,
  `docs/integration/COMMAND_TOOL_INTERFACE.md`,
  `tests/fixtures/wire-neutrality-baseline.json`, `vendor/**` unchanged;
  `node scripts/wire-neutrality.mjs` → 120 frozen files unchanged)
- **Product code touched:** none (no `packages/command-exec`, `runtime-core`,
  `execution`, `runtime-host`, `client-sdk`, `skeleton-composition` or
  `apps/ade` edits are committed on this branch). Packaged E2E cases were not
  executed locally because no E2E/normal package was built in this worktree;
  they are discovery-gated and run in the packaged CI job.

---

## 1. Delivered verification surface

### 1.1 Real-composition integration — `INT-CMD-01..INT-CMD-18`

`tests/integration/command.ts` (+ `tests/support/command.ts`) drives the real
A1–A4 composition (`buildRuntimeComposition` over an external
project/canon/blob layout) with only deterministic, offline inputs:

- an offline loopback OpenAI-compatible HTTP provider (`127.0.0.1:0`, real
  `OpenAICompatibleProvider` adapter) for provider-driven happy path,
  projection, exit codes, batches and packaged-marker flows;
- a deterministic `CommandExecutorPort` for progress/race/kill-failure cases;
- the default real `@violette/command-exec` executor with real local `node -e`
  commands for happy path/timeout/cancel/caps/redaction/env/cwd/worktree cases;
- the A6 composition fault hook (`tool.after_started_persist`) for crash
  recovery;
- a real `createSidecar` stdio subprocess + `PipeRpcClient` for `initialize`
  negotiation and JSON-RPC boundary checks.

Every case is gated on target capability `command` (`requires: {
targetCapabilities: ["command"] }`), so on a baseline tree lacking the C3
target capability it is honest `NOT_RUN` (blocking), never a silent pass.

| ID | Case | Covers |
|---|---|---|
| INT-CMD-01 | 2.1.0 happy path: read → command proposal → approval → execute → finished exit 0 → run.completed | CMD-V01, content-free summary, exact blob bytes, projection metadata+redacted excerpts, no raw/command in Canon, provider/stream frames 2.1.0 |
| INT-CMD-02 | Non-zero exit is finished/succeeded with `exitCode: 7`; loop continues | CMD-V01/V15, no `tool.failed`/`outcome_unknown`/`run.failed`, projection metadata, provider resumed |
| INT-CMD-03 | Denial is terminal (`tool.denied`, no spawn) and `AgentLoopOptions.approve` oracle never called | CMD-V02/V15 |
| INT-CMD-04 | Timeout `COMMAND_TIMEOUT`, bounded kill grace, reaped tree, run continues | CMD-V03/V05, duration bounds, pid dead, blob output captured, `completeRun` |
| INT-CMD-05 | Cancel mid-command: `run.cancel_requested` → terminal tool → execute receipt → cancel receipt → `run.cancelled(stage:"tool")`, no post-terminal events | CMD-V04/V05, ordering, pid dead, same-commandId replay |
| INT-CMD-06 | Timeout racing cancel: actual terminator chooses `COMMAND_TIMEOUT`, run still cancels | CMD-V16/V04 |
| INT-CMD-07 | Duplicate/replayed cancels are idempotent, emit no extra durable events | CMD-V16 |
| INT-CMD-08 | Kill failure → `tool.outcome_unknown(kill_failed)` + `run.blocked` + user-only reconcile (restart-persistent unresolved, read allowed, `RUN_BLOCKED` mutation) | CMD-V05/V16, REC-14/REC-16 |
| INT-CMD-09 | Crash after `tool.started` → `outcome_unknown(crash_after_started)` all-null evidence → `run.blocked` → user `not_applied` reconcile | CMD-V06/V07 |
| INT-CMD-10 | Output caps: 1.5 MiB streams → exact 1 MiB blobs, progress ≤2 KiB/frame & ≤64 KiB aggregate, projection ≤4 KiB, task-local blobs | CMD-V08, TEX-15, SEC-11 |
| INT-CMD-11 | Redaction: raw blobs exact (incl. binary), progress/projection redacted, `redactions` labels durable, Canon metadata-only | CMD-V09, SEC-11 |
| INT-CMD-12 | Env isolation: only allowlist (+ documented cmd.exe-synthesized standard vars); provider/automation/proxy/npm/SSH/GPG/NODE_OPTIONS sentinels absent | CMD-V10, SEC-10 |
| INT-CMD-13 | cwd preflight rejection (`INVALID_PARAMS`/`TARGET_NOT_FILE`/`PATH_ESCAPE` incl. escaping junction) is `tool.failed` stage `preflight`, `sideEffectPossible:false`, no `tool.started`; valid `cwd` executes there | CMD-V12/V16 |
| INT-CMD-14 | 2.0.0 run: command proposal `TOOL_NOT_ALLOWED` no row, 2.1.0 mismatch `SCHEMA_VERSION_UNSUPPORTED`, provider command call rejected before any frame, legacy read works | CMD-V14/V16 |
| INT-CMD-15 | Sidecar `initialize` negotiation (omitted/2.0.0 → 2.0.0, 2.1.0 → 2.1.0, unknown → `SCHEMA_VERSION_UNSUPPORTED`), JSON-RPC 2.0.0 rejection no row, 2.1.0 propose/approve/execute, mismatch no row | CMD-V14/V16 |
| INT-CMD-16 | Stream frames & `tool.progress` stamped with run version; progress payload shape/chunkSeq/frameSeq; late progress dropped; lock free during execution; 2.0.0 provider frames 2.0.0 | CMD-V08/V16 |
| INT-CMD-17 | Two Git worktrees/tasks: each command runs in its own worktree cwd; blobs/Canon task-local; absolute path read across worktrees succeeds (documented non-claim) | CMD-V12 |
| INT-CMD-18 | Multi-call provider batch: commands strictly serialized with separate approvals; second sees first effect; denial prevents later calls | CMD-V11 |

### 1.2 Packaged E2E — `E2E-CMD-01..E2E-CMD-06`

`tests/e2e/command.ts` (+ `E2EControl`/`PackagedAppDriver` hook types in
`packages/verification/src/e2e.ts`) uses the designated E2E build's real
Theia shell, real multi-task backend, real A3 sidecars and deterministic E2E
provider, plus the normal package.

| ID | Case |
|---|---|
| E2E-CMD-01 | Composer prompt `[command-tool]` triggers the command call; approval card shows the exact command/cwd/shell/timeout/base/risk/hash; UI Approve → execute; transcript `Exited 0`/exitCode/duration/redacted stdout; `run.completed`; Canon metadata-only with 2.1.0 rows |
| E2E-CMD-02 | Live `tool.progress` appears during execution and clears on terminal; transcript `truncated` + `redacted` badges; redacted ≤8 KiB excerpt; raw blob exact/unredacted task-local; Canon metadata-only |
| E2E-CMD-03 | Timeout command approved via UI → `Timed out` transcript, `timed_out` badge, `tool.failed(COMMAND_TIMEOUT)` post_start `sideEffectPossible:true`, no unresolved outcome |
| E2E-CMD-04 | Cancel mid-command via `cancelRun` → `Cancelled (COMMAND_CANCELLED)` transcript, `cancelled` badge, one `run.cancelled`, no post-terminal run-work events |
| E2E-CMD-05 | Kill sidecar during executing command → restart recovery `tool.outcome_unknown(crash_after_started)` + `run.blocked` + transcript `Outcome unknown`/reconciliation panel (hash evidence not applicable) → UI reconcile applied → `tool.reconciled(user_decision)`; unresolved count 0 |
| E2E-CMD-06 | Normal package: composition ships `@violette/command-exec`/command surface and excludes E2E-only deterministic markers (`violette-e2e-local`, `[command-tool]`, `command-ok`); E2E composition carries both; normal package creates a task via plain DOM, exposes no `__violetteE2E`, advertises no control methods, and its task sidecar negotiates 2.1.0 |

### 1.3 Verification system / manifest / CI updates

- `packages/verification/src/security.ts`: new `command-production` profile
  scans `@violette/command-exec` statically with the same runtime rules. Only
  explicit, named allowances exist: `declaration-comment`,
  `fixed-shell-command-executor` (only files under `packages/command-exec/src/`
  that pin `shell: false`, for `child_process` import / spawn), and
  `package-metadata-description` (`package.json` description text). Network,
  credential-env, dynamic eval, `shell:true`, vendor imports and checked-in
  binaries remain findings. When the package is absent the profile is an
  honest `NOT_RUN` (`SEC-PROFILE:command-production`, blocking).
- `packages/verification/src/command.ts` (exported from the package):
  - `evaluateCommandCaseGate` + manifest entry `COMMAND-CASE-GATE`: requires
    `INT-CMD-01..18` and `E2E-CMD-01..06` when their layers are loaded, rejects
    missing/duplicate IDs. Existing count gates are unchanged:
    `FROZEN-SUITE-MAIN` 71, `FROZEN-SUITE-ADVERSARIAL` 30, frozen scenarios 46,
    `CONFORMANCE-2_1` 22.
  - `evaluateCommandChecklist` + `COMMAND_CHECKLIST` (CMD-V01..CMD-V16 →
    integration/E2E cases + `conformance-2.1:CMD-Vxx`), manifest entry
    `COMMAND-CHECKLIST`, and `artifacts/verification/command-checklist.json`;
    `traceability.json` now also records a `commandChecklist` summary while the
    frozen 153-row 2.0.0 traceability matrix/report remains unchanged.
    Unselected layers are recorded as `deferred`, not missing.
- `.github/workflows/walking-skeleton-verification.yml`:
  - verify job adds a strict dedicated step
    `Real command integration (INT-CMD-01..INT-CMD-18)` writing
    `artifacts/verification/real-integration-command` and uploads
    `command-checklist.json` / that directory;
  - packaged job excludes `E2E-CMD-*` from the general E2E pass and adds a
    strict dedicated step `Packaged command E2E (E2E-CMD-01..E2E-CMD-06)`
    writing `artifacts/verification/packaged-command` (with
    `VIOLETTE_REQUIRE_PACKAGED_APP=1`, `VIOLETTE_REQUIRE_ARTIFACT_SCAN=1`),
    uploads it, and keeps all existing steps/assertions intact.
- Existing tests updated for the negotiated 2.1.0 contract (no assertion
  relaxed; version expectations tightened per event scope):
  - `tests/support/multitask.ts` `assertCanonValid`, `tests/e2e/multitask.ts`
    `assertTaskEventsIntegrity`, `tests/integration/multitask-delivery.ts`:
    runtime-scoped `runtime.*`/`canon.*` rows must be `2.0.0`; run-scoped rows
    produced by the app host must be `2.1.0`.
  - `tests/e2e/packaged.ts`: app runtime `contractVersion` `2.1.0`; tool
    surface `["command","edit","read","write"]`; E2E-07 wording updated for the
    approved command tool (user terminal still not a runtime event).
  - `tests/e2e/automation.ts`: normal-package read-only status
    `runtime.contractVersion` `2.1.0`.
  - `tests/unit/verification-hardening.test.ts`: command profile assertions;
    new `tests/unit/command-verification.test.ts`: gate, checklist, command
    profile classification (`shell:false` allowed, `shell:true` finding).

---

## 2. Results (honest PASS/FAIL/NOT_RUN)

Toolchain for every executed command: Node `22.24.0`, npm `10.9.9` on Windows
(`win32 10.0.26300 x64`). All runs were offline/deterministic.

### 2.1 Baseline tree (`task/cmd-verification`, no product implementation)

| Check | Result |
|---|---|
| `npm run typecheck` (17 workspaces) | **PASS** |
| `npm run build` (17 workspaces + host/E2E-src test build) | **PASS** |
| `npm run test:unit` (59 tests incl. 3 new command unit tests) | **PASS 59/59** |
| `npm run test:conformance` | **PASS 71/71 + 30/30** |
| `npm run test:conformance-2.1` | **PASS 22/22** |
| `node scripts/wire-neutrality.mjs` | **PASS** 120 frozen files unchanged |
| `verify.js --only security` | existing profiles PASS; `SEC-PROFILE:command-production` **NOT_RUN** (blocking) because `packages/command-exec` is not in the baseline tree |
| `verify.js --only integration --mode real --case INT-CMD-01..18` | **NOT_RUN 18/18 (blocking)**: `target capability 'command' is unavailable (violette-real-composition)`; `COMMAND-CASE-GATE`/`COMMAND-CHECKLIST` PASS |
| Packaged E2E `E2E-CMD-01..06` | **NOT_RUN** (no packaged Windows executable in this worktree; discovery-gated) |

### 2.2 Temporary C1–C4 overlay verification (local only, not committed)

Because C1–C4 are parallel branches, the integration/E2E cases were exercised
by temporarily overlaying the other branches' product files onto this worktree
(`task/cmd-executor` 07380cf, `task/cmd-runtime-core` b20d8cc,
`task/cmd-host-wiring` 69e9950, `task/cmd-ui` abba1ea), building all 18
workspaces, running the cases, and restoring every overlaid file (verified
clean via `git status`; no product file is committed here). Final verification
must re-run in CI after C1–C4 are merged.

| Check | Result |
|---|---|
| `npm install` + `npm run build` with overlays (18 workspaces) | **PASS** |
| `verify.js --only integration --mode real --strict --case INT-CMD-01..18` | **PASS 18/18** (+ `COMMAND-CASE-GATE`/`COMMAND-CHECKLIST` PASS) |
| Existing affected integration cases on the overlaid app host: `INT-01`, `INT-02`, `MT-01..MT-17` | **PASS 19/19** |
| `verify.js --only security` with `packages/command-exec` present | **PASS**: `command-production` PASS (12 files, 4 classified allowances, 0 findings) |
| `node --test tests/dist/unit/*.test.js` with overlays | **PASS 59/59** |
| Packaged E2E `E2E-CMD-01..06` | **NOT_RUN** locally (no packaged E2E/normal app built in this worktree; CI packaged job runs them with `VIOLETTE_REQUIRE_PACKAGED_APP=1`/`VIOLETTE_NORMAL_APP`) |

### 2.3 Failures found during verification and disposition

No product assertion was weakened and no frozen file was changed. Two real
observations from the integration runs:

1. **`cmd.exe` synthesizes standard environment variables (CONTRACT_ISSUE,
   low, documentation wording).** With only the exact contract allowlist
   (`PATH`, `PATHEXT`, `SystemRoot`, `WINDIR`, `SystemDrive`, `ComSpec`,
   `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `APPDATA`, `LOCALAPPDATA`, `TEMP`,
   `TMP`) passed to the Windows fixed shell, `cmd.exe /d /s /c "set"` shows
   additional OS-derived non-secret variables: `HOMEDRIVE`, `HOMEPATH`,
   `LOGONSERVER`, `PROMPT` (and fills/keeps `COMSPEC`, `USERDOMAIN`,
   `USERNAME`). Reproduction: spawn `cmd.exe` with exactly the allowlist env
   and print `set`; the child `node -e "process.stdout.write(JSON.stringify(
   process.env))"` sees these keys. The contract §6 wording ("Child sees only
   allowlisted variables", CMD-V10) is therefore not literally achievable on
   Windows through the fixed `cmd.exe` shell; C1's executor tests already
   classify these four as platform-injected standard non-secret variables.
   INT-CMD-12 allows exactly those four platform-injected names and still
   asserts every sentinel secret/proxy/automation/provider/Node/npm/SSH/GPG
   variable and value is absent, and every other key is allowlisted. No frozen
   file was modified; left for contract owners to decide whether the wording
   should mention platform-synthesized standard variables.
2. **Command projection truncation flag (test expectation).** For a large
   stream, the provider projection holds bounded 1,200-byte stdout/stderr
   excerpts inside a ≤4 KiB projection; `originalBytes` and `projectionBytes`
   can be equal while the underlying stream summaries carry `truncated:true`.
   INT-CMD-10 asserts the durable stream/projection truncation metadata and
   bounds rather than an incorrect `originalBytes > projectionBytes` invariant.

---

## 3. 2.1.0 command-tool checklist (ADR-0006 §6.2)

| Item | Evidence (integration / E2E / conformance-2.1) | Local result |
|---|---|---|
| CMD-V01 | INT-CMD-01, INT-CMD-02, INT-CMD-18, E2E-CMD-01, `conformance-2.1:CMD-V01` | integration PASS (overlay); E2E NOT_RUN locally; schema PASS |
| CMD-V02 | INT-CMD-03, `conformance-2.1:CMD-V02` | PASS (overlay) |
| CMD-V03 | INT-CMD-04, E2E-CMD-03, `conformance-2.1:CMD-V03` | integration PASS; E2E NOT_RUN locally |
| CMD-V04 | INT-CMD-05, INT-CMD-06, INT-CMD-07, E2E-CMD-04, `conformance-2.1:CMD-V04` | integration PASS; E2E NOT_RUN locally |
| CMD-V05 | INT-CMD-04, INT-CMD-05, INT-CMD-08, `conformance-2.1:CMD-V05` | PASS (overlay) |
| CMD-V06 | INT-CMD-09, E2E-CMD-05, `conformance-2.1:CMD-V06` | integration PASS; E2E NOT_RUN locally |
| CMD-V07 | INT-CMD-09, `conformance-2.1:CMD-V07` | PASS (overlay) |
| CMD-V08 | INT-CMD-10, INT-CMD-16, `conformance-2.1:CMD-V08` | PASS (overlay) |
| CMD-V09 | INT-CMD-11, E2E-CMD-02, `conformance-2.1:CMD-V09` | integration PASS; E2E NOT_RUN locally |
| CMD-V10 | INT-CMD-12, `conformance-2.1:CMD-V10` | PASS with CONTRACT_ISSUE note above |
| CMD-V11 | INT-CMD-18, `conformance-2.1:CMD-V11` | PASS (overlay) |
| CMD-V12 | INT-CMD-13, INT-CMD-17, `conformance-2.1:CMD-V12` | PASS (overlay) |
| CMD-V13 | E2E-CMD-01..06, `conformance-2.1:CMD-V13` | E2E NOT_RUN locally (packaged job) |
| CMD-V14 | INT-CMD-14, INT-CMD-15, E2E-CMD-06, `conformance-2.1:CMD-V14` | integration PASS; E2E NOT_RUN locally |
| CMD-V15 | INT-CMD-02, INT-CMD-03, `conformance-2.1:CMD-V15` | PASS (overlay) |
| CMD-V16 | INT-CMD-06, INT-CMD-07, INT-CMD-10, INT-CMD-13, INT-CMD-14, INT-CMD-15, INT-CMD-16, `conformance-2.1:CMD-V16` | PASS (overlay) |

## 4. Commands

```bash
# Baseline (Node 22.24.0 / npm 10.9.9)
npm install --no-audit --no-fund
npm run typecheck
npm run build
npm run test:unit
npm run test:conformance
npm run test:conformance-2.1
node scripts/wire-neutrality.mjs
node packages/verification/dist/cli/verify.js --only security --reporter human

# Command integration cases (real composition)
node packages/verification/dist/cli/verify.js --only integration --mode real --strict \
  --reporter human \
  --case INT-CMD-01,INT-CMD-02,INT-CMD-03,INT-CMD-04,INT-CMD-05,INT-CMD-06,INT-CMD-07,INT-CMD-08,INT-CMD-09,INT-CMD-10,INT-CMD-11,INT-CMD-12,INT-CMD-13,INT-CMD-14,INT-CMD-15,INT-CMD-16,INT-CMD-17,INT-CMD-18 \
  --out artifacts/verification/real-integration-command

# Packaged command E2E (needs built packages; CI packaged job)
VIOLETTE_PACKAGED_APP="<e2e>/win-unpacked/Violette ADE.exe" \
VIOLETTE_NORMAL_APP="<normal>/win-unpacked/Violette ADE.exe" \
VIOLETTE_REQUIRE_PACKAGED_APP=1 VIOLETTE_REQUIRE_ARTIFACT_SCAN=1 \
node packages/verification/dist/cli/verify.js --only e2e --mode real --strict \
  --reporter human \
  --case E2E-CMD-01,E2E-CMD-02,E2E-CMD-03,E2E-CMD-04,E2E-CMD-05,E2E-CMD-06 \
  --out artifacts/verification/packaged-command
```

## 5. Notes and non-claims

- No product behavior was modified; the 18 integration cases passed only under
  the temporary local C1–C4 overlay described above. CI must re-run them after
  integration.
- Packaged E2E cases compile and were verified to be discovery-gated (`NOT_RUN`
  without a package); their full Windows packaged execution is **NOT_RUN**
  locally because no E2E/normal package was built in this worktree.
- `packages/verification/src/e2e.ts` only adds test-driver types/methods for
  the existing E2E-only command hooks (`mtProposeCommand`,
  `mtCommandApprovalCard`, `mtApproveCommandViaUi`, `mtDenyCommandViaUi`,
  `mtCommandTranscript`, `mtReconcileCommandViaUi`, `cancel`); no product hook
  or wire surface was added.
- The frozen 2.0.0 traceability matrix (153 rows) and count gates (71/30/46)
  plus `conformance-2.1` 22 remain unchanged; the 2.1.0 command checklist is
  additive in `packages/verification/src/command.ts`,
  `artifacts/verification/command-checklist.json`, and this report.
