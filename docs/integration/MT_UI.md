# Multi-Task UI (task/mt-ui)

- **Status:** UI implementation record for milestone M2 (v0.3.0 multi-task).
- **Owner:** M2 (Violette ADE multi-task UI).
- **Baseline:** `integration/multitask-base` at `ab7f2b7`.
- **Binding inputs:** [ADR-0004](../adr/ADR-0004-task-isolation-and-worktrees.md),
  [MULTITASK_INTERFACE](MULTITASK_INTERFACE.md),
  [MULTITASK_DECISIONS](MULTITASK_DECISIONS.md).
- **Frozen boundary:** runtime wire contract `2.0.0`, RPC `2.0`, Canon `2.0.0` are
  untouched. No host orchestration, runtime package, contract, schema, or verification
  test is modified by this work.

## 1. What was implemented

All UI code lives in `apps/ade/packages/ade-shell/src`:

| File | Role |
|---|---|
| `common/tasks.ts` | Multi-task shell DTOs from MULTITASK_INTERFACE §1/§3 (`TaskRecord`, `TaskSummaryView`, `TaskUnreadState`, `MergeReadiness`, `MergeOutcome`, `TaskNotification`, `AdeMultiTaskService`, ...) reusing existing `TaskSnapshot`/`RunView`/`CommandOutcome`/`ReviewDocument` types. |
| `common/task-view-model.ts` | Pure view models: badge derivation, sidebar, create dialog, header/actions, merge panels/confirmation/outcomes, limits/bound-full, notifications, unread cursor, approval binding, unresolved cards, event/snapshot scoping, failure sanitization. No React/Theia/clock/filesystem dependency. |
| `browser/task-ui-controller.ts` | Per-window controller: backend probe (multi vs legacy), one `TaskStore` per task with branch-local seq, per-task subscriptions, routing/scope checks, background notification classification, unread (`markTaskViewed`) advancement, create progress machine, merge flow, task actions. |
| `browser/task-widgets.tsx` | Presentational React widgets (`TaskSidebar`, `CreateTaskDialog`, `TaskHeader`, `MergePanel`, `MergeConfirmDialog`, `MergeOutcomePanel`, `AnomalyPanel`, `BoundFullBanner`, `MultiTaskApprovalCard`, `MultiTaskUnresolvedCard`, `TaskConsoleComponent`) importing only React + common types. |
| `browser/multi-task-shell.tsx` | Theia-wired shell: controller subscription, view building, clipboard, Theia terminal (`openTerminalAt`), review diff, callbacks. |
| `browser/task-ui-service.ts` | Probes the existing shell RPC service; switches `AdeRuntimeClient` into multi-task mode when the state has the multi-task shape; wires per-task event delivery and sanitized Theia `MessageService` notifications. Falls back to the existing single-task console when the backend is the legacy walking skeleton. |
| `browser/client.ts` | Additive browser hooks only: multi-task mode switch (skips the legacy single-task store), event/state observers, optional explicit `deliverTaskEvent(taskId, event)` push entry point. Legacy behavior is unchanged when multi-task mode is off. |
| `browser/widget.tsx`, `contribution.ts`, `frontend-module.ts` | Render the multi-task console when the backend exposes multi-task state; otherwise render the existing legacy console unchanged. |
| `browser/theia-adapters.ts` | Added `openTerminalAt(cwd, title)` using the existing Theia `TerminalService` (MULTITASK_DECISIONS §1). Existing methods unchanged. |
| `e2e/browser/e2e-control.ts` (template only) | Multi-task E2E hooks added **only** to the designated E2E build template. Normal `src/browser/e2e-*` stubs and the normal build are unchanged. |
| `test/task-view-model.test.ts` | 17 view-model tests. |
| `test/task-ui-controller.test.ts` | 18 controller tests (fake host, two-window unread simulation). |
| `test/task-widgets.test.tsx` | 10 server-rendered widget tests. |

The multi-task UI only activates when the host returns the documented multi-task state
shape (`tasks` array + `selectedTaskId` + `connection` + `backend`). With today's
single-task backend the existing console is rendered unchanged.

## 2. Screens and states

### 2.1 Sidebar

- **Active list** (sorted `lastActiveAt` desc, tie `taskId`): sanitized/truncated title,
  state badge, branch name (`violette/<taskId>`), last-activity timestamp (UTC),
  background-running indicator, unread dot.
- **State badges** (`data-badge`):

| Badge | Derivation (priority order) |
|---|---|
| `archived` | `record.state === "archived"` |
| `unavailable` | hard condition (`worktree_missing`, `worktree_moved`, `branch_missing`, `branch_mismatch`, `storage_invalid`, `canon_locked`, `runtime_failed`) or slot `failed` |
| `unresolved` | `counts.unresolvedOutcomeCount > 0` or condition `unresolved_outcomes` |
| `awaiting_approval` | `counts.pendingApprovalCount > 0` |
| `blocked` | active run with displayed run phase `blocked`, or (when no run phase is known) `activeRunId` present and badge fallback `blocked` for failed runs |
| `running` | `counts.activeRunId != null` or displayed run phase running/cancelling |
| `starting` | slot `starting` |
| `completed` | slot `live`, no active run, displayed current run phase `completed` |
| `paused` | slot `cold` or `stopping` (ADR-0004 §4.2: "paused" is the cold idle state) |
| `idle` | slot `live`, no active run/approval/unresolved |

- **Running in background:** a non-selected task whose badge is `running` renders
  `background-running-<taskId>` ("● running in background"). Switching selection never
  stops, cancels, or pauses the previous task.
- **Unread dot:** rendered when the task's backend `TaskUnreadState.unread` is true; the
  shell never computes or clears this locally.
- **Archived section:** collapsed by default (`archivedExpanded=false`). Toggle shows
  `Archived (n)`; items are rendered only when expanded, `readOnly=true`, badge
  `archived`.
- **Counters:** `Active x/maxActive · Live sidecars y/maxLive · Total z/maxTotal`, with
  a "live limit reached" marker at `live >= maxLive`. Limits use
  `MultiTaskShellState.limits` when the host reports them; otherwise the ADR-0004 §8
  defaults (2 live, 20 active, 100 total). Source is tracked in the view model
  (`"host" | "default"`).
- **Empty states:** no tasks (`tasks-empty`), no active tasks but archived exist
  (`tasks-empty-active`), no project (`mt-no-project`), stale selection
  (`mt-no-selection`), and no selection (`mt-no-selection`).

### 2.2 Create task

- **Dialog fields:** title input, project branch (`project.baseBranch`), exact base
  commit (`state.baseHead ?? project.baseHead`), slug note, Create/Cancel.
- **Slug is generated by the host and is not user-editable:** the dialog renders no
  slug input; `slugEditable: false` and `CREATE_SLUG_NOTE` state that task id, branch
  name, and worktree slug are host-generated and collisions never reuse/suffix an
  existing task id.
- **Duplicate prevention:** `validateCreateTaskTitle` normalizes (trim, collapse
  whitespace, strip control characters), lower-cases for comparison, and refuses a
  title equal to any existing active **or** archived task title. The controller also
  holds an in-flight `creatingTitleKey` guard so a double submit never issues a second
  `createTask`. Host slug collisions surface `TASK_STATE_CONFLICT` as a sanitized
  failure and are never retried with the same identity.
- **Limits:** refuses locally before calling the host when active or total task limits
  are reached, with the exact limit counts.
- **Base commit required:** if the host reports no current base head, the Create button
  is disabled and the dialog explains that the exact base commit is unavailable. The
  UI does not create a task without showing the exact base commit.
- **Progress states** (`data-progress` on `create-progress`):
  - `creating_worktree` — "Creating worktree…" while `createTask` is in flight;
  - `starting_sidecar` — "Starting sidecar…" after the task exists, while
    `selectTask` activates it;
  - `ready` — "Task ready" (includes taskId, branch, base commit, worktree path);
  - `failed` — "Failed: <sanitized reason>" with `taskCreated` true/false when creation
    succeeded but activation failed.
- **Sanitized failure reason:** `sanitizeFailureReason` removes control characters,
  stack frames, and absolute Windows/POSIX paths (`<path>`), caps length at 220, and maps
  known task error codes (`TASK_LIMIT_REACHED`, `TASK_CONCURRENCY_LIMIT`,
  `TASK_STATE_CONFLICT`, `TASK_WORKTREE_INVALID`, `TASK_NOT_FOUND`, `TASK_ARCHIVED`,
  `TASK_NOT_LIVE`, `TASK_UNRESOLVED_OUTCOMES`, `TASK_MERGE_MANUAL_REQUIRED`) to stable
  product copy.

### 2.3 Task view header

Shows title, state badge, lifecycle state (`active`/`archived`), branch, base commit
(the frozen creation base commit), worktree path (copyable), current run
(`runId (phase)` or `none`), archive read-only banner, and anomaly panel.

Actions and gating (also shown in disabled button `title`):

| Action | Enabled when | Key disabled reasons |
|---|---|---|
| **Pause** | active, not unavailable, idle (no active run / pending approval), slot `live`, host supports pause | archived read-only; unavailable; active run/pending approval ("only while this task is idle"); slot cold/starting; **host build exposes no pause operation** |
| **Resume** | active, not unavailable, slot `cold` or `stopping` | live, starting, archived, unavailable |
| **Archive** | active, no active run, no pending approval | active run; pending approval; already archived |
| **Unarchive** | archived and worktree/branch preflight passes (no hard worktree/branch/storage/canon condition) | preflight failed |
| **Merge task branch** | active and host `merge.ready === true` | archived; host blocker copy (see §3) |
| **Open terminal in worktree** | not archived (available even when the task is unavailable; host returns `worktree_invalid` if it cannot) | archived read-only |
| **Copy worktree path** | worktree path non-empty | never disabled for an active task |

### 2.4 Approvals and unresolved outcomes (task-scoped)

- **Approval card** (`mt-approval-<taskId>-<toolCallId>`): shows `taskId`,
  `toolCallId`, `proposalHash`, `baseContentHash`, tool/target/summary. Approve/Deny are
  enabled only while `(taskId, toolCallId, proposalHash, baseContentHash)` equals the
  task's current durable proposal (`verifyApprovalBinding`). A changed proposal/base,
  a removed proposal, a foreign snapshot, or a different task disables the controls and
  shows the mismatch reason. The controller refuses a mismatched decision locally with
  `APPROVAL_MISMATCH: ...` and sends nothing; decisions for a task not currently
  displayed in this window are also refused locally. `buildToolDecisionInput` refuses
  to build an input whose `taskId` differs from the approval's task.
- **Unresolved outcome panel** (`mt-unresolved-panel` with `data-task-id`): derived only
  from the selected task's scoped snapshot; foreign snapshots yield no cards. Each card
  shows taskId, tool call/run, evidence (base/planned/observed hash, pre-image ref, temp
  file), and the mandatory wording:
  > **Cancelling the run does not resolve the unknown side effect.** It remains
  > task-scoped and blocks new mutations in this task until you reconcile it.
- **Events:** the transcript renders only events whose snapshot `taskId` matches the
  selected task and whose `event.taskId` is either `null` (runtime-scoped) or that same
  task. A foreign snapshot is never displayed (`snapshot-mismatch` notice instead) and
  foreign task rows are filtered out.
- **Composer:** start button disabled when the start gate refuses; refusal copy is
  shown at the task (`start-refusal`) and in the bound banner when the live-sidecar
  bound is full.

### 2.5 Unavailable tasks

Unavailable tasks (`worktree_missing`, `worktree_moved`, `branch_mismatch`/detached
HEAD, `branch_missing`, `storage_invalid`, `canon_locked`, `runtime_failed`, slot
`failed`) render the anomaly panel with condition-specific copy. `worktree_dirty` is
shown as an anomaly/warning (informational for normal work; blocks merge/removal), not
a hard unavailability. The panel offers **Copy worktree path** and **Open terminal in
worktree** only. There are no repair/recreate/reset/stash/clean buttons
(`autoRepairActions: []`), and the copy explicitly says nothing is repaired
automatically.

## 3. Merge copy

Eligibility comes from the host-computed `TaskSummaryView.merge` (`MergeReadiness`) and
is rechecked host-side by `mergeTask`; the UI never computes Git eligibility itself.
Only `fast_forward_only` is offered (`offeredOperations: ["fast_forward_only"]`).

Blocked reasons (`MergeBlockerReason`) and titles:

| Reason | Title |
|---|---|
| `dirty` | **Dirty worktree** |
| `base_dirty` | **Project base worktree is dirty** |
| `base_not_checked_out` | **Project base branch is not checked out** |
| `unresolved_outcomes` | **Unresolved outcomes** |
| `active_run` | **Active run** |
| `worktree_invalid` | **Invalid worktree or branch** |
| `manual_merge_required` | **Manual merge required** |

Representative copy:

- `dirty`: "The task worktree has uncommitted or untracked changes. Commit them (for
  example in the task terminal) before merging. Nothing was reset, stashed, or cleaned."
- `unresolved_outcomes`: "This task has unresolved side effects. Reconcile every
  unresolved outcome before merging. Cancelling the run does not resolve the unknown
  side effect."
- `active_run`: "This task has an active run or pending approval. Finish or cancel the
  run before merging. Switching tasks or merging never stops the run."
- `manual_merge_required`: "The task branch and the project base branch have diverged,
  so a fast-forward merge is not possible. Resolve the merge manually in the task
  terminal. No merge commit, rebase, or conflict auto-resolution is performed."

**Fast-forward confirmation dialog** (`merge-confirm-dialog`):

- Target line: `Merge <taskBranch> into <baseBranch> (fast-forward only)`.
- Shows full commit ids: **Project base head (expected)**, **Task head (expected)**,
  and **Base commit at task creation** (`record.baseCommit`), plus task id and branches.
- Explanation: "This merges the task branch into the project base branch using
  fast-forward only. The confirmation is bound to the exact commit ids shown below; if
  either head changed, the host rejects it instead of merging."
- Confirm label: `Merge (fast-forward only)`; Cancel: `Cancel`.
- Confirmation payload is exactly
  `{taskId, baseBranch, expectedBaseHead, expectedTaskHead, confirmed: true}` captured
  when the dialog opened; it is not recomputed on submit.
- Notice shown on every merge panel/dialog/outcome:
  > Only a fast-forward merge is offered. History is never rewritten and conflicts are
  > never auto-resolved.

**Diverged / manual merge** (`manual_merge_required` panel or outcome):

> The task branch and the project base branch have diverged (or the base is not an
> ancestor of the task head). A fast-forward merge is impossible. Open the terminal in
> the task worktree and resolve the merge manually. Violette ADE does not create a merge
> commit, rebase, force-update a branch, or auto-resolve conflicts.

The panel/outcome offers the terminal escape hatch (`merge-terminal-escape` /
`merge-outcome-terminal`) which opens the existing Theia terminal at the task worktree
(`openTerminalInWorktree`).

**Outcome copy:**

- `fast_forwarded`: "Fast-forwarded `<baseBranch>` from `<fromHead>` to `<toHead>`. The
  task branch, worktree, and task storage remain in place."
- `up_to_date`: "`<baseBranch>` already includes the task head `<head>`. Nothing
  changed."
- `confirmation_mismatch`: "The project base head or the task head changed after you
  opened the merge confirmation, so the host rejected it. Nothing was merged. Refresh
  the task and review the new heads before confirming again." Shows expected/actual
  base and task heads; only a "Refresh task state" action is offered (no auto-retry).
- `blocked`: blocker title/explanation/detail.

The UI never offers or sends force, reset, rebase, cherry-pick, or conflict
auto-resolution fields/actions (tests assert no such button labels and that the
`mergeTask` payload contains only the five confirmation fields).

## 4. Limits behavior

- Defaults are ADR-0004 §8: `maxLiveSidecars=2`, `maxActiveTasks=20`,
  `maxTotalTasks=100`; host-provided `limits` override them.
- **Active/total limits:** create is disabled with the limit counts; the controller also
  refuses locally before calling the host.
- **Live-sidecar bound full** (`liveActiveTasks >= maxLiveSidecars`, `bound-full-banner`):
  - Banner: `Live sidecar limit reached (<live>/<max>). New runs are refused until a
    sidecar slot is free — no run is queued.`
  - Lists **idle tasks that can be paused**
    (`pausableIdleTasks`: active, slot `live`, no active run, no pending approval) with a
    per-task Pause button (`pause-idle-<taskId>`) when the host supports pause; when
    not supported the banner says "Pause requires host support not present in this
    build."
  - Lists **tasks that are not idle** (`busyTasks`) and therefore cannot be paused.
  - **Refuses new starts** on a non-live target task locally before any
    `startRun` RPC: `Cannot start a run: Live sidecar limit reached (<live>/<max>).
    Pause an idle task to free a slot: "<title>", .... No run was queued; try again
    after a slot is free.`
  - The UI keeps **no local pending/queued run**; retrying requires a new explicit user
    action after a slot is free.
  - A task that is already `live` may still start a run under a full bound (it uses its
    own slot).
  - If the host still returns `TASK_CONCURRENCY_LIMIT`, the sanitized reason is shown
    on the target task and nothing is auto-retried.
- **Paused** is the cold idle state: idle tasks are never paused/evicted by the UI;
  selection does not pause anything. Resume maps to focus activation (`selectTask`)
  subject to the same host bound rules.

## 5. Notifications, unread, multi-window

- **Notifications:** only `approval_requested`, `run_blocked` (run.blocked and
  tool.outcome_unknown), `run_interrupted` (run.failed), and `run_finished`
  (run.completed/run.cancelled) produce notifications. Payload carries only
  `{taskId, title (sanitized/truncated to 80 chars, control chars collapsed), kind, at}`;
  renderer text is `Task "<title>" — <category>` and never includes prompts, summaries,
  file contents, or another task's data. Notifications are suppressed while that task
  is selected and the window is focused, and deduped per task branch-local seq
  (`lastNotifiedSeq` / in-memory cursor). Emission uses Theia's `MessageService`
  (`warn`/`info`); the UI also shows a bounded log strip of the same sanitized
  `TaskNotification` objects because this app does not bundle `@theia/messages`.
- **Unread state** is backend-global per task. The shell never sets `unread=false`
  locally. Opening/selecting a task advances `markTaskViewed(taskId, throughSeq)` where
  `throughSeq` is the task's displayed snapshot `lastSeq` and never exceeds the displayed
  sequence (and never decreases). A second window refreshes from the backend and sees
  the cleared state; events after the cursor mark it unread again.
- **Multi-window:** each window owns one controller, its own `selectedTaskId`, and one
  `TaskStore` per task keyed by `taskId`. Selections are per-window. A `violetteTask` query
  parameter is honored as an initial selection when that task exists. Events are routed
  by `event.taskId` / explicit subscription task id, validated against the task record
  (project, task id, `canonRef.branchId === canonBranchId`, contiguous branch-local
  seq) and applied only to that task's store. Foreign snapshots/events are never
  rendered. Switching tasks keeps background stores, subscriptions, and runs alive.

## 6. Interface deviations and extension requests

The host lane (M1) had not committed against the interface when this UI was built, so
the following gaps were handled defensively. None changes the frozen wire.
**M1 should either provide these optional pieces or update MULTITASK_INTERFACE.md; the
UI adapts.**

1. **Pause (required by M2 work item 4/7) has no host RPC in
   MULTITASK_INTERFACE §3.2 / ADR-0004 §4.2.** The UI exposes Pause (idle only) and
   calls an optional
   `pauseTask(taskId: TaskId): Promise<TaskSummaryView>` if present on the service.
   With the current interface there is no such method, so the UI refuses explicitly
   ("This host build does not expose an idle-task pause operation; no sidecar was
   stopped") and disables Pause after a method-not-found reply; it never fakes a local
   pause. *Request:* M1 add `pauseTask` (stop an idle sidecar, preserve Canon/worktree)
   and record it in the interface, or amend the requirement.
2. **Resume** has no `activate` RPC in `AdeMultiTaskService`; the UI maps Resume (and
   row selection) to `selectTask(taskId)` (focus activation). *Request:* confirm
   `selectTask` performs focus activation or expose `activate(taskId, "focus")`.
3. **Limits and exact base head are not in `MultiTaskShellState`.** The UI reads
   optional `MultiTaskShellState.limits` (and optional `getLimits?()`) and
   `MultiTaskShellState.baseHead ?? ProjectRecord.baseHead` (both optional
   extensions). Without limits it falls back to the ADR defaults; without `baseHead`
   the create dialog disables creation with an explicit message because it cannot show
   the exact base commit. *Request:* populate `limits` and `baseHead` in `getState()`.
4. **Multi-task RPC placement.** The UI calls `AdeMultiTaskService` methods through the
   existing `/services/violette/ade` proxy (reusing `AdeRuntimeClient` callbacks and
   `backend` proxy), distinguishing multi-task state from legacy state by the presence
   of the `tasks` array. If M1 binds a separate service path, the interface must say so
   and this probe must be updated.
5. **Event push.** The UI relies on existing `AdeFrontendClient.deliverEvent` /
   `deliverStream` / `stateChanged`; durable events are routed by `event.taskId`. The
   UI subscribes via `subscribeTask(taskId, -1)` for every active task (plus selected
   tasks) and expects the backend to push events for subscribed tasks tagged with their
   `taskId`; runtime-scoped events/frames with `taskId: null` are attributed only to
   the window's selected task. An optional `deliverTaskEvent(taskId, event)` method is
   implemented on `AdeRuntimeClient` if the backend wants to tag subscription context
   explicitly. *Request:* document push semantics in the interface.
6. **Merge eligibility** has no separate RPC; the UI uses the host-computed
   `TaskSummaryView.merge` readiness and relies on `mergeTask` to recheck exact heads
   and preconditions.
7. **Archived tasks** are read-only in the UI (`pause/resume/archive/merge/terminal`
   disabled; approvals/unresolved reconciliation disabled; composer disabled).
   Unarchive is gated by the worktree/branch preflight conditions. There is no task or
   branch deletion UI (MULTITASK_DECISIONS §2). Selecting an archived task attempts a
   best-effort subscription but suppresses subscription errors.
8. **Terminal escape hatch** uses the existing Theia terminal at the worktree path
   (`TheiaTerminalAdapter.openTerminalAt`), per MULTITASK_DECISIONS §1; no OS terminal.
9. **Notifications** use Theia `MessageService` (the app does not bundle
   `@theia/messages`); a bounded sanitized log strip renders the same
   `TaskNotification` records so notifications remain observable.

## 7. E2E hooks (designated E2E build only)

Multi-task hooks were added only to the E2E build template
`apps/ade/packages/ade-shell/e2e/browser/e2e-control.ts` (copied over
`src/browser/e2e-control.ts` by `scripts/build-e2e.mjs`; the normal build's
`src/browser/e2e-contribution.ts`/`e2e-build.ts` stubs are unchanged). They appear on
`window.__violetteE2E` only when `E2E_BUILD === true` and the backend reports E2E
enabled:

- `mtState()`, `mtListTasks()`, `mtCreateTask(title)`;
- `mtCreateTaskViaUi(title)` — drives `new-task-button` → `create-title-input` →
  `create-submit`, waits for `create-progress` `data-progress="ready"|"failed"`, returns
  task id/error;
- `mtSelectTaskViaUi(taskId)` — clicks `task-item-<taskId>` (expanding archives if
  needed) and waits for `data-selected="true"`;
- `mtClick(testId)`, `mtText(testId)`, `mtHas(testId)`;
- `mtToggleArchived()`, `mtOpenMergeConfirm()`, `mtConfirmMerge()` (returns outcome
  `data-kind`).

Useful stable `data-testid` hooks in normal UI (not E2E-only code): `task-sidebar`,
`task-item-<id>`, `task-badge-<id>`, `unread-dot-<id>`, `background-running-<id>`,
`task-counters`, `create-task-dialog`, `create-base-commit`, `create-progress`,
`task-header`, `task-action-*`, `merge-panel`, `merge-open-confirm`,
`merge-confirm-dialog`, `merge-confirm-base-head`, `merge-confirm-task-head`,
`merge-outcome`, `merge-blocker-*`, `mt-approval-<taskId>-<toolCallId>`,
`mt-unresolved-<taskId>-<toolCallId>`, `mt-cancel-does-not-resolve`,
`bound-full-banner`, `pausable-task-<id>`, `start-refusal`, `anomaly-panel`,
`mt-task-error`, `mt-error-banner`.

## 8. Tests

Run in `apps/ade` after building the extension/tests (`tsconfig.test.json`):

```bash
node node_modules/typescript/bin/tsc -p packages/ade-shell/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/ade-shell/tsconfig.test.json
node --test packages/ade-shell/lib-test/test/task-view-model.test.js \
  packages/ade-shell/lib-test/test/task-ui-controller.test.js \
  packages/ade-shell/lib-test/test/task-widgets.test.js
```

Coverage:

- **View models:** all badge states/priority, sidebar sorting/counters/archived
  collapse/unread/background indicator, create validation (duplicates, limits, base
  commit, slug non-editable), failure sanitization, header action gating, anomaly panel
  (no auto-repair), merge blockers/confirmation/manual/mismatch/no-rewrite notice,
  bound-full pausable/busy/start refusal, notifications sanitization/suppression/dedupe,
  unread displayed-seq cursor, approval tuple binding (including null base hash),
  unresolved task scoping/cancellation wording, event/snapshot cross-task rejection,
  legacy vs multi state discrimination, empty/error/archived/selection states.
- **Controller (fake host):** legacy/error/multi probe, per-task subscriptions, switch
  without stopping runs, background event retention and notification emission (sanitized
  only), mismatched/foreign push rejection, runtime-null selected attribution,
  two-window backend-global unread cleared through displayed seq (even when summary is
  ahead), create progress transitions/duplicate/in-flight/limit/failure/activation
  failure, pause idle-only and host feature detection, resume via activation, archive
  read-only and unarchive preflight, bound-full refusal with no queued retry, host
  `TASK_CONCURRENCY_LIMIT` display with no auto-retry, approval local mismatch refusal
  and routing, unresolved reconciliation scoping, merge confirmation exact payload,
  manual/mismatch outcomes with no auto-retry, terminal results, sanitized errors,
  review scoping.
- **Widgets (react-dom/server):** sidebar badges/unread/background/collapsed archives/
  collapsed vs expanded; empty/error/selection states; create dialog base commit and
  progress; header action disabling; unavailable anomaly with copy+terminal and no
  repair button; merge blocked/ready/confirmation/manual/outcome with exact hashes and
  no force/reset/rebase buttons; bound-full pausable tasks and start refusal; approval
  and unresolved binding/cancellation copy; foreign snapshot/event never rendered;
  notification strip sanitization.

All 45 new tests and the existing unit tests (excluding the long real-sidecar suite in
this local run) pass. No host logic, runtime package, contract, schema, or verification
test was modified.
