# Multi-Task Final Integration and Verification (v0.3.0 release gate)

- **Status:** `integration/multitask-final` integrates F1 and F2 onto the M3
  verification tip with merge preservation and all local gates green.
- **Branch tip at creation:** `task/mt-verification` `5193303` (contains M1
  `8532ed8` and M2 `84696b5` merged at `fdd595c`).
- **Merged with `--no-ff` (preserved history):**
  - F1 host startup-error mapping and idle `pauseTask`:
    `fix/mt-canon-lock-mapping` `510c1ee` → merge `55b7b81`.
  - F2 backend wiring: `task/mt-wiring` `5426056` → merge `28b3d93`.
  - Post-merge/test/verification fixes: `86513f8`.
- **Binding inputs:** [ADR-0004](../adr/ADR-0004-task-isolation-and-worktrees.md),
  [MULTITASK_INTERFACE](MULTITASK_INTERFACE.md),
  [MULTITASK_DECISIONS](MULTITASK_DECISIONS.md), [MT_HOST](MT_HOST.md),
  [MT_UI](MT_UI.md), [MT_WIRING](MT_WIRING.md).
- **Frozen boundary:** runtime wire contract `2.0.0`, RPC `2.0`, Canon `2.0.0`.
  96 frozen files under `packages/contracts`, `packages/conformance`,
  `packages/conformance-adversarial` and `docs/contracts` are byte-identical
  to `tests/fixtures/wire-neutrality-baseline.json`.

## 1. Integration changes after the merges (`86513f8`)

- **`TaskSupervisor.pauseTask` reconciliation:** F1 and F2 both added
  `pauseTask`; the merge auto-combined them into two methods. The F2 duplicate
  was removed, keeping F1's idle-only semantics (refuses archived, non-idle,
  awaiting-approval, pending-execution, unresolved-outcome and in-flight
  commands) and F1's typed startup error mapping unchanged.
- **MT-05 / shared snapshot race:** `TaskStore.snapshot()` exposes its live
  event array; `snapshotOf` now copies `events` so captured "before" baselines
  are frozen. MT-05 waits for B's write-proposal `command.completed` after the
  write `tool.approval_requested` before taking B's baseline (the deterministic
  provider first issues an auto-approved read turn, then a write turn).
- **E2E-MT-02:** `createTaskThroughAutomation` wraps the flat Automation 1.1
  `AutomationTaskSummary` into the nested UI DTO shape used by the rest of the
  E2E case (fixes the verification-test defect identified in MT_WIRING §5.1).
- **E2E-MT-04:** rewritten for the v0.3.0 requirement that the normal package
  uses multi-task: it asserts read-only task-mode Automation 1.1 (`listTasks`
  with default 2/20/100 limits and no legacy `main` task), the rendered
  multi-task shell (`mt-console`, `task-sidebar`, `new-task-button`, empty
  state, `base branch main`), no legacy `violette-shell`, no E2E control surface,
  and the existing artifact scans (no test runtime / in-process loop markers,
  variant separation, automation surface markers).
- **Secret-hygiene false positives:** the scanner now skips generated
  `tests/host-build` (gitignored build output). The long `task-*` literals in
  `tests/tsconfig.host.json`, `tests/support/multitask.ts` and
  `tests/integration/multitask-delivery.ts` were expressed so they no longer
  match the OpenAI-key regex (`sk-[A-Za-z0-9_-]{16,}`) by accident.
- **Provider-batch crash fixture:** `packages/skeleton-composition/test/provider-batches.test.mjs`
  passes `interruptNonTerminalRunsOnInit: false` (matching `createRealSystem`),
  so its in-process crash/reopen fixture keeps the frozen tool/receipt recovery
  expectations while production sidecars retain app-close run interruption.
- **Evidence:** `artifacts/verification/multitask/manifest.json` now records
  21/21 PASS; `packaged/` holds the fresh E2E-MT manifests/traceability;
  `screenshots/` holds the successful run screenshots; `packaged-smoke.json`
  holds the packaged smoke evidence.

## 2. Local verification results (final state)

Toolchain: Node `22.24.0` / npm `10.9.9`, Windows x64.

| Gate | Command | Result |
|---|---|---|
| Workspace typecheck/build | `npm run typecheck && npm run build` | PASS (16 workspaces) |
| Root unit | `npm run test:unit` | **53/53 PASS** |
| Frozen conformance | `npm run test:conformance` | **71/71 PASS + 30/30 PASS** |
| Real conformance | `node packages/verification/dist/cli/verify.js --only conformance --mode real --reporter human --out artifacts/verification/real-conformance` | **46/46 PASS** (2 baseline + 2 static PASS) |
| Real integration | `node packages/verification/dist/cli/verify.js --only integration --mode real --case INT-01,...,INT-16 --reporter human --out artifacts/verification/real-integration` | **16/16 PASS** (+2 static PASS) |
| Multi-task real integration | `node packages/verification/dist/cli/verify.js --only integration --mode real --case MT-01,...,MT-17 --reporter human --out artifacts/verification/multitask/integration` | **17/17 PASS** (+2 static PASS) |
| Wire-neutrality gate | `node scripts/wire-neutrality.mjs` | **PASS — 96 frozen files unchanged** |
| Shell unit/host | `npm --prefix apps/ade run test:unit` | **115/115 PASS** |
| Packaged smoke | `VIOLETTE_PACKAGED_APP=…e2e… VIOLETTE_NORMAL_APP=…normal… npm --prefix apps/ade run test:packaged` | **172/172 checks PASS** across 14 scenarios |
| Packaged E2E-MT | `node packages/verification/dist/cli/verify.js --only e2e --mode real --strict --case E2E-MT-01,E2E-MT-02,E2E-MT-03,E2E-MT-04 --out artifacts/verification/tmp/mtf` | **4/4 PASS** (+2 static PASS) |
| Security | `node packages/verification/dist/cli/verify.js --only security --reporter human --out artifacts/verification/security-final` | **PASS** (6 static PASS, 1 optional real-provider smoke NOT_RUN) |
| Runtime-core | `npm run -w @violette/runtime-core test` | **44/44 PASS** |
| Skeleton-composition | `npm run -w @violette/skeleton-composition test` | **30 PASS, 1 SKIP (Electron env), 0 FAIL** |
| Runtime-host | `npm run -w @violette/runtime-host test` | **37 PASS, 1 SKIP (Electron env), 0 FAIL** |
| E2E template typecheck | copy templates + `E2E_BUILD=true` + `tsc -p packages/ade-shell/tsconfig.json --noEmit` (then restored) | PASS |

### 2.1 Local packaged artifacts (unsigned, locally built)

The local packages were built with `build:e2e` / `build:prod` and
`package:win --config.directories.output=…` on this host's cached
Electron 45.4.1 / native addons (no MSVC/SDK here). The standard CI packaged
job remains the native-toolchain, from-source build with no prebuilt fallback.

| Artifact | Variant | Executable SHA-256 | app.asar SHA-256 | Runtime manifest SHA-256 |
|---|---|---|---|---|
| `dist-release2-e2e-final` | `e2e` | `2b4d5adba030b4ca4af4ff56fb82f5159700bf3ad28d1c97c0384d11cfed72b9` | `cb39333c242c13865776fbb400113235059dde31d5319640e03a9df445e60358` | `3e994d82dd56daba1ab9e2e79fffa7753f6cebb15b61dc290ad67a2f6dbf6b80` |
| `dist-release2-normal-final` | `production` | `337d179a7dfdd2bcfe0648fdedecd05b04e4ddf06e2a2c5c29b874759bf79133` | `c92c446cb065f806cea87af150d33e2bd33b87bb3d1187412348f829c0e74130` | `c077c89493d4e33c9265ea4af287d866db0f51716473cc02bff84d432c19e19e` |

Both variants share the staged sidecar SHA-256
`3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7`; E2E
composition SHA-256 is `e231827d3232868d8ffd42d11bc16526c7152a6f768eb1e5642b578de218f251`
and production composition SHA-256 is `8b7ec46dffcad3eaba34aeb1534c872122feee5cba000a8357471f7d0082ceb5`.

## 3. v0.3.0 release gate checklist

| Gate | Local status | Evidence |
|---|---|---|
| All MT-01..MT-17 green | **PASS 17/17** | `artifacts/verification/multitask/integration/manifest.json` |
| All E2E-MT-01..E2E-MT-04 green | **PASS 4/4** | `artifacts/verification/multitask/packaged/manifest.json` |
| Standard CI green with native toolchain | Recorded after the CI dispatch on the pushed branch (`walking-skeleton-verification`, `strict=true`, `run_packaged=true`); CI is the authority for the MSVC/Windows SDK from-source build | GitHub Actions run / uploaded manifests |
| No wire changes | **PASS** — 96 frozen files unchanged; contract/RPC/Canon versions pinned at 2.0.0/2.0/2.0.0 | MT-17, `scripts/wire-neutrality.mjs` |
| No deletion | **PASS** — archive preserves worktree/branch/Canon/record; `removeTask` always refuses (`TASK_STATE_CONFLICT`); no branch-deletion API | MT-14, E2E-MT-02/03 |
| No auto-merge | **PASS** — exact-head confirmation required; fast-forward only; divergence returns `manual_merge_required`; no merge commit/rebase/auto-resolution | MT-12, MT-13, E2E-MT-03 |
| No cross-task access | **PASS** — confined tools/Canon/blobs, task-scoped events/approvals/review/subscriptions/Automation and no foreign payloads | MT-02, MT-03, MT-05, MT-06, MT-16, E2E-MT-01/E2E-MT-02 |
| Normal package uses multi-task | **PASS** — normal production package renders the multi-task shell for a Git project, serves read-only task-mode Automation 1.1 (`listTasks`, no legacy `main`), exposes no E2E control surface, and ships no test runtime/in-process loop | E2E-MT-04, packaged smoke `normal` / `normal-provider` scenarios |

## 4. Notes and limits

- Local packaged evidence uses this host's cached Electron/native addons; it
  validates product behavior and packaging shape, not the native toolchain.
  The standard-toolchain compilation is proven by the CI packaged job.
- Windows path length: E2E-MT temp worktrees live under the verification
  `--out` directory, so local runs use a short out directory
  (`artifacts/verification/tmp/mtf`); the packaged job on CI uses its standard
  output path.
- MT-05's deterministic provider issues a read turn (auto-approved) followed by
  the write turn that awaits approval; the test baseline waits for the write
  proposal's `command.completed` and copies snapshot events (shared
  `snapshotOf` helper) to stay race-free under repeat runs (15/15 stress pass).
- The original M3 route report is kept in
  [MT_VERIFICATION.md](MT_VERIFICATION.md) for history; its F-1/F-2 findings are
  resolved by F1/F2 and this integration.
