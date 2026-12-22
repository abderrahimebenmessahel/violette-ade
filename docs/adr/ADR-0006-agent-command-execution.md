# ADR-0006: Agent Command Execution (the `command` Tool)

- **Status:** Accepted — binding design decision. This document does not authorize
  product implementation.
- **Date:** 2026-12-22
- **Baseline:** tag `walking-skeleton-v0.4.0` (`main` `2916cf6`; product source
  `6972680`).
- **Contract boundary:** additive wire contract `2.1.0`; RPC `2.0`; Canon format
  `2.0.0`. Contract `2.0.0` behavior, schemas, and clients remain valid.
- **Supersedes:** none.
- **Related:** [ADR-0001](ADR-0001-polycode-pivot.md),
  [ADR-0003](ADR-0003-windows-first-runtime-sidecar-hypothesis.md),
  [ADR-0004](ADR-0004-task-isolation-and-worktrees.md),
  [CONTRACTS](../contracts/CONTRACTS.md),
  [CONTRACT_2_1_0_PROPOSAL](../contracts/CONTRACT_2_1_0_PROPOSAL.md),
  [COMMAND_TOOL_INTERFACE](../integration/COMMAND_TOOL_INTERFACE.md),
  [AUTOMATION_API](../integration/AUTOMATION_API.md),
  [PRODUCT_LOOP](../integration/PRODUCT_LOOP.md).

## Context and baseline facts

The released v0.4.0 product exposes exactly three agent tools: `read`, `write`,
and `edit` (`TOOL-1`, `SEC-3`). The runtime already has everything needed for a
new mutating tool except the execution primitive itself:

- A durable proposal → approval → execute → terminal-event lifecycle with
  single-use user approval bound to the exact `(toolCallId, proposalHash)` pair
  and the run-scoped proposal hash (`TOOL-2`, `TOOL-4`).
- A single outstanding tool per run and at most one provider turn in flight
  (`RUN-10`), including ordered multi-call provider batches.
- Durable `tool.started` before side effects, terminal outcomes, task-scoped
  unresolved outcomes, blocked runs, and user reconciliation (`REC-1..REC-15`).
- Out-of-process sidecars, one per task, each confined to its own Git worktree
  and task-local Canon/blobs (ADR-0004). The task worktree is the sidecar's
  `projectRoot`.
- Ephemeral `tool.progress` stream frames and a 4 KiB redacted provider
  projection (`AGENT-5`, `TRANS-8`).
- A content-addressed local blob store holding canonical pre/post images; Canon
  records hashes and metadata, not raw content (`SEC-4`, `SEC-7`, `SEC-8`).

ADR-0003 excluded general shell execution from the initial walking skeleton and
required a later explicit sandbox/approval decision. This ADR makes that
later decision for v0.5.0: explicit per-command user approval, a fixed
non-interactive shell, and **no sandbox claim**. It retains ADR-0003's
Windows-first, out-of-process sidecar model and does not create a general
user-terminal path.

v0.5.0 adds agent-triggered OS command execution. It is deliberately **not** a
user terminal, not a general shell API, and not a sandbox. Commands run with the
user's OS privileges inside the task worktree and require explicit approval.

## Decision summary

| Area | Binding decision |
|---|---|
| Tool identity | Tool name is **`command`**. `bash`, `shell`, `exec`, and other aliases are rejected. |
| Arguments | `{ command: string, cwd?: string, timeoutMs?: number }`; normalized to `{ command, cwd, timeoutMs }` before hashing. |
| Limits | Command ≤ 8 KiB UTF-8; `cwd` normalized project-relative (default `.`); timeout default 120,000 ms, minimum 1,000 ms, maximum 600,000 ms. |
| Approval | Under `mutations_only`, every `command` proposal requires explicit user approval bound to the exact proposal hash. No allowlist, no remembered approval, no expiry, no auto-retry. |
| Approval card | Shows the exact command string verbatim from the verified local proposal blob, cwd, shell, effective timeout, and a prominent no-sandbox risk notice. It never truncates or re-formats the command. |
| Contract | Additive `2.1.0`: no new command type, event type, RPC method, RPC version, or Canon framing change. New `schemas/v2.1/` schema set; `schemas/v2/` remains frozen byte-for-byte. |
| Versioning | Version is **run-scoped**. A 2.0.0 `command.task.start` produces a 2.0.0 run (`read`/`write`/`edit` only, all rows 2.0.0). A 2.1.0 `command.task.start` produces a 2.1.0 run (adds `command`, all run rows 2.1.0). |
| Shell | Windows: fixed `cmd.exe /d /s /c`; POSIX: fixed `/bin/sh -c`. No user profile, rc file, AutoRun, or login shell. |
| Environment | Exhaustive allowlist. No `NOVAADE_*`, provider keys, automation capability token, cloud credentials, proxy variables, `NODE_OPTIONS`, or SSH/GPG agent variables. |
| Timeout/cancel | Kill the whole process tree with a Windows Job Object / `taskkill /T /F` fallback and POSIX process group (`SIGTERM` then `SIGKILL`). Typed error codes `COMMAND_TIMEOUT` and `COMMAND_CANCELLED`; kill failure is `tool.outcome_unknown` (`reason: "kill_failed"`). |
| Output | Raw output in task-local blobs only (first 1 MiB per stream); 2 KiB per ephemeral progress frame, 64 KiB streamed per command; final redacted provider projection remains 4 KiB total. |
| Crash | A durable `tool.started` without a terminal outcome is `tool.outcome_unknown` (`crash_after_started`). Hash evidence is not applicable; only an explicit user decision resolves it. No automatic retry. |
| Isolation | The task worktree is the initial cwd and the sidecar's scope; it is **not** an OS sandbox. Absolute paths inside the command string and child `cd` are not prevented. |
| UI | Exact-command approval card, transcript with exit code/duration/output excerpt/truncated/timeout/cancelled badges, cancellation feedback, and a user-only reconciliation surface. |
| Verification | Happy path, denial, timeout, cancel, process-tree grandchildren, crash after start, crash after exit, output caps, redaction, env isolation, serialized batch, cross-task cwd confinement, packaged E2E, and 2.0.0/2.1.0 compatibility. |

---

## 1. Tool identity, arguments, and approval display

### 1.1 Name

The tool is named **`command`**. It is OS-neutral, does not imply a particular
shell dialect, and is distinguishable from the wire `command.*` catalog in
prose and code. `bash` is rejected because it is POSIX-specific and was
explicitly reserved as a rejected name in v2; `shell` and `exec` imply a
general-purpose shell surface that this tool is not.

`ToolName` becomes `"read" | "write" | "edit" | "command"`.
`MUTATING_TOOL_NAMES` becomes `["write", "edit", "command"]`.
`isMutatingTool("command")` is `true`; a separate predicate identifies tools
that require a base content hash (`write`, `edit` only).

### 1.2 Arguments and limits

```ts
export interface CommandToolArguments {
  /** Exact command line passed to the fixed shell. Never trimmed or rewritten. */
  command: string;
  /** Optional project-relative directory within the task worktree. Default ".". */
  cwd?: string;
  /** Optional wall-clock timeout in milliseconds. Default 120_000. */
  timeoutMs?: number;
}
```

Normalized arguments stored in the proposal blob always contain effective
values:

```ts
interface NormalizedCommandToolArguments {
  command: string;   // exact UTF-8 string, 1..8192 bytes
  cwd: string;       // "." or normalized project-relative POSIX path
  timeoutMs: number; // integer 1000..600000
}
```

| Limit | Value | Behavior |
|---|---:|---|
| `command` length | 1..8,192 UTF-8 bytes (schema `maxLength: 8192`) | Over limit or NUL → `INVALID_PARAMS` at proposal; no event. |
| `cwd` | Optional, default `"."`; max 1,024 chars | Absolute, drive-qualified, UNC, `..`, control chars → `PATH_ESCAPE` / `INVALID_PARAMS`. Must resolve inside the task worktree and be a directory. |
| `timeoutMs` | Default `120000`; min `1000`; max `600000` | Out of range/non-integer → `INVALID_PARAMS`. No infinite-timeout value. |
| Unknown fields | Rejected | `additionalProperties: false`. |

The proposal hash (`ProposalCore`, unchanged shape) is computed over:

```text
{ kind: "novaade.tool-proposal",
  contractVersion: <run contract version: "2.0.0" or "2.1.0">,
  projectId, taskId, runId,
  toolName: "command",
  arguments: { command, cwd, timeoutMs },   // normalized effective values
  baseContentHash: null }
```

`baseContentHash` is `null`: a command has no single base file to hash. The
approval is bound to the exact `(toolCallId, proposalHash)` pair, which covers
method, command text, cwd, timeout, and scope. This is the minimal extension of
`TOOL-3`/`TOOL-4`; it does not weaken base-hash binding for `write`/`edit`.

### 1.3 What the approval card shows verbatim

The card is rendered from the **verified local proposal blob**, not from a
durable event text field. The exact command string is shown in a monospace,
selectable, whitespace-preserving block with no ellipsis, markdown, or HTML
interpretation. If the proposal blob is absent, corrupt, or its recomputed
canonical hash does not equal `proposalHash`, the card disables Approve and
shows `PROPOSAL_NOT_FOUND` / `PROPOSAL_HASH_MISMATCH`.

| Card field | Content |
|---|---|
| Tool | `command` |
| Task | `taskId` (and task title when available) |
| Working directory | normalized `cwd` and the resolved absolute path inside the task worktree |
| Shell | `cmd.exe /d /s /c` (Windows) or `/bin/sh -c` (POSIX) |
| Timeout | effective `timeoutMs`, with the maximum noted |
| Command | **exact command string** from the proposal blob, verbatim |
| Binding | `proposalHash` (full or copyable), `base: not applicable` |
| Risk notice | “Runs with your OS user privileges inside the task worktree. **No sandbox:** it can read, change, or delete files anywhere you can (including outside the worktree) and use your network. It has no TTY or stdin; interactive commands may hang until the timeout. Only approve if you understand it.” |
| Actions | Approve and Deny |

The durable `tool.approval_requested.summary` remains content-free:
`command (cwd: <cwd>, timeoutMs: <timeoutMs>)`. The command text never enters
Canon, logs, or notifications. The command is shown verbatim only in the
trusted local approval UI after proposal hash verification.

---

## 2. Contract delta

The full machine-readable delta and frozen-file list are in
[CONTRACT_2_1_0_PROPOSAL.md](../contracts/CONTRACT_2_1_0_PROPOSAL.md). The
binding rules are:

- **No new event or command type.** All `command` activity reuses
  `tool.proposed`, `tool.approval_requested`, `tool.approved`, `tool.denied`,
  `tool.cancelled`, `tool.started`, `tool.finished`, `tool.failed`,
  `tool.outcome_unknown`, `tool.reconciled`, `tool.result_projected`, and the
  existing ephemeral `tool.progress` stream frame.
- **Additive payload metadata only:**
  - `ToolFinishedPayload` and `ToolFailedPayload` gain an optional
    `command: CommandResultSummary | null`.
  - `RunPolicy` is unchanged; no new field is needed because the run's contract
    version is recorded on `run.started` and in the envelope.
  - `tool.outcome_unknown.reason` gains `"kill_failed"`.
  - `tool.finished.verification` gains `"process_exit_observed"`.
  - `tool.progress` stream frames gain optional `toolCallId`, `channel`
    (`stdout`/`stderr`), and `chunkSeq` fields for command progress.
  - New error codes: `COMMAND_TIMEOUT`, `COMMAND_CANCELLED`,
    `COMMAND_SPAWN_FAILED`. No other codes are added.
  - `ToolExecuteResult` gains optional `command`.
- **No raw command or output in Canon.** `tool.proposed.targetPath` is the
  normalized cwd; `baseContentHash` is null. `tool.started` keeps its existing
  fields (null file hashes). `tool.finished`/`tool.failed` carry stream blob
  refs/hashes/sizes and truncation flags. `tool.result_projected.summary` is
  content-free.
- **Schema set:** new `packages/contracts/schemas/v2.1/` (all six files plus
  `index.json`). `packages/contracts/schemas/v2/**` remains byte-identical and
  still validates 2.0.0 documents. A 2.1.0 validator dispatches by envelope
  `schemaVersion` to the 2.0.0 or 2.1.0 schema set; it never guesses.
- **RPC and Canon:** JSON-RPC protocol `2.0`, methods, and framing are
  unchanged. `initialize` accepts a requested `contractVersion` of `2.0.0` or
  `2.1.0` and replies with that version; omitted means `2.0.0`. Canon framing
  and `canonVersion` stay `2.0.0`.

### 2.1 Run-scoped versioning and 2.0.0 compatibility

Contract versions are selected per run, not per event and not per tool:

| Input | Run behavior |
|---|---|
| `command.task.start` with `schemaVersion: "2.0.0"` | **2.0.0 run.** `command` is not offered, proposed, or accepted. `run.started` and every run-scoped event use `schemaVersion: "2.0.0"`. Proposals use `contractVersion: "2.0.0"`; proposal hashes are identical to v0.4.0. All existing 2.0.0 client behavior is unchanged. |
| `command.task.start` with `schemaVersion: "2.1.0"` | **2.1.0 run.** `command` is available. `run.started` and every run-scoped event use `schemaVersion: "2.1.0"`. Proposals use `contractVersion: "2.1.0"`. |

Commands targeting an existing run must carry the run's contract version; a
mismatch is `SCHEMA_VERSION_UNSUPPORTED`. Runtime-scoped startup/control events
(`runtime.started`, `runtime.restarted`, `canon.repaired`, `canon.lease_broken`)
remain 2.0.0 compatible (`RuntimeStartedPayload.contractVersion` stays
`"2.0.0"`), so a 2.0.0 peer can attach and read a 2.1.0 sidecar. 2.1.0
capability is negotiated in `initialize` and appears only in 2.1.0 runs.

**Compatibility promise:** a 2.0.0 peer that starts/joins a 2.0.0 run receives
only 2.0.0-valid events and works unchanged against a 2.1.0 runtime. A 2.0.0
peer that receives a 2.1.0 row (because a 2.1.0 run or `command` tool
transaction occurred) rejects it with `SCHEMA_VERSION_UNSUPPORTED` per `ENV-2`.
A 2.1.0 runtime accepts both versions and emits only the version of the
addressed run.

Exact schema, catalog, manifest, error-code, and frozen-file deltas are in
[CONTRACT_2_1_0_PROPOSAL.md](../contracts/CONTRACT_2_1_0_PROPOSAL.md).

---

## 3. Approval and policy

- **`mutations_only` applies unchanged and extends to `command`.** Every
  command proposal — even `echo`, `pwd`, or a test command — requires a durable
  user approval with `approvedBy: "user"`. There is no policy approval, no
  “safe command” classifier, no allowlist, and no auto-approval.
- Approval is bound to the exact `(toolCallId, proposalHash)` pair. If command,
  cwd, timeout, run, task, or contract version changes, the hash changes; an
  old approval is rejected with `APPROVAL_MISMATCH` and leaves the new proposal
  awaiting approval.
- Denial is terminal (`tool.denied`); the process is never spawned.
- Approval is single-use. A duplicate `command.tool.execute` with the same
  `commandId` returns the recorded result and performs no second execution. A
  new `commandId` against a terminal tool is `TOOL_ALREADY_FINISHED`.
- **No automatic retry.** A timeout, cancellation, failed start, or unknown
  outcome never causes a re-run. A retry is a new `command` proposal with a new
  `toolCallId`, new proposal hash, and a **new explicit user approval**, even
  when the text is identical. There is no “retry” button on the approval card
  and no remembered command allowlist.
- `tool.approval_requested.expiresAt` remains `null` (TOOL-10); no approval
  expiry is introduced.
- The policy is immutable for the run (TOOL-11); a run's contract version is
  fixed at `run.started` and cannot be upgraded mid-run.
- When the task has a task-scoped unresolved outcome, `command` proposals,
  approvals, and executions are mutating work and are rejected with
  `RUN_BLOCKED`; reads and reconciliation remain available (RUN-7, RUN-14).
- The product driver never supplies an auto-approval oracle for `command`;
  only the user decision path can approve it.

---

## 4. Execution semantics

### 4.1 Shell, working directory, environment, display

**Shell selection**

| Platform | Shell | Invocation |
|---|---|---|
| Windows | fixed `cmd.exe` | `cmd.exe /d /s /c <command>` — `/d` disables AutoRun registry commands; `/s` uses cmd's standard quote-stripping behavior. Resolve `cmd.exe` from the system root (`%SystemRoot%\System32\cmd.exe`), not from a user-writable PATH entry. |
| POSIX | fixed `/bin/sh` | `/bin/sh -c <command>`; non-login, non-interactive, no rc/profile files. |

The runtime invokes the shell directly with `shell: false`; it never uses
Node's `shell: true`, never concatenates user text into a shell path, and
passes the command string as the single `-c`/`/c` operand without rewriting.
Windows metacharacter/quoting behavior is a test fixture, not a reason to
transform the approved text. PowerShell is not the default because execution
policy, profile loading, and startup behavior vary by machine; a user who
wants PowerShell can explicitly type `powershell -NoProfile -Command ...` in
an approved command.

The approval card and execution record show the shell and effective cwd/timeout
separately; the command string itself is never altered.

**Working directory**

- `cwd` is normalized to project-relative POSIX form; omitted/`"."` means the
  task worktree root and is stored as `"."`. Absolute paths, drive-qualified
  paths, UNC paths, `..`, and control characters are rejected.
- At proposal and immediately before spawn, resolve the real path and require
  it to be inside the task worktree's real root and to be a directory. An
  escaping symlink/junction or path swap is `PATH_ESCAPE`/`PATH_CHANGED`; a
  missing/non-directory target is `INVALID_PARAMS` (or `TARGET_NOT_FILE` for a
  file target). Failure happens before spawn and is `tool.failed` with
  `sideEffectPossible: false`.
- The executor's `projectRoot` comes only from the host's task-scope
  configuration (the task worktree). It is never taken from model arguments or
  another task.

**Environment allowlist**

Only these inherited variables are passed; matching is exact and
case-insensitive on Windows. Everything else is dropped, including every
variable matching `NOVAADE_*`, provider/automation/cloud/credential patterns,
proxy variables, `NODE_OPTIONS`, and SSH/GPG agent variables.

| Platform | Allowed variables |
|---|---|
| Windows | `PATH`, `PATHEXT`, `SystemRoot`, `WINDIR`, `SystemDrive`, `ComSpec`, `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP` |
| POSIX | `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TMPDIR` |

No extra environment variables can be supplied through arguments in v0.5.0.
No provider key, automation capability token, or `SecretRef` value is ever
placed in the child environment. `stdin` is closed (`ignore`); there is no TTY
or PTY. Commands that prompt will fail or run until timeout.

**Honest confinement limit:** `cwd` confinement is not filesystem confinement.
The command string may contain absolute paths (for example `type
C:\Users\...\file` or `cat /etc/hosts`), a child may `cd` elsewhere, and the
process runs with the user's full OS privileges. The design does not parse
commands to forbid paths and does not claim a sandbox.

### 4.2 Serialization

- A task has one active run and one outstanding tool at a time (RUN-3, RUN-10).
  The command executor allows at most one live command process per task
  sidecar; a second command cannot execute concurrently with the first.
- A provider batch containing two commands is processed strictly in call order:
  propose command 1 → user approval 1 (if required) → execute 1 to a terminal
  outcome → propose command 2 → user approval 2 → execute 2. The second command
  is not proposed while the first is outstanding. If the first is denied,
  cancelled, or blocks the run, later calls are not executed. Command 2 sees
  the filesystem state left by command 1.
- Different tasks have separate sidecars and worktrees and may run commands
  concurrently; they share no command process, journal, blob store, or
  unresolved set.

### 4.3 Timeout, cancellation, and process-tree termination

- The timeout defaults to **120,000 ms** and may be set from **1,000 ms** to
  **600,000 ms** per proposal. The effective timeout is hashed and shown in
  the approval card. Timing starts when the shell process is spawned and ends
  when the process tree is reaped.
- On timeout or `command.run.cancel`, terminate the **whole process tree**:
  - **Windows:** spawn into a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
    and no breakaway; close the job handle to kill the tree. If job creation or
    assignment is unavailable, use `taskkill /PID <shellPid> /T /F` and record
    the fallback in diagnostics (not in Canon). Reap and confirm exit.
  - **POSIX:** spawn as a new process-group/session leader; send `SIGTERM` to
    the process group (`-pid`), wait a short grace (1,500 ms), then `SIGKILL`
    the group, and reap. Descendants that deliberately create a new session are
    outside the group; that residual limitation is documented.
- On a normal shell exit, close the Job Object / clean up remaining process
  group members as well. Commands are non-interactive, bounded operations; a
  command cannot leave a background daemon running after its tool call ends.
  Long-lived dev servers belong in the user terminal escape hatch, not in
  `command`.
- **Outcomes:**
  - Normal exit (including non-zero exit code): `tool.finished` with
    `verification: "process_exit_observed"`, `command.exitCode` set,
    `termination: "exited"`, `timeout: false`. Non-zero exit is a completed
    process outcome, not a protocol failure.
  - Timeout with confirmed tree termination: `tool.failed`,
    `error.code: "COMMAND_TIMEOUT"`, `sideEffectPossible: true`,
    `stage: "post_start"`, `command.timeout: true`, `termination: "timed_out"`,
    `exitCode: null`.
  - Cancellation with confirmed tree termination: `tool.failed`,
    `error.code: "COMMAND_CANCELLED"`, `sideEffectPossible: true`,
    `stage: "post_start"`, `termination: "cancelled"`, `exitCode: null`.
    The cancellation ordering is: durable `run.cancel_requested` → kill/reap →
    terminal tool event (`tool.failed`) → `run.cancelled` with `stage: "tool"`.
    No tool event follows the terminal run event (TRANS-11).
  - Spawn failure after `tool.started` but before a child exists:
    `tool.failed`, `error.code: "COMMAND_SPAWN_FAILED"`,
    `sideEffectPossible: false`, `stage: "pre_start"`,
    `termination: "spawn_failed"`.
  - Kill failure/unconfirmed termination: never report success, timeout, or
    cancellation. Emit `tool.outcome_unknown` with `reason: "kill_failed"`.
    If the run was `running`, it enters `run.blocked`; if it was already
    `cancelling`, the cancellation completes with `run.cancelled` and the
    unresolved outcome remains task-scoped (RUN-15). No automatic retry.
- Cancellation before execution (`proposed`/`awaiting_approval`/`approved`) uses
  the existing `tool.cancelled` path and spawns nothing. If the process exits
  normally just as cancellation arrives, the normal terminal outcome is
  recorded first; cancellation still terminalizes the run (`stage: "tool"`).
- A `command.run.cancel` must wait for a running command's tool terminal event
  before emitting `run.cancelled`. Existing runtime cancellation must therefore
  treat an executing command as a cancellable in-flight tool, not as fire-and-
  forget work.

### 4.4 Output handling and caps

stdout and stderr are separate byte streams. Raw bytes are stored exactly in
the task-local content-addressed blob store; text projections decode UTF-8
with replacement characters (binary output is never claimed to be text).

| Layer | Cap | Notes |
|---|---:|---|
| Stored raw blob per stream | **1 MiB (1,048,576 bytes)** | Store the **prefix**; continue draining and count `totalBytes` beyond the cap; set `truncated: true`. Two streams are separate blobs, up to 2 MiB total per command. |
| Ephemeral `tool.progress` frame | **2 KiB (2,048 bytes)** of redacted UTF-8 | Line-buffered where possible; split long lines at UTF-8 boundaries. `{ message, toolCallId, channel, chunkSeq }`. |
| Ephemeral streaming per command | **64 KiB (65,536 bytes)** total across stdout+stderr | After the aggregate cap, progress frames stop; the command and blob capture continue. |
| Provider projection | **4 KiB (4,096 bytes)** total | Existing `PROVIDER_TOOL_RESULT_MAX_BYTES`; redacted, UTF-8-boundary-safe, never durable. |
| UI transcript excerpt | **8 KiB (8,192 bytes)** per stream | Read from the local blob, redacted locally, ephemeral; raw output is not rendered. |

- **Durability/order:** append `tool.started` (fsynced) before spawn → spawn and
  stream → write both output blobs (fsynced) → append terminal event
  (`tool.finished` or `tool.failed`) with refs/hashes/sizes → emit
  `tool.result_projected` metadata. If output blob persistence fails after the
  process ran, emit `tool.failed` with `INTERNAL_ERROR`, `sideEffectPossible:
  true`, `stage: "post_start"`, and `command: null`; never report success
  without stored output.
- `CommandResultSummary` is self-contained metadata (cwd, timeout, shell, exit
  code, signal, duration, timeout, termination, stdout/stderr blob refs + byte
  counts + truncation flags). It never contains output text.
- Progress streaming is best-effort and bounded; a dropped ephemeral frame is
  not a durable outcome. The durable terminal event is authoritative.
- Redaction patterns are applied to each progress chunk, to the final provider
  projection, to UI excerpts, and to Automation API projections. Raw blobs are
  exact and unredacted by design (like pre-images), local to the task, and
  treated as sensitive.

### 4.5 Crash semantics and reconciliation

- `tool.started` is appended and fsynced before the shell is spawned. A crash
  after `tool.started` with no terminal tool outcome — including a crash after
  the process exited but before `tool.finished`/`tool.failed` was durable —
  recovers as **`tool.outcome_unknown`** with `reason: "crash_after_started"`.
  A `running` run enters `run.blocked` (REC-1, REC-10); a run that was already
  `cancelling` completes `run.cancelled` with the unresolved outcome retained
  task-scoped (RUN-15).
- For a command, `ReconciliationEvidence` carries `targetPath` = normalized
  cwd, `baseContentHash: null`, `plannedPostContentHash: null`,
  `observedContentHash: null`, `tempPresent: false`, `preImageRef: null`.
  There is no file hash to compare: **hash evidence is not applicable**.
- No auto-retry and no runtime reconciliation. Recovery never resolves a
  command from filesystem state. Only an explicit user decision resolves it:
  `command.tool.reconcile` requires a non-empty `decisionId`, emits
  `tool.reconciled` with `mode: "user_decision"`, `decidedBy: "user"`; a
  `mode: "hash_evidence"` reconciliation for `command` is rejected as
  `ILLEGAL_TRANSITION`/`INVALID_PARAMS` by the implementation.
- `resolution: "applied"` means the user confirms the command's effects should
  be treated as having occurred; `"not_applied"` means the user treats them as
  not having occurred. Both are user assertions about an unknowable outcome;
  neither re-executes the command. The optional note is free text and may be
  entered by the user.
- The unresolved outcome is task-scoped (RUN-14, REC-14, REC-15): it survives
  cancellation and a terminal run, blocks mutating proposals/approvals/
  executions (`write`, `edit`, and `command`) in that task, causes the next run
  to start blocked (RUN-11), and remains mandatory in Compile (REC-11). Reads
  and reconciliation remain available. Reconciliation of a terminal run's
  command remains available while the task has unresolved outcomes.
- A kill failure during timeout/cancellation produces the same unresolved
  state with `reason: "kill_failed"`. The child may still be running; the UI
  must say so and never claim it was stopped.
- Abrupt sidecar death can leave an OS-orphaned child on platforms/fallbacks
  where the job/process-group lifetime is not tied to the sidecar. The runtime
  records `tool.outcome_unknown`; it does not guess or kill by a stored PID.
  The user may need to stop an orphan manually.

---

## 5. Security posture

- **No sandbox claim.** Commands execute as the user, with the user's
  filesystem and network access. The worktree is the initial cwd and a
  bookkeeping boundary, not a security boundary. Environment allowlisting
  removes inherited provider/automation secrets from the child environment; it
  does not prevent the child from reading credential files, keychains,
  browser profiles, or other files the user can read.
- **Explicit approval is the control.** The approval card displays the exact
  command, cwd, shell, timeout, and the no-sandbox notice. There is no implicit
  allowlist, no “remember this command”, no policy auto-approval, and no
  approval expiry. `command` is mutating under `mutations_only`.
- **No user-terminal path.** `command` is strictly an agent-triggered tool:
  the runtime accepts proposals only from a provider tool call or an explicit
  host proposal subject to the same approval flow. The UI has no “run command”
  button, the Automation API adds no command-execution method, and read-only
  Automation never exposes execution. The user terminal escape hatch in
  ADR-0004 remains a separate host-only UI operation.
- **Canon is metadata.** Canon carries proposal hashes, cwd (`targetPath`),
  timeout, shell, exit code, duration, stream blob refs/hashes/sizes,
  truncation flags, and redaction labels. It carries no command text and no
  stdout/stderr text. The local content-addressed proposal blob contains the
  exact command (which may itself contain secrets); raw output blobs contain
  exact bytes (which may contain secrets). Both are task-local, per-task, and
  sensitive.
- **Redaction is a heuristic, not a guarantee.** The shared redactor covers
  known secret shapes (provider keys, cloud access keys, GitHub/Slack tokens,
  PEM private keys, bearer/basic auth, common `api_key`/`token`/`secret`/
  `password` assignments, URL credentials). It runs before every provider
  projection, ephemeral progress chunk, UI excerpt, and Automation projection.
  A secret that does not match a pattern, or is split across an unbounded
  streaming chunk boundary, can leak into a projection; raw blobs are
  intentionally unredacted for exactness and recovery. This mirrors the v2
  `SEC-8/SEC-9` posture and is not a data-loss-prevention system.
- **Confined cwd, not confined command.** `cwd` is validated and realpath-
  revalidated; the command text is not parsed for absolute paths or `cd`.
  Approving a command grants whatever that command can do as the user.
- **No event/log leak.** Command text, raw output, and secrets are excluded
  from durable events, Canon, logs, error messages, notifications, and
  Automation responses. Proposal blobs and output blobs are never placed in
  Canon or shared across tasks.
- **Task isolation.** Command output blobs, proposal blobs, Canon, and
  unresolved state are per task. A command in task A cannot be pointed at
  task B via `cwd`; absolute paths inside the command are an explicit,
  documented OS-privilege limitation, not a cross-task runtime capability.

---

## 6. UI and verification

### 6.1 UI surfaces

- **Approval card:** exact command, cwd, shell, timeout, risk notice, proposal
  hash, `base: not applicable`, Approve/Deny. Must be usable for commands up to
  8 KiB: scrollable monospace block, no truncation, no HTML/markdown rendering.
  Integrity failure disables Approve.
- **Transcript:** command text from the local proposal blob (if available);
  phase chip; exit code and duration; badges for `timed_out`, `cancelled`,
  `truncated` (stored output prefix), `projection_truncated`, `redacted`, and
  `outcome_unknown`; separate bounded, redacted stdout/stderr excerpts; timeout
  value. A non-zero exit is shown as an exit code, not as an unknown outcome.
- **Cancellation:** Stop/cancel sets “Cancelling…” and kills the process tree;
  the terminal state shows `Cancelled (COMMAND_CANCELLED)` and the run cancels
  with stage `tool`. If kill cannot be confirmed, show `Outcome unknown` and
  the reconciliation surface, never “cancelled”.
- **Crash/reconciliation:** an unresolved command shows “Outcome unknown — the
  command may have run or may still be running; no automatic retry. Inspect the
  worktree, then record your decision.” The user chooses “Mark effects
  occurred” (`applied`) or “Mark no effects” (`not_applied`), optionally adds a
  note, and confirms; the UI generates a `decisionId`. Hash evidence is shown
  as not applicable. Task mutating controls are disabled while the task has an
  unresolved outcome; reads remain available. A terminal run's unresolved
  command remains reconcilable from history.
- **No retry affordance:** retrying requires a new model proposal and a new
  approval card. There is no one-click re-run.

### 6.2 Verification plan

Each case must be automated at the stated layer. `CMD-V01`–`CMD-V12` belong in
the conformance/integration suites; `CMD-V13` is the packaged Windows E2E;
`CMD-V14` is the compatibility suite.

| ID | Case | Expected |
|---|---|---|
| **CMD-V01** | Happy path: provider requests `command` with stdout, stderr, exit 0; approve; execute. Inspect approval card, events, blobs, projection, Canon. | Card shows exact command/cwd/shell/timeout/risk; `tool.proposed` → `approval_requested` → `approved` → `started` → `finished`; `exitCode: 0`, duration, stream blobs exact, `termination: "exited"`; projection bounded/redacted; no raw command/output in Canon/events. |
| **CMD-V02** | Deny a command proposal. | `tool.denied`; no `tool.started`; a sentinel file the command would create does not exist; tool terminal denied; no process spawn. |
| **CMD-V03** | Timeout: long-running command with `timeoutMs: 1000`; inspect terminal event and process table. | `tool.failed` with `COMMAND_TIMEOUT`, `timeout: true`, `termination: "timed_out"`, `exitCode: null`, `sideEffectPossible: true`, `stage: "post_start"`; tree gone; output captured; run continues with failed projection. |
| **CMD-V04** | Cancel mid-command via `command.run.cancel`; observe event order. | `run.cancel_requested` → tree kill/reap → `tool.failed(COMMAND_CANCELLED)` → `run.cancelled(stage: "tool")`; no tool event after `run.cancelled`; process gone. |
| **CMD-V05** | Process-tree kill with grandchildren on Windows and POSIX: shell spawns child + grandchild that write PIDs and sleep; trigger both timeout and cancel. | Every recorded PID is dead after terminal event (Job Object or `taskkill /T /F`; POSIX process group); no orphan; kill failure path, if injected, yields `tool.outcome_unknown(reason: "kill_failed")`. |
| **CMD-V06** | Crash after durable `tool.started` before terminal event; restart. | Recovery emits `tool.outcome_unknown(reason: "crash_after_started")` with all-null file-hash evidence; `run.blocked`; task-scoped unresolved; no auto-retry; new mutations refused with `RUN_BLOCKED`; reads allowed; reconcile requires non-empty `decisionId` and `mode: "user_decision"`. |
| **CMD-V07** | Command exits (writes marker) then process crashes before `tool.finished`; restart. | Same `tool.outcome_unknown` as CMD-V06; marker proves execution; no hash-based `applied` inference; user reconciliation required; command is never re-run. |
| **CMD-V08** | Output cap: command writes 1.5 MiB to each stream; inspect storage, progress frames, projection. | Each stored blob is exactly the 1 MiB prefix, hash matches, `truncated: true`, `totalBytes` reports full observed bytes; progress stops at 2 KiB/frame and 64 KiB aggregate; projection ≤ 4 KiB; no unbounded memory; `tool.finished` still succeeds. |
| **CMD-V09** | Redaction: command prints known secret shapes (`sk-…`, `Bearer …`, PEM key, `api_key=…`, etc.) and binary bytes. | Raw blobs retain exact bytes; progress frames, provider projection, UI excerpt, and Automation projection contain redaction markers/patterns with no matched secret; `tool.result_projected.redactions` lists kinds; Canon has no raw output; binary is not misrepresented. |
| **CMD-V10** | Env isolation: parent env contains provider key, automation token, `NOVAADE_E2E`, cloud keys, `NODE_OPTIONS`; command prints its environment. | Command sees only the allowlisted variables (PATH/HOME/temp/platform minimum); none of the secret/control variables or values appear in output/blobs/events; no automation token file path is injected. |
| **CMD-V11** | Provider returns two `command` calls in one batch; approve/execute both; and a variant denying the first. | Calls are proposed/executed strictly sequentially; second is not proposed until first terminal; two separate approvals; second sees first's effect; denial of first prevents second execution; no concurrency. |
| **CMD-V12** | Cross-task/cwd confinement: tasks A and B; command in A attempts cwd `../B`, absolute cwd, escaping symlink/junction, and `cwd` pointing to a file; also inspect sidecar argv/blobs. | Escapades rejected before spawn (`PATH_ESCAPE`/`PATH_CHANGED`/`INVALID_PARAMS`, no `tool.started` side effect); A runs at A's worktree; A's blobs/Canon stay task-local; A unresolved does not block B; an absolute path inside `command` is documented as allowed, not falsely blocked. |
| **CMD-V13** | Packaged Windows E2E with deterministic provider: request command, show card, approve, run `node -e` writing files/stdout, verify transcript, restart and replay. | Exact command appears in card; process runs in task worktree; exit code/output excerpt/badges shown; run completes; restart replay shows metadata/excerpts from local blobs, no raw output/command in Canon; normal package contains no E2E-only hooks. |
| **CMD-V14** | 2.0.0/2.1.0 compatibility: frozen 2.0.0 client/schema against 2.1.0 sidecar; 2.0.0 run read/write/edit flow; 2.1.0 run command flow; version mismatch probes. | `initialize` 2.0.0 → 2.0.0; 2.0.0 run emits only 2.0.0 events, no command tool, v2 schema validates all rows, proposal hashes match v0.4.0; 2.1.0 run validates v2.1; v2 rejects 2.1.0 rows as expected; 2.0.0-envelope command proposal is rejected; mismatched command envelope version → `SCHEMA_VERSION_UNSUPPORTED`. |
| **CMD-V15** | Retry and binding: timeout/failure then retry same text; duplicate execute `commandId`; changed command/cwd/timeout after approval; terminal tool with new `commandId`. | Retry requires new proposal and new user approval; duplicate commandId returns recorded result with no second spawn; changed args cause `APPROVAL_MISMATCH` and remain awaiting; new commandId on terminal → `TOOL_ALREADY_FINISHED`; no automatic re-run. |

### 6.3 Backward-compatibility statement

**2.1.0 is additive-safe under the run-scoped rules above.** Specifically:
`packages/contracts/schemas/v2/**` and the 2.0.0 validator are untouched; a
2.0.0 `command.task.start` produces only 2.0.0-valid events and proposal hashes;
`command` is not offered or accepted in a 2.0.0 run; runtime-scoped events stay
2.0.0 compatible; and `initialize` preserves a 2.0.0 peer's negotiated version.
No existing event payload field, command shape, RPC method/version, Canon
framing, or error code changes meaning. A 2.0.0 peer that never receives a
2.1.0 run/new tool works against a 2.1.0 runtime; a 2.0.0 peer that receives a
2.1.0 row rejects it with `SCHEMA_VERSION_UNSUPPORTED` as `ENV-2` requires. If
an implementation mutates v2 schemas in place, stamps 2.1.0 on 2.0.0 runs, or
offers `command` in a 2.0.0 run, it is **not** additive-safe and must stop for a
contract decision.

---

## 7. Rejected alternatives

| Alternative | Why rejected |
|---|---|
| No shell; allowlisted command presets only | Cannot cover builds/tests/installers and creates a command parser/allowlist security surface; approval of the exact command is clearer and more honest. |
| Name the tool `bash` or `shell` | `bash` is POSIX-specific and historically forbidden; `shell` implies an interactive/general shell. `command` is OS-neutral. |
| PowerShell as the Windows default | Execution policy, profile/startup variation, and PowerShell-versus-cmd quoting differences make behavior machine-dependent. `cmd.exe /d /s /c` is deterministic; PowerShell remains explicitly callable by the user. |
| Auto-approve “read-only” commands | Classifying arbitrary shell commands as read-only is unsound with shell metacharacters and redirection; every command is mutating under `mutations_only`. |
| Persist a remembered/allowlisted approval | Violates the explicit-approval control; any command text change must be re-approved. |
| Run commands through Node `shell: true`/`exec` | Implicit shell/quoting and environment inheritance are hard to audit; fixed shell invocation with an explicit allowlisted env is testable. |
| Store command text or raw output in Canon/events | Violates the hashes/metadata rule, can leak secrets into durable logs, and can exceed `MAX_EVENT_BYTES`; raw bytes stay in local blobs. |
| Feed full output to the provider | Unbounded context/cost and secret exposure; the existing 4 KiB redacted projection remains the egress. |
| Stream output as durable events | Bloats Canon and turns transient output into a durable secret store; reuse bounded ephemeral `tool.progress`. |
| Hash-based reconciliation for commands | A command has no single target or planned post hash; filesystem state cannot prove whether arbitrary effects happened. User decision only. |
| Auto-retry on timeout/cancel/crash | Side effects may be partial or ongoing; retries must be new proposals with new approvals. |
| Let commands leave background processes | Leaks processes and makes outcomes untrackable; close the job/process group at command end. Long-lived servers stay in the terminal. |
| Treat the worktree as a sandbox | False security claim; OS privileges and absolute paths bypass cwd confinement. |
| New `tool.command_*` events / `command.run` RPC | Unnecessary wire growth; the existing `tool.*` lifecycle is sufficient and preserves 2.0.0 semantics. |

---

## 8. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Command runs with full user privileges; destructive or data-exfiltrating command approved by mistake | Exact command/cwd/timeout/risk card, no truncation, explicit approval, no allowlist, no auto-approval; task-local audit metadata; no sandbox claimed. |
| Secret in command text or output | Command text never in Canon/events/logs; raw output only in local task blobs; redaction before all provider/UI/progress/Automation projections; env allowlist excludes runtime secrets; heuristic limits documented. |
| Process tree survives timeout/cancel | Windows Job Object with kill-on-close plus `taskkill /T /F` fallback; POSIX process group SIGTERM→SIGKILL; wait/reap; unconfirmed kill becomes `outcome_unknown` with `kill_failed`. |
| Crash after start leaves effects unknown | Durable `tool.started` before spawn; recovery emits `tool.outcome_unknown`; running run blocks, cancelling run completes `cancelled` with unresolved retained; task-scoped block; user-only reconciliation; no auto-retry. |
| Orphan process after sidecar crash | Job object lifetime tied to owner where supported; otherwise documented residual risk; no PID-based auto-kill; user can stop manually. |
| Cwd path swap/symlink escape | Realpath revalidation immediately before spawn; escaping links rejected; no claim that child cannot chdir afterward. |
| Output/memory blow-up | 1 MiB/stream stored prefix, continued draining with byte counters, 64 KiB streamed aggregate, 4 KiB projection, 2 KiB/UI excerpt; bounded buffers. |
| Approval UI blocks on 8 KiB command | Scrollable monospace text; no truncation; accessible copy; hash-verified proposal loading. |
| 2.0.0 peer breaks on new rows | Run-scoped versioning, frozen v2 schemas/validator, 2.0.0 runs never expose command, compatibility suite CMD-V14. |
| Kill fails or race with normal exit | Terminal event order serialized; kill failure → `outcome_unknown`; normal exit wins if already terminal; no tool event after `run.cancelled`. |

---

## 9. Explicit non-claims

This design does not claim and must not be described as:

- a sandbox, container, OS-level filesystem/network restriction, or privilege
  drop; commands have the user's full OS privileges;
- prevention of absolute paths, `cd`, symlink traversal, or writes outside the
  task worktree by the command itself;
- prevention of reads of user credentials/keychains/browser data available to
  the OS user;
- complete secret detection in command output or command text;
- encryption at rest for proposal/output blobs, or automatic blob retention/GC;
- interactive commands, TTY/PTY support, stdin input, or long-lived background
  services;
- transactional command outcomes or rollback of partial effects;
- automatic retry, automatic reconciliation, or hash-based reconciliation of a
  command;
- exact reproduction of provider context after restart (projections remain
  ephemeral, AGENT-6);
- power-loss durability of command effects or of the blobs beyond the existing
  blob-store fsync contract;
- cross-platform process-tree kill for a child that deliberately escapes the
  job/process group;
- a user-facing terminal or a general Automation API shell.

---

## 10. Open product questions

These are genuine product decisions; none blocks the 2.1.0 additive design above.

1. **Shell configurability.** v0.5.0 fixes `cmd.exe` on Windows and `/bin/sh` on
   POSIX. Should a later release let users choose PowerShell, Git Bash, or a
   per-task shell profile (with the same approval card showing the selected
   shell and effective invocation)? If so, is shell selection per project,
   per task, or per command?
2. **Per-command environment/credential injection.** v0.5.0 has a fixed
   allowlist and no extra env args. Should a later release allow an explicit,
   user-approved per-command environment override (for example to pass a
   non-secret build flag or an opt-in credential handle), and if so how is it
   displayed/redacted and prevented from persisting?
3. **Command output blob retention.** Raw stdout/stderr blobs are task-local and
   sensitive. Existing blobs have no GC. Should command output blobs follow a
   shorter retention period than pre-image blobs, be deleted on task archive, or
   remain until explicit task removal? The v0.5.0 default is retain with the
   task blobs and never auto-delete.
4. **Timeout configurability.** The binding defaults are 120 s default/600 s
   maximum per command. Should users be able to configure project/task
   defaults or raise the maximum for known long builds, or are fixed bounds
   preferable for v0.5.0? v0.5.0 fixes the bounds and lets the model choose per
   proposal within them.

---

## Compliance checklist

- [x] Tool name, argument schema, limits, normalization, and proposal hash
      defined; `baseContentHash` null for `command` with justification.
- [x] Exact approval card content and verbatim-command display defined; command
      text stays out of Canon/events/logs.
- [x] Approval under `mutations_only` requires explicit user approval; retry
      requires a new proposal and approval; no auto-retry.
- [x] Shell selection (Windows `cmd.exe`, POSIX `/bin/sh`), cwd confinement,
      environment allowlist, effective-command display, and no-sandbox notice
      defined.
- [x] Timeout default/max, process-tree kill, typed timeout/cancel codes, and
      cancellation ordering defined.
- [x] Output caps (stored vs streamed vs projected vs UI), blob durability
      order, redaction, and Canon metadata-only rule defined.
- [x] Crash semantics: started command without terminal outcome →
      `tool.outcome_unknown`; no hash evidence; user reconciliation; task-scoped
      blocking.
- [x] Security posture and explicit non-claims recorded.
- [x] UI and verification plan cover every required case plus compatibility.
- [x] Contract 2.1.0 delta is additive only; no new event/command/RPC method;
      RPC 2.0 and Canon 2.0.0 unchanged.
- [x] No implementation or product package change is part of this ADR.
