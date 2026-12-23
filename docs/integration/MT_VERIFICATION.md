# Multi-Task Verification (M3)

> This is the original M3 baseline verification report kept for history. Its
> routed failures F-1/F-2 are resolved by F1/F2 on `integration/multitask-final`;
> see [MT_FINAL_VERIFICATION.md](MT_FINAL_VERIFICATION.md) for the merged final
> results (21/21 MT + E2E-MT PASS).

- **Status:** Verification delivered on `task/mt-verification` (owner: M3). Results are
  mixed: 16 of 17 real-composition cases pass, **MT-04 fails on a host error-mapping
  defect routed to M1**, and the packaged multi-task E2E cases fail because the
  multi-task host/UI are **not wired into `AdeBackendServer`** (routed to M1/M2).
- **Baseline:** `integration/multitask-base` at `ab7f2b7`.
- **Verified product commits (merged into this branch):**
  - M1 host: `task/mt-host` `8532ed8` (fast-forwarded first onto the baseline).
  - M2 UI: `task/mt-ui` `84696b5` (merged at `fdd595c`).
- **Binding inputs:** [ADR-0004](../adr/ADR-0004-task-isolation-and-worktrees.md),
  [MULTITASK_INTERFACE](MULTITASK_INTERFACE.md),
  [MULTITASK_DECISIONS](MULTITASK_DECISIONS.md), MT-01..MT-17 in
  [MULTITASK_INTERFACE §6](../integration/MULTITASK_INTERFACE.md#6-concrete-multi-task-verification-plan).
- **Frozen boundary:** runtime wire contract `2.0.0`, RPC `2.0`, Canon `2.0.0`.
  `packages/contracts`, `packages/conformance`, `packages/conformance-adversarial` and
  `docs/contracts` are byte-identical to the baseline (96 frozen files; see §6).
- **Owned changes only:** `tests/**`, `packages/verification/**`, `scripts/**`,
  `.github/workflows/**`, and this document. No product, runtime, host, UI, contract or
  schema source was modified by M3. No product defect was fixed by M3; failures are
  routed with reproduction below.

## 1. What was implemented

| Area | Files |
|---|---|
| MT-01..MT-10 real-composition cases (layout, seq/branches, confinement, single writer, background switching, approval binding, bound/LRU, crash/restart, app close, restore order) | `tests/integration/multitask.ts` |
| MT-11..MT-17 real-composition cases (worktree anomalies, FF merge, manual merge/terminal, archive/removal policy, limits/metrics, Automation 1.1, wire neutrality) | `tests/integration/multitask-delivery.ts` |
| Shared real-host harness (short-path Git fixture, real `TaskSupervisor`, real A3 sidecar + real A1–A4 composition with the designated deterministic provider, Canon scan, lease/process helpers) | `tests/support/multitask.ts`, `tests/tsconfig.host.json`, `scripts/build-host-for-tests.mjs` |
| Host build for tests (compiles `apps/ade/packages/ade-shell/src/node/{tasks,runtime,review-service,automation/task-automation-backend}` + pure common modules into gitignored `tests/host-build`, commonjs) | `scripts/build-host-for-tests.mjs`, `tests/package.json` |
| Packaged multi-task E2E cases (E2E-MT-01..E2E-MT-04) over the designated E2E package, real sidecars, Automation API 1.1 and the M2 `window.__violetteE2E` hooks | `tests/e2e/multitask.ts`, `tests/e2e/index.ts` |
| Verification driver additions (multi-task E2E hook types/methods on `PackagedAppDriver`; `ImplementationOwner` includes `M1`/`M2`/`M3`; CLI `--case` / `--exclude-case`) | `packages/verification/src/e2e.ts`, `packages/verification/src/types.ts`, `packages/verification/src/cli/verify.ts` |
| MT-17 wire-neutrality gate + deterministic SHA-256 baseline | `packages/verification/src/wire-neutrality.ts`, `scripts/wire-neutrality.mjs`, `tests/fixtures/wire-neutrality-baseline.json` |
| CI: wire-neutrality step in workspace verification and the packaged job; real integration step now includes MT-01..MT-17; packaged job runs E2E-MT-01..E2E-MT-04 in a dedicated step with its own manifest and upload | `.github/workflows/walking-skeleton-verification.yml` |
| Evidence manifest, screenshots and sanitized logs | `artifacts/verification/multitask/` |

No test uses `--force`, remote Git operations, manual Canon edits, an in-process
runtime, or a fixed sleep as an event signal. Waits are bounded predicate waits on
durable events, conditions, process liveness or file state. The host modules are
compiled from the real M1 source; no product source is copied or forked.

## 2. Binding decisions applied by the tests

Where the binding [MULTITASK_DECISIONS](MULTITASK_DECISIONS.md) supersede the older
interface text, the tests assert the decisions:

- **§2 no deletion in v0.3.0:** MT-14 asserts `removeTask` always refuses with
  `TASK_STATE_CONFLICT`, no branch-deletion API exists on `TaskSupervisor` or
  `NodeGitPort`, and the M2 view models/automation method table expose no deletion
  operation. Archiving stops the sidecar and keeps worktree, branch, Canon, blobs and
  record; unarchive returns the task to active.
- **§3 FF merge only / manual merge:** MT-12/MT-13 and E2E-MT-03 assert exact-head
  `confirmation_mismatch`, `blocked` on dirty base/task, `up_to_date`, `fast_forwarded`
  with no merge commit, and `manual_merge_required` on divergence with no merge commit,
  rebase, conflict markers or auto-resolution. `baseCommit` stays frozen; merge targets
  current base HEAD.
- **§1 terminal escape:** MT-13 asserts `openTerminalInWorktree` returns host-only
  opened/unsupported/worktree_invalid results, M2's merge outcome view
  (`showTerminalEscape: true`) offers it for `manual_merge_required`, and it is absent
  from agent tools and Automation API methods.
- **§4 unread backend-global:** MT-05 asserts background-run unread state is per task,
  replay is exactly once, and `markTaskViewed(throughSeq)` clears unread through the
  displayed sequence and does not decrease.

## 3. MT-01..MT-17 results (real composition, real sidecars)

Command (also run by CI in the workspace verification job):

```bash
node packages/verification/dist/cli/verify.js --only integration --mode real \
  --case MT-01,MT-02,MT-03,MT-04,MT-05,MT-06,MT-07,MT-08,MT-09,MT-10,MT-11,MT-12,MT-13,MT-14,MT-15,MT-16,MT-17 \
  --reporter human --out artifacts/verification/multitask/integration
```

| ID | Result | Owners | Assertions / notes |
|---|---|---|---|
| MT-01 Task creation and layout | PASS | M1 | Distinct `task-<16 hex>` ids, `violette/<taskId>` branches, `canonBranchId = taskId`, distinct worktrees/canon/blobs outside project root, clean worktree at `baseCommit`, registry persisted, `listTasks` contains both, titles never leak into paths/refs. |
| MT-02 Independent seq and branches | PASS | M1, M2 | Two tasks run concurrently with deterministic provider; each sidecar writes its own `review-target.txt`; branch-local seq starts at 0 and is contiguous; per-task subscriptions see all and only own events; Canon branch files distinct and `scanBranchBytes` valid; no cross-task event/run ids. |
| MT-03 Agent/tool confinement | PASS | M1, A4 | Real A-scoped sidecar (`TaskRuntimeHostImpl` + real composition): read/write/edit attempts escaping to B worktree, own canon/blobs, absolute paths, and a Windows directory junction + file symlink into B are rejected (`PATH_ESCAPE`/path policy) with no file read/write, no blobs created for rejected traversal proposals (accepted symlink proposals only store the frozen proposal-metadata blob), no event/Canon/blob contains B's private marker, B worktree/Canon unchanged. |
| MT-04 One writer per task | **FAIL** | **M1**, A2, COORDINATOR | Lease/single-writer mechanics pass (second opener refused by Canon lease, unique lease owner pid, crash restarts one replacement, old child exits before replacement, interrupted run `run.failed`/`INTERNAL_ERROR`/`{reason:"app_closed"}` once, contiguous seq, lease released on `stopAll`, reopen replays). **Fails at the host error-mapping assertion:** a live external Canon lease is reported as `runtime_failed` + `lastError = "INTERNAL_ERROR: sidecar process exited"` instead of `canon_locked`/`CANON_LOCKED`. See [F-1](#f-1-m1--locked-canon-lease-not-surfaced-as-canon_locked). |
| MT-05 Background run + switching | PASS | M1, M2 | A run reaches approval, selection switches to B, A sidecar pid stays alive and A run completes; B seq unchanged by A events; A unread true and sanitized `run_finished` notification emitted; re-selecting A replays the full backlog exactly once; `markTaskViewed(lastSeq)` clears unread; tail subscription after cursor is empty; B still completes its own run. |
| MT-06 Approval routing/binding | PASS | M1, M2 | Cross-task decision (`taskId` B on A scope and vice-versa), stale proposal hash, stale base hash and wrong task tuple all return `APPROVAL_MISMATCH`/`TOOL_NOT_APPROVED` and change nothing; A's valid approve+execute updates only A's worktree and completes only A's run; B remains pending with its own sidecar pid; A's tool call never appears in B's events; task-scoped `getReview` returns `unavailable` across tasks. |
| MT-07 Concurrency bound and LRU | PASS | M1, M2 | Bound 2 never exceeded (real process liveness); idle LRU eviction stops oldest idle sidecar while preserving worktree/Canon/event history; reactivation replays from Canon and can run; third `startRun` is rejected with `TASK_CONCURRENCY_LIMIT` before any C sidecar/Canon/snapshot exists; focus activation returns `{state:"waiting",reason:"concurrency_limit"}`; draining the queue activates C but never auto-starts a queued run (only lifecycle events, no command rows). ADR §4.2 defines "paused" as the cold idle state; there is no user-visible pause command in v1 (see O-1). |
| MT-08 Sidecar crash isolation | PASS | M1, A3 | Kill A's sidecar while A and B both have non-terminal runs: A restarts with one live replacement (old pid gone, lease owner = replacement pid), A's run terminalized once with `run.failed INTERNAL_ERROR details.reason=app_closed`, pending approval cleared, no `run.started` resume, one `run_interrupted` notification; B pid/seq/events/pending approval unchanged; B approval+execute completes; second opener for A still refused by lease. |
| MT-09 App close mid-run | PASS | M1, A3, A4 | `stopAll()` kills both sidecars/leases; restart recovers A before serving commands: A interrupted run terminalized once (`run.failed app_closed`), no resume, pending approval cleared, Canon valid; B transcript prefix replayed with identical eventIds/seq and no duplicates; B remains mutable and completes a second run; second restart does not terminalize/append again; no duplicate writer. |
| MT-10 Startup restore order | PASS | M1 | Host-factory instrumentation of real sidecars: selected active task restores first; excess non-terminal attention hints (3 attention tasks with bound 2) are recovered one at a time with `maxLive <= 2` and every restored sidecar ready when `start()` resolves; each attention run terminalized once with `app_closed` and never resumed; archived task and extra idle task are not started; separate LRU fixture restores remaining active tasks by `lastActiveAt` descending under bound 2. |
| MT-11 Worktree anomalies | PASS | M1, M2 | Missing (`worktree_missing`), moved via `git worktree move` (`worktree_moved`), detached (`branch_mismatch`) are reported, unavailable, block `startRun` with `TASK_WORKTREE_INVALID`, never recreate/relink/switch/delete; branch preserved. Dirty is informational (`worktree_dirty`), task can run, merge blocked `dirty`, archive preserves the dirty file intact. Diverged reports `manual_merge_required`, task remains usable, merge returns `manual_merge_required` without Git change. M2 anomaly view has `autoRepairActions: []`, terminal escape enabled. |
| MT-12 Fast-forward merge | PASS | M1, M2 | Ready with exact heads; missing/false confirmation blocked; stale base/task heads return `confirmation_mismatch` with expected/actual heads; dirty project root blocks `base_dirty`; dirty task blocks `dirty`; valid merge fast-forwards base HEAD to task head with single-parent history (no merge commit), branch/worktree/Canon/storage retained, repeat returns `up_to_date`. |
| MT-13 Manual merge + terminal escape | PASS | M1, M2 | Diverged branch/base: preflight condition `manual_merge_required`, merge returns `manual_merge_required(diverged)`, base and task heads unchanged, no merge commit/rebase/conflict markers, task can still run. M2 outcome view shows terminal escape; `openTerminalInWorktree` invokes host callback with `{taskId, worktreePath}`, returns `worktree_invalid` for missing worktree and `unsupported` without a callback; terminal/merge absent from tools/RPC methods/Automation READ_ONLY_METHODS. |
| MT-14 Archive/removal/branch deletion | PASS | M1, M2 | Archive stops sidecar, sets `archived`/`archivedAt`, preserves worktree/branch/Canon/blobs/record, refuses active run (`TASK_STATE_CONFLICT`), is not auto-restored; `removeTask` always refuses and deletes nothing even with all removal/branch confirmations; no branch-deletion/force/reset/clean/stash method on supervisor or Git port; no deletion method in M2 view models/automation table; unarchive returns active with worktree/branch/Canon intact. |
| MT-15 Limits, metrics, diagnostics | PASS | M1, M2 | Defaults: 2 live / 20 active / 100 total, 64 MiB Canon, 2 GiB disk; real 20-active default exercised (20 created, 21st `TASK_LIMIT_REACHED` before any branch); configured 2/3 active/total limits enforced before Git mutation and archive/count interactions verified. Metrics report worktree/canon/blob/other/total with timestamp/partial and sum; synthetic 64 MiB+ Canon file in a task's own Canon dir sets per-task `canonWarning` with no Canon row/event; configured disk threshold sets `diskWarning`; default 2 GiB constant asserted instead of allocating 2 GiB. Per-task summaries never contain another task's title/id/path/branch or file content; notification has only `{at,kind,taskId,title}`, title sanitized/truncated ≤80. |
| MT-16 Automation 1.1 scopes | PASS | M1, M2 | Real supervisor + `createTaskAutomationBackend` + real Automation IPC server: 1.1 negotiation; read-only advertises allowed methods and rejects `createTask`/`archiveTask`/`startTask` with `METHOD_FORBIDDEN`; `listTasks` returns sanitized per-task summaries/limits with no cross-task title/path/content; `getStatus`/`getTask`/`listEvents`/`getRuntimeProcesses`/`getRecentErrors`/`getReview` are task-scoped; unknown task returns internal `TASK_NOT_FOUND`; task subscription `subscription.taskId` targets one task, B events never reach A's subscription; 1.0 client defaults to focused task; E2E profile advertises `createTask`/`archiveTask`, creates real worktree/branch, enforces `TASK_LIMIT_REACHED` as internal Automation code, archives while keeping files/branch. |
| MT-17 Wire-neutrality gate | PASS | M1, M2, M3 | `CONTRACT_VERSION=2.0.0`, `RPC_PROTOCOL_VERSION=2.0`, `CANON_VERSION=2.0.0`; exact frozen `COMMAND_TYPES`, `EVENT_TYPES`, `RPC_METHODS`, `TOOL_NAMES`; 96 frozen files under contracts/conformance/conformance-adversarial/docs/contracts hash-identical to baseline; real Canon branch scans valid with frozen envelope key set, only frozen event types, no automation/TASK_* markers in Canon. |

Summary: **16 PASS, 1 FAIL (MT-04), 0 NOT_RUN.**

## 4. Packaged multi-task E2E (designated E2E build, real A1–A4 sidecars)

Local packaging used the same source build (`apps/ade` `build:e2e` + `package:win`,
`build:prod` + `package:win`) with locally cached Electron/native addons; CI builds the
standard MSVC/Windows SDK toolchain from source with no prebuilt fallback (workflow
unchanged for the build path). Both packages used the real staged runtime manifest
(`variant: e2e` / `production`).

Command:

```bash
VIOLETTE_PACKAGED_APP=<dist-release2-e2e/win-unpacked/Violette ADE.exe> \
VIOLETTE_NORMAL_APP=<dist-release2/win-unpacked/Violette ADE.exe> \
VIOLETTE_REQUIRE_PACKAGED_APP=1 \
node packages/verification/dist/cli/verify.js --only e2e --mode real \
  --case E2E-MT-01,E2E-MT-02,E2E-MT-03,E2E-MT-04 \
  --reporter human --out artifacts/verification/multitask/packaged
```

| ID | Result | Owners | Notes |
|---|---|---|---|
| E2E-MT-01 Two tasks, UI create, background switching, same-path edits, approval binding | **FAIL** | **M1, M2** | Fails immediately at `window.__violetteE2E.mtState()`: `Error: This backend does not expose the multi-task shell state.` Screenshot: `artifacts/verification/multitask/screenshots/E2E-MT-01-failure.png`. Routed as F-2. |
| E2E-MT-02 Backend restart restore/replay/interrupted run | **FAIL** | **M1, M2** | Same failure at `mtState()` before task creation (F-2). Screenshot: `E2E-MT-02-failure.png`. |
| E2E-MT-03 FF merge via UI, divergence → `manual_merge_required` | **FAIL** | **M1, M2** | Same failure at `mtState()` (F-2). Screenshot: `E2E-MT-03-failure.png`. |
| E2E-MT-04 Normal package unchanged + no test runtime/in-process loop | PASS | A5, M1, M2, M3 | Both packages: no `in-process-real-composition`, `runPackagedModelLoop`, `violette-test-runtime` markers; no `test-resources`/`test-runtime`; manifest variant matches; automation surface separation markers valid. Normal package launches single-task (`task.taskId="main"`, contract 2.0.0, real separate sidecar/backend pids, provider not configured), read-only only, no `createTask`/controls, `window.__violetteE2E` undefined, `listTasks` reports the legacy active task. |

The packaged cases are written against the documented interface and will exercise the
full flow once F-2 is fixed; they fail at the first multi-task call today. The
programmatic E2E flow after `mtState()` covers UI task creation, UI selection/background
switching, task-scoped runs/approvals via Automation 1.1, same relative path
(`review-target.txt`) modified independently in both worktrees, cross-task approval
rejection, restart restore/replay, and UI merge FF/divergence blocker.

## 5. Routed failures (with exact reproduction)

### F-1 (M1) — Locked Canon lease not surfaced as `canon_locked`

- **Requirement:** MULTITASK_INTERFACE MT-04 ("Second opener fails with `CANON_LOCKED`"),
  ADR-0004 §4.3 ("ambiguous or live lease ... task is marked `canon_locked`/needs
  attention ... never auto-overridden").
- **Observed:** Opening a second sidecar for a live task scope does fail (the sidecar
  exits 1 with `{"error":{"code":"CANON_LOCKED","message":"Canon lease ownership is
  ambiguous; a human override is required","retryable":false}}` on stderr), but the host
  rejects `start()` with `INTERNAL_ERROR: sidecar process exited` and
  `Supervisor.activate()` returns `{state:"blocked",conditions:["runtime_failed"]}`
  instead of including `canon_locked`. The lease itself is not overridden (external
  writer keeps it).
- **Reproduction (real composition, ~2 s):**
  1. `npm run build` at workspace root.
  2. In a temp Git fixture, `sup = await TaskSupervisor.create({stateDir, projectId,
     projectRoot, sidecarPath: packages/runtime-host/dist/bin/sidecar.js,
     compositionPath: packages/skeleton-composition/dist-e2e/index.js})`.
  3. `task = await sup.createTask({title:"Locked lease"})`; `paths = sup.layout.pathsFor(task.record)`.
  4. `host = createTaskRuntimeHost({projectId, task: task.record, paths, stateDir, sidecarPath, compositionPath}); await host.start();` (holds the live lease).
  5. `await sup.activate(task.record.taskId, "focus")` → actual conditions `["runtime_failed"]`, `getTaskSummary().lastError = "INTERNAL_ERROR: sidecar process exited"`; inspect `host.connectionInfo.pid` alive and `paths.canonDir/<taskId>.lock` owned by it. Expected conditions include `canon_locked`; host error/condition should carry `CANON_LOCKED`.
  6. Exact failing test: `MT-04` assertion `locked Canon lease must surface canon_locked; got ["runtime_failed"]`.
- **Route:** M1 host error mapping (`task-supervisor.ts` `failStartUnlocked` checks
  `codeOf(error) === "CANON_LOCKED"`, but `runtime/host.ts` /
  `runtime/client-sdk-adapter.ts` map an early sidecar exit to `INTERNAL_ERROR` and keep
  the sidecar's JSON error only in `stderrTail`). The sidecar itself already emits
  `CANON_LOCKED`; either the host must surface that code from the sidecar stderr/exit or
  the sidecar must answer initialize with the JSON-RPC error before exiting (A3/M1).
  M2's UI relies on the `canon_locked` condition for needs-attention display.

### F-2 (M1/M2 integration) — TaskSupervisor not wired into AdeBackendServer / multi-task RPC / Automation

- **Requirement:** MULTITASK_INTERFACE §2.2/§2.4/§3/§4; MT_HOST §2.2 ("M2 wiring
  required (not done here; `server.ts`/UI are M2-owned)"): backend owns one
  `TaskSupervisor` per opened project, calls `restore(selectedTaskId)` before serving
  commands, exposes `getState()`/`listTasks()`/`createTask()`/`selectTask()`/
  `archiveTask()`/`unarchiveTask()`/`subscribeTask()`/`startRun(taskId,…)`/`decideTool`/
  `mergeTask`/`openTerminalInWorktree`/`markTaskViewed`, exposes `taskSupervisor` or
  `getTaskSupervisor()` so `AdeAutomationService` switches from the legacy backend to
  `createTaskAutomationBackend`, and passes the supervisor to the E2E automation control
  adapter for `taskId` routing.
- **Observed:** `apps/ade/packages/ade-shell/src/node/server.ts` has no `TaskSupervisor`
  or any task-scoped method; it still owns the single legacy `AdeRuntimeHost` for
  `taskId="main"`. `automation-service.ts:readTaskSupervisor(server)` returns `null`, so
  the automation adapter stays legacy (no `createTask`/`archiveTask` in E2E profile, no
  task-scoped `taskId` reads). M2 added UI/controller/common files and the browser E2E
  hooks, but did not modify `server.ts`. In the designated E2E package,
  `window.__violetteE2E.mtState()` calls `service.getState()` and rejects the legacy
  `ShellState` with `Error: This backend does not expose the multi-task shell state.`
- **Reproduction:**
  1. Merge `task/mt-host` (`8532ed8`) and `task/mt-ui` (`84696b5`) over `ab7f2b7`.
  2. `grep -n "TaskSupervisor\|taskSupervisor\|listTasks\|createTask\|selectTask\|mergeTask" apps/ade/packages/ade-shell/src/node/server.ts` → no matches.
  3. Build the E2E package (`apps/ade`: `build:e2e`, `package:win`) and run
     `verify.js --only e2e --mode real --case E2E-MT-01` with
     `VIOLETTE_PACKAGED_APP=<E2E exe>`: the launch succeeds, backend log shows
     `subscribe task=main`, and the case fails with the message above (~10 s). Same for
     E2E-MT-02 and E2E-MT-03. Screenshots captured.
  4. Integration-layer evidence that the M1 pieces work when composed directly:
     MT-16 starts `createTaskAutomationBackend({supervisor, …})` over the real
     `TaskSupervisor` and passes all Automation 1.1 scope/filter/subscription checks;
     MT-01..MT-16 pass through the real host API. The missing piece is the backend/UI
     wiring, not the supervisor or automation backend seam.
- **Route:** M2 owns `server.ts`/`AdeBackendService`/`AdeMultiTaskService` wiring and
  the E2E template `ensureProject`/supervisor bootstrap (per MT_HOST §2.2); M1 owns
  supporting supervisor/automation seams and should confirm `TaskSupervisor.restore`
  startup ordering and `createTaskAutomationBackend` usage. The E2E project root must be
  a Git repository before supervisor creation (our packaged tests pre-initialize
  `e2e-root` with `git init -b main` + initial commit, which is still not sufficient
  until F-2 is fixed).

## 6. Wire-neutrality evidence

- `node scripts/wire-neutrality.mjs` → `PASS wire-neutrality: 96 frozen file(s) unchanged`.
- Baseline: `tests/fixtures/wire-neutrality-baseline.json` records SHA-256 for every
  source/schema/doc file under `packages/contracts`, `packages/conformance`,
  `packages/conformance-adversarial`, `docs/contracts`.
- `git diff ab7f2b7 -- packages/contracts packages/conformance packages/conformance-adversarial docs/contracts` is empty.
- CI adds the same gate to the workspace verification job and the packaged job, so any
  change to frozen packages/catalogs fails before tests/package work can pass.
- MT-17 additionally asserts the frozen version constants, exact command/event/RPC/tool
  catalogs, real Canon scan validity, frozen envelope key set, and absence of
  Automation-only codes in Canon.

## 7. Observations / coverage notes

- **O-1 (M2 pause deviation):** M2's UI exposes a Pause control and reports the host
  build lacks `pauseTask`. ADR-0004 §4.2 explicitly has no user-visible pause command in
  v1; "paused" is the cold idle state after LRU eviction or before first activation.
  MT-07 verifies that semantics (idle-only eviction, preservation, reactivation/resume).
  If Pause is required by the UI milestone, M1/M2 must amend the interface; no MT
  assertion fails for it.
- **O-2 (removal interface text):** `AdeMultiTaskService` still types optional
  `removeTask`/`RemoveTaskInput` with `deleteBranch`, but the product exposes neither
  (v0.3.0 decision). MT-14 asserts the actual behavior (always refused, no deletion
  API/UI) and passes. Interface comments already mark it as not offered; no code change
  requested.
- **O-3 (in-flight mutating-tool crash recovery):** MT-08 kills A while it has a
  non-terminal run awaiting a write approval and verifies B isolation, single
  replacement writer, `run.failed app_closed` terminalization and no resume. The exact
  `tool.outcome_unknown`/unresolved-outcome window requires killing the sidecar between
  `tool.started` and `tool.finished`; the deterministic provider's write is too fast to
  hit deterministically and the host package exposes no fault-injection hook. That
  recovery state machine is covered by the frozen conformance/crash/recovery suites and
  INT crash/recovery cases; task-scoped unresolved blocking is enforced by the runtime
  and M1 host tests. No claim of extra MT-level fault injection is made.
- **O-4 (Windows path length):** Git worktree storage nested under
  `artifacts/verification/<run>/tmp/...` exceeded the legacy Windows MAX_PATH in four
  MT cases during the first run. MT fixtures therefore use short OS-temp directories
  (`nvmt-*`) and clean them up; assertion coverage is unchanged.
- **O-5 (local package build):** Local packaged evidence was built with locally seeded
  Electron/native addons because this host has no MSVC/SDK. CI's packaged job remains
  the standard toolchain from-source build with no prebuilt fallback and the same
  `build:e2e`/`build:prod` + `package:win`/`verify:unsigned` steps.

## 8. Evidence manifest

`artifacts/verification/multitask/manifest.json` is the consolidated machine-readable
manifest (entries MT-01..MT-17 and E2E-MT-01..E2E-MT-04 with status `PASS`/`FAIL`/
`NOT_RUN`, owners, reasons, evidence paths; product commits; wire-neutrality summary;
routed findings). The raw per-layer verification manifests are alongside it in
`artifacts/verification/multitask/integration/manifest.json` and
`artifacts/verification/multitask/packaged/manifest.json`; failure screenshots are under
`artifacts/verification/multitask/screenshots/`. Logs are sanitized (no capability
token, prompt text, tool arguments or other-task content).
