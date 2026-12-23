# Multi-Task Product Decisions

- **Status:** Binding product decisions for the Violette ADE multi-task milestone (v0.3.0).
- **Date:** 2026-12-18
- **Authority:** Manager decisions recorded for the multi-task implementation milestone.
- **Baseline:** tag `walking-skeleton-v0.2.0` (`main` `1d3293f`) plus the MCP adapter
  (`1cc543b`) and the multi-task design (`aecd020`).
- **Companion design:** [ADR-0004](../adr/ADR-0004-task-isolation-and-worktrees.md),
  [MULTITASK_INTERFACE](MULTITASK_INTERFACE.md).
- **Frozen boundary:** runtime wire contract `2.0.0`, RPC `2.0`, Canon format `2.0.0`.
  These decisions are host/UI product policy; they do not change the wire, durable
  commands/events, schemas, or Canon format.

These decisions resolve the four open product questions in
[ADR-0004 §Open product questions](../adr/ADR-0004-task-isolation-and-worktrees.md#open-product-questions)
(also referenced by [MULTITASK_INTERFACE §7](MULTITASK_INTERFACE.md)).
They are binding on the host, Theia UI, Automation API adapter, and verification work.

## 1. Terminal surface for the manual escape hatch

**Decision:** The escape hatch is the **existing Theia terminal**, opened at the task
worktree.

- `openTerminalInWorktree(taskId)` remains a UI-only host operation; it opens the shell's
  existing Theia terminal with its working directory set to the task's `worktreePath`
  (using the existing `TerminalOpenResult` behavior for valid/invalid worktrees).
- Do not add an external OS-terminal launch path.
- The terminal remains unavailable to agent tools and Automation API clients. Manual
  merge, conflict resolution, and cleanup are performed by the human there.

## 2. Archived-task retention and deletion

**Decision:** **Archive keeps all files. There is no task deletion or Git branch deletion
in v0.3.0.**

- Archiving stops the task's sidecar, sets `state: "archived"` / `archivedAt`, and
  preserves the worktree, Git branch, Canon, blobs, and task record.
- v0.3.0 exposes no task-storage removal and no branch-deletion operation, including the
  optional merged-branch `deleteMergedBranch`/safe-delete path in the interface design.
- Unarchive remains available subject to the existing worktree/branch preflight.
  Destructive removal/retention policy is deferred beyond v0.3.0.

## 3. Base commit, merge target, and divergence

**Decision:** **`baseCommit` is frozen; the merge target is the current project branch
HEAD; merges are fast-forward-only; divergence requires manual merge; no rebase.**

- `baseCommit` is captured at task creation and remains immutable for the task's
  lifetime. Task worktree creation still starts from that `baseCommit`.
- Leaving a task targets the **current HEAD of the project branch**, resolved at merge
  time rather than the frozen `baseCommit`.
- The only merge operation is fast-forward-only (`git merge --ff-only`) against exact
  confirmed heads (`expectedBaseHead` / `expectedTaskHead`). A stale confirmation returns
  `confirmation_mismatch` without a Git change.
- If the task branch and current project branch HEAD have diverged (or the merge is
  otherwise not fast-forward), report `manual_merge_required` with no merge commit,
  conflict auto-resolution, or rebase. The human resolves it manually, including via the
  escape-hatch terminal above.
- The project branch remains fixed at project open; there is no per-task base-branch
  selection or base-branch change workflow in v0.3.0.

## 4. Unread state across windows

**Decision:** **Unread state is backend-global per task; reading clears it in all
windows.**

- Unread state (`lastViewedSeq`, unread/notification indicators) is authoritative in the
  backend as shared per-task state, not independent per-window cursors.
- Advancing the viewed cursor through the displayed sequence (`markTaskViewed`) updates
  that shared backend state, so the task is read/cleared in every open window.
- Events that arrive after the viewed cursor still mark the task unread, consistent with
  the existing background-run and notification rules.

## Change control

These decisions resolve product questions only. Any later change to a decision requires a
new dated amendment to this record. Any change to contract `2.0.0`, RPC `2.0`, Canon
`2.0.0`, schemas, durable commands/events, or the Automation API wire still requires a
separate contract proposal as required by ADR-0004 and the contract freeze.
