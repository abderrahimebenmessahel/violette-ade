# A6 — Verification, Integration Build, and Release Evidence

- **Track:** A6 — `agent/a6-verification`
- **Baseline:** `1185dda` (`contracts-v2.0.0`, frozen)
- **Contract under test:** Violette ADE runtime contracts `2.0.0`
- **Toolchain used for every recorded result:** Node `22.24.0`, npm `10.9.9`, Windows `10.0.26300 x64`
- **Machine-readable result:** `artifacts/verification/manifest.json` (`manifestVersion: 1.0.0`)
- **Status:** build and verification infrastructure implemented and self-checked against the
  frozen reference fakes. **No real A1–A5 composition exists in this worktree**, so every
  real-implementation entry is `NOT_RUN` with an owner and reason; nothing real is claimed.

This report is evidence about the verification system and the frozen reference fakes. A
passing baseline run is not production evidence and is never promoted to one.

---

## 1. What was built

| Area | Deliverable |
|---|---|
| Root workspace | `package.json` (npm workspaces `packages/*`, `apps/*`, `tests`), `package-lock.json`, `tsconfig.base.json`, `.nvmrc` / `.node-version`, `.npmrc`, `.gitignore` |
| Toolchain pin | Exact Node `22.24.0` / npm `10.9.9`; `scripts/toolchain.mjs` fails on any other value. Node 22.24.0 ships npm 10.9.9, so no global npm install is required. |
| Build orchestration | `scripts/run-workspaces.mjs` discovers workspaces, topologically sorts local dependency edges, runs each package’s `typecheck`/`build` with `--if-present`. Absent A1–A5 packages are absent, not hard-coded. |
| Clean install | `npm run clean:install` removes dependencies/build output, then `npm ci` against the committed lockfile. |
| A6 library | `packages/verification` (compiled to JS): manifest/status model, workspace discovery, composition loader, frozen-conformance runner, case runner, pipe client + backpressure probe, packaged-E2E driver, static security scans, performance measurements, CLI. |
| Executable cases | `tests/integration` (16 cases), `tests/e2e` (8 cases), `tests/unit` (21 `node:test` self-tests), `tests/support`. |
| CI | `.github/workflows/walking-skeleton-verification.yml` (Windows, pinned Node/npm, standard MSVC/SDK assertion, no prebuilt fallback, unsigned packaging, strict dispatch input, artifact upload). |
| Evidence | `artifacts/verification/{manifest,summary,traceability,security,performance}.json/md` produced by the recorded run. |

Production TypeScript in `packages/verification` and `tests` is compiled with `tsc` to JS;
the runtime does not rely on Node type stripping for A6-owned code. The frozen packages
remain TypeScript-source packages by their own decision (see risk R1).

---

## 2. Commands and results (recorded run)

All commands were run after `npm run clean:install` on the pinned toolchain.

| Command | Result |
|---|---|
| `npm ci --no-audit --no-fund` | pass; `added 18 packages`; `EBADENGINE` warnings because frozen manifests say `node >= 24` (risk R1) |
| `npm run typecheck` | pass, all 5 discovered workspaces |
| `npm run test:conformance` | **71/71** main conformance tests pass, **30/30** adversarial regression tests pass, 0 fail, 0 skipped |
| `npm run test:unit` | **21/21** A6 harness self-tests pass |
| `npm run verify` (auto: baseline + real-if-present) | exit 0; **72 PASS, 0 FAIL, 30 NOT_RUN (4 blocking), 1 NOT_APPLICABLE**; baseline 66 PASS, real 0 PASS/29 NOT_RUN, static 6 PASS |
| `node packages/verification/dist/cli/verify.js --only integration --strict` | exit 1 as designed: no real composition → blocking `REAL:INT-COMPOSITION` |
| `python -c "yaml.safe_load(...)"` on the new workflow | valid YAML |
| Manifest provenance | `run.id`, requested mode, selected layers, `gitHead`, and `dirty` (evidence changes excluded) are recorded so the result can be tied to a revision |
| GitHub Actions execution of the workflow | **NOT_RUN** — not executed in this worktree; no claim of a green CI run |
| `npm run verify:release` | **NOT_RUN** by design until the coordinator supplies the real composition; strict mode would fail on the four blocking NOT_RUN layers |

Baseline conformance: **46/46 frozen scenarios PASS** against `referenceTarget`; the
manifest also records the frozen **71/71** main suite and **30/30** adversarial suite as
`FROZEN-SUITE-MAIN` / `FROZEN-SUITE-ADVERSARIAL`, with the expected counts pinned so a
shrinking suite is a failure.
Baseline integration matrix: **14 PASS, 1 NOT_RUN (contract issue), 1 NOT_APPLICABLE**.

The real-composition code path is exercised only when a real module is supplied. During
development a temporary wrapper was used before target-identity rejection was added; it
was deleted and is not in the committed evidence. The loader now refuses the frozen
reference target on the real path, so such a wrapper cannot be accepted as real evidence.

---

## 3. Test topology and status semantics

```
scripts/                     toolchain, clean install, topological workspace runner,
                             standard Windows/MSVC+SDK assertion
packages/verification/       A6 library (compiled JS)
  src/manifest.ts            4-status manifest + validation
  src/workspaces.ts          root/glob discovery, no hard-coded package paths
  src/composition/           reference composition + real module loader
  src/conformance.ts         frozen 46-scenario runner (baseline vs real entries)
  src/cases.ts               case runner; NOT_RUN/NOT_APPLICABLE are explicit
  src/pipe-client.ts         generic stdio JSON-RPC client + pipe backpressure probe
  src/e2e.ts                 packaged Electron discovery/driver + control-surface calls
  src/security.ts            egress/secret/shim scans
  src/performance.ts         startup/Compile/RSS/recovery measurements
  src/cli/verify.ts          orchestration, traceability report, exit policy
tests/                       verification-tests workspace (compiled JS)
  integration/               16 model/tool/crash/restart/backpressure cases
  e2e/                       8 packaged Windows cases
  unit/                      21 manifest/traceability/workspace/composition tests
artifacts/verification/      committed evidence from the recorded run
```

Statuses are closed and honest:

- `PASS` — an executable check ran and passed.
- `FAIL` — an executable check ran and failed; routed to an implementation owner.
- `NOT_RUN` — the check did not run (missing composition, app, capability, or credentials);
  the reason and owner are mandatory. In **real mode** a missing capability, skipped
  frozen scenario, or missing app is `blocking: true` by default, so `--strict` cannot
  green by omission. INT-12 is the only documented exemption (`blockingNotRun: false`)
  because CONTRACT_ISSUE-2 makes it unpassable.
- `NOT_APPLICABLE` — the check does not apply to this artifact (for example, baseline pipe
  backpressure, whose frozen server explicitly does not provide it; or packaged E2E on a
  non-Windows host). Always non-blocking.

`PASS` is never synthesized from configuration, a skip, or a baseline result. The
manifest validator rejects duplicate IDs, unknown statuses, missing reasons, missing
owners, and summary/count mismatches. The manifest records `run.id`, the selected layers,
the requested mode, and the git head/dirty state at generation time so evidence can be
tied to a revision.

---

## 4. Composition contract expected from the coordinator

A6 never imports A1–A5 directly. Discovery order:

1. `--composition <path>` CLI flag;
2. `VIOLETTE_COMPOSITION_MODULE` environment variable;
3. any workspace package whose `package.json` declares:
   ```json
   { "violette": { "walkingSkeletonComposition": "./dist/composition.js" } }
   ```
   or `{ "module": "./dist/composition.js", "export": "createComposition" }`.

The module must export `createComposition()` (or a default export) returning:

```ts
interface SkeletonComposition {
  compositionVersion: "1";
  kind: "real";                       // loader refuses "reference" in real mode
  name: string;
  packages?: Record<string, string>;  // optional provenance map
  createTarget(options?: { workspaceRoot?: string }): ConformanceTarget | Promise<ConformanceTarget>;

  createSidecar?(request: {
    dir: string; projectId: string; taskId: string; maxQueuedEvents?: number;
  }): SidecarSpawnSpec | Promise<SidecarSpawnSpec>;

  extensions?: {
    canonBranchPath?(root: string): string;
    leasePath?(root: string): string;
    // Test-only: replace the live lease fencing token under a live writer.
    stealWriterLease?(root: string): Promise<{ restore(): Promise<void>; stolenToken: string }>;
  };

  e2e?: { executable?: string; controlSurface?: string };
}

interface SidecarSpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  capabilities?: { backpressureOverPipe?: boolean };
}
```

`createTarget` returns the frozen `ConformanceTarget` adapter surface
(`packages/conformance/src/kit/target.ts`). The coordinator writes the thin adapter that
composes the real A1–A4 factories into this interface; it is the only new integration
export A6 requires. `createSidecar` must launch the real A3 sidecar over stdio with the
given project/task directory and map `maxQueuedEvents` to the real queue bound.

`SkeletonComposition.kind` must be `"real"`, and the loader refuses a target that is the
frozen `referenceTarget` or carries its name. The manifest records the composed target
name. This is identity-level protection, not provenance proof (risk R13). The baseline
composition is built into A6 and is labeled `kind: "reference"`.

---

## 5. Integration and crash matrix

| Case | Required flow | Baseline (reference fakes) | Owners |
|---|---|---|---|
| INT-01 | Model → read → tool result → write proposal → approval → diff → completion | PASS | A4 |
| INT-02 | Second sequential run; new runId; seq continuity; immutable terminal record | PASS | A1 |
| INT-03 | Concurrent approvals from two logical clients; exactly one `tool.approved` | PASS (real child pipe, frozen server) | A1, A4 |
| INT-04 | Cancellation at provider completion; one terminal event; no `INTERNAL_ERROR` | PASS | A1, A4 |
| INT-05 | External file modification while awaiting approval → `STALE_BASE`, untouched | PASS | A4 |
| INT-06 | Crash before `tool.started` → aborted, no side effect, no retry | PASS | A4 |
| INT-07 | Crash after `tool.started` before mutation → `not_applied`, temp removed | PASS | A4 |
| INT-08 | Crash after rename before `tool.finished` → `applied`, never rewritten | PASS | A4 |
| INT-09 | Torn `tool.started` / `tool.finished`; human repair; reconcile | PASS | A2, A4 |
| INT-10 | Reconciliation interrupted and re-entered; blocked-with-zero repaired | PASS | A1, A4 |
| INT-11 | Unknown outcome blocks a later run; reads/reconcile stay available | PASS | A1, A4 |
| INT-12 | Probe: terminal run’s tool reconciled with **no active run** | **NOT_RUN — CONTRACT_ISSUE-2** | A1 |
| INT-13 | Crashed read → `tool.aborted`, does not block | PASS | A4 |
| INT-14 | Backpressure across the **real sidecar pipe** | **NOT_APPLICABLE** (baseline); MUST PASS real | A3, A6 |
| INT-15 | Sidecar restart over the same branch; seq continuity; no duplicates | PASS (real child pipe, frozen server) | A2, A3 |
| INT-16 | Stolen lease fencing token rejected before append | PASS (closes frozen `CANON-1c` when real) | A2 |

- INT-14 is the A6 closure attempt for frozen partial `RPC-7`. The frozen RPC server
  writes notifications without honoring stdout backpressure, so the baseline result is
  `NOT_APPLICABLE`, not a pass. A real sidecar that does not declare
  `backpressureOverPipe: true` **FAILS** this case.
- INT-16 is the A6 closure attempt for frozen partial `CANON-1c`. It mutates the live
  lease through the composition-provided test hook; the row is promoted only in real mode.
- INT-12 is blocked by `CONTRACT_ISSUE-2`. On the reference state machine, any command
  from a terminal run is rejected with `RUN_TERMINAL`; the later-active-run half is
  covered by the frozen `unresolved-survives-cancel` scenario.

---

## 6. Packaged Windows E2E checklist (awaiting integration)

All eight cases are implemented and build; none ran because `apps/` is absent. In the
committed auto run the real-composition gate fails first, so the manifest records
`REAL:E2E-COMPOSITION` and each case as `NOT_RUN` for “no real composition module”. Once
a composition exists, the same cases report the packaged-app discovery reason. When an
unsigned packaged app appears under `apps/**/**/win-unpacked/*.exe` (or
`VIOLETTE_PACKAGED_APP` is set), they execute:

| Case | Assertion | Owners |
|---|---|---|
| E2E-01 | Packaged app launches; Authenticode status is `NotSigned` | A5, A6 |
| E2E-02 | Shell runs the **real composed runtime**; sidecar and backend are distinct live processes; tools are exactly `read`/`write`/`edit` | A5, A6 |
| E2E-03 | Killing the backend restarts it without reloading the window (`timeOrigin` unchanged) | A5, A6 |
| E2E-04 | Killing the sidecar recovers it without duplicate events; `runtime.restarted` follows | A3, A5, A6 |
| E2E-05 | Two packaged windows resolve one approval exactly once; second execute is refused | A5, A6 |
| E2E-06 | Full transcript replays with identical event IDs after close/reopen | A5, A6 |
| E2E-07 | User terminal works; the agent tool catalog still excludes shell/terminal | A5, A6 |
| E2E-08 | Every durable event reports a sidecar `writerPid`, never the shell backend; no shell-allocated seq | A5, A6 |

Required test-only window surface (`window.__violetteE2E`, name configurable):
`ready`, `runtime`, `boot`, `startTask`, `proposeWrite`, `decide`, `execute`, `events`,
`canonHead`, `tools`, `openTerminal`, `terminalRun`. `runtime()` must report
`{kind, contractVersion, sidecarPid, backendPid, canonPath, events, tools}` and each event
must carry `seq`, `eventId`, `type`, `runId`, `writerPid`. A missing surface is a FAIL
routed to A5, not a skip.

---

## 7. Frozen conformance and traceability

- Baseline: 46/46 scenarios PASS against `referenceTarget`; entries are labeled
  `conformance-baseline` / `mode: baseline`. The frozen main (71) and adversarial (30)
  suites are separate PASS entries with pinned expected counts.
- Real: 0 scenarios ran; `CONF-REAL` is `NOT_RUN` (blocking) because no real composition
  was discovered.
- The traceability report parses all **153** frozen matrix rows from
  `docs/contracts/TRACEABILITY.md` and records every partial/uncovered row with owner:

| Row | Frozen status | Owner(s) |
|---|---|---|
| TOOL-11 | uncovered | A1 |
| FS-9 | uncovered | A4 |
| REC-14 | partial | A1 |
| CANON-1c | partial | A2 |
| CANON-5 | partial | A2 |
| CANON-13 | uncovered | A2 |
| TRANS-1 | partial | A3 |
| TRANS-12 | uncovered | A3 |
| AGENT-6 | uncovered | A4 |
| RPC-7 | partial | A3, A6 |

`artifacts/verification/traceability.json` also records L1–L6 with their accepted owners.
The report entry is a FAIL if the matrix no longer parses exactly 153 rows or if the ten
partial/uncovered ids change; it cannot silently green on a shrunk matrix.
**No row has `realStatus: verified`** in the committed run. A row is promoted only by the
real implementation passing a scenario that carries it, or by a real A6 case that
explicitly declares it closes that row. Baseline passes are ignored for promotion.

Strict behavior was exercised with a temporary non-reference wrapper whose target
declared every optional capability false: 31 scenarios still passed, 15 became **blocking
NOT_RUN**, and `--strict` exited 1. That wrapper was deleted and is not evidence; it also
illustrates R13 (a non-reference wrapper is not proof of real provenance).

Failure routing by invariant prefix is centralized in
`packages/verification/src/owners.ts` (CMD/RUN/CAN → A1; CANON/CMP/ENV → A2;
RPC/TRANS → A3; TOOL/TEX/FS/READ/REC/PROV/AGENT → A4; SEC → A6) with exact overrides for
REC-12/13/14, CANON-1c, RPC-7, and SEC-3/5/7/8. The coordinator may override this table;
it is data, not scattered conditionals.

---

## 8. Security and performance evidence

Static security checks on the current tree:

- **No default egress**: scanned 16 source files in the only present production root
  (`@violette/verification`); no HTTP/TLS/DNS/net import, `fetch`, `WebSocket`, absolute
  endpoint, credential-environment read, `@theia/`/vendor import, or `shell: true`. The
  frozen pack’s own static guard also passes in its suite. A1–A5 packages are absent;
  this is not evidence about code that does not exist yet.
- **Secret hygiene**: 28 committed test/script/workflow/evidence files (including
  dotfiles such as `.env*`, excluding the gitignored temp tree) scanned with the frozen
  `findSecretLikeStrings`; no credential-shaped string found. Findings persist only
  `file:line:kind`, never the matched source text, so evidence cannot copy a credential.
  Fixtures create synthetic patterns at runtime; none are committed.
- **No shims/prebuilt fallbacks**: no `Module._load` patch, fake native binary,
  prebuilt-fallback marker, or committed `.node/.dll/.exe` on the production path.
- **Real-provider smoke**: `NOT_RUN` (no external credentials and no provider adapter
  export). It is never `PASS` by configuration.

Measurements (reference fakes, Windows, no budgets asserted; `performance.json`):

| Metric | Observed across recorded samples |
|---|---|
| Startup verification after 200 session-summary requests | branch 542,705 bytes / 605 rows; reopen 45–256 ms; reported verification cost 20–99 ms |
| Compile | 26–122 ms; 467-byte prompt; advisory 117 tokens |
| Sidecar resident set after initialize | ~55–58 MiB across samples |
| Recovery after `tool.after_started_persist` | 28–87 ms; run `running`, 0 unresolved |

These are single-sample measurements on a shared Windows host, not benchmarks; the exact
last sample is in `performance.json`. The contract establishes no performance target, so
the manifest records `budget: null`; none of these numbers is a pass/fail budget.

---

## 9. CI and local reproduction

Workflow: `.github/workflows/walking-skeleton-verification.yml`

- Windows runner; Node `22.24.0`; asserts npm `10.9.9`; every native command is followed
  by an explicit `$LASTEXITCODE` check so a failure cannot be masked by the next command.
- Asserts pinned MSVC `14.44.35207` (`cl.exe` present) and Windows SDK `10.0.26100.0`
  (`um/windows.h` present) via `scripts/check-windows-toolchain.mjs`; rejects the
  prebuilt-fallback environment flags.
- `npm ci` → `typecheck` → frozen suites → A6 unit tests → full verification (strict on
  `integration/walking-skeleton-base` and `main`, non-strict on feature branches unless
  `strict=true` is dispatched).
- A second job builds/packages unsigned only when an `apps/` workspace exists, asserts
  that a `win-unpacked/*.exe` was actually produced, then runs packaged E2E. Without an
  app it records `NOT_RUN`, never a pass.
- `workflow_dispatch.inputs.strict=true` switches to `verify:release` (blocking NOT_RUN
  fails the job). The default run uploads the manifest and evidence.
- The workflow was YAML-validated but **not executed** on GitHub Actions in this
  workstream; CI execution remains `NOT_RUN`.

Local reproduction (Windows, fnm):

```powershell
fnm use 22.24.0
npm run clean:install
npm run typecheck
npm run test:conformance
npm run test:unit
npm run verify                  # baseline + real-if-present
npm run verify:security
npm run verify:performance
node packages/verification/dist/cli/verify.js --composition <path> --strict
```

---

## 10. Accepted non-claims

1. Every baseline PASS is evidence about the **frozen reference fakes**, not about A1–A5,
   Windows process behavior, power loss, or a production adapter.
2. No real-composition conformance, integration, pipe, or performance result exists in
   this worktree. All such entries are `NOT_RUN`; in real mode those omissions are
   blocking for `--strict`.
3. No packaged application exists, so all eight packaged E2E cases are `NOT_RUN`.
4. Baseline pipe backpressure is `NOT_APPLICABLE`: the frozen server does not honor
   stdout backpressure. `RPC-7`/`L3` stays partial until a real sidecar passes INT-14.
5. The optional real-provider smoke is `NOT_RUN`; no credential was supplied and no
   provider adapter is exported. Configuration alone never produces a PASS.
6. Performance numbers are single-machine measurements with no budget; they characterize
   the fake, not the product.
7. Static security scanning is heuristic (frozen `SEC-9`). A clean scan cannot prove the
   absence of dynamic or obfuscated egress, and A1–A5 code is not present. The shim scan
   does not unpack `app.asar` or inspect compiled native binaries (R16).
8. The CI workflow has not executed. No green CI, signing, notarization, installer,
   auto-update, multi-connection stdio, or Windows power-loss claim is made.
9. Frozen rows `TOOL-11`, `FS-9`, `TRANS-12`, `CANON-13`, `AGENT-6` remain uncovered;
   `REC-14`, `CANON-1c`, `CANON-5`, `TRANS-1`, `RPC-7` remain partial in real evidence.
10. No contract, conformance, vendor, or spike file was modified.

---

## 11. CONTRACT_ISSUE items

### CONTRACT_ISSUE-1 — `IMPLEMENTATION_GUIDE.md` A6 ownership disagrees with the freeze record

- **Where:** `docs/contracts/IMPLEMENTATION_GUIDE.md` §A6 is titled “Transport, JSON-RPC,
  and process lifecycle”; `docs/decisions/CONTRACTS_FREEZE_V2.md` §7 assigns transport/RPC
  and process lifecycle to **A3** and assigns A6 end-to-end verification, pipe
  backpressure, large-branch performance, and walking-skeleton attestation.
- **Impact:** documentation only; no wire change. This report follows the freeze record
  (later, authoritative) and does not test transport as an A6-owned implementation.
- **Reproduction:** compare the two sections.
- **Status:** recorded; no frozen file edited.

### CONTRACT_ISSUE-2 — `REC-14` prose contradicts the frozen admission state machine

- **Where:** `CONTRACTS.md` REC-14 says a terminal run’s tool remains reconcilable while
  the task has unresolved outcomes. `packages/contracts/src/state-machines.ts`
  `admitCommand()` rejects **every** non-cancel command from a terminal run with
  `RUN_TERMINAL`; `command.tool.reconcile` has no exception.
- **Reproduction (INT-12):** crash after `tool.started`; force ambiguous evidence; restart
  (`blocked`); cancel the blocked run (terminal); call
  `reconcile({decisionId: "A6-INT-12-user-decision"})`. Observed:
  `{code: "RUN_TERMINAL", message: "run is cancelled"}`. The later-active-run case does
  reconcile, which is why `unresolved-survives-cancel` passes and the frozen matrix marks
  REC-14 `partial`.
- **Impact:** the uncovered half of REC-14 cannot be exercised without changing either the
  prose or the admission state machine. INT-12 is `NOT_RUN` with this reproduction and is
  the sole `blockingNotRun: false` exemption; the row remains `partial`. **Integration
  point blocked; no contract edited.**
- **Decision needed:** clarify REC-14 (a later active run is required) or add a documented
  reconcile admission exception in a new contract version.

### CONTRACT_ISSUE-3 — frozen traceability summaries disagree about partial/uncovered counts

- **Where:** `V2_SKELETON_LIMITATIONS.md` §3 says “There are **three** such rows and **no**
  `uncovered` rows” and lists only REC-14, CANON-1c, RPC-7. `TRACEABILITY.md` actually
  marks five partial rows (adding CANON-5 and TRANS-1) and five uncovered rows
  (TOOL-11, FS-9, TRANS-12, CANON-13, AGENT-6); its own coverage section says uncovered
  rows are named. `CONTRACTS_FREEZE_V2.md` §6 repeats only the three partial rows.
- **Impact:** prose only; the machine-parsed matrix is authoritative here. A6 reports all
  10 partial/uncovered rows and does not promote any.
- **Reproduction:** `artifacts/verification/traceability.json` lists the parsed rows; the
  two frozen documents can be compared directly.
- **Status:** recorded; no frozen file edited.

### CONTRACT_ISSUE-4 — frozen package engine metadata rejects the mandated toolchain

- **Where:** `packages/contracts`, `packages/conformance`, and
  `packages/conformance-adversarial` declare `"engines": { "node": ">=24.0.0" }`; the A6
  assignment mandates Node `22.24.0` (the Node line that ships npm `10.9.9`).
- **Observed:** `npm ci` succeeds with `EBADENGINE` warnings; the frozen suites run
  71/71 + 30/30 under 22.24.0. `.npmrc` keeps `engine-strict=false` because the manifests
  are frozen and may not be edited by A6.
- **Impact:** toolchain metadata conflict, not a wire defect. The coordinator should
  either relax the frozen engine field in a contract-pack change or confirm the toolchain
  pin is authoritative.
- **Status:** recorded; no frozen file edited.

---

## 12. Integration risks for the coordinator

1. **R1 — engine metadata vs toolchain:** see CONTRACT_ISSUE-4. CI pins are enforced by
   `scripts/toolchain.mjs`; npm warnings are expected.
2. **R2 — composition module is the single integration point.** Without
   `createTarget()`, all 46 real scenarios, 16 integration cases, and 4 real performance
   measurements remain `NOT_RUN`. The adapter must return the frozen `ConformanceTarget`,
   not a bespoke interface.
3. **R3 — sidecar factory and backpressure.** `createSidecar` is required for INT-03,
   INT-14, INT-15, and sidecar memory. INT-14 **fails** a real sidecar that does not honor
   stdout backpressure or does not map `maxQueuedEvents`; that is deliberate (RPC-7/L3).
4. **R4 — crash matrix depends on target capabilities.** If the real target does not
   expose `crashInjection`, `canonCorruptionHook`, `fsAudit`, `symlinks`, `canonRepair`,
   or `agentLoop`, the corresponding cases are `NOT_RUN`, not passes. Process-kill crash
   coverage is not substituted for a missing capability.
5. **R5 — packaged E2E requires a documented test surface.** A packaged app without
   `window.__violetteE2E` fails E2E (A5 routing), not skips. E2E-08 requires `writerPid` on
   every event and `canonPath`; without these the shell-write claim cannot be tested.
6. **R6 — multi-window is two packaged processes sharing one user-data dir.** E2E-05
   assumes the single-instance lock forwards to the running process and Playwright sees the
   second window; if A5 chooses another model, the test surface must expose an equivalent
   way to open a second window.
7. **R7 — real A1–A5 builds must be compiled JS for production.** Root `build` discovers
   and runs each package’s `build` script in dependency order, but the verification
   harness itself loads the frozen TypeScript-source packages via Node 22.24.0 type
   stripping. Do not ship that path as production.
8. **R8 — root workspaces include `apps/*`.** Dropping an app package in will
   automatically join install/build/typecheck; its `package` script is invoked by
   `npm run package`. Keep packaging unsigned for this skeleton.
9. **R9 — CI workflow is unexecuted.** The first push to the configured branches will be
   the first real run. The standard MSVC/SDK pins may need refreshing if the
   `windows-latest` image changes; that is intended to fail, not fall back.
10. **R10 — REC-14 remains blocked** until CONTRACT_ISSUE-2 is resolved. INT-11 still
    covers the later-active-run reconciliation path; do not mark REC-14 covered on the
    strength of it.
11. **R11 — traceability promotion is strict.** A real scenario must pass a scenario
    carrying the row, or a real A6 case must declare `closes: [row]` and pass. The
    coordinator should expect the traceability report to show 0 verified rows until the
    composition lands, then inspect the delta rather than assuming coverage.
12. **R12 — no approval-expiry, GC, line-range, shell, or network tests were invented.**
    The v2 non-claims remain non-claims; the harness does not manufacture evidence for
    them.
13. **R13 — `kind: "real"` is a declaration, not provenance proof.** The loader refuses
    the exact frozen `referenceTarget` (by identity and by name), but it cannot
    cryptographically distinguish a real composition from an arbitrary wrapper around
    other fakes. The coordinator must not wire reference fakes as real; the manifest
    records the target name and the baseline/real split so a reviewer can see it.
14. **R14 — ambiguous discovery is an error, not a guess.** More than one workspace
    composition declaration, more than one packaged executable, or a declared packaged
    path that does not exist is reported as an error reason. Set
    `VIOLETTE_COMPOSITION_MODULE` / `VIOLETTE_PACKAGED_APP` explicitly in that case.
15. **R15 — timeouts fail the entry; they do not kill target work.** Per-case timeouts
    (default 300 s) and the per-scenario timeout (default 180 s) prevent an eternal
    pass-less run by recording FAIL, but they cannot unwind an arbitrary hung target or
    kill every process it spawned. The CI job timeout is the final backstop. A target that
    leaks a sidecar can still lengthen the job.
16. **R16 — shim scanning is source-level, not asar inspection.** The static scan covers
    production workspace source and rejects committed native binaries/prebuilt markers;
    the CI workflow rejects the prebuilt environment flags and requires a `win-unpacked`
    executable. It does not unpack `app.asar` or audit every packaged native binary; A5
    packaging evidence must close that once an app exists.

---

## 13. Checklist of tests awaiting the real composition

- [ ] 46 frozen scenarios against the real `ConformanceTarget` (`CONF-REAL`).
- [ ] INT-01 … INT-16 in real mode, including the real stdio sidecar for
      INT-03/INT-14/INT-15.
- [ ] RPC-7 closure: INT-14 observes `BACKPRESSURE` + `lastDeliveredSeq` across the pipe.
- [ ] CANON-1c closure: INT-16 steals the live lease token and gets `CANON_LOCKED`.
- [ ] REC-14 decision: resolve CONTRACT_ISSUE-2, then rerun INT-12.
- [ ] Real performance measurements (startup, Compile, sidecar RSS, recovery) with no
      invented budgets.
- [ ] E2E-01 … E2E-08 against an unsigned packaged Windows build with the documented
      control surface.
- [ ] CI workflow execution on `windows-latest` (currently NOT_RUN).
- [ ] Optional real-provider smoke with externally supplied credentials (never PASS by
      configuration).

---

## 14. Files owned and changed

- `package.json`, `package-lock.json`, `tsconfig.base.json`, `.npmrc`, `.nvmrc`,
  `.node-version`, `.gitignore`
- `packages/verification/**`
- `tests/**`
- `scripts/**`
- `.github/workflows/walking-skeleton-verification.yml`
- `artifacts/verification/**` (generated evidence)
- `docs/implementation/A6_VERIFICATION.md` (this report)

No frozen contract, conformance, adversarial, vendor, spike, or A1–A5 file was modified.
