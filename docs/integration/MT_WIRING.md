# Multi-Task Backend Wiring (F2, task/mt-wiring)

> **Integration status:** F2 is merged into `integration/multitask-final` on top
> of F1. The two E2E-MT test defects recorded in §5 were fixed by the
> integration owner (`86513f8`) and all MT/E2E-MT cases now pass locally; see
> [MT_FINAL_VERIFICATION.md](MT_FINAL_VERIFICATION.md). Also the duplicate
> `pauseTask` added by F2 was removed at merge reconciliation in favor of F1's
> idle-only implementation.

- **Status:** Backend wiring delivered on `task/mt-wiring` (owner: F2).
- **Baseline:** `task/mt-verification` tip `5193303` (contains M1 `8532ed8` and
  M2 `84696b5` merged). F1's error-mapping fix is assumed to merge separately;
  none of its `CANON_LOCKED` mapping work was duplicated here.
- **Binding inputs:** [ADR-0004](../adr/ADR-0004-task-isolation-and-worktrees.md),
  [MULTITASK_INTERFACE](MULTITASK_INTERFACE.md),
  [MULTITASK_DECISIONS](MULTITASK_DECISIONS.md).
- **Frozen boundary:** runtime wire contract `2.0.0`, RPC `2.0`, Canon `2.0.0` are
  untouched. No contract, schema, verification test or lifecycle assertion was modified.

## 1. What was implemented

| Area | Files |
|---|---|
| Per-project `TaskSupervisor` lifecycle, multi-task state, task-scoped RPC dispatch, focus/selection tracking, notification/event broadcast | `apps/ade/packages/ade-shell/src/node/server.ts` |
| Idle-task pause (`TaskSupervisor.pauseTask`, public RPC `pauseTask`) | `apps/ade/packages/ade-shell/src/node/tasks/task-supervisor.ts` |
| Automation 1.1 auto-detection readiness + no duplicate legacy event feed | `apps/ade/packages/ade-shell/src/node/automation/automation-service.ts` |
| Frontend notification delivery callback, focus reporting, observer hook | `apps/ade/packages/ade-shell/src/browser/client.ts`, `src/browser/task-ui-service.ts`, `src/common/rpc.ts` |
| E2E template `ready()` multi-task shape, restart control cleanup | `apps/ade/packages/ade-shell/e2e/browser/e2e-control.ts`, `e2e/node/automation/e2e-control.ts` |

No new transport or wire protocol was added: every task-scoped UI call travels through the
existing `/services/violette/ade` proxy/session.

## 2. Server wiring

### 2.1 Supervisor ownership and fallback

`AdeBackendServer` creates one `TaskSupervisor` per opened project when the project root is an
independent Git repository (`.git` at the project root; a directory merely nested inside another
repository is not treated as a project root and keeps the legacy single-task runtime).

- `TaskSupervisor.create({ stateDir, projectId, projectRoot, provider, openTerminal,
  onNotification, focusedTaskId, isWindowFocused })` runs after project open.
- `restore(lastSelectedTaskId)` completes inside the serialized lifecycle chain before commands
  are admitted; `stopAll()` runs from `stopHostUnlocked()` on project switch/close and from
  `dispose()`/`onStop()`.
- `getTaskSupervisor()` (and a `taskSupervisor` getter alias) exposes the supervisor so
  `AdeAutomationService` auto-detects it and selects `createTaskAutomationBackend` (Automation API
  1.1 task scoping, `listTasks`, E2E `createTask`/`archiveTask`).
- `whenReady()` resolves the initial startup/restore; `AdeAutomationService.startAutomation()`
  awaits it before supervisor detection. Automation backend identity uses the synchronous
  `automationSnapshot().backend` instead of `getBackendInfo()`, because `getBackendInfo()` awaits
  `backendGlobal.serverAddress`, which only resolves after every backend contribution's `onStart`
  has returned (awaiting it there deadlocked backend startup/port reporting).
- Non-Git-root projects keep the unchanged legacy `AdeRuntimeHost` and legacy `ShellState`; the
  single-task console remains the UI fallback for backends without a tasks shape.
- Provider settings changes still refuse while any task has an active run, then stop and recreate
  the runtime (including the supervisor) with the new provider.

### 2.2 Multi-task UI surface (existing proxy)

`ConnectionSession` implements the task-scoped shell surface and dispatches legacy vs task-scoped
overloads on the same method names where the frozen single-task RPC already used them:

| Method | Dispatch |
|---|---|
| `getState` | `MultiTaskShellState` when a supervisor is active (per session), else legacy `ShellState` |
| `listTasks`, `createTask`, `selectTask`, `archiveTask`, `unarchiveTask`, `removeTask`, `subscribeTask`, `markTaskViewed`, `mergeTask`, `mergeReadiness`, `openTerminalInWorktree`, `pauseTask`, `getLimits` | routed to the supervisor |
| `startRun` | 3 args `(taskId, objective, message)` → supervisor; 2 args → legacy |
| `cancelRun` | 2 args `(taskId, reason)` → supervisor; 1 arg → legacy |
| `decideTool` | object `ToolDecisionInput` → supervisor; 4 string args → legacy |
| `reconcileTool` | 2 args `(taskId, input)` → supervisor; 4 args → legacy |
| `executeTool` | 3 args `(taskId, toolCallId, proposalHash)` → supervisor (still E2E-gated); 2 args → legacy |
| `getReview` | 2 args `(taskId, toolCallId)` → supervisor; 1 arg → legacy |

- `MultiTaskShellState` carries `limits` (supervisor limits) and `baseHead` (resolved current base
  branch HEAD, also mirrored on `project.baseHead`) so the create dialog shows the exact base
  commit and counters use host limits.
- `TaskSummaryView` is mapped explicitly to the documented `common/tasks` shape (the internal
  `effectiveState`/`lastError` fields are not sent to the renderer).
- `selectTask` activates focus (`supervisor.activate(taskId, "focus")`) and records per-window
  selection; archived tasks can be selected without activating. Selected/focused task is tracked
  per `ConnectionSession`; `lastSelectedTaskId` supplies restore order and Automation 1.1's default
  focused task. Unread cursors remain backend-global via `TaskSupervisor.markTaskViewed`.
- `TaskHostError` is converted to a plain `{code, message, retryable}` UI-local error across RPC
  (never a runtime wire `VioletteError`); runtime command outcomes keep the frozen `CommandOutcome`
  error catalog.
- `subscribeTask` returns a task-scoped backlog from `supervisor.getTaskSnapshot(taskId)` and
  registers the window for pushed events. Durable events from `supervisor.onDurableEvent` are
  broadcast to subscribed windows with the owning `taskId` via `deliverTaskEvent`; runtime-scoped
  events (`taskId: null`) are attributed to the subscribed task.

### 2.3 Terminal, notifications, pause

- **Terminal escape hatch:** the supervisor's `openTerminal` callback validates the worktree and
  returns success; `openTerminalInWorktree` then returns `{opened:true, taskId, worktreePath}`, and
  M2's shell opens the existing Theia terminal via `TheiaTerminalAdapter.openTerminalAt(worktreePath)`.
  No OS-terminal launch path is added.
- **Notifications:** `TaskSupervisor.onNotification` (sanitized `{taskId, title, kind, at}`) is
  broadcast to connected windows via the existing frontend-client delivery channel
  (`deliverTaskNotification` → `AdeRuntimeClient` observer → `MultiTaskUiService` → Theia
  `MessageService`). The controller still keeps its bounded sanitized notification log from events;
  its duplicate `onNotify` wiring is disabled in the service. The frontend reports window focus via
  `notifyWindowFocus`; the backend tracks the focused window/session so suppression applies only
  when that task is focused and that window is focused.
- **Pause:** `TaskSupervisor.pauseTask(taskId)` stops only a live idle sidecar cleanly (refuses
  non-idle/archived tasks) and returns the refreshed `TaskSummaryView`; exposed as the optional
  `pauseTask` UI method. No F1 error-mapping changes were made.
- **Execute tool:** `executeTool(taskId, toolCallId, proposalHash)` is only available in the
  designated E2E build (same gate as the legacy separate execute).

## 3. E2E template glue

- `ready()` treats a tasks-shaped multi-task state as backend-ready (the state is returned only
  after restore settled) while preserving the legacy connection/contract check for single-task
  projects.
- `restartBackend` now calls `deps.server.dispose()` (stopping supervisor sidecars and any legacy
  host) before terminating the backend process. On Windows it uses `process.kill(pid, "SIGKILL")`
  after the response is sent, because Theia's synchronous exit-time process-tree cleanup
  (`BackendApplication.onStop` → `terminateProcessTree`) can hang once the backend has owned
  sidecar children. Callers already tolerate a dropped response and reconnect once the new backend
  reports ready; the capability token is unchanged.
- The normal build still compiles the no-op stubs: `window.__violetteE2E` is never installed.

## 4. Verification

Environment: Node 22.24.0 / npm 10.9.9, locally built unsigned `dist-release2-e2e` and
`dist-release2` packages.

| Check | Result |
|---|---|
| `tsc -p packages/ade-shell/tsconfig.json` (normal + E2E templates) | PASS |
| `tsc -p packages/ade-shell/tsconfig.test.json` / `tsconfig.host-test.json` | PASS |
| Host tests (`lib-test/test/host/*.test.js`) | 25/25 PASS |
| Browser/UI unit tests (task view model, controller, widgets, view model, parity, provider, review) | 72/72 PASS |
| Root unit suite (`tests/dist/unit/*.test.js`) | 53/53 PASS |
| Wire-neutrality gate (`node scripts/wire-neutrality.mjs`) | PASS, 96 frozen files unchanged |
| Real-sidecar two-task check (Automation 1.1: create two tasks, start both runs, `listTasks` both, distinct sidecars/active runs, no cross-task data) | PASS (manual script) |
| Real-sidecar backend restart with two tasks (restore both live, interrupted run `run.failed INTERNAL_ERROR`, B transcript intact) | PASS (manual script using flat Automation fields) |
| Normal package multi-task UI + read-only Automation 1.1 (renders task sidebar, creates task via dialog, `listTasks` reports it, no E2E surface/control methods) | PASS (manual script) |
| Packaged `E2E-AUTO-04` (legacy non-Git restart/capability token/transcript) | PASS |
| Packaged `E2E-MT-01` (two tasks, UI create/select, background runs, approval binding) | PASS |
| Packaged `E2E-MT-03` (UI FF merge, divergence blocker) | PASS |
| Packaged `E2E-MT-02` | FAIL — verification-test defect, see §5.1 |
| Packaged `E2E-MT-04` | FAIL — verification-test conflict, see §5.2 |

Earlier regression runs of `E2E-AUTO-02` and `E2E-AUTO-03` (non-Git legacy fallback) also passed.

Local harness note: `E2E-MT` temp worktrees live under the verification `--out` directory; long
`--out` names push Windows task worktree paths past `MAX_PATH` and `git worktree add` fails with
`TASK_WORKTREE_INVALID`. Use a short out directory (the final run used
`artifacts/verification/tmp/wf2`). This is the known Windows path-length harness constraint, not a
product regression.

## 5. Blocked verification tests (owned by M3/coordinator; not modified here)

### 5.1 E2E-MT-02 — flat Automation task summary used as nested UI DTO

`tests/e2e/multitask.ts` `createTaskThroughAutomation()` (lines 165-171) returns
`created.task as E2EMultiTaskSummary`, but Automation API 1.1 `CreateTaskResult.task` is the flat
`AutomationTaskSummary` documented in MULTITASK_INTERFACE §4.1 (`taskId`, `title`, `worktreePath`,
...). E2E-MT-02 then accesses `taskA.record.taskId` / `taskA.record.worktreePath` (lines 491-495)
and throws `TypeError: Cannot read properties of undefined (reading 'taskId')` immediately after
task creation. Both tasks are created successfully (registry contains both). Suggested
verification-side fix: read the flat fields (`taskId`, `worktreePath`) or wrap the automation
result as `{ record: created.task }`. Manual verification using the flat fields passed all
MT-02 assertions (restore both live, interrupted `run.failed` once, B transcript prefix intact,
no duplicate events).

### 5.2 E2E-MT-04 — stale single-task normal-package assertions

E2E-MT-04 requires the **normal package** to launch single-task and report legacy task `"main"`
(`tests/e2e/multitask.ts` lines 817, 825, 833-838). That directly conflicts with the F2 requirement
to enable multi-task in the normal build: the normal package now serves `MultiTaskShellState` for
Git projects, renders the multi-task console (verified with a normal-package UI check), and uses
Automation 1.1 read-only (`listTasks` reports UI-created tasks). With a fresh project no legacy
`main` runtime exists, so `getStatus().runtime.state` is not `"ready"` and `getStatus().task` is
`null` until a task is created/focused. The artifact-scan portion of E2E-MT-04 (no test runtime /
in-process loop markers, variant separation, automation surface markers) passes; the normal
package legacy assertions need an update by the verification owner. The legacy single-task console
and runtime remain only as the fallback for non-Git-root projects (and continue to pass
E2E-AUTO-02/03/04).

## 6. Files changed

- `apps/ade/packages/ade-shell/src/node/server.ts`
- `apps/ade/packages/ade-shell/src/node/tasks/task-supervisor.ts`
- `apps/ade/packages/ade-shell/src/node/automation/automation-service.ts`
- `apps/ade/packages/ade-shell/src/browser/client.ts`
- `apps/ade/packages/ade-shell/src/browser/task-ui-service.ts`
- `apps/ade/packages/ade-shell/src/common/rpc.ts`
- `apps/ade/packages/ade-shell/e2e/browser/e2e-control.ts`
- `apps/ade/packages/ade-shell/e2e/node/automation/e2e-control.ts`
- `docs/integration/MT_WIRING.md`
