# ADR-0004: Multi-Task Isolation and Git Worktrees

- **Status:** Accepted — binding design decision. This document does not authorize
  product implementation.
- **Date:** 2026-12-17
- **Baseline:** tag `walking-skeleton-v0.2.0` (`main` `1d3293f`; product source
  `7fd29c3`).
- **Contract boundary:** wire contract `2.0.0`; RPC `2.0`; Canon format `2.0.0`.
  No wire change is proposed.
- **Supersedes:** none.
- **Related:** [ADR-0003](ADR-0003-windows-first-runtime-sidecar-hypothesis.md),
  [CONTRACTS](../contracts/CONTRACTS.md),
  [OPEN_QUESTIONS §Q8](../contracts/OPEN_QUESTIONS.md),
  [A3_RUNTIME_HOST](../implementation/A3_RUNTIME_HOST.md),
  [A5_THEIA_INTEGRATION](../implementation/A5_THEIA_INTEGRATION.md),
  [MULTITASK_INTERFACE](../integration/MULTITASK_INTERFACE.md).

## Context and baseline facts

The released walking skeleton is deliberately **one project, one task**. The current
shell creates one `ProjectInfo` with `taskId: "main"` and `branchId: "main"`
(`apps/ade/packages/ade-shell/src/node/project-store.ts`), owns one `AdeRuntimeHost`,
and runs one out-of-process sidecar through `RuntimeClientSdk`
(`.../runtime/host.ts`, `.../runtime/client-sdk-adapter.ts`). The shell subscribes to
one Canon branch and rejects a second task id
(`.../server.ts`, `subscribe(taskId, afterSeq)`).

The frozen runtime already has the identity needed for multiple tasks:

- `CommandEnvelope` and `EventEnvelope` carry `projectId`, `taskId`, `runId`, and
  `canonRef.branchId`.
- `composeRuntime` opens exactly one Canon branch for one `RuntimeHostConfig` scope and
  refuses a second `open()` in the same process
  (`packages/runtime-host/src/composition/compose.ts`: "one sidecar is one writer").
- The sidecar launch argv is one `(projectId, taskId, branchId)` scope
  (`createSidecarLaunchSpec`).
- `CanonStore` enforces a fenced single-writer lease per branch (`CANON-1..1c`), and
  `seq` is contiguous per branch (`TRANS-6`).
- Tool execution is confined to the configured `projectRoot` through `PathGuard`; Canon
  and blobs are injected outside that root. The review path reads exact pre-images from
  the injected blob directory and current files from `projectRoot`.
- Unresolved mutating outcomes are task-scoped in runtime state and remain so after a
  terminal run (`RUN-14`, `REC-15`).
- `command.tool.decide` validates the exact `(toolCallId, proposalHash)` pair, and
  `proposalHash` already includes `projectId`, `taskId`, `runId`, `toolName`, arguments,
  and `baseContentHash` (`TOOL-2`, `TOOL-4`).

Those facts make multi-task isolation achievable without changing the frozen wire. They
also rule out multiplexing tasks over one sidecar: the sidecar has no task-switch
command, its scope is fixed at initialization, and `composeRuntime` is single-open.

## Decision summary

| Area | Binding decision |
|---|---|
| Isolation unit | A task is an isolated Git worktree + Git branch + Canon branch + task-local storage + sidecar. **One sidecar process hosts exactly one task.** |
| Worktrees | Created under userData from the project base branch HEAD; no remote operations, no force operations; dirty/missing/moved worktrees are reported, never silently repaired or deleted. |
| Storage | Per-task Canon and per-task blobs. Blobs are **not** shared between tasks. Stable directory keys derive from project id and task id. |
| Supervision | One supervisor in the Theia backend, one live sidecar per task, default live bound **2**, LRU eviction of idle tasks only, no preemption of a running task. |
| Background runs | Runs continue when the user switches tasks. Unread and notification state is per task. App exit or sidecar crash leaves a non-terminal run interrupted on recovery, never silently resumed. |
| Leaving a task | Fast-forward-only merge into the project branch after explicit confirmation bound to exact heads; non-fast-forward surfaces `manual_merge_required`; dirty/unresolved states block; human terminal escape hatch; no automatic branch deletion. |
| Automation API | Internal additive **1.1**: taskId parameters, `listTasks`, `createTask`, `archiveTask`, task-scoped subscriptions. Read-only vs E2E scopes are defined in the interface document. |
| Limits | Default 2 live sidecars, 20 active tasks, 100 total tasks per project. Canon size warning uses the existing 64 MiB threshold per task, with no new event. |
| Wire | **Unchanged.** Contract `2.0.0`, RPC `2.0`, Canon `2.0.0`; no new durable command or event. |

---

## 1. Isolation unit

### 1.1 Task record

Each task belongs to exactly one opened project and is persisted in the project's task
registry. The record is the unit of ownership for Git state, storage, Canon identity,
and supervision.

| Field | Meaning |
|---|---|
| `taskId` | Stable opaque task id. Format `task-<16 lowercase hex>`; generated once, never derived from the title, never reused. Must satisfy the contract slug grammar. |
| `title` | Human-readable metadata only. Editable without changing `taskId`, branch name, or storage paths. |
| `baseCommit` | Full Git commit OID of the project base branch HEAD resolved at task creation. Immutable for the task's lifetime. |
| `branchName` | Git branch checked out in the task worktree. Generated as `violette/task-<16 lowercase hex>`; must not already exist. |
| `worktreePath` | Absolute path of the task worktree under userData. In the task layout this is `<storageDir>/worktree`. |
| `canonBranchId` | Canon branch id passed as the sidecar `--branch` value. For v1 this equals `taskId`, stored separately so the identity is explicit and stable. |
| `storageDir` | Absolute task storage root under userData: `<stateDir>/projects/<projectStorageKey>/tasks/<taskId>`. |
| `state` | Persistent lifecycle state: `active` or `archived`. Runtime/supervision state and filesystem health are computed, not persisted here. |
| `createdAt` | ISO-8601 UTC creation timestamp. |
| `lastActiveAt` | ISO-8601 UTC timestamp updated on activation, user command, and run transition; used for LRU/restore order. |
| `archivedAt` | ISO-8601 UTC timestamp when archived, otherwise `null`. |

`TaskState` is intentionally only `active | archived`. `provisioning` is not a durable
state: a task appears in the registry only after its worktree, directories, and record
are complete. A crash before the record is committed must be handled as an orphan, not
as a half-created task. "Needs attention", "running", "cold", and "worktree dirty" are
computed conditions/views defined in the interface document.

The project record (separate from the task record) stores the opened project's
canonical `root`, `projectId`, and the `baseBranch` selected when the project is
registered. For v1 the base branch is fixed at project open; changing it and targeting
different base branches per task are outside this design (see open questions).

### 1.2 One sidecar per active task

The preferred hypothesis is confirmed: **each task gets its own sidecar process**. A
task may be active in the registry while its sidecar is cold (not running); "live" means
a sidecar process currently exists for that task.

The sidecar launch scope maps directly to the task:

```text
--project   <projectId>
--task      <taskId>
--branch    <canonBranchId>
--storage-root <task.storageDir>
--canon-dir    <task.storageDir>/canon
--blob-dir     <task.storageDir>/blobs
--project-root <task.worktreePath>
```

`--project-root` is the worktree, so the tool gateway's `PathGuard` confines `read`,
`write`, and `edit` to that task's files. Canon and blobs are siblings of the worktree,
outside the tool-confined root.

Why this process model:

- **Single writer.** `composeRuntime` is single-open and the sidecar has one fixed
  scope. Each branch has exactly one writer lease, and the supervisor maps at most one
  live process to one task. There is no ambiguous owner inside a shared process.
- **Resource cost is bounded and explicit.** A sidecar is a Node process per live task,
  not per existing task. The supervisor bounds live processes and derives idle tasks
  from the worktree/Canon state. This is cheaper than keeping every task resident and
  avoids mixing tasks in one runtime core.
- **Crash blast radius is one task.** A provider loop crash, failed sidecar, or
  unhandled error terminates only that task's runtime. Other tasks keep their own
  subscriptions, leases, and run state. The crashed task's recovery remains scoped to
  its Canon branch.
- **Recovery is simpler and testable.** One process = one branch replay, one unresolved
  set, one command ledger, one event sequence, and one lease. Recovery does not need to
  correlate in-memory state across tasks or recover multiple runtimes in one process.

Rejected alternatives:

- **One sidecar hosting several tasks.** Requires a new task-select/command routing
  surface (a wire change), multiple live `RuntimeCore` instances or a rewritten
  `composeRuntime`, multiple leases in one process, and couples every task's crash
  recovery. It also makes a single bad provider loop or fatal error take down all
  hosted tasks. Rejected as both wire-changing and higher-risk.
- **One project-global sidecar with multiple Canon branches.** Same wire problem plus a
  single process would serialize or interleave task work and make unresolved/approval
  state easier to misroute. Rejected.
- **In-process runtime per task.** Violates the shell/process boundary and ADR-0003's
  out-of-process writer rule; a shell crash and a task crash become the same blast
  radius. Rejected.

---

## 2. Worktree lifecycle

### 2.1 Creation

Creating a task is a host-side Git operation; it is not a runtime command and writes no
Canon row.

1. Resolve the project base branch from the project record and its current commit OID
   (`git rev-parse --verify refs/heads/<baseBranch>^{commit}`). The project root must
   not be in detached-HEAD state at project registration. The resolved OID becomes
   `baseCommit`.
2. Allocate a fresh `taskId` and check that `branchName = violette/<taskId>` does not
   exist. A collision regenerates a new task id; it never reuses or suffixes an
   existing task's identity.
3. Validate that `storageDir` and `worktreePath` are absolute, outside the project root,
   not equal to the project root or another task's worktree, and not overlapping through
   symlinks/reparse points. Fail closed on overlap.
4. Create the task storage directories, then run
   `git worktree add -b <branchName> <worktreePath> <baseCommit>` with argument-array
   process spawning (no shell, no `--force`).
5. Verify the new worktree is at `baseCommit` on `branchName`. If record persistence
   fails, remove only this just-created clean worktree and delete the just-created
   branch; no user work can exist yet. Then persist the `TaskRecord` atomically (temp
   file + rename) in the project task registry.
6. The sidecar is not required to create the task. It is spawned when the task is
   activated (focused/restored or a run is started), subject to the live sidecar bound.

No fetch, pull, push, remote-tracking update, submodule update, or remote branch
creation occurs. The base commit is a local commit.

### 2.2 Branch naming

- Task id: `task-<16 lowercase hex>` generated from a cryptographically random value.
- Git branch: `violette/task-<16 lowercase hex>`.
- Canon branch id: the same `taskId`, stored as `canonBranchId`.
- Titles are never part of branch names or storage paths. Renaming a title cannot rename
  or collide a Git ref.

### 2.3 Recovery and abnormal states

Startup and activation always perform a read-only worktree preflight before a sidecar
is allowed to open the branch. Status is computed into `TaskCondition`s; conditions are
reported to the UI and automation diagnostics. They are not silently repaired.

| Condition | Detection | Recovery behavior |
|---|---|---|
| Missing worktree | Recorded `worktreePath` does not exist, or is not a directory, or Git no longer lists it. | Mark `worktree_missing`; do not spawn a writer; do not delete or recreate anything. Offer explicit repair: recreate from the existing task branch (without force) only when the branch exists, or archive the task. If branch is also missing, mark `branch_missing` and require human action. |
| Moved worktree | Recorded path is absent, but `git worktree list --porcelain` shows the task branch at another path. | Mark `worktree_moved` with the observed path. Never auto-adopt. A human-confirmed relink updates `worktreePath` only after verifying the path is absolute, outside the project root, not another task's path, and checks out `branchName`. |
| Dirty worktree | `git status --porcelain` (including untracked files) is non-empty. | Informational for normal work; **dirty is expected while an agent works**. It does not discard or stash anything. It blocks merge and removal. No reset, clean, checkout, or stash operation is ever run automatically. |
| Branch mismatch / missing | Worktree HEAD is detached, checks out another branch, or `refs/heads/<branchName>` is absent. | Mark `branch_mismatch` / `branch_missing`; block writes and merge for this task until repaired through the human terminal or explicit recreate-from-branch. Never silently create or switch branches with a reset. |
| Branch diverged from project base | `git merge-base --is-ancestor <baseHead> <taskHead>` is false while task has its own commits. | This is normal Git divergence, not corruption. Resume work is allowed. On leaving the task, `manual_merge_required` is reported; no rebase, merge commit, or auto-resolution is attempted. |
| Storage overlap/symlink escape | Canonical paths resolve inside the project root, another task, or a symlink target outside the task storage. | Fail closed; mark storage invalid; do not start the sidecar. Requires explicit repair or archive. |
| Orphan worktree | A `violette/task-*` worktree exists with no matching task record after a creation crash. | Report it as orphaned; never delete it automatically, because a crash after user activity is not distinguishable from a creation-crash orphan without inspecting work. A human may adopt or remove it after confirmation. |

### 2.4 Archive, removal, and branch deletion

- **Archive** is non-destructive: stop the sidecar, mark `state: "archived"` and set
  `archivedAt`. The worktree, Git branch, Canon, blobs, and task record remain. Archive
  requires that the task have no non-terminal run and no in-flight command; an active
  run must be cancelled or completed first. Unarchive returns an active task to the
  active list if its worktree preflight still passes.
- **Remove** is an explicit, separately confirmed destructive operation, only available
  for a task with no live sidecar, no active run, and no unresolved mutating outcomes.
  It refuses any worktree with uncommitted or untracked files: uncommitted work is never
  deleted. A dirty task can only be archived (kept intact) or handled by the user in the
  terminal.
- Removal uses `git worktree remove <path>` without `--force`; it never deletes
  uncommitted work. The task branch is **kept by default** even after removal.
- **Branch deletion** is a separate explicit confirmation. It must use `git branch -d`
  (safe delete), must refuse unmerged commits, and is never performed with `-D` or
  `--force`. The UI must show the branch name and whether it is merged before asking.
- Removal of task-local Canon/blob storage is part of the explicit remove confirmation
  and is never automatic on archive, merge, or idle eviction.
- No operation in this section performs fetch, pull, push, remote deletion, force
  reset, force worktree removal, `git clean`, or `git checkout --`.

A dirty worktree that the user chooses not to commit is therefore **quarantined in
place** by archiving it; it is not moved, cleaned, or discarded. This satisfies the
"never delete uncommitted work" rule without inventing a destructive force path.

---

## 3. Storage

### 3.1 Layout and stable keys

Existing production storage uses
`<stateDir>/projects/<storageKeyFor(projectId)>/` for Canon and blobs
(`apps/.../runtime/storage.ts`). Multi-task extends that project root with a task
subtree:

```text
<stateDir>/projects/<projectStorageKey>/
  project.json                     # project record: projectId, root, baseBranch, timestamps
  tasks.json                       # atomic task registry: TaskRecord[]
  ui-state.json                    # per-task viewed/notified cursors (non-Canon, non-authoritative)
  runtime-journal.json             # restart/orphan hints; never authoritative over Canon
  tasks/
    <taskId>/
      worktree/                    # Git worktree; sidecar --project-root; tool-confined root
      canon/                       # sidecar --canon-dir; <encodeURIComponent(canonBranchId)>.branch, leases, quarantine
      blobs/                       # sidecar --blob-dir; exact content-addressed pre/post images
```

Stable keys:

- `projectStorageKey = storageKeyFor(projectId)` — the existing sanitized-and-digested
  stable directory key. `projectId` is derived from the canonical project root, so two
  projects with the same basename never share storage.
- `taskId` is the random slug above; it is the directory key under `tasks/`.
- `canonBranchId = taskId`; the Canon file is the normal A2 layout under the task-local
  Canon directory.
- `branchName = violette/<taskId>` is separate from the Canon branch id and from
  `storageDir`.
- Task record and registry keys are immutable for the task's lifetime. Editing a title
  does not change paths.

The task storage root must remain outside the opened project root. The existing
`resolveProductionStorage` guard is extended to validate each task's worktree/Canon/blob
paths individually and to reject containment, equality, or symlink/reparse-point escape
between the project root and any task storage root.

### 3.2 Per-task blobs, not shared blobs

Blobs are **per task** (`<storageDir>/blobs`), not shared at the project or app level.

Reason: the blob store is a plain exact content-addressed directory. Canonical
pre-images are unredacted by design and may contain secrets or private source. A shared
blob directory would make one task's pre-image retrievable by any hash known to another
task (or by a host bug, or by hash-equality probing), and a per-task review path could
not prove ownership by directory alone. Per-task blobs make "this task's pre-images" a
filesystem boundary enforced by construction and make task removal/retention clean.

This trades disk duplication (identical content across tasks is stored twice) for
confidentiality and explicit lifecycle. The disk metric in §8 accounts for it; no
automatic deduplication or cross-task GC exists.

### 3.3 Confinement confirmation

Agent tools cannot reach another task's worktree, Canon, or blobs through the runtime
surface:

1. Each sidecar's `projectRoot` is exactly its own `worktreePath`. `read`, `write`, and
   `edit` go through `PathGuard`, which rejects `..` escapes, symlinks resolving
   outside, and hard-linked targets where link counts are available.
2. Canon, blobs, the task registry, and other task directories are outside
   `worktreePath`; they are not passed as tool roots, not injected into tool arguments,
   and not included in the sidecar's launch arguments beyond its own paths.
3. The sidecar receives only its own `(storageRoot, canonDir, blobDir, projectRoot)`
   plus its scope. Other task paths are never placed in its argv or environment.
4. The shell-side review lookup is keyed by `(taskId, toolCallId)` and reads only that
   task's snapshot, worktree, and blob directory. It never scans another task to
   resolve a missing tool call.
5. The tool catalog remains `read`, `write`, `edit`. There is no `bash` or generic
   process tool that could cd into another task's directory.

Residual limitation, inherited from the frozen contracts: this is path confinement,
not an OS sandbox. A user-created hard link inside a worktree to a file outside it is
rejected where `nlink` is reported, but filesystems that do not expose link counts or
races on Windows remain documented residual risks (`CONTRACTS §18.2/18.3`, `TEX-7`,
`TEX-12`). This ADR does not claim kernel-level isolation or encryption at rest.

The shell backend itself owns the registry and may inspect all tasks for supervision
and diagnostics; that host authority is separate from agent tool reachability.
Diagnostics must still obey the per-task sanitization rule in §8.

---

## 4. Sidecar supervision at N tasks

### 4.1 Supervisor and invariants

The Theia backend is the sole supervisor. Renderers never spawn, kill, or signal a
sidecar. The backend holds a per-project supervisor lock for the state/project mapping;
if another backend instance already owns the project, opening it must fail closed rather
than start a second supervisor. Canon's fenced lease remains the last line of defense
and is never bypassed by the supervisor.

Invariants:

- At most one live sidecar per task.
- A replacement process is spawned only after the previous child has exited
  (`waitForExit`); the existing host's single-flight rule is preserved per task.
- At most `maxLiveSidecars` sidecars are live at once (default **2**).
- A running task is never preempted to make room.
- Sidecars and leases are released on backend stop before the supervisor lock is
  released.
- The default bound is configurable (`1..8`); the design and tests use 2.

### 4.2 Activation, idle eviction, and the bound

Each task has a runtime slot: `cold`, `starting`, `live`, `stopping`, or `failed`.
A slot is "idle" when the task has no non-terminal run, no in-flight command, and no
pending approval/execution. A task with a running, blocked, or cancelling run is not
idle.

When a task needs a sidecar (focus/restore, or a command is about to be sent):

1. If the task is already live, use it.
2. If a slot is free, start it.
3. If all slots are occupied and an idle slot exists, evict the least-recently-active
   idle task (by `lastActiveAt`, tie-break `taskId`), gracefully stop it, wait for its
   exit, then start the target.
4. If all slots are occupied by non-idle tasks, the target cannot become live.

What happens on a start command when the target cannot become live: the supervisor
returns a local `TASK_CONCURRENCY_LIMIT` result **before building or sending
`command.task.start`**. Nothing is appended to that task's Canon, no run is created,
and the UI reports which tasks are occupying the bound. The task stays active and its
worktree is untouched. A mutating command is never silently queued.

Focusing/opening a cold task under a saturated bound is not a mutation: it may wait in a
non-durable activation queue (FIFO by request time) and activate when a slot becomes
idle. Until then, the UI shows the last cached snapshot if available (read-only) and
disables controls that require a writer. Starting a run is never queued; the user must
issue it again explicitly when a slot is available. If the configured bound is reduced
below the number of live non-idle tasks, existing runs are allowed to finish; no new
activation occurs until the live count is within the new bound.

Switching focus is not cancellation and does not stop a non-idle task. A task that is
running keeps its sidecar, its subscription pump, and its slot even while another task
is focused. An idle task may be evicted; eviction preserves worktree, Canon, and blobs
and is reversible by reactivation.

There is no user-visible pause command in v1. "Paused" is the cold state of an idle
task after LRU eviction, before first activation, or after an explicit archive. Resuming
is activation (subject to the same slot/bound rules). A task with a non-terminal run is
never paused or evicted; the user may cancel it through the existing
`command.run.cancel` path and then let the idle task be evicted normally.

### 4.3 Startup restore and interrupted runs

On backend start the supervisor:

1. Acquires the per-project supervisor lock, loads the project/task registry, and runs
   read-only storage/worktree preflights. It never trusts the registry alone for a
   path that no longer matches the filesystem.
2. Computes the restore order for active tasks:
   1. the task selected in the last UI session, if it is still an active valid task;
   2. active tasks whose non-authoritative runtime journal says they had a non-terminal
      run, pending approval, or unresolved outcome, most recent first;
   3. remaining active tasks by `lastActiveAt` descending, then `createdAt` descending,
      then `taskId`.
3. Restores at most `maxLiveSidecars` tasks in that order; the rest remain active but
   cold until activated.
4. If the journal indicates more non-terminal-run tasks than the current bound (for
   example after the bound was lowered), the supervisor performs a one-at-a-time
   recovery pass for the excess: start a sidecar, run recovery and terminalize the
   interrupted run, stop and wait for exit, then continue. Live sidecars never exceed
   the bound during this pass.
5. Archived tasks never auto-restore.

An interrupted-run marker is produced by existing runtime recovery, not by a new
event. Before serving commands after a sidecar start or restart, for each non-terminal
run on that task's branch:

- a run in `cancelling` is completed with the existing `run.cancelled` recovery path;
- a run in `running` or `blocked` is terminalized with the existing `run.failed` event,
  error code `INTERNAL_ERROR`, and message plus the existing open `details` object with
  `details.reason: "app_closed"` indicating interruption (matching the repository's
  existing `error.details.reason` convention). If a durable `provider.started` has no
  terminal provider event, the existing `provider.failed` event is appended first,
  matching the normal failed-turn ordering.

No new event type or error code is introduced. Task-scoped unresolved outcomes remain
durable and still block future mutations in that task until reconciled (`RUN-14`,
`REC-14`, `REC-15`); terminalizing the run must not clear them. A startup, restart, or
crash recovery never invokes `command.task.start` and never re-creates a provider
driver, so an interrupted run is never silently resumed.

On an orderly backend/app quit the supervisor stops accepting activations, asks each
sidecar to shut down within the existing bounded drain, kills and waits for any
remaining child, and releases the supervisor lock. It does not wait for a run to
complete. Any child that survives is terminated by process/pipe lifetime; the next
startup's Canon lease check and recovery handle the durable state. A demonstrably dead
lease is cleared by the existing Canon protocol; an ambiguous or live lease is never
auto-overridden and the task is marked `canon_locked`/needs attention for the existing
human override path.

A crashed sidecar is subject to the same recovery: bounded restart for that task only,
one writer at a time, and the interrupted run rule above. Other tasks are unaffected.

---

## 5. Background execution

- A run belongs to one task and continues while the user switches to another task.
  Switching updates UI focus only; it does not cancel, pause, or stop the run's
  sidecar. Every live task keeps a durable subscription pump and its own `TaskStore`,
  so events arriving in the background are ordered by that task's branch-local `seq`
  and are not lost when focus changes.
- **Unread state** is tracked per task in non-Canon UI state keyed by task's
  `lastViewedSeq` (branch-local, so task-local `seq` cannot be compared across tasks).
  A task is unread when it has an approval request, a blocked/unresolved outcome, or a
  terminal run event after the viewed cursor. Focusing the task and displaying through
  its head advances the cursor; background events accumulate.
- **Notifications** are emitted only for events requiring user attention: approval
  requested, run blocked/outcome unknown, and terminal run (completed, cancelled, or
  interrupted). They show the sanitized task title and outcome category, never prompt
  text, file contents, or another task's data. Notifications are suppressed for the
  currently focused task while the window is focused.
- **Approval routing** uses the task id plus tool call id, proposal hash, and base hash.
  A decision is sent only to the task's sidecar; the UI's displayed approval is bound to
  the exact `(taskId, toolCallId, proposalHash, baseContentHash)`. A mismatch is
  rejected locally with `APPROVAL_MISMATCH` and never falls through to another task.
- **App closed mid-run:** startup does not resume the run. Recovery terminalizes a
  non-terminal run with the existing `run.failed` interruption described in §4.3 and
  surfaces it as unread/needs-attention. If a mutating tool had started, recovery still
  produces the existing `tool.outcome_unknown`/`run.blocked` sequence first where
  applicable and retains the task-scoped unresolved outcome. Other tasks' runs and
  events are unaffected.

---

## 6. Leaving a task

"Leaving" a task for v1 means either archiving it (keep it for later) or the minimal
merge path. Merge is a host-side Git operation, not a runtime command and not an agent
tool.

### 6.1 Preconditions

A merge request is blocked, without attempting a merge, if any of the following hold:

- the task is not `active`, the worktree/branch preflight is not clean, or the project
  root is not on the project `baseBranch`;
- the task has a non-terminal run, in-flight command, pending approval/execution, or
  any task-scoped unresolved mutating outcome;
- the task worktree has staged, unstaged, or untracked changes (dirty), or the project
  root is dirty (a fast-forward into a dirty working tree would be unsafe);
- the task branch is missing or not the branch checked out in the worktree.

### 6.2 Fast-forward-only merge

The UI asks for explicit confirmation showing `taskId`, `baseBranch`, task branch,
`expectedBaseHead`, `expectedTaskHead`, and a summary of commits/files. Confirmation is
bound to those exact commit ids; the host re-reads both heads and rejects a stale
confirmation (`confirmation_mismatch`) rather than merging whatever is current.

After confirmation:

1. Recheck all preconditions and exact heads.
2. Check fast-forwardability: `git merge-base --is-ancestor <expectedBaseHead>
   <expectedTaskHead>`.
   - If true and the heads differ, run `git merge --ff-only <expectedTaskHead>` in the
     clean project root (argument array, no shell), then verify the resulting HEAD equals
     `expectedTaskHead`.
   - If `expectedTaskHead` is an ancestor of `expectedBaseHead`, report `up_to_date`.
   - If neither is an ancestor, report `manual_merge_required` with reason `diverged`.
     No merge commit, rebase, cherry-pick, conflict marker, or automatic resolution is
     attempted.
3. On success, the project base branch points at the task head. The task branch,
   worktree, Canon, and blobs remain in place. Branch deletion is not automatic and
   requires a separate explicit confirmation as in §2.4.

There is no auto-merge and no conflict auto-resolution. Non-fast-forward divergence is
surfaced as **manual merge required**, with the human terminal escape hatch as the
escape path.

### 6.3 Human terminal escape hatch

The host exposes a UI-only operation to open a terminal in the task worktree (working
directory = `worktreePath`). It is for the human user to commit, inspect, resolve a
manual merge, or clean up. It is not an agent tool, is not in the `read`/`write`/`edit`
catalog, is not exposed through automation control, and never runs commands on the
user's behalf. The exact terminal surface (OS terminal vs embedded terminal) is an open
product question; the host port and its "unsupported" result are defined in the
interface document.

---

## 7. Automation API 1.1 (internal, additive)

The Automation API is an internal local IPC surface over the real backend, not the
runtime wire. Version 1.1 adds task awareness without adding a durable command/event or
changing contract 2.0.0. Full shapes and method semantics are in
[MULTITASK_INTERFACE](../integration/MULTITASK_INTERFACE.md).

- **Version:** `1.1`; old 1.0 requests remain valid. Requests without a `taskId` target
  the backend's focused task and preserve 1.0 behavior. Verification should pass
  `taskId` explicitly.
- **New read-only method:** `listTasks` — sanitized task summaries, runtime slot state,
  computed conditions, unresolved/approval counts, disk/canon metrics. No file content
  or conversation text.
- **New E2E-only methods:** `createTask` and `archiveTask`. They mutate the local task
  registry/worktree or stop a sidecar, so they are forbidden in the read-only profile.
- **Task-scoped of existing methods:** optional/required `taskId` on `getTask`,
  `getRun`, `listEvents`, `subscribe`, `getReview`, `getRuntimeProcesses`,
  `getRecentErrors`, and E2E control methods (`startTask`, `cancelRun`, `decideTool`,
  `executeTool`, `reconcileTool`, `restartSidecar`, per-task named faults).
  `restartBackend` remains global.
- **Task-scoped events:** `subscribe` selects one task at a time; `afterSeq` is that
  task's branch-local sequence. There is no wildcard mixed-seq stream. Notifications are
  tagged with the subscribed task id; existing durable event shapes are unchanged.
- **Scopes:** `listTasks` and all `taskId` diagnostic reads are read-only. `createTask`,
  `archiveTask`, and all task-scoped mutation/control methods are E2E-only and absent
  from the read-only method table.

---

## 8. Limits and observability

- **Task count limits (defaults):** at most `20` active (non-archived) tasks and `100`
  total tasks (active + archived) per project. Creation past a limit fails before any
  Git worktree or branch is created. Archiving frees an active slot but remains counted
  against the total; removing an archived task frees a total slot. Constants are
  configurable but the defaults are binding for the first implementation.
- **Live sidecar limit:** default `2` (§4.1), separate from task count.
- **Disk usage per task:** report bytes for `worktree`, `canon`, `blobs`, and `other`,
  with `totalBytes`, a timestamp, and a `partial` flag. Measurement does not follow
  symlinks/reparse points eagerly, is cached, and must not block UI/commands. Soft
  warning threshold default: `2 GiB` per task; no automatic deletion, truncation, or GC.
- **Canon size warning per task:** the existing `64 MiB` threshold (`CANON-11`) is
  surfaced per task as a non-Canon metric/warning. No event is written, nothing is
  truncated, and the documented remedy remains archive/start a new task. The shell may
  obtain size from file metadata/sidecar diagnostics without writing Canon.
- **Sanitized diagnostics:** every per-task diagnostic view (`listTasks`, per-task
  errors, review, processes, logs) is scoped by `taskId` and includes only that task's
  metadata, metrics, and events. It may include ids, sanitized/truncated title, branch,
  base commit, timestamps, own paths, state, conditions, counters, and sizes. It must
  not include file contents, tool arguments, conversation text, Canon rows, blob
  bytes, or another task's paths/content. Runtime-scoped events are attributed to the
  branch/sidecar that produced them; they are never merged across tasks.

---

## Wire-neutrality conclusion

**This design is wire-neutral. It requires no change to contract 2.0.0, RPC 2.0, or
Canon format 2.0.0.**

- The existing envelope already carries `projectId`, `taskId`, `runId`, and
  `canonRef.branchId`; each task uses its own Canon branch and branch-local `seq`.
- All run/tool/lease behavior uses the existing commands and events. Task creation,
  archive, merge, terminal, storage, and supervision operations are host-local and
  append no Canon row.
- The interrupted-run rule uses the existing `run.failed` (and, when needed,
  `provider.failed`) events and the existing `INTERNAL_ERROR` code. "Interrupted" is a
  UI/status projection of that existing outcome, not a new event type or error code.
- Approval remains `command.tool.decide` bound to the exact existing `(toolCallId,
  proposalHash)` pair; `baseContentHash` is already part of the proposal hash and is
  additionally displayed/validated host-side.
- Unresolved outcomes remain task-scoped in the existing runtime and Canon structures.
- Automation API 1.1 is internal and additive; it does not add durable commands or
  events.
- No new durable (or ephemeral) runtime RPC method, schema change, event, command, or
  error code is required. The interruption marker uses the existing open `details`
  object. If an implementation finds a schema change unavoidable, it must stop and
  produce a separate contract proposal; it must not be folded into this design.

---

## Rejected alternatives (summary)

| Alternative | Why rejected |
|---|---|
| Multiple tasks in one sidecar/process | Requires a wire/scope change, violates single-open composition, couples crash recovery, and creates multi-lease/multi-runtime ownership complexity. |
| One global sidecar per project | Serializes task work or needs multiplexing, makes one failure global, and cannot attribute a single lease/scope safely. |
| Shared blob store across tasks | Leaks pre-image content/hash equality and makes per-task review/removal boundaries unenforceable without a new authorization layer. |
| Auto-recreate missing worktrees / auto-stash dirty worktrees | Can hide user work or silently change Git state; violates never-delete-uncommitted-work. |
| Automatic merge/rebase on task leave | Violates fast-forward-only and no-conflict-auto-resolution requirements; creates commit/conflict history the user did not confirm. |
| Queueing `command.task.start` when the sidecar bound is full | Silently executes a mutation later and creates an approval/run surprise; the design rejects the start before Canon instead. |
| New `task.created`/`run.interrupted` events | Wire change; task management is host metadata and interruption already has an existing terminal-run representation. |

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| Two backend instances start writers for one project | Per-project supervisor lock; single-flight per task; Canon fenced lease remains authoritative; ambiguous lease fails closed with existing human override. |
| Orphaned sidecar/lease after crash or quit | Parent-lifetime stdio EOF, bounded shutdown, `waitForExit` before replacement, dead-lease recovery; never auto-override a live/ambiguous lease. |
| Windows path length / reparse-point behavior for userData worktrees | Validate canonical paths and overlap; fail closed on symlink/reparse escapes; test Windows long paths; treat missing/moved worktree as recoverable conditions. |
| Disk growth from per-task blobs/worktrees | Per-task disk metric, soft warning, task caps, no automatic deletion; retention policy left as product question. |
| Concurrent manual Git actions (terminal) during merge/remove | Re-read exact heads/status immediately before Git operations; confirmation bound to exact heads; any change fails closed with a fresh confirmation. |
| A task's crash affects another task | Isolated sidecars; supervisor restarts one task at a time; independent branches/leases/seq; failure is surfaced as that task's condition. |
| Cross-task file access through links | Per-task roots and per-task blobs; existing PathGuard realpath/hardlink checks; documented residual Windows/link limitations, no OS-sandbox claim. |
| UI misroutes an approval between tasks | Every command and view is explicitly task-scoped; approval includes base hash and is rejected on mismatch; no cross-task fallback lookup. |
| Multi-task event seq confusion in automation/UI | Branch-local seq per task; task-scoped subscriptions and stores; no mixed sequence stream; UI cursors keyed by taskId. |
| Worktree creation crash leaves orphan branch/worktree | Record is committed only after success; rollback before record; startup reports orphan without deleting; human adoption/removal. |

## Open product questions

These are the genuine product decisions not resolved by this ADR; none blocks the
isolation or wire-neutral design.

1. **Terminal surface for the manual escape hatch.** Should "open terminal in worktree"
   launch the OS terminal or an embedded Theia terminal, and which terminal
   applications/shells are supported? The host port and an `unsupported` result are
   specified; the UI surface is open.
2. **Retention and removal of archived task storage.** What retention period and user
   affordances should govern deleting archived Canon/blob/worktree data, and may an
   explicit "remove" ever delete Canon history after merge? This design requires explicit
   confirmation and never deletes uncommitted work; the product retention policy is
   open.
3. **Project base branch selection and evolution.** Is the base branch captured at
   project open always sufficient, or must users change it (or target different base
   branches per task) later? v1 fixes it per project open; the change workflow is open.
4. **Unread state across multiple windows.** This design scopes a viewed cursor per
   project and selection per window; whether a multi-window product should instead keep
   independent unread cursors per window is a UI product decision.

## Compliance checklist

- [x] Wire contract stays `2.0.0`; RPC stays `2.0`; Canon format stays `2.0.0`.
- [x] No new durable command or event; no wire schema change or new error code.
- [x] Shell never writes Canon, never allocates `seq`, never runs an in-process runtime.
- [x] One canonical writer per task stream and Canon branch, enforced by one sidecar per
      task + supervisor + fenced lease.
- [x] Approval remains bound to exact proposal and base hash.
- [x] Unresolved mutating outcomes remain task-scoped and block mutations only in that
      task.
- [x] No implementation or product package change is part of this ADR.
