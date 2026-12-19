# NOVAADE Release Notes — Multi-Task 0.3.0

## Release identity

| Field | Value |
|---|---|
| Release name | **Multi-Task 0.3.0** |
| Release tag | `walking-skeleton-v0.3.0` |
| Repository | `abderrahimebenmessahel/nova-ade-ci` (**private**) |
| Branch verified by CI | `integration/multitask-final` |
| **Exact CI-tested commit** | `79e62ad9f8b4e27d27bd12debfdbb34295f3cef0` |
| Workflow | **Walking skeleton verification** |
| **Workflow run** | [50386157908](https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/50386157908), attempt **1**, event `workflow_dispatch` (`strict=true`, `run_packaged=true`) |
| Run conclusion | **success** (both jobs) |
| Job 1 | Workspace verification — success (`155451684088`): **156 PASS, 0 FAIL, 22 NOT_RUN (0 blocking), 18 NOT_APPLICABLE**; manifest `gitHead` `79e62ad…`, `dirty=false` |
| Job 2 | Packaged Windows E2E (final integrated app) — success (`155461677641`): **22 PASS, 0 FAIL, 1 NOT_RUN (0 blocking)**; packaged multi-task E2E manifest **6 PASS, 0 FAIL, 0 NOT_RUN** |
| Host toolchain | Windows runner, Node `22.24.0`, npm `10.9.9`, MSVC `14.44.35207`, Windows SDK `10.0.26100.0`, Electron `45.4.1` |
| Evidence / docs commit | `4fddc81` (`docs/integration/MT_FINAL_VERIFICATION.md` and evidence refresh); verified branch tip `79e62ad` |
| Integration merge on `main` | `26c72672ca76da37e94f7e92e41b0ce0bb060a10` (`--no-ff`, history preserved) |
| Previous stable tag | `walking-skeleton-v0.2.0` at `1d3293f5b37566ff18bd47fa4cd78ef95850b5d8` |

This release integrates `integration/multitask-final` into `main` with merge
history preserved. The product source tree is the tree at the CI-tested commit
`79e62ad9f8b4e27d27bd12debfdbb34295f3cef0`; the commit after it on the branch
(`4fddc81`) is documentation/evidence only, and the release-notes update is a
documentation-only addition on `main`.

Contracts remain frozen at `2.0.0` (RPC `2.0`, Canon format `2.0.0`); no frozen
schema, JSON-RPC method/version, Canon framing, or durable event catalog was
changed (see **Wire neutrality** below).

The packaged-job `22 PASS / 1 NOT_RUN` result is non-blocking: the single
`NOT_RUN` is `SEC-REAL-PROVIDER-SMOKE` (no external-provider credentials were
supplied to CI; see **Accepted non-claims**). The workspace-job `22 NOT_RUN`
entries are all non-blocking: packaged E2E/E2E-AUTO/E2E-MT cases and
`E2E-PACKAGED-APP` (no package in that job; exercised in the packaged job), the
workspace-job artifact profile (same reason), and `SEC-REAL-PROVIDER-SMOKE`.
Both CI jobs ran the wire-neutrality gate and passed.

## Multi-Task 0.3.0 capabilities

### Per-task isolation

- Each task gets its own **Git worktree**, host-generated Git branch
  (`novaade/<taskId>`), **Canon branch** (`canonBranchId`), **blob store**, task
  storage directory, and its own out-of-process **sidecar** with task-scoped
  argv (`--project`, `--task`, `--branch`, `--storage-root`, `--canon-dir`,
  `--blob-dir`, `--project-root <worktree>`). The host reads back
  `(projectId, taskId, branchId)` after start and fails the task on mismatch.
- Task scope is confined: tools, Canon, blobs, events, approvals, review,
  subscriptions and Automation API reads target one task only and never return
  another task's paths or payloads.
- The normal production package uses the multi-task shell for Git-root
  projects (E2E-MT-04). The legacy single-task runtime remains the fallback for
  non-Git-root projects and for backends without the tasks shape.
- `baseCommit` is captured at task creation and frozen for the task's lifetime;
  worktree creation starts from that commit.

### Background execution and UI

- Switching task selection never stops, cancels, or pauses the previous task.
  Every task keeps its own event stream/journal.
- Notifications are limited to `approval_requested`, `run_blocked`,
  `run_interrupted`, and `run_finished`, carrying only
  `{taskId, sanitized/truncated title, kind, at}`; they are suppressed when the
  focused task is the notifying task and the window is focused.
- Unread state is backend-global per task (`ui-state.json`); `markTaskViewed`
  clears it in all windows, and later attention events mark it unread again.
- The multi-task shell provides the task sidebar (active and archived
  sections, state badges, background-running indicator, unread dot, counters),
  task creation dialog with the exact base commit, task header with
  pause/resume/archive/merge actions and anomaly panels, merge panels and
  confirmation, and task-scoped approval and unresolved-outcome cards.
- The manual escape hatch is the existing Theia terminal opened at the task
  worktree (`openTerminalInWorktree`, UI-only). No external OS-terminal launch
  path was added; the terminal remains unavailable to agent tools and
  Automation API clients.

### LRU and concurrency bound

- One sidecar per task; at most `maxLiveSidecars` live (default **2**, range
  `1..8`). Task limits are **20 active / 100 total**, checked before any Git
  mutation. Soft metrics warnings: 2 GiB task disk and 64 MiB Canon; no
  automatic deletion or GC.
- When the live bound is full, activation evicts the **least-recently-active
  idle** task (stopping it cleanly and waiting for exit) before starting the
  target. Idle means no active/non-terminal run, no pending approval or
  execution, no unresolved tool outcome, no in-flight command, and no snapshot
  lag. Running, awaiting-approval, and unresolved tasks are never evicted;
  `pauseTask` is idle-only and shares the same predicate.
- If all slots are non-idle, focus activation waits in a non-durable FIFO queue
  and `startRun` rejects with `TASK_CONCURRENCY_LIMIT` **before** constructing
  or sending `command.task.start` (no Canon row, no run). The queue drains when
  a task becomes idle.
- Startup restore order: selected active valid task first, then attention
  tasks (non-terminal run / pending approval / unresolved outcome, most recent
  journal first), then remaining active tasks by `lastActiveAt` desc,
  `createdAt` desc, `taskId`. At most `maxLiveSidecars` restore live; archived
  tasks never restore; excess attention hints run one-at-a-time recovery.

### Interrupted-run terminalization (existing events only)

- On sidecar/runtime-core `init()` recovery, after the existing
  tool/receipt/evidence/cancellation recovery steps, any run still `running` or
  `blocked` is terminalized:
  - if the last durable provider event is `provider.started` (open turn), emit
    the existing `provider.failed` with `INTERNAL_ERROR` and
    `details.reason: "app_closed"`;
  - then emit the existing `run.failed` with `INTERNAL_ERROR`,
    `retryable: false`, `details: { reason: "app_closed" }`.
- No new event type or error code is added; the frozen schema validates
  `details.reason` unchanged (`novaError.details` is an open object; no
  `CONTRACT_ISSUE`, no schema change). Task-scoped unresolved outcomes remain
  and still block mutations in that task; canonical encodings stay valid; a run
  is never resumed (`command.task.start` is never invoked, no provider driver is
  recreated).
- App quit `stopAll()` stops every live sidecar in deterministic order, awaits
  exit/lease release, and flushes the journal; the next startup terminalizes an
  interrupted run the same way, with no orphan writer or lease.

### Archive, retention, and deletion

- **Archive keeps all files.** Archiving stops the task's sidecar, sets
  `state: "archived"` / `archivedAt`, and preserves the worktree, Git branch,
  Canon, blobs, and task record. Unarchive remains available subject to the
  existing worktree/branch preflight.
- **There is no task deletion or Git branch deletion in v0.3.0.** `removeTask`
  always refuses with `TASK_STATE_CONFLICT`; no branch-deletion API or UI is
  exposed (including the optional merged-branch safe-delete path from the
  interface design). Destructive retention policy is deferred beyond v0.3.0.

### Merge safety (no auto-merge)

- Leaving a task targets the **current HEAD of the project branch**, resolved
  at merge time (not the frozen `baseCommit`). The only merge operation is
  **fast-forward-only** (`git merge --ff-only`) against **exact confirmed
  heads** (`expectedBaseHead` / `expectedTaskHead`); a stale confirmation
  returns `confirmation_mismatch` without any Git change.
- On divergence (or any non-fast-forward condition), the result is
  `manual_merge_required`: **no merge commit, no conflict auto-resolution, no
  rebase**. The human resolves it manually, including via the existing Theia
  terminal opened at the task worktree.
- The project branch is fixed at project open; there is no per-task base-branch
  selection or base-branch change workflow in v0.3.0.

## Automation API 1.1 (internal, additive)

- `@novaade/automation-api` protocol **1.1** is an **internal** local IPC API
  (not the runtime wire contract). A 1.1 server accepts both `1.0` and `1.1`
  requests, negotiates per connection, and echoes the negotiated version.
  1.0 requests without task scoping target the focused task and keep their old
  behavior; new 1.1 clients pass `taskId` explicitly.
- Additive 1.1 surface: `taskId` scope parameters on reads/commands,
  `listTasks` (with limits `maxLiveSidecars` / `maxActiveTasks` /
  `maxTotalTasks`), `AutomationTaskSummary`, task-scoped `subscribe`
  notifications, and E2E-profile-only `createTask` / `archiveTask`.
  Task-scoped durable events keep their existing envelope shape; runtime-scoped
  events (`taskId: null`) delivered on a task subscription are attributed to
  the subscribed task without changing the event object. Task creation and
  archival emit no new durable event type.
- The API remains a local pipe/socket with a capability token, disabled by
  default: `read-only` diagnostics in a normal build only when explicitly
  enabled at launch; the `e2e` control profile exists only in the designated E2E
  build with build-time and runtime gating. It never imports `RuntimeCore`,
  never hosts an in-process runtime, never allocates a durable `seq`, never
  writes or edits Canon, and adds no provider-turn or run-completion RPC.

## MCP adapter (developer surface)

- `@novaade/mcp-adapter` (`novaade-mcp`, MCP over stdio) is a thin developer
  interop layer over the canonical Automation API. It adds no second control
  path and no wire change; every tool call travels through the same
  `AutomationClient` → local pipe/socket → Theia backend automation adapter →
  real out-of-process sidecar path as the CLI and programmatic client.
- Default profile exposes **9 read-only tools**; `--profile e2e` additionally
  exposes **6 gated control tools** (only effective when the connected app also
  reports the `e2e` automation profile). No token flag/env is accepted; the
  canonical client reads the capability token file itself.
- It is a **developer/automation surface, not shipped in the desktop
  application**: it is not part of the Nova ADE package (the normal `app.asar`
  carries no MCP adapter). See `docs/integration/MCP_ADAPTER.md`.

## Verification-test corrections (test-only; not product weakening)

Two packaged multi-task E2E test defects identified during wiring verification
were corrected on the integration branch (`86513f8`); they are test-only
corrections and did **not** weaken product assertions:

- **E2E-MT-02 — flat summary shape:** Automation API 1.1
  `AutomationTaskSummary` is flat, while the rest of the E2E case consumes the
  nested UI DTO shape. `createTaskThroughAutomation` now wraps the flat summary
  into the nested shape; the test's product assertions are unchanged.
- **E2E-MT-04 — normal-package expectation:** the case was rewritten for the
  v0.3.0 requirement that the **normal** package uses multi-task. It asserts
  read-only task-mode Automation 1.1 (`listTasks` with default 2/20/100 limits
  and no legacy `main` task), the rendered multi-task shell (`mt-console`,
  `task-sidebar`, `new-task-button`, empty state, `base branch main`), no legacy
  `nova-shell`, no E2E control surface, and the existing artifact scans (no test
  runtime / in-process model loop markers, variant separation, automation
  surface markers). This replaces the stale v0.2.0 single-task expectation.

Other integration/harness adjustments recorded alongside them (also not product
weakening): MT-05/MT-08 snapshot events are copied so captured "before"
baselines are frozen and the deterministic provider's write-proposal completion
is awaited; the secret-hygiene scanner skips generated `tests/host-build`; the
in-process provider-batch crash fixture opts out of app-close run interruption
(`interruptNonTerminalRunsOnInit: false`) to preserve frozen recovery
expectations while production sidecars keep the new default; and `79e62ad`
normalizes Windows 8.3 short paths in the worktree-move test assertion (the
production comparison already canonicalizes paths). The duplicate `pauseTask`
left by the F1/F2 merge was removed in favor of F1's idle-only implementation
(`86513f8`).

## Wire neutrality

- Frozen boundary unchanged: **runtime wire contract `2.0.0`**, **RPC `2.0`**,
  **Canon format `2.0.0`**.
- **96 frozen files** under `packages/contracts`, `packages/conformance`,
  `packages/conformance-adversarial`, and `docs/contracts` are byte-identical to
  `tests/fixtures/wire-neutrality-baseline.json`.
- `node scripts/wire-neutrality.mjs` → `PASS wire-neutrality: 96 frozen file(s)
  unchanged`; the gate runs in both CI jobs, and MT-17 additionally asserts the
  frozen version constants, command/event/RPC/tool catalogs, real Canon scan
  validity, frozen envelope key set, and absence of Automation-only codes in
  Canon.
- Multi-task error codes (`TASK_NOT_FOUND`, `TASK_ARCHIVED`, `TASK_NOT_LIVE`,
  `TASK_CONCURRENCY_LIMIT`, `TASK_LIMIT_REACHED`, `TASK_STATE_CONFLICT`,
  `TASK_WORKTREE_INVALID`, `TASK_UNRESOLVED_OUTCOMES`,
  `TASK_MERGE_MANUAL_REQUIRED`, plus host-local `TASK_CANON_LOCKED` and
  `TASK_STARTUP_FAILED`) are host/UI/Automation-local and never appear as
  runtime wire `NovaError` codes. Runtime command failures keep the existing
  frozen error catalog. The Terminal is UI-only and not exposed to
  automation/agent tools.

## CI package content hashes (from `packaged-artifact.json`)

Both artifacts are unsigned, built from source on the standard toolchain, with
no prebuilt fallback (`signed: false`, `builtFromSource: true`,
`prebuiltFallback: false`). `packaged-artifact.json` binds both to commit
`79e62ad9f8b4e27d27bd12debfdbb34295f3cef0` and ref
`refs/heads/integration/multitask-final` in run `50386157908` (attempt 1).

| Item | Normal (`production`) | Designated E2E (`e2e`) |
|---|---|---|
| `Nova ADE.exe` SHA-256 | `f07750a37f501ca6636156e875dddcd11312fa02c343bc8b9c182b506845a22a` | `83ac1bfb9da66b13b3a30fe29f5965b556e0b3c9ad96cc37de2ab308423a433e` |
| Executable bytes | 249,978,368 | 249,978,368 |
| `resources/app.asar` SHA-256 | `9e2a5d3158ab7ef023b5bcfa3b8f3d659217a484c7c2248e95d27bf6dc16de9b` | `b663058f6f897f2da8bd89780e0d03d576212d8b23ddc03af17891369f9a04b6` |
| `app.asar` bytes | 156,582,289 | 156,604,796 |
| `resources/runtime/manifest.json` SHA-256 | `0d95e7d6fab2d8d1c88535296a437d0df554aa67e74cfb097d055bb464313475` | `2226b00c60541446551952a127302f8c0492476e6217d01fba3b6339386ce201` |
| Staged sidecar SHA-256 | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` |
| Staged composition SHA-256 | `8b7ec46dffcad3eaba34aeb1534c872122feee5cba000a8357471f7d0082ceb5` | `e231827d3232868d8ffd42d11bc16526c7152a6f768eb1e5642b578de218f251` |
| Variant | `production` | `e2e` |

Private workflow artifacts from run `50386157908`:

| Artifact | ID | Size |
|---|---|---|
| `nova-ade-normal-unsigned-package` | `17269031337` | 216,086,053 B |
| `nova-ade-e2e-unsigned-package` | `17267084580` | 216,092,222 B |
| `walking-skeleton-verification` (workspace evidence) | `17265934070` | 366,492 B |
| `packaged-e2e-evidence` | `17268985589` | 111,230 B |

### Verification totals recorded for this release

- Local gates (Node `22.24.0` / npm `10.9.9`, Windows x64): workspace
  typecheck/build PASS (16 workspaces); root unit **53/53**; frozen conformance
  **71/71 + 30/30**; real conformance **50 PASS** (46 real scenarios + 2
  baseline + 2 static); real integration **18 PASS** (INT-01..INT-16 + 2
  static, corrected INT-14 included); multi-task real integration **19 PASS**
  (MT-01..MT-17 + 2 static, **17/17 MT**); wire-neutrality **PASS (96 frozen
  files)**; shell unit/host **115/115**; packaged smoke **172/172** checks
  across 14 scenarios; packaged E2E-MT **4/4 PASS** (+2 static); security
  **6 PASS, 0 FAIL, 2 NOT_RUN (0 blocking)**; runtime-core **44/44**;
  skeleton-composition **30 pass / 1 Electron-env skip**; runtime-host **37
  pass / 1 Electron-env skip**; E2E template typecheck PASS.
- CI workspace job (`155451684088`): 156 PASS, 0 FAIL, 22 NOT_RUN (0 blocking),
  18 NOT_APPLICABLE; frozen suites 71/71 + 30/30; all real conformance,
  integration, security, performance, traceability and wire-neutrality gates
  green.
- CI packaged job (`155461677641`): standard MSVC `14.44.35207` / Windows SDK
  `10.0.26100.0`; prebuilt-fallback guard empty and native addons rebuilt from
  source; normal and E2E unsigned packages built from the same commit and
  hash-bound; packaged verification 22 PASS, 0 FAIL, 1 NOT_RUN (0 blocking);
  packaged multi-task E2E `E2E-MT-01..E2E-MT-04` **6 PASS, 0 FAIL, 0 NOT_RUN**.

## Accepted non-claims

This release does **not** claim any of the following:

- **No task deletion or Git branch deletion.** Archive preserves the worktree,
  branch, Canon, blobs and task record; `removeTask` always refuses; no
  branch-deletion API or UI exists in v0.3.0.
- **No auto-merge.** Merges are fast-forward-only with exact-head confirmation;
  divergence returns `manual_merge_required` with no merge commit, rebase, or
  conflict auto-resolution.
- **No Browser preview.**
- **No signing, installer, or auto-update.** Artifacts are unsigned unpacked
  Windows packages kept as private CI artifacts; no signing, installer,
  auto-update, public release, or public artifacts are produced.
- **No power-loss durability claim.** Windows directory durability remains
  reported honestly as `unsupported_platform`; no power-loss guarantee is
  claimed.
- **No external-provider re-run in this milestone.** The external-provider
  path was not re-executed for v0.3.0; `SEC-REAL-PROVIDER-SMOKE` remains
  `NOT_RUN` in CI (non-blocking, no credentials supplied). The **v0.2.0
  live-provider evidence stands** (smoke v2.1 PASS, recorded at
  `walking-skeleton-v0.2.0`), and no broader provider/matrix compatibility
  claim is made.

## Evidence locations

- Private workflow run and artifacts:
  <https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/50386157908>
- Final integration verification and release-gate checklist:
  `docs/integration/MT_FINAL_VERIFICATION.md`
- Design and binding decisions:
  `docs/adr/ADR-0004-task-isolation-and-worktrees.md`,
  `docs/integration/MULTITASK_INTERFACE.md`,
  `docs/integration/MULTITASK_DECISIONS.md`
- Host, UI, wiring and verification records:
  `docs/integration/MT_HOST.md`, `docs/integration/MT_UI.md`,
  `docs/integration/MT_WIRING.md`,
  `docs/integration/MT_VERIFICATION.md` (historical M3 route report; its
  F-1/F-2 findings are resolved by F1/F2 and the final integration)
- Automation API and MCP adapter:
  `docs/integration/AUTOMATION_API.md`, `docs/integration/MCP_ADAPTER.md`
- Machine-readable evidence:
  `artifacts/verification/multitask/manifest.json` (21/21 PASS),
  `artifacts/verification/multitask/integration/manifest.json` (19 PASS,
  0 FAIL, 0 NOT_RUN),
  `artifacts/verification/multitask/packaged/manifest.json` (6 PASS, 0 FAIL,
  0 NOT_RUN), `artifacts/verification/multitask/packaged-smoke.json` (172/172),
  `artifacts/verification/real-conformance/`,
  `artifacts/verification/real-integration/`,
  `artifacts/verification/security-final/`
- Packaged hashes: CI `packaged-artifact.json` (uploaded in
  `packaged-e2e-evidence`) and the table above
- Earlier release notes and capabilities:
  `walking-skeleton-v0.2.0` at
  `1d3293f5b37566ff18bd47fa4cd78ef95850b5d8` (Real Provider 0.2.0; live-provider
  smoke v2.1 evidence `apps/ade/evidence/LIVE_PROVIDER_SMOKE_V2_1.json` in that
  tree)
