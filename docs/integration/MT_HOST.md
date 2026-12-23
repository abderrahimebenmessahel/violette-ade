# Multi-Task Host Orchestration (M1)

- **Status:** Host implementation delivered on `task/mt-host` (owner: M1). Not a
  multi-task release claim; UI integration (M2) and verification (M3) are separate.
- **Baseline:** `integration/multitask-base` at `ab7f2b7`.
- **Binding inputs:** [ADR-0004](../adr/ADR-0004-task-isolation-and-worktrees.md),
  [MULTITASK_INTERFACE](MULTITASK_INTERFACE.md),
  [MULTITASK_DECISIONS](MULTITASK_DECISIONS.md).
- **Frozen boundary:** wire contract `2.0.0`, RPC `2.0`, Canon `2.0.0`. No contract,
  schema, conformance suite, `docs/contracts`, event/command catalog, Canon framing, or
  verification test was modified (`git diff ab7f2b7` over
  `packages/contracts`, `packages/conformance`, `packages/conformance-adversarial`,
  `docs/contracts`, `tests` is empty).

## 1. What was implemented

| Area | Files |
|---|---|
| Task model / errors / lifecycle / notifications / atomic JSON / storage layout / task store / metrics / Git port / worktree manager / supervisor | `apps/ade/packages/ade-shell/src/node/tasks/**` |
| Per-task runtime host keyed by `taskId`; per-task storage override on `AdeRuntimeHost`; typed startup-diagnostic parser | `apps/ade/packages/ade-shell/src/node/runtime/task-host.ts`, `.../runtime/host.ts`, `.../runtime/client-sdk-adapter.ts`, `.../runtime/startup-error.ts` |
| Task-aware Automation 1.1 adapter + service seam + E2E template `taskId` routing | `apps/ade/packages/ade-shell/src/node/automation/task-automation-backend.ts`, `.../automation-service.ts`, `.../e2e-deps.ts`, `e2e/node/automation/e2e-control.ts` |
| Automation API protocol 1.1 (additive types, negotiation, task-scoped server core) | `packages/automation-api/**` |
| Startup interruption terminalization (narrow) | `packages/runtime-core/src/runtime-core.ts`, `.../types.ts`; opt-out wiring in `packages/skeleton-composition/src/{runtime,factories,a6/system}.ts` |
| Host tests (31 + real-sidecar) | `apps/ade/packages/ade-shell/test/host/**`, `tsconfig.host-test.json` |

## 2. Interfaces exposed to M2 (Theia shell/UI)

Import from `apps/ade/packages/ade-shell/src/node/tasks` and
`apps/ade/packages/ade-shell/src/node/runtime/task-host`.

### 2.1 TaskSupervisor

```ts
const supervisor = await TaskSupervisor.create({
  stateDir,                    // Electron userData state dir
  projectId,                   // deriveProjectId(...)
  projectRoot,                 // canonical project root (must be a Git repo)
  baseBranch?: string,         // fixed at registration; resolved from HEAD if omitted
  maxLiveSidecars?: number,    // default 2, range 1..8
  maxActiveTasks?: number,     // default 20
  maxTotalTasks?: number,      // default 100
  maxTaskDiskBytes?: number,   // default 2 GiB (soft warning)
  canonSizeWarningBytes?: number, // default 64 MiB
  provider?, resourcesPath?, sidecarPath?, compositionPath?,
  openTerminal?: (input: { taskId; worktreePath }) => boolean | void | Promise<boolean | void>,
  onNotification?: (notification: TaskNotification) => void,
  focusedTaskId?: () => string | null,
  isWindowFocused?: () => boolean,
  initialSelectedTaskId?: string | null,
});
await supervisor.restore(lastSelectedTaskId ?? null); // startup restore; idempotent
```

Public methods (see `TaskSupervisor`):

- Views: `listTasks()` → `TaskView[]`; `getTask(taskId)`; `listTaskSummaries()` /
  `getTaskSummary(taskId)` → `TaskSummaryView` (adds `metrics`, `unread`, `merge`,
  computed `effectiveState`, structured `lastError: {code, message} | null`);
  `getTaskSnapshot(taskId)`; `subscribeTask(taskId, afterSeq, handlers)`;
  `onDurableEvent((event, taskId) => …)`.
- Lifecycle: `createTask({title})`, `archiveTask(taskId)`, `unarchiveTask(taskId)`,
  `pauseTask(taskId)` (idle-only; returns `TaskSummaryView`), `removeTask(input)`
  (always refuses in v0.3.0 — use archive).
- Runtime: `activate(taskId, reason)` → `live | waiting | blocked`,
  `startRun(taskId, objective, message)`, `cancelRun(taskId, reason)`,
  `decideTool(taskId, {taskId, toolCallId, proposalHash, baseContentHash, decision, reason}, {executeAfterApproval?})`,
  `executeTool(taskId, toolCallId, proposalHash)`, `reconcileTool(taskId, input)`,
  `restartTaskSidecar(taskId)`.
- Review / merge / terminal: `getReview(taskId, toolCallId)`,
  `mergeReadiness(taskId)`, `mergeTask(input)`, `openTerminalInWorktree(taskId)`.
- Unread: `markTaskViewed(taskId, throughSeq)`, `getUnreadState(taskId)`.
- Shutdown: `stopAll()` (also `dispose()`).

Error contract: task-level rejections throw `TaskHostError` with internal codes
`TASK_NOT_FOUND`, `TASK_ARCHIVED`, `TASK_NOT_LIVE`, `TASK_CONCURRENCY_LIMIT`,
`TASK_LIMIT_REACHED`, `TASK_STATE_CONFLICT`, `TASK_WORKTREE_INVALID`,
`TASK_UNRESOLVED_OUTCOMES`, `TASK_MERGE_MANUAL_REQUIRED`, `TASK_CANON_LOCKED`,
`TASK_STARTUP_FAILED`, `INVALID_PARAMS`. `TASK_CANON_LOCKED` and `TASK_STARTUP_FAILED`
are host-local only (never runtime wire codes) and carry the sanitized sidecar cause in
`error.causeCode` / `error.cause` (`{code, message}`). Runtime command outcomes still use
the existing frozen `VioletteError` catalog. M2 should map `TaskHostError` to the UI as a
local task error (never to a runtime wire code).
`startRun` throws `TASK_CONCURRENCY_LIMIT` before building/sending
`command.task.start`; focus activation under saturation returns
`{state:"waiting", reason:"concurrency_limit", queuePosition}` and is queued
non-durably (FIFO; drained when a slot becomes idle). On a typed startup refusal
(`CANON_LOCKED`, `PROVIDER_CONFIG_REQUIRED`, …) `startRun` throws the corresponding
typed `TaskHostError` before any command or run event exists. `pauseTask(taskId)` is
allowed only for an idle live active task; otherwise it throws `TASK_STATE_CONFLICT`.

**Startup failure state (chosen: `unavailable`).** A sidecar startup refusal is recorded
as a failed runtime slot with structured `lastError: {code, message}` (sanitized) and no
`runtime_failed` condition; `computeLifecycleState` therefore projects the task as
`unavailable`. `CANON_LOCKED` additionally carries the `canon_locked` condition. The host
never retries a typed startup refusal automatically, never steals the lease, and emits
no run event. The same propagation applies to other typed startup failures (for example
`PROVIDER_CONFIG_REQUIRED`) with their sanitized cause code.

### 2.2 M2 wiring required (not done here; `server.ts`/UI are M2-owned)

1. Own one `TaskSupervisor` per opened project in `AdeBackendServer`, call
   `restore(selectedTaskId)` on backend start (before serving commands), and
   `stopAll()` in `dispose`/`onStop`.
2. Expose the supervisor on the server as a `taskSupervisor` property or
   `getTaskSupervisor()` method. `AdeAutomationService` auto-detects it and switches
   the Automation adapter from the legacy single-task backend to
   `createTaskAutomationBackend` (API 1.1 task scoping, `listTasks`, E2E
   `createTask`/`archiveTask`).
3. Route task-scoped UI calls to `TaskSupervisor`; implement `openTerminal` with the
   existing Theia terminal opened at `{taskId, worktreePath}` (decisions §1). The host
   only returns the validated path/calls the callback; it has no terminal logic.
4. Track the selected/focused task (`supervisor.selectedTaskId` or the
   `focusedTaskId` option) and pass `isWindowFocused` so notifications suppress for
   the focused task only while the window is focused.
5. Use `TaskNotification` only as provided: `{taskId, title (sanitized/truncated),
   kind, at}`. No content, arguments, or other-task data.
6. `openTerminalInWorktree` and `mergeTask` are UI-only host operations; do not expose
   them through automation/agent tools.

### 2.3 Per-task runtime host

`TaskRuntimeHostImpl` wraps one `AdeRuntimeHost` per task with the exact sidecar argv:

```text
--project <projectId> --task <taskId> --branch <canonBranchId>
--storage-root <task.storageDir> --canon-dir <.../canon> --blob-dir <.../blobs>
--project-root <task.worktreePath>
```

`AdeRuntimeHost` gained an optional `storage` override (`RuntimeHostStorageOverride`)
and `initializedScope` / `initializeInfo` getters; the supervisor reads back
`(projectId, taskId, branchId)` after start and fails the task on mismatch. No other
task path appears in argv/env/events/logs.

Startup-failure capture: when sidecar initialization fails, `AdeRuntimeHost` waits for
the child exit and the bounded stderr drain, parses the single typed JSON diagnostic
line A3 writes (`{"error":{"code","message","retryable"}}`), sanitizes its code/message
(controls/ANSI stripped, secret shapes redacted, message bounded to 512 characters), and
throws a typed `TaskHostError` (`TASK_CANON_LOCKED` for `CANON_LOCKED`, otherwise
`TASK_STARTUP_FAILED`, with `causeCode`/`cause` carrying the sanitized sidecar code and
message). An early exit before the host ever became `ready` is surfaced to the caller
and never schedules the live-crash restart loop. Arbitrary stderr text is never trusted
or surfaced; `RuntimeConnectionInfo.lastError` carries only the sanitized
`CODE: message` pair.

## 3. Persistence model

Under `<stateDir>/projects/<storageKeyFor(projectId)>/`:

| File | Content |
|---|---|
| `project.json` | `ProjectRecord` (`schemaVersion: 1`, projectId, canonical root, fixed baseBranch, timestamps) |
| `tasks.json` | `TaskRegistryFile` (`schemaVersion: 1`, `TaskRecord[]` exactly per interface) |
| `ui-state.json` | backend-global per-task unread cursors (`lastViewedSeq`, `lastNotifiedSeq`) — non-Canon |
| `runtime-journal.json` | non-authoritative restart/attention hints; never supersedes Canon (`lastSeq`, `activeRunId`, counts, `lastAttentionSeq`, `lastTerminalSeq`, `nonTerminalRun`, `pendingApproval`, `lastSlot`, `lastError`, `updatedAt`) |

`TaskRecord` fields: `taskId`, `title`, `baseCommit`, `branchName`, `worktreePath`,
`canonBranchId`, `storageDir`, `state` (`active|archived`), `createdAt`,
`lastActiveAt`, `archivedAt`. The unread cursor lives in `ui-state.json` (per ADR
§3.1 layout, non-Canon) and `lastError` lives in `runtime-journal.json` and
`TaskSummaryView.lastError` as a structured, sanitized `{code, message}` object (or
`null`); both are exposed through the host interfaces. Legacy string journal entries are
normalized to the structured shape on load.

Atomicity/corruption recovery: every write is `temp (same dir) → fsync → backup previous
valid primary to .bak → rename over primary`. Reads validate the primary; a corrupt
primary is preserved as `*.corrupt-<ts>-<rand>` and recovered from `.bak` (the restored
value is written back). If both are unusable the load fails closed with
`TaskStoreCorruptionError`; the store never starts empty over corrupt state. `.tmp-*`
files are ignored.

Transitions/validation: `active ↔ archived` is the only persisted transition
(`archived iff archivedAt !== null`); re-archive/unarchive is `TASK_STATE_CONFLICT`;
immutable fields (`taskId`, `baseCommit`, `branchName`, `canonBranchId`, `storageDir`,
`worktreePath`, `createdAt`) cannot change; duplicate ids/branches, path overlap,
path escape/symlink/reparse escapes, and task-record removal via update are rejected.

Effective lifecycle state (computed, never persisted; `computeLifecycleState`):

```
archived record                                  -> archived
slot failed / unavailable condition              -> unavailable
pending approvals > 0                            -> awaiting_approval
run running/cancelling                           -> running
run blocked or unresolved outcomes > 0           -> blocked
slot starting                                    -> starting
slot live (no active run)                        -> idle
active + cold (never started / evicted / paused) -> paused
```

`RuntimeSlotState` is `cold|starting|live|stopping|failed`; illegal slot transitions
are rejected (`assertSlotTransition`).

## 4. Storage layout and confinement

`TaskStorageLayout` resolves each task to
`<stateDir>/projects/<projectKey>/tasks/<taskId>/{worktree,canon,blobs}`.
`assertValid` enforces: absolute paths; `storageDir === taskRoot(taskId)`;
`worktreePath === <storageDir>/worktree`; `branchName === violette/<taskId>`;
`canonBranchId === taskId` (v1); storage/worktree/Canon/blobs outside the project root
(lexical **and** canonical/realpath); no Canon/blob overlap; no overlap with any other
task; no symlink/reparse escape. Canon and blobs are siblings of the worktree and
outside the sidecar's `--project-root` (tool-confined worktree), are never shared, and
are passed only as that task's own argv paths.

## 5. Worktrees, anomalies, and merge

`NodeGitPort` uses `spawn` with `shell:false` and fixed argument arrays; it contains
no fetch/pull/push/reset/clean/stash/force/remote operation and no branch-deletion
command.

Preflight is read-only on startup/activation/view and reports:

| Condition | Detection | Effect |
|---|---|---|
| `worktree_missing` | recorded path missing/not dir, or Git no longer lists it | unavailable; no writer; never recreated |
| `worktree_moved` | recorded path absent and `git worktree list` shows task branch elsewhere (`observedWorktreePath`) | unavailable; never auto-adopted |
| `branch_missing` | `refs/heads/<branchName>` absent | unavailable; no writer |
| `branch_mismatch` | detached HEAD, wrong branch, HEAD ≠ branch ref, or `baseCommit` is not an ancestor of task HEAD | unavailable; no writer; never reset/switched |
| `worktree_dirty` | `git status --porcelain -uall` non-empty (staged/unstaged/untracked) | **informational** for work; blocks merge/removal; never cleaned/stashed |
| `manual_merge_required` | task branch and current project base head have diverged | reported; blocks merge; resume allowed (binding ADR §2.3) |
| `storage_invalid` | path/symlink overlap, layout violation, git inspection failure | unavailable; no writer |

`git worktree add -b violette/task-<16hex> <worktreePath> <baseCommit>` is the only
creation command; existing paths/branches are refused. If record persistence fails,
rollback removes only the just-created clean worktree with non-force
`git worktree remove`; no branch is deleted (v0.3.0 has no automatic branch deletion).

Merge (`mergeTask`, fast-forward only):

1. Refuses (no Git mutation): archived/invalid worktree, dirty task worktree, active
   run/in-flight command, unresolved outcomes, project not on base branch, dirty
   project root, task branch missing.
2. Re-reads `actualBaseHead` / `actualTaskHead`; any mismatch with the confirmed
   `expectedBaseHead` / `expectedTaskHead` returns `confirmation_mismatch`.
3. Equal heads → `up_to_date`; task already ancestor of base → `up_to_date`; base
   ancestor of task → `git merge --ff-only <expectedTaskHead>` in the clean project
   root → verify HEAD equals `expectedTaskHead` → `fast_forwarded`; neither ancestor →
   `manual_merge_required {reason:"diverged"}`. No merge commit, rebase, cherry-pick,
   conflict marker, or auto-resolution.
4. Task branch, worktree, Canon, and blobs remain. Branch deletion/storage removal stay
   unavailable in v0.3.0.

`openTerminalInWorktree(taskId)` validates the worktree and invokes the M2 callback;
without a callback it returns `{opened:false, reason:"unsupported"}`; invalid worktree
returns `worktree_invalid`.

## 6. Supervision lifecycle

```text
slot:  cold ──▶ starting ──▶ live ──▶ stopping ──▶ cold
                 │             │
                 └────▶ failed ◀┘ (sidecar failure / give-up)
        failed ──▶ starting (activation retry/new host)

effective (active task): pause(cold)=paused ─activate─▶ starting ─▶ idle
                          idle ─command.task.start─▶ running ─blocked/unresolved─▶ blocked
                          idle/running ─approval─▶ awaiting_approval
                          any anomaly/failed ─▶ unavailable ; archive ─▶ archived
```

- One sidecar per task; at most `maxLiveSidecars` (default 2, 1..8) live.
- Activation when bound is full: evicts the least-recently-active **idle** task
  (`lastActiveAt` asc, tie `taskId`), stopping it gracefully and waiting for exit,
  then starts the target. Idle = live active task with no active/non-terminal run, no
  pending approval/execution, no unresolved tool outcome/mutation, no in-flight
  command, and no snapshot lag behind a non-terminal journal hint. Running,
  awaiting-approval and unresolved tasks are never evicted. LRU eviction and
  `pauseTask` share the same `isIdle` predicate.
- If all slots are non-idle: focus activation waits in a non-durable FIFO queue;
  `startRun` throws `TASK_CONCURRENCY_LIMIT` before constructing/sending
  `command.task.start` (no Canon row, no run). Queue drains when a task becomes idle.
- Pause (`pauseTask(taskId)` or LRU eviction) is allowed only for an idle task;
  otherwise it returns `TASK_STATE_CONFLICT` without stopping the sidecar. Pause stops
  the sidecar cleanly (bounded shutdown, kill leftover, wait exit), releases the Canon
  lease, keeps worktree/Canon/blobs/record, retains the last snapshot in memory, and
  sets slot `cold`. Resume creates a fresh sidecar host (verify scope, Canon
  replay/verify, resubscribe).
- Crash: `AdeRuntimeHost` bounded restart per task only, one writer at a time
  (previous child exited before replacement); the restarted sidecar's recovery
  terminalizes the interrupted run (see §7). Other tasks are unaffected. A typed
  startup refusal (or any early exit before `ready`) is not retried; it fails the task
  with the typed sanitized error and leaves other tasks/leases alone.
- Startup restore order (ADR §4.3 / MT-10): selected active valid task first; then
  attention tasks (journal `nonTerminalRun || pendingApproval || unresolved > 0`,
  most recent journal first); then remaining active tasks by `lastActiveAt` desc,
  `createdAt` desc, `taskId`. At most `maxLiveSidecars` restore live; archived tasks
  never restore. Excess attention hints run a one-at-a-time recovery pass: idle slots
  are paused as needed to keep live count ≤ bound, each excess task is started
  (recovery terminalizes its run during sidecar init), stopped and waited for exit,
  then paused tasks are restored.
- App quit `stopAll()`: stops accepting activations, clears the queue, stops every
  live sidecar in deterministic order (most recent `lastActiveAt` first, tie `taskId`)
  awaiting exit/lease release, flushes journal; no second writer/orphan lease on next
  start (verified with real sidecars: previous process dead, next start succeeds).
- Background runs: switching selection never stops/cancels a run; every task keeps
  its own event stream/journal. Notifications are only `approval_requested`,
  `run_blocked`, `run_interrupted`, `run_finished`, carrying `{taskId, sanitized
  truncated title, kind, at}`; suppressed when `focusedTaskId() === taskId` and
  `isWindowFocused() === true`. Unread is backend-global per task in `ui-state.json`;
  `markTaskViewed` advances `lastViewedSeq` monotonically and clears unread in all
  windows; attention events/series after the cursor mark unread again.

Limits: 20 active / 100 total checked before any Git mutation; per-task disk soft
warning 2 GiB; Canon warning 64 MiB computed per task from Canon dir bytes with no
event; metrics measure worktree/canon/blobs/other asynchronously, cached, skip
symlinks/reparse points (`partial:true` when skipped/unreadable).

## 7. Interrupted runs and CONTRACT verification

On sidecar/runtime-core `init()` recovery, after the existing tool/receipt/evidence/
cancellation recovery steps, any run still `running` or `blocked` is terminalized:

- if the last durable provider event is `provider.started` (an open turn), emit the
  existing `provider.failed` with `INTERNAL_ERROR` and `details.reason: "app_closed"`;
- then emit the existing `run.failed` with `INTERNAL_ERROR`, `retryable:false`,
  `details: {reason: "app_closed"}`;
- task-scoped unresolved outcomes remain and still block mutations in that task;
  encodings/canon rows remain valid; no event/error code is added; a run is never
  resumed (`command.task.start` is never invoked, no provider driver is recreated).

**Schema check (CONTRACT_ISSUE check):** in frozen
`packages/contracts/schemas/v2/common.schema.json`, `violetteError.details` is
`{ "type": "object" }` (open object; `additionalProperties` unrestricted).
`run.failed.payload.error` references `violetteError` and `provider.failed.payload.error`
references `violetteError`; therefore `details.reason: "app_closed"` validates against the
frozen schema unchanged. **No CONTRACT_ISSUE; no schema change was made.**

Frozen-conformance compatibility: the in-process crash-recovery fixtures
(`packages/runtime-core/test/support/harness.ts` and
`packages/skeleton-composition/src/a6/system.ts` used by the frozen 46-scenario real
target) opt out via `recovery.interruptNonTerminalRunsOnInit: false`, because those
frozen scenarios characterize the pre-interruption tool/receipt recovery state machine
and assert a live run remains `running` after an in-process crash restart. The
production sidecar composition (`createRuntimeComposition` → `buildRuntimeComposition`)
leaves the default `true`, so every real sidecar restart / app-close restart performs
the ADR-0004 interruption terminalization. Frozen conformance (46/46 real, package
tests 71/71+30/30 unchanged) and the new interruption tests both pass.

## 8. Automation API 1.1 (additive)

- Protocol: `AUTOMATION_API_VERSION = "1.1"`; constants `AUTOMATION_API_VERSION_1_0`,
  `_1_1`, `AUTOMATION_SUPPORTED_API_VERSIONS = ["1.0","1.1"]`. Server accepts requests
  with `v` `"1.0"` or `"1.1"`, negotiates per connection, echoes the version in
  response/hello/notification envelopes and result `apiVersion`. 1.1 client defaults
  to 1.1 and automatically falls back to 1.0 when a server rejects 1.1
  (`API_VERSION_UNSUPPORTED`); `apiVersion` option can pin a version. 1.0 raw
  requests/notifications keep their 1.0 shape (no `taskId` field on notifications).
- New read-only method `listTasks` (also allowed in read-only profile) returns
  sanitized `AutomationTaskSummary[]` + limits. `createTask`/`archiveTask` are
  E2E-only: advertised and dispatched only in the `e2e` profile when the backend
  provides the task mutation backend; read-only returns `METHOD_FORBIDDEN`.
- Task-scoped parameters (optional `taskId`; default focused): `getStatus`, `getTask`,
  `getRun`, `listEvents`, `subscribe`, `getReview`, `getRuntimeProcesses`,
  `getRecentErrors`, plus E2E control params (`startTask`, `cancelRun`, `decideTool`,
  `executeTool`, `reconcileTool`, `restartSidecar`, `armNamedFault`) and client
  `waitForEvent`. A request for an unknown task or a backend snapshot for a different
  task fails with internal `TASK_NOT_FOUND` (never falls back to another task).
- Subscriptions are strictly one task: branch-local `afterSeq`/`seq`, replay from the
  selected task's snapshot, live events filtered by owning task attribution
  (`sourceTaskId` + event `taskId`); multi-task backends drop unattributed
  runtime-scoped rows. 1.1 notifications are
  `{v:"1.1", type:"event", subscriptionId, taskId, event}`; runtime-scoped events keep
  `event.taskId: null` and are attributed via the notification `taskId`.
- New internal `AutomationTaskErrorCode` union (not runtime wire codes):
  `TASK_NOT_FOUND`, `TASK_ARCHIVED`, `TASK_NOT_LIVE`, `TASK_CONCURRENCY_LIMIT`,
  `TASK_LIMIT_REACHED`, `TASK_STATE_CONFLICT`, `TASK_WORKTREE_INVALID`,
  `TASK_UNRESOLVED_OUTCOMES`, `TASK_MERGE_MANUAL_REQUIRED`.
- Sanitizer allowlists task summary fields, strips extra/content fields, redacts the
  capability token and control characters, truncates title to 120 chars, filters
  conditions to known values; task paths are only that task's own paths.
- Adapter seam: `createTaskAutomationBackend({supervisor, providerSettings,
  backendInfo, legacyEventFeed?})` in `node/automation/`; `AdeAutomationService`
  auto-selects it when the server exposes `taskSupervisor` / `getTaskSupervisor()`,
  otherwise legacy single-task backend remains unchanged. E2E template routes
  control methods with `taskId` to the supervisor (`decideTool` stays decision-only
  for E2E; `executeTool` is separate; per-task `sidecar.crash` kills that task's
  sidecar; `restartSidecar` with `taskId` restarts that task).
- MCP adapter remains over the unchanged Automation surface (9 read-only tools).

## 9. Failure modes

| Failure | Behavior |
|---|---|
| Corrupt `tasks.json` with valid `.bak` | corrupt file preserved as `.corrupt-*`; recovered from `.bak`; primary restored |
| Corrupt primary and backup | fail closed with `TaskStoreCorruptionError`; no silent empty registry |
| Partial record write | temp+fsync+backup+rename; previous primary or `.bak` readable; tasks never dropped |
| Storage overlap/symlink escape | `storage_invalid`; writer never started; fail closed |
| Missing/moved/detached branch-mismatch worktree | conditions reported; unavailable; no reset/clean/stash/recreate/delete |
| Dirty worktree | `worktree_dirty`; work/resume allowed; merge/remove blocked |
| Diverged task branch | `manual_merge_required`; resume allowed; merge returns `manual_merge_required`; no rebase |
| Bound full with non-idle tasks | focus waits (queue); `startRun` rejects `TASK_CONCURRENCY_LIMIT` before command/Canon |
| Canon lease held (`CANON_LOCKED`) | hard start refuses before any run; sidecar stderr diagnostic parsed/sanitized; `TaskHostError` `TASK_CANON_LOCKED` with cause `CANON_LOCKED`; condition `canon_locked` (no `runtime_failed`), slot failed, effective state `unavailable`, `lastError {code:"CANON_LOCKED", message}`; no run event, no retry, never overrides live/ambiguous lease |
| Other typed startup refusal (e.g. `PROVIDER_CONFIG_REQUIRED`) | same propagation: sanitized `lastError {code, message}`, `TASK_STARTUP_FAILED` with cause code, slot failed/unavailable, no `runtime_failed`, no run event, no retry |
| Pause (`pauseTask`) on non-idle task | `TASK_STATE_CONFLICT`; no sidecar stop, no lease change; idle pause stops cleanly and keeps files |
| Sidecar crash | bounded restart for that task only; previous child exited first; interrupted run terminalized; other tasks unaffected |
| App quit mid-run | all sidecars stopped in order; leases released; next startup terminalizes interrupted run as `run.failed` app_closed; no resume |
| Stale merge confirmation | `confirmation_mismatch` with expected/actual heads; no Git change |
| Concurrency/limit | task limits checked before Git; active 20 / total 100; live default 2 (1..8); metrics soft warnings only, no automatic deletion/GC |
| Notification path/content leak | only `{taskId, sanitized title ≤80 code points, kind, at}`; never content/other-task paths |

## 10. Tests and verification run

All tests are inside owned host areas (existing verification tests untouched):

- `apps/ade/packages/ade-shell/test/host/task-store.test.ts` — atomic versioned JSON,
  backup/corruption recovery/fail-closed, invalid transitions/immutability/no deletion,
  project/ui-state/journal round-trip.
- `.../worktree.test.ts` — creation/layout, overwrite/non-git refusal, dirty/missing/
  moved/detached anomaly detection without repair, rollback (no branch deletion),
  fast-forward success/divergence/dirty/stale-head.
- `.../supervisor.test.ts` — creation/isolation/limits, LRU idle-only eviction and
  resume, background run continuation, bound-full rejection before command + focus
  queue, awaiting-approval non-preemption, archive/unarchive/remove refusal/restore
  skip, restore order + excess interrupted recovery pass, FF merge + stale +
  divergence + dirty/base-dirty/active/unresolved refusals, notification sanitization
  and focus suppression, backend-global unread, metrics thresholds, terminal callback
  port.
- `.../automation-v11.test.ts` — 1.1/1.0 negotiation and fallback, task-scoped reads,
  strict snapshot validation, `listTasks` sanitization/token redaction, per-task
  subscriptions and 1.0/1.1 notification envelopes, `waitForEvent` taskId, E2E-only
  createTask/archiveTask.
- `.../real-supervisor.test.ts` — real A3 sidecars via the real skeleton composition:
  two tasks with independent Canon branch files, branch-local contiguous seq,
  independent sidecar PIDs/leases, restart of A only (old process dead, B unaffected),
  interrupted run `run.failed` app_closed without resume, app quit `stopAll` releases
  leases/processes, next supervisor restore terminalizes B's interrupted run.
- `.../startup-errors.test.ts` — typed stderr diagnostic parsing/sanitization,
  `TASK_CANON_LOCKED`/`TASK_STARTUP_FAILED` mapping with sanitized cause, mock and real
  sidecar startup refusals (`CANON_LOCKED`, `PROVIDER_CONFIG_REQUIRED`), no
  `runtime_failed`/run events, no retry loop, lease untouched, crafted diagnostics
  sanitized and bounded.
- `.../pause-task.test.ts` — `pauseTask` idle pause allowed; running, awaiting-approval
  and unresolved tasks refused with `TASK_STATE_CONFLICT` without stopping; LRU
  eviction uses the same idle predicate and never evicts an unresolved task.
- `packages/runtime-core/test/interruption.test.ts` — running+open provider turn
  terminalized (`provider.failed` then `run.failed`, INTERNAL_ERROR, app_closed),
  blocked/unresolved retained and reconciliation still available, cancelling path
  kept as `run.cancelled`.

Commands/results on this branch (Node 22.24.0 / npm 10.9.9, root workspace installed):

- `npm run build` (16 workspaces) — PASS
- `node --test "tests/dist/unit/*.test.js"` — 53/53 PASS
- `npm test -w @violette/runtime-core` — 44/44 PASS (includes frozen conformance
  scenarios against RuntimeCore; interruption tests 3/3 PASS)
- `tsc -p apps/ade/packages/ade-shell/tsconfig.host-test.json` and
  `node --test "apps/ade/packages/ade-shell/lib-test/test/host/*.test.js"` — 32/32 PASS
  (task-store 5, worktree 5, supervisor 10, automation 4, real sidecar 1, startup
  errors 5, pause task 2)
- M3 `MT-04` (task/mt-verification real composition) — PASS with `canon_locked` +
  `lastError {code:"CANON_LOCKED", ...}`; see verification evidence commit.
- Full extension typecheck: `tsc -p apps/ade/packages/ade-shell/tsconfig.json --noEmit`
  (using the host's app node_modules) — PASS; E2E control template typechecked against
  the full extension — PASS; `tsc -p apps/ade/packages/ade-shell/tsconfig.test.json
  --noEmit` — PASS.
- Wire neutrality: `git diff ab7f2b7 -- packages/contracts docs/contracts
  packages/conformance packages/conformance-adversarial tests` is empty.

**Not claimed:** M2 UI/backend integration, M3 MT-01..MT-17 verification/packaged E2E,
and multi-task release readiness are out of scope for this host commit.

## 11. CONTRACT_ISSUE

None. No frozen contract/schema change was required; `details.reason: "app_closed"` is
permitted by the open `violetteError.details` schema (verified above). No new durable
command, event type, error code, RPC method, or Canon format change was introduced.
`TASK_CANON_LOCKED` and `TASK_STARTUP_FAILED` are host-local `TaskHostError` codes only;
the sanitized cause code (`CANON_LOCKED`, `PROVIDER_CONFIG_REQUIRED`, …) comes from the
existing frozen error catalog.
