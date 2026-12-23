# Multi-Task Production Interface

- **Status:** Binding interface design for the multi-task implementation. No product
  code is changed by this document.
- **Baseline:** tag `walking-skeleton-v0.2.0` (`main` `1d3293f`; product source
  `7fd29c3`).
- **Companion decision:** [ADR-0004](../adr/ADR-0004-task-isolation-and-worktrees.md).
- **Frozen boundary:** runtime wire contract `2.0.0`, RPC `2.0`, Canon `2.0.0`.
  Everything in this document that is not the frozen wire is a **host-local or internal**
  interface. Nothing here adds a durable command/event or changes a runtime RPC.

The types below are the contract that the host, the Theia shell UI, and the verification
harness implement. They intentionally reuse frozen contract types (`CommandEnvelope`,
`EventEnvelope`, `RuntimeConnectionInfo`, `TaskSnapshot`, `Backlog`, `CommandOutcome`,
`ReviewDocument`) rather than redefining them. In the snippets below, existing names
such as `RuntimeConnectionInfo`, `TaskSnapshot`, `Backlog`, `CommandOutcome`, and
`ReviewDocument` refer to the existing shell/common or frozen contract types; import
paths are omitted for readability. A real implementation must import them rather than
create parallel shell copies.

---

## 1. Shared task model

### 1.1 Identifiers and records

```ts
export type TaskId = string; // `task-<16 lowercase hex>`; contract slug
export type CanonBranchId = string; // v1: equal to taskId
export type GitBranchName = string; // `violette/<taskId>`

export type TaskState = "active" | "archived";

export interface TaskRecord {
  taskId: TaskId;
  title: string;
  /** Full Git commit OID of project base branch HEAD at task creation. */
  baseCommit: string;
  /** Git branch checked out in the task worktree. */
  branchName: GitBranchName;
  /** Absolute path under userData; outside the opened project root. */
  worktreePath: string;
  /** Canon branch id passed to this task's sidecar. */
  canonBranchId: CanonBranchId;
  /** Absolute task storage root: <stateDir>/projects/<projectKey>/tasks/<taskId>. */
  storageDir: string;
  state: TaskState;
  createdAt: string; // ISO-8601 UTC
  lastActiveAt: string; // ISO-8601 UTC; LRU/restore ordering
  archivedAt: string | null; // ISO-8601 UTC or null
}

export interface ProjectRecord {
  schemaVersion: 1;
  projectId: string;
  /** Canonical realpath of the opened project root. */
  root: string;
  /** Branch checked out when the project was registered; v1 base branch. */
  baseBranch: string;
  createdAt: string;
  lastOpenedAt: string;
}

export interface TaskRegistryFile {
  schemaVersion: 1;
  projectId: string;
  tasks: TaskRecord[];
}
```

Invariants enforced by the host registry:

- `taskId` is opaque and never derived from `title`; a duplicate is never created.
- `title` is metadata only; changing it never changes paths, branch names, or Canon ids.
- `taskId`, `branchName`, `canonBranchId`, `storageDir`, `worktreePath`, and `baseCommit`
  are immutable for the life of a task.
- `state === "archived"` iff `archivedAt !== null`; archiving and unarchiving are the
  only persisted state transitions.
- A record is written only after its worktree and directories are ready. Half-created
  resources are recovery/orphan material, never a visible task.
- `worktreePath`, `storageDir`, Canon, and blobs are outside the project root and unique
  per task.

### 1.2 Derived runtime/health types

Persisted state is deliberately small. Runtime slot state, Git conditions, and counts
are computed by the supervisor:

```ts
export type RuntimeSlotState =
  | "cold"       // task exists, no sidecar process
  | "starting"
  | "live"
  | "stopping"
  | "failed";

export type TaskCondition =
  | "worktree_missing"
  | "worktree_moved"
  | "worktree_dirty"
  | "branch_missing"
  | "branch_mismatch"
  | "storage_invalid"
  | "canon_locked"
  | "runtime_failed"
  | "active_run"
  | "unresolved_outcomes"
  | "manual_merge_required";

export interface TaskRuntimeView {
  slot: RuntimeSlotState;
  sidecarPid: number | null;
  connection: RuntimeConnectionInfo;
}

export interface TaskCounts {
  lastSeq: number;
  activeRunId: string | null;
  pendingApprovalCount: number;
  unresolvedOutcomeCount: number;
}

export interface TaskView {
  record: TaskRecord;
  runtime: TaskRuntimeView;
  conditions: TaskCondition[];
  counts: TaskCounts;
}
```

`worktree_dirty` is informational for normal work and blocks only merge/removal.
`active_run`/`unresolved_outcomes` are task-local: they never make another task
non-idle or block its mutations.

### 1.3 Storage layout

```ts
export interface TaskRuntimePaths {
  /** Passed as sidecar --storage-root; the task storage root. */
  storageRoot: string;
  canonDir: string;
  blobDir: string;
  /** Sidecar --project-root; tool-confined worktree path. */
  projectRoot: string;
  worktreePath: string;
  /** <canonDir>/<encodeURIComponent(canonBranchId)>.branch */
  canonPath: string;
}

export interface TaskStorageLayout {
  readonly stateDir: string;
  readonly projectStorageRoot: string;
  readonly projectId: string;
  readonly projectRoot: string;
  /** <stateDir>/projects/<storageKeyFor(projectId)>/tasks/<taskId> */
  taskRoot(taskId: TaskId): string;
  pathsFor(task: Pick<TaskRecord, "taskId" | "storageDir" | "worktreePath" | "canonBranchId">): TaskRuntimePaths;
  /** Throws StorageLayoutError on overlap, escape, or non-absolute paths. */
  assertValid(task: TaskRecord): void;
}
```

The host resolves `pathsFor(task)` to:

```text
storageRoot = task.storageDir
canonDir    = task.storageDir + "/canon"
blobDir     = task.storageDir + "/blobs"
projectRoot = task.worktreePath (= task.storageDir + "/worktree")
```

`TaskStorageLayout` never derives paths from `title` or from the project root.

---

## 2. Host interfaces

### 2.1 Git port (host-only, no remote or force operations)

The production implementation uses argument-array process spawning for `git`; no shell.
The port intentionally has **no** `fetch`, `pull`, `push`, `reset`, `clean`, `stash`, or
force variant.

```ts
export interface GitWorktreeInfo {
  path: string;
  branch: string | null; // null when detached
  head: string;
  detached: boolean;
}

export interface GitStatusSummary {
  clean: boolean; // includes untracked files
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

export interface CreateWorktreeInput {
  projectRoot: string;
  branchName: GitBranchName;
  worktreePath: string;
  baseCommit: string;
}

export interface FastForwardInput {
  projectRoot: string;
  expectedBaseHead: string;
  expectedTaskHead: string;
}

export type FastForwardResult =
  | { kind: "fast_forwarded"; fromHead: string; toHead: string }
  | { kind: "up_to_date"; head: string }
  | { kind: "manual_merge_required"; reason: "diverged" | "base_not_ancestor" }
  | { kind: "blocked"; reason: "base_head_changed" | "task_head_changed" | "base_dirty" | "base_not_checked_out" };

export interface TaskGitPort {
  currentBranch(projectRoot: string): Promise<string | null>;
  resolveCommit(projectRoot: string, rev: string): Promise<string>;
  branchExists(projectRoot: string, branchName: string): Promise<boolean>;
  createWorktree(input: CreateWorktreeInput): Promise<void>;
  inspectWorktree(projectRoot: string, worktreePath: string): Promise<GitWorktreeInfo | null>;
  listWorktrees(projectRoot: string): Promise<GitWorktreeInfo[]>;
  status(worktreePath: string): Promise<GitStatusSummary>;
  isAncestor(projectRoot: string, ancestor: string, descendant: string): Promise<boolean>;
  /** Preconditions/head checks are repeated internally; no force merge exists. */
  mergeFastForward(input: FastForwardInput): Promise<FastForwardResult>;
  /** Refuses a dirty worktree; no force remove exists. */
  removeWorktree(input: { projectRoot: string; worktreePath: string }): Promise<void>;
  /** Safe delete only (git branch -d). Refuses unmerged; no -D exists. */
  deleteMergedBranch(input: { projectRoot: string; branchName: string; expectedHead: string }): Promise<void>;
}
```

Worktree creation, missing/moved/dirty detection, branch divergence, and merge behavior
follow ADR-0004 §§2 and 6. The port is used by the host only; it is not exposed to the
agent tool catalog or to automation control.

### 2.2 Registry and supervisor

```ts
export interface TaskRegistryStore {
  load(projectId: string): Promise<TaskRegistryFile>;
  /** Atomic replace (temp file + rename), serialized by the supervisor. */
  save(file: TaskRegistryFile): Promise<void>;
  update(projectId: string, mutate: (file: TaskRegistryFile) => TaskRegistryFile): Promise<TaskRegistryFile>;
}

export type TaskActivationReason = "focus" | "start_run" | "restore" | "approval";

export type TaskActivation =
  | { state: "live"; runtime: TaskRuntimeView }
  | { state: "waiting"; reason: "concurrency_limit"; queuePosition: number }
  | { state: "blocked"; conditions: TaskCondition[] };

export interface TaskRuntimeHost {
  readonly taskId: TaskId;
  readonly scope: { projectId: string; taskId: TaskId; branchId: CanonBranchId };
  readonly paths: TaskRuntimePaths;
  readonly connectionInfo: RuntimeConnectionInfo;
  start(): Promise<void>;
  stop(): Promise<void>;
  command<T extends CommandType>(
    type: T,
    payload: CommandPayloads[T],
    runId: string | null,
  ): Promise<CommandOutcome>;
  snapshot(): TaskSnapshot;
  subscribe(
    afterSeq: number,
    handlers: {
      onEvent(event: EventEnvelope): void;
      onStream(frame: StreamFrame): void;
      onConnection(info: RuntimeConnectionInfo): void;
    },
  ): Promise<{ unsubscribe(): Promise<void> }>;
}

export interface TaskSupervisorOptions {
  maxLiveSidecars?: number; // default 2; range 1..8
  maxActiveTasks?: number; // default 20
  maxTotalTasks?: number; // default 100
  stateDir: string;
}

export interface TaskSupervisor {
  readonly projectId: string;
  readonly limits: Required<Pick<TaskSupervisorOptions, "maxLiveSidecars" | "maxActiveTasks" | "maxTotalTasks">>;

  listTasks(): Promise<TaskView[]>;
  getTask(taskId: TaskId): Promise<TaskView | null>;
  createTask(input: { title: string }): Promise<TaskView>;
  archiveTask(taskId: TaskId): Promise<TaskView>;
  unarchiveTask(taskId: TaskId): Promise<TaskView>;
  removeTask(input: RemoveTaskInput): Promise<void>;

  activate(taskId: TaskId, reason: TaskActivationReason): Promise<TaskActivation>;
  startRun(taskId: TaskId, objective: string, message: string): Promise<CommandOutcome>;
  cancelRun(taskId: TaskId, reason: string | null): Promise<CommandOutcome>;
  decideTool(taskId: TaskId, input: ToolDecisionInput): Promise<CommandOutcome>;
  reconcileTool(
    taskId: TaskId,
    input: { toolCallId: string; resolution: "applied" | "not_applied"; decisionId: string; note: string | null },
  ): Promise<CommandOutcome>;

  getReview(taskId: TaskId, toolCallId: string): Promise<ReviewDocument>;
  mergeTask(input: MergeTaskInput): Promise<MergeOutcome>;
  openTerminalInWorktree(taskId: TaskId): Promise<TerminalOpenResult>;
  stopAll(): Promise<void>;
}
```

Supervisor behavior required by the interface:

- `createTask` checks `maxActiveTasks`/`maxTotalTasks` before Git worktree creation. It
  creates the worktree/branch/directories, then persists the record. It does not create
  a run or a Canon row.
- `activate` applies the bound/LRU policy from ADR-0004 §4.2. It never preempts a
  non-idle task. Focus activation may return `waiting`; `startRun` is rejected before
  sending `command.task.start` when no slot can be made available.
- `startRun`/`cancelRun`/`decideTool`/`reconcileTool` build the normal frozen command
  envelope for the target task only. `decideTool` validates `baseContentHash` against the
  task's durable proposal before forwarding; still sends the existing
  `command.tool.decide` payload (`toolCallId`, `proposalHash`, `decision`, `approvalId:
  null`, `reason`) with no new field.
- `archiveTask` stops that task's sidecar and records `archived`; it leaves worktree,
  branch, Canon, blobs, and record in place. It refuses a non-terminal run or in-flight
  command.
- `removeTask` is only legal for a stopped, clean task with no unresolved outcomes; it
  applies the explicit-confirmation rules in §3.4. It never deletes uncommitted work.
- The supervisor owns the per-project supervisor lock and all sidecar lifetimes. No UI
  caller creates a sidecar directly.

### 2.3 Review boundary

Review remains host-local and task-scoped; the renderer never reads Canon or blobs.

```ts
export interface TaskReviewRequest {
  taskId: TaskId;
  toolCallId: string;
  /** Must equal the task's worktreePath; host resolves it from the registry. */
  projectRoot: string;
}

export interface TaskReviewSource {
  load(request: TaskReviewRequest): Promise<ReviewDocument | null>;
}

export interface TaskReviewService {
  getReview(taskId: TaskId, toolCallId: string): Promise<ReviewDocument>;
}
```

Lookup is `(taskId, toolCallId)`. The host searches only that task's durable snapshot and
reads only that task's `blobDir` and `worktreePath`. It must never iterate other tasks
to find a matching tool call. A missing tool call in the requested task returns the
normal unavailable review document, never another task's data.

### 2.4 Sidecar scope binding

`createRuntimeClientSdk` / `AdeRuntimeHost` are instantiated per task with:

```ts
{
  projectId: project.projectId,
  taskId: task.taskId,
  branchId: task.canonBranchId,
  projectRoot: task.worktreePath,
  storageRoot: task.storageDir,
  canonDir: paths.canonDir,
  blobDir: paths.blobDir,
  // + existing provider/resource overrides; no other task paths in argv/env
}
```

The supervisor reads back the initialized `(projectId, taskId, branchId)` and fails the
task if they do not equal the record. The shell never constructs `CommandEnvelope` for
one task and sends it to another task's client.

---

## 3. UI interfaces (shell backend <-> frontend, not runtime wire)

The Theia backend/frontend RPC may add the following task-scoped methods. These are
shell-internal methods: they route to the host/supervisor and the frozen runtime wire
remains unchanged. The old single-task `openProject`/`startRun` forms remain only as
compatibility wrappers over the focused task.

### 3.1 Task views and selection

```ts
export interface TaskMetricsView {
  disk: {
    worktreeBytes: number;
    canonBytes: number;
    blobBytes: number;
    otherBytes: number;
    totalBytes: number;
    measuredAt: string;
    partial: boolean;
  };
  canonSizeBytes: number;
  canonWarning: boolean; // >= 64 MiB, computed; no event
  diskWarning: boolean; // >= configured soft threshold, default 2 GiB
}

export interface TaskUnreadState {
  unread: boolean;
  pendingApprovalCount: number;
  unresolvedOutcomeCount: number;
  terminalSinceViewed: boolean;
  /** Branch-local cursor persisted in non-Canon UI state. */
  lastViewedSeq: number;
  lastNotifiedSeq: number;
}

export interface TaskSummaryView {
  record: TaskRecord;
  runtime: TaskRuntimeView;
  conditions: TaskCondition[];
  counts: TaskCounts;
  metrics: TaskMetricsView;
  unread: TaskUnreadState;
  merge: MergeReadiness;
}

export interface MultiTaskShellState {
  project: ProjectRecord | null;
  selectedTaskId: TaskId | null;
  tasks: TaskSummaryView[];
  selectedSnapshot: TaskSnapshot | null;
  connection: RuntimeConnectionInfo;
  backend: BackendInfo;
}
```

- `selectedTaskId` is per frontend connection/window. Selection never stops, cancels, or
  pauses a run on the previously selected task.
- A task view's `next/prev` values never compare `seq` across tasks. Every `seq`,
  `lastViewedSeq`, and `lastNotifiedSeq` is branch/task-local.
- `TaskSummaryView` carries no file contents, conversation text, or tool arguments; the
  full selected snapshot is loaded only for the selected task.

### 3.2 UI command surface

```ts
export interface ToolApprovalView {
  taskId: TaskId;
  toolCallId: string;
  runId: string;
  toolName: "read" | "write" | "edit";
  targetPath: string;
  proposalHash: string;
  baseContentHash: string | null;
  summary: string;
}

export interface ToolDecisionInput {
  taskId: TaskId;
  toolCallId: string;
  proposalHash: string;
  /** Must equal the base hash shown in the task's proposal. */
  baseContentHash: string | null;
  decision: "approve" | "deny";
  reason: string | null;
}

export interface CreateTaskInput {
  title: string;
}

export type TaskNotificationKind =
  | "approval_requested"
  | "run_blocked"
  | "run_interrupted"
  | "run_finished";

export interface TaskNotification {
  taskId: TaskId;
  title: string; // sanitized/truncated task title only
  kind: TaskNotificationKind;
  at: string; // ISO-8601 UTC
}

export interface AdeMultiTaskService {
  getState(): Promise<MultiTaskShellState>;
  listTasks(): Promise<TaskSummaryView[]>;
  createTask(input: CreateTaskInput): Promise<TaskSummaryView>;
  selectTask(taskId: TaskId): Promise<MultiTaskShellState>;
  archiveTask(taskId: TaskId): Promise<TaskSummaryView>;
  unarchiveTask(taskId: TaskId): Promise<TaskSummaryView>;
  /** Pauses an idle task: stops its sidecar, releases the Canon lease, keeps files. */
  pauseTask(taskId: TaskId): Promise<TaskSummaryView>;
  removeTask(input: RemoveTaskInput): Promise<void>;

  /** Subscribes/targets exactly one task's branch-local sequence. */
  subscribeTask(taskId: TaskId, afterSeq: number): Promise<Backlog>;
  startRun(taskId: TaskId, objective: string, message: string): Promise<CommandOutcome>;
  cancelRun(taskId: TaskId, reason: string | null): Promise<CommandOutcome>;
  decideTool(input: ToolDecisionInput): Promise<CommandOutcome>;
  reconcileTool(
    taskId: TaskId,
    input: { toolCallId: string; resolution: "applied" | "not_applied"; decisionId: string; note: string | null },
  ): Promise<CommandOutcome>;

  getReview(taskId: TaskId, toolCallId: string): Promise<ReviewDocument>;
  markTaskViewed(taskId: TaskId, throughSeq: number): Promise<TaskUnreadState>;
  mergeTask(input: MergeTaskInput): Promise<MergeOutcome>;
  openTerminalInWorktree(taskId: TaskId): Promise<TerminalOpenResult>;
}
```

UI rules:

- **Background runs:** switching selection only changes what is displayed. The previous
  task's sidecar and subscription continue; new events accumulate in that task's view and
  unread state. A task is never auto-cancelled by selection.
- **Approval binding:** the approve/deny control is enabled only while the displayed
  `(taskId, toolCallId, proposalHash, baseContentHash)` equals the task's current durable
  proposal. `decideTool` validates the same triple host-side; mismatch returns
  `APPROVAL_MISMATCH` and sends nothing. A UI click can never target a different task.
- **Notifications:** emit `TaskNotification` only for `approval_requested`,
  `run_blocked`, `run_interrupted`, and terminal `run_finished`. Include only the
  sanitized task title and kind, never prompt/file content. Suppress while that task is
  focused and the window is focused. `markTaskViewed` advances the non-Canon cursor; an
  explicit view of a task clears unread only through the displayed sequence.
- **Concurrency limit:** `startRun` rejection is displayed on the target task; the UI
  must not create a local "pending run" that later sends a command automatically.
- **Idle pause:** `pauseTask(taskId)` is allowed only for an active, live **idle** task:
  no active/non-terminal run, no pending approval or execution, no unresolved mutation,
  and no in-flight command. Otherwise it fails with `TASK_STATE_CONFLICT` without
  stopping the sidecar. LRU eviction uses the same idle predicate (so a task with an
  unresolved mutation is never evicted). Pausing stops the sidecar cleanly, releases the
  Canon lease, keeps the worktree/Canon/blobs/record and retained snapshot, and leaves
  the effective state `paused`.
- **Archived tasks:** show archived items separately; starting/approving is disabled.
  Unarchive is allowed only when the worktree/branch preflight passes.

### 3.3 Merge and terminal interfaces

```ts
export type MergeBlockerReason =
  | "dirty"
  | "base_dirty"
  | "base_not_checked_out"
  | "unresolved_outcomes"
  | "active_run"
  | "worktree_invalid"
  | "manual_merge_required";

export type MergeReadiness =
  | { ready: true; baseBranch: string; baseHead: string; taskHead: string }
  | { ready: false; reason: MergeBlockerReason; detail?: string };

export interface MergeConfirmation {
  taskId: TaskId;
  baseBranch: string;
  expectedBaseHead: string;
  expectedTaskHead: string;
  /** Explicit user confirmation; all head ids are shown in the confirmation UI. */
  confirmed: true;
}

export type MergeTaskInput = MergeConfirmation;

export type MergeOutcome =
  | { kind: "fast_forwarded"; taskId: TaskId; baseBranch: string; fromHead: string; toHead: string }
  | { kind: "up_to_date"; taskId: TaskId; baseBranch: string; head: string }
  | { kind: "manual_merge_required"; taskId: TaskId; reason: "diverged" | "base_not_ancestor"; baseHead: string; taskHead: string }
  | { kind: "blocked"; taskId: TaskId; reason: MergeBlockerReason; detail?: string }
  | { kind: "confirmation_mismatch"; taskId: TaskId; expectedBaseHead: string; actualBaseHead: string; expectedTaskHead: string; actualTaskHead: string };

export type TerminalOpenResult =
  | { opened: true; taskId: TaskId; worktreePath: string }
  | { opened: false; taskId: TaskId; reason: "unsupported" | "worktree_invalid" };
```

`mergeTask` re-reads the task/project heads and conditions after confirmation; stale
confirmation returns `confirmation_mismatch`. No merge commit, rebase, or conflict
auto-resolution is performed. `manual_merge_required` is the conflict surface; the UI
offers `openTerminalInWorktree` for the human. The terminal is never exposed to the
agent or automation.

### 3.4 Removal confirmation

```ts
export interface RemoveTaskInput {
  taskId: TaskId;
  /** The caller has seen the clean worktree and unresolved/run checks pass. */
  confirmCleanWorktreeRemoval: true;
  /** Optional separate branch deletion confirmation; safe delete only. */
  deleteBranch?: {
    confirmed: true;
    expectedHead: string;
  };
  /** Explicit removal of task-local Canon/blob storage (never automatic). */
  confirmTaskStorageRemoval: true;
}
```

If `confirmCleanWorktreeRemoval` is missing/false, if the worktree is dirty, or if a run
is active, `removeTask` fails without deleting anything. If `deleteBranch` is absent,
the branch remains. If present, the host requires `expectedHead` to match, the branch
to be merged, and uses safe delete only. There is no force/remote variant in this type.

---

## 4. Automation API 1.1

This is an **internal** local IPC API, not the runtime wire contract. Versions 1.0 and
1.1 are accepted by a 1.1 server; 1.0 requests without task scoping target the focused
task and keep their old behavior. New 1.1 clients should pass `taskId` explicitly.

### 4.1 Shared additions

```ts
export const AUTOMATION_API_VERSION_1_1 = "1.1" as const;

export interface TaskScopeParams {
  taskId?: TaskId;
}

export interface AutomationTaskSummary {
  taskId: TaskId;
  title: string; // sanitized/truncated
  state: TaskState;
  baseCommit: string;
  branchName: GitBranchName;
  worktreePath: string;
  canonBranchId: CanonBranchId;
  storageDir: string;
  createdAt: string;
  lastActiveAt: string;
  archivedAt: string | null;
  runtime: {
    slot: RuntimeSlotState;
    state: string;
    sidecarPid: number | null;
    headSeq: number | null;
  };
  counts: {
    lastSeq: number;
    activeRunId: string | null;
    pendingApprovalCount: number;
    unresolvedOutcomeCount: number;
  };
  conditions: TaskCondition[];
  metrics: {
    totalBytes: number;
    worktreeBytes: number;
    canonBytes: number;
    blobBytes: number;
    partial: boolean;
    measuredAt: string;
    canonWarning: boolean;
    diskWarning: boolean;
  };
}

export interface ListTasksResult {
  apiVersion: typeof AUTOMATION_API_VERSION_1_1;
  tasks: AutomationTaskSummary[];
  limits: {
    maxLiveSidecars: number;
    maxActiveTasks: number;
    maxTotalTasks: number;
  };
}

export interface CreateTaskParams {
  title: string;
}

export interface CreateTaskResult {
  apiVersion: typeof AUTOMATION_API_VERSION_1_1;
  task: AutomationTaskSummary;
}

export interface ArchiveTaskParams {
  taskId: TaskId;
}

export interface ArchiveTaskResult {
  apiVersion: typeof AUTOMATION_API_VERSION_1_1;
  task: AutomationTaskSummary;
}

/** Notification envelope for a task-scoped subscription. */
export interface AutomationTaskEventNotification {
  v: typeof AUTOMATION_API_VERSION_1_1;
  type: "event";
  subscriptionId: string;
  /** Subscription target; event.taskId is null only for runtime-scoped events. */
  taskId: TaskId;
  event: AutomationEvent;
}
```

`AutomationTaskSummary` is a sanitized metadata/metrics view. It never includes file
contents, tool arguments, conversation text, Canon rows, or blob bytes. Paths are the
task's own paths; no other task's path appears.

### 4.2 Method and scope table

| Method | API 1.1 task parameter | Read-only profile | E2E profile |
|---|---|---|---|
| `listTasks` (new) | none | allowed | allowed |
| `getStatus` | optional `taskId` for per-task runtime detail; top-level focused id/counts | allowed | allowed |
| `getTask` | optional `taskId`; default focused | allowed | allowed |
| `getRun` | optional `taskId`; default focused | allowed | allowed |
| `listEvents` | optional `taskId`; default focused | allowed | allowed |
| `subscribe` | optional `taskId`; one subscription per task | allowed | allowed |
| `unsubscribe` | none | allowed | allowed |
| `getReview` | `taskId` (required when multiple tasks are live; defaults focused for 1.0) | allowed | allowed |
| `getRuntimeProcesses` | optional `taskId`; filters sidecar/process rows | allowed | allowed |
| `getRecentErrors` | optional `taskId`; filters entries to that task | allowed | allowed |
| `createTask` (new) | none | **forbidden** (`METHOD_FORBIDDEN`) | allowed |
| `archiveTask` (new) | `taskId` | **forbidden** (`METHOD_FORBIDDEN`) | allowed |
| `startTask` | optional `taskId`; default focused | forbidden | allowed |
| `cancelRun` | optional `taskId`; default focused | forbidden | allowed |
| `decideTool` | optional `taskId`; default focused | forbidden | allowed |
| `executeTool` | optional `taskId`; default focused | forbidden | allowed |
| `reconcileTool` | optional `taskId`; default focused | forbidden | allowed |
| `restartSidecar` | `taskId` optional for 1.0, explicit preferred | forbidden | allowed |
| `restartBackend` | none (global) | forbidden | allowed |
| `armNamedFault` | optional `taskId` for per-task faults such as `sidecar.crash` | forbidden | allowed |
| `waitForEvent` | client-side helper | n/a | n/a |

Task-scoped event semantics:

- A subscription targets exactly one task. `afterSeq` is that task's branch-local seq;
  there is no wildcard/mixed-seq subscription.
- Task-scoped durable events retain their existing `EventEnvelope` shape (`taskId`,
  `runId`, `canonRef`, `seq`). Runtime-scoped events (`taskId: null`) delivered on that
  subscription are attributed to the subscribed task in
  `AutomationTaskEventNotification.taskId`; the underlying event object is unchanged.
- `createTask`, `archiveTask`, task creation/archival, and sidecar lifecycle are **not**
  durable events; they are reflected in `listTasks` / task summaries. No new event type
  is emitted.
- `createTask` enforces the active/total task limits and creates no run or Canon row.
- `archiveTask` stops the sidecar and leaves worktree/branch/Canon/blobs intact; it is
  E2E-only because it mutates task/process state.

New internal Automation error codes (not runtime wire `VioletteError` codes):

```ts
export type AutomationTaskErrorCode =
  | "TASK_NOT_FOUND"
  | "TASK_ARCHIVED"
  | "TASK_NOT_LIVE"
  | "TASK_CONCURRENCY_LIMIT"
  | "TASK_LIMIT_REACHED"
  | "TASK_STATE_CONFLICT"
  | "TASK_WORKTREE_INVALID"
  | "TASK_UNRESOLVED_OUTCOMES"
  | "TASK_MERGE_MANUAL_REQUIRED";
```

Runtime command failures still return the existing frozen error catalog through
`AutomationControlOutcome` (`APPROVAL_MISMATCH`, `RUN_ALREADY_ACTIVE`, etc.). New
Automation codes never appear on the runtime wire.

---

## 5. Verification interface

Verification uses the E2E Automation API 1.1 for observable product behavior and a
test-only host inspection port for facts that are not part of the product API. The
inspection port is available only in the designated E2E build/test-hook mode, never in
the normal package or read-only automation profile.

```ts
export interface TaskVerificationSnapshot {
  taskId: TaskId;
  sidecarPid: number | null;
  /** Must always be 0 (cold/stopped) or 1 (live); 2 is a test failure. */
  liveSidecarCountForTask: 0 | 1;
  branchId: CanonBranchId;
  canonPath: string;
  blobDir: string;
  worktreePath: string;
  lastSeq: number;
  /** Existing test-only writer attribution, scoped to this task. */
  writerPidsBySeq: Record<number, number | null>;
  leaseOwnerPid: number | null;
  conditions: TaskCondition[];
  metrics: TaskMetricsView;
}

export interface MultiTaskVerificationPort {
  listTasks(): Promise<AutomationTaskSummary[]>;
  inspectTask(taskId: TaskId): Promise<TaskVerificationSnapshot>;
  focusedTaskId(): Promise<TaskId | null>;
}
```

The verification driver must be able to observe: task records/paths, sidecar PIDs per
task, writer attribution per `seq`, Canon branch paths, blob directories, worktree
conditions, metrics, and task-scoped events. It must not use an in-process runtime or
write Canon directly.

---

## 6. Concrete multi-task verification plan

### 6.1 Fixtures and layers

- **Fixture repository:** a temporary Git repository with a `main` base branch and
  committed files, opened in an isolated `VIOLETTE_STATE_DIR`. Tests create tasks only
  through the host API; they never hand-edit the registry to bypass creation checks.
- **Runtime:** the real A1–A4 sidecar composition with the deterministic
  `FakeProvider` or scripted provider turns; no in-process `RuntimeCore` substitute on
  the product path.
- **Layers:**
  - **U — unit/host:** registry, storage layout, path validation, Git preflight, LRU
    and state reducers, merge/remove preflight. Temp repositories and mocked sidecar
    handles are acceptable here.
  - **I — integration:** real sidecars against a temp repo and isolated storage; process
    kill/restart and lease assertions.
  - **P — packaged E2E:** designated E2E build (or the real packaged artifact) with
    E2E automation profile; exercises UI-facing task selection/background behavior and
    the normal read-only profile.
- **No fixed sleeps:** wait on task-scoped durable events, condition transitions, or
  process-liveness predicates; use bounded timeouts.

### 6.2 Required cases

| ID | Scenario | Required assertions |
|---|---|---|
| **MT-01 Task creation and layout** | Create two tasks from the project base branch HEAD. | Each record has distinct `taskId`, `branchName`, `canonBranchId`, `storageDir`, `worktreePath`; `baseCommit` is the base branch HEAD; worktree is clean, outside project root, and at `branchName`; `canon/` and `blobs/` exist and are distinct per task; task limit checked before Git mutation; `listTasks` contains both. |
| **MT-02 Branch and seq independence** | Start a run in task A, then in task B. | Each sidecar initializes with its own `(projectId, taskId, branchId)`; Canon branch files are in separate task Canon dirs; each branch starts its own seq at 0 and advances contiguously; no event from A appears in B's `subscribeTask`/`listEvents`; event envelopes carry the owning taskId. |
| **MT-03 Agent/tool confinement** | In A, attempt `read`/`write`/`edit` paths that escape to B's worktree, A's Canon, A's blobs, and a symlink pointing outside A. | Every attempt is rejected with the existing path error (`PATH_ESCAPE` or path policy error); no file/Canon/blob is read or modified; B's worktree and A's sibling Canon/blob dirs remain unchanged; `getReview(taskId, toolCallId)` only resolves the requested task and never returns B's data. |
| **MT-04 One writer per task** | Start a second sidecar for the same task scope while the first is live (harness attempt), and restart a crashed sidecar. | Second opener fails with `CANON_LOCKED`; supervisor never has two live sidecars for one task (`liveSidecarCountForTask` 0/1 only); no duplicate/contiguous-breaking seq; writer attribution for new rows is the single live sidecar PID; old child exits before replacement. |
| **MT-05 Background run + switching** | Start a long/scripted run in A, select B before A completes; trigger events in both. | A's sidecar stays live and its run completes/continues; A events are retained in A's task view; B's view/seq is unaffected; A is unread (or notified if focused away), B's selection does not cancel A; selecting A later replays its backlog exactly once (dedupe by seq/eventId) and clears unread through the displayed seq. |
| **MT-06 Approval routing and binding** | In A, request a write proposal; display approval; switch to B; submit a decision targeting B or a stale base/proposal hash. | A's approval view shows `(taskId A, toolCallId, proposalHash, baseContentHash)`; a B-targeted decision cannot affect A; mismatched proposal/base returns `APPROVAL_MISMATCH` and leaves A awaiting approval; a valid decision reaches only A's sidecar and never B's. |
| **MT-07 Concurrency bound and LRU** | With `maxLiveSidecars=2`, have A and B running; request start on C; then make one slot idle and activate C. | Live sidecar count never exceeds 2; C's `startRun` is rejected before `command.task.start` (no new C event/receipt in Canon); A/B remain unaffected; an idle sidecar is evicted by `lastActiveAt` LRU, its task stays active/Canon intact, and reactivation restores it; a focus activation may wait without auto-starting a queued run. |
| **MT-08 Sidecar crash isolation and interruption** | Kill A's sidecar during a run while B has its own run. | A restarts with bounded attempts; A's non-terminal run is terminalized with existing `run.failed` (`INTERNAL_ERROR`, app-closed interruption) and no automatic provider driver/resume; any in-flight mutating tool follows existing recovery (`tool.outcome_unknown`/`run.blocked`), retaining task-scoped unresolved; B's sidecar, seq, and run remain continuous; no orphan A process or lease; C/B can still mutate if they have no own unresolved outcome. |
| **MT-09 App close mid-run** | Quit the backend/app while A has an active run (and one in-flight mutation), with B idle/active. Restart the backend on the same state dir. | Startup recovers A before serving commands; A's run is interrupted via existing `run.failed`/`provider.failed` ordering and is not resumed or restarted by `command.task.start`; A's unresolved mutation remains task-scoped and blocks A only; B's state is intact and B can run; no sidecar survives the quit; stale leases are recovered only by existing Canon dead-owner rules; no duplicate writer. |
| **MT-10 Startup restore order** | Prepare active tasks with one selected/last-active, one with a non-terminal-run hint, and others; start backend with bound 2. | At most 2 sidecars restore; selected task first, then attention/non-terminal, then `lastActiveAt`/`createdAt`/`taskId` ordering; archived tasks do not auto-restore; excess interrupted hints are recovered one at a time without exceeding the bound; each restored task is ready before commands are accepted. |
| **MT-11 Worktree anomalies** | For separate tasks: delete/rename worktree, detach/switch branch, make worktree dirty, move worktree via Git. | Conditions are reported (`worktree_missing`, `worktree_moved`, `branch_mismatch`, `worktree_dirty`); no automatic reset/clean/stash/recreate/delete; writer start is blocked for invalid/missing/mismatch states; dirty task can still run if no unresolved/active issues but merge/removal is blocked; explicit repair/relink paths validate outside-root constraints; dirty task remains intact on archive. |
| **MT-12 Fast-forward merge** | Task branch ahead of base, clean worktrees, explicit confirmation with exact heads; then repeat with stale heads and dirty project root. | Ready case merges with `git merge --ff-only` and base HEAD equals task head; no merge commit; task branch/worktree/Canon remain; stale confirmation returns `confirmation_mismatch` without Git change; dirty base/task returns `blocked` without change; explicit confirmation is required (no merge without it). |
| **MT-13 Manual merge and terminal escape** | Advance project base branch independently so task branch and base diverge; attempt merge. | Result is `manual_merge_required` (`diverged`/`base_not_ancestor`); base branch and task worktree are unchanged; no conflict markers, merge commit, rebase, or auto-resolution exists; UI shows terminal escape hatch; `openTerminalInWorktree` returns opened/unsupported per port and is never exposed to agent/automation control. |
| **MT-14 Archive, removal, branch deletion** | Archive a task; attempt removal of a dirty task; remove a clean task with default branch retention; then request branch deletion before and after merge. | Archive stops sidecar and preserves worktree/branch/Canon/blobs; dirty removal is refused with no file deletion; clean removal keeps branch by default and deletes task storage only with explicit confirmation; unmerged branch delete is refused even with confirmation; merged branch delete uses safe `branch -d` only with separate confirmation and expected head; no force/remote command is ever issued. |
| **MT-15 Limits, metrics, diagnostics** | Create tasks past active/total limits; inspect metrics; grow a task Canon past 64 MiB in a synthetic fixture; request per-task diagnostics. | Creation fails before Git mutation at limits; archive/remove affect counts as specified; disk usage reports worktree/canon/blobs/total with partial/timestamp; Canon warning appears per task at 64 MiB without a new event; `listTasks`/errors/review for A never contain B's title/content/paths; logs include taskId and sanitize paths. |
| **MT-16 Automation 1.1 scopes and events** | Connect with read-only and E2E profiles; call new methods and task-scoped reads/controls with/without `taskId`. | Read-only allows `listTasks` and task-scoped reads/subscriptions; rejects `createTask`, `archiveTask`, and all control methods with `METHOD_FORBIDDEN`; E2E routes `taskId` exactly or defaults to focused for 1.0; per-task subscriptions deliver branch-local seq with subscription task tag; no mixed-task seq; `TASK_NOT_FOUND`/`TASK_CONCURRENCY_LIMIT` are internal automation errors, not new wire codes. |
| **MT-17 Wire-neutrality gate** | Inspect compiled/emitted contracts and Canon output across all cases. | `@violette/contracts` versions remain `2.0.0`/RPC `2.0`/Canon `2.0.0`; command and event type sets are unchanged; no new runtime RPC method/payload field/error code; Canon rows verify under the existing `scanBranchBytes`/verification rules; `git diff` over contract schemas and frozen catalogs is empty. |

### 6.3 Gate criteria

The multi-task implementation is not complete until:

- MT-01 through MT-17 pass at the applicable layers (unit/integration for all, packaged
  E2E for selection/background/notifications/merge/terminal-visible cases);
- every assertion of "no second writer" uses both supervisor state and Canon lease/process
  observation, not only an in-memory flag;
- no test uses `--force`, remote Git operations, manual Canon edits, or an in-process
  runtime to make a scenario pass;
- the frozen contract tests and Canon conformance kit still pass unchanged, and the
  wire-neutrality gate shows zero contract diff.

## 7. Open product questions

See [ADR-0004 §Open product questions](../adr/ADR-0004-task-isolation-and-worktrees.md#open-product-questions).
They cover the terminal surface for the human escape hatch, archived-task retention,
project base-branch evolution, and multi-window unread semantics. None changes the wire
or blocks the interfaces above.
