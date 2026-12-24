# ADR-0006: Agent Command Execution (the `command` Tool)

- **Status:** Accepted design decision (historical record), remediated after
  adversarial review. The frozen normative contract is
  [CONTRACTS_2_1_0.md](../contracts/CONTRACTS_2_1_0.md) with freeze record
  [CONTRACTS_FREEZE_V2_1.md](../contracts/CONTRACTS_FREEZE_V2_1.md); schemas
  are frozen at `packages/contracts/schemas/v2.1/`.
- **Date:** 2026-12-22
- **Review baseline:** `docs/agent-command-v0.5.0-design` at `7a29baf`
  (review at [COMMAND_CONTRACT_REVIEW](../decisions/COMMAND_CONTRACT_REVIEW.md));
  product baseline `walking-skeleton-v0.4.0` (`main` `2916cf6`, product
  `6972680`).
- **Contract boundary:** additive wire contract `2.1.0`; RPC `2.0`; Canon format
  `2.0.0`. Contract `2.0.0` behavior, schemas, and clients remain valid.
- **Supersedes:** none.
- **Related:** [ADR-0001](ADR-0001-polycode-pivot.md),
  [ADR-0003](ADR-0003-windows-first-runtime-sidecar-hypothesis.md),
  [ADR-0004](ADR-0004-task-isolation-and-worktrees.md),
  [CONTRACTS](../contracts/CONTRACTS.md),
  [CONTRACTS_2_1_0](../contracts/CONTRACTS_2_1_0.md),
  [CONTRACT_2_1_0_PROPOSAL](../contracts/CONTRACT_2_1_0_PROPOSAL.md),
  [COMMAND_TOOL_INTERFACE](../integration/COMMAND_TOOL_INTERFACE.md),
  [COMMAND_OPEN_QUESTIONS](../contracts/COMMAND_OPEN_QUESTIONS.md),
  [AUTOMATION_API](../integration/AUTOMATION_API.md),
  [PRODUCT_LOOP](../integration/PRODUCT_LOOP.md).

## Context and baseline facts

The released v0.4.0 product exposes exactly three agent tools: `read`, `write`,
and `edit` (`TOOL-1`, `SEC-3`). The runtime already has the durable proposal →
approval → execute → terminal/reconcile lifecycle, single-use user approval
bound to `(toolCallId, proposalHash)`, single-outstanding-tool rule, ordered
provider batches, task-scoped unresolved outcomes, task worktrees/sidecars, and
local content-addressed blobs.

ADR-0003 excluded general shell execution from the initial walking skeleton and
required a later explicit sandbox/approval decision. This ADR makes that later
decision for v0.5.0: explicit per-command user approval, a fixed non-interactive
shell, and **no sandbox claim**. It retains ADR-0003's Windows-first,
out-of-process sidecar model and does not create a general user-terminal path.

The adversarial review found three critical and eight high defects in the first
proposal, including cancellation blocked by the runtime lock, missing
run-version threading, a global `CONTRACT_VERSION` bump that broke frozen 2.0.0
conformance/Compile tests, a mixed-version `canonSnapshot` schema failure,
missing command projection/cleanup paths, status misreporting, policy approval
bypass, Windows quoting ambiguity, resource-exhaustion silence, and an inexact
schema delta. This revision applies every binding manager decision; the
mapping is in [COMMAND_DESIGN_REMEDIATION](../decisions/COMMAND_DESIGN_REMEDIATION.md).

## Decision summary

| Area | Binding decision |
|---|---|
| Tool identity | Tool name is **`command`**. `bash`, `shell`, `exec`, and other aliases are rejected. |
| Arguments | `{ command: string, cwd?: string, timeoutMs?: number }`; normalized to `{ command, cwd, timeoutMs }` before hashing. `command` is single-line only (see §4.1). |
| Limits | Command ≤ 8 KiB UTF-8; `cwd` normalized project-relative (default `.`); timeout default 120,000 ms, minimum 1,000 ms, maximum 600,000 ms; timeout covers spawn → tree reaped including ≤ 5 s kill grace. |
| Approval | Under `mutations_only`, every `command` proposal requires explicit user approval bound to the exact proposal hash. Policy approval is hard-forbidden for `command`; no allowlist, remembered approval, expiry, oracle auto-approval, or auto-retry. |
| Approval card | Shows the exact single-line command from the verified local proposal blob, cwd, shell, effective timeout, and a no-sandbox/no-quota risk notice. No truncation or HTML interpretation. |
| Contract | Additive `2.1.0`: no new command/event type, RPC method, RPC version, or Canon framing change. New `schemas/v2.1/` schema set; `schemas/v2/**` remains byte-identical. |
| Version constants | `CONTRACT_VERSION` stays `"2.0.0"` (legacy). Add `CONTRACT_VERSION_2_1_0`, `LATEST_CONTRACT_VERSION`, `TOOL_NAMES_2_1_0`, `MUTATING_TOOL_NAMES_2_1_0`, `TOOL_DEFINITIONS_2_1_0`, and `toolDefinitionsForRun(version)`. |
| Versioning | Version is **run-scoped**. A 2.0.0 `command.task.start` produces a 2.0.0 run (`read`/`write`/`edit` only, all rows and stream frames 2.0.0). A 2.1.0 task start produces a 2.1.0 run (adds `command`, all run rows and stream frames 2.1.0). Sidecar forwards `envelope.schemaVersion`; runtime stores/stamps the run version. |
| Compile | Compile packet format and provenance remain `"2.0.0"`, decoupled from run version. `packages/compile/src/compiler.ts` uses a compile-format-local `COMPILE_PACKET_VERSION = "2.0.0"` constant instead of the global contract constant (byte-identical output; compile tests unchanged). v2.1 `canonSnapshot.rows` accepts mixed 2.0.0/2.1.0 rows. |
| Execution transaction | Split-lock for **all tools**: lock → admit/validate → `begin` (started or `preflight` rejected before `tool.started`) → append+fsync `tool.started`/register per-tool AbortController/mark executing → release lock → execute outside lock → lock → append terminal tool event then run transition. |
| Cancellation | `command.run.cancel` locks, durably emits `run.cancel_requested`, aborts the registered controller synchronously, releases, waits for the tool terminal event, then locks and emits the command receipt followed by `run.cancelled(stage: "tool")`. First durable terminal tool outcome wins; cancel after terminal only terminalizes the run; no run-work `provider.*`/`tool.*`/`run.*` event follows a terminal run event except REC-14 post-terminal `tool.reconciled`. |
| Shell | Windows: fixed `cmd.exe /d /s /c` with `shell: false` and an exact argv recipe; POSIX: fixed `/bin/sh -c`. No user profile, rc, AutoRun, or login shell. |
| Environment | Exhaustive allowlist. No runtime/provider/automation secrets in the child environment; user files and credential stores remain reachable. No per-command env injection. |
| Exit semantics | Any shell exit (including non-zero) is `tool.finished` with `verification: "process_exit_observed"`, state `succeeded`, and `exitCode`. Only timeout/cancel/spawn failure/post-start internal error are `tool.failed`, and kill failure is `tool.outcome_unknown`. |
| Output | Raw output in task-local blobs only (first 1 MiB per stream), retained on archive, counted in task disk metrics (2 GiB warning), never auto-deleted/no GC. 2 KiB/frame, 64 KiB ephemeral stream, 4 KiB provider projection (must contain exit metadata + redacted stdout/stderr excerpts). |
| Crash/reconcile | A durable `tool.started` without a terminal outcome is `tool.outcome_unknown` (`crash_after_started` or `kill_failed`). Command has no temp file and no hash evidence; user decision only, no cleanup on cwd; task-scoped block. |
| Isolation | The task worktree is the initial cwd and the sidecar's scope, not an OS sandbox. Absolute paths inside the command string and child `cd` are not prevented. |
| DoS | No CPU/memory/disk/fork quotas in v0.5.0; this is a stated non-claim in the ADR and approval-card risk notice. Commands per run are bounded by existing iteration/batch limits; output blobs are covered by the task disk warning. |
| UI | Exact-command approval card, transcript with exit code/duration/output excerpt/badges, cancellation feedback, and user-only reconciliation surface. |
| Verification | 2.0.0 frozen conformance/compile suites pass unchanged against the 2.1.0 runtime for 2.0.0 runs; new separate 2.1.0 suite covers command cases and schema boundaries. |

---

## 1. Tool identity, arguments, and approval display

### 1.1 Name

The tool is named **`command`**. It is OS-neutral, does not imply a shell
dialect, and is distinguishable from the wire `command.*` catalog in prose and
code. `bash` is rejected (POSIX-specific, reserved as a rejected name in v2);
`shell` and `exec` imply a general-purpose shell surface that this tool is not.

`ToolName` becomes `"read" | "write" | "edit" | "command"`.
`TOOL_NAMES` and `MUTATING_TOOL_NAMES` remain the legacy 2.0.0 exports
(`["read","write","edit"]` and `["write","edit"]`) so frozen 2.0.0 tests stay
unchanged. New exports are `TOOL_NAMES_2_1_0` (adds `command`),
`MUTATING_TOOL_NAMES_2_1_0` (adds `command`), and
`isToolNameForVersion(version, value)`.

### 1.2 Arguments and limits

```ts
export interface CommandToolArguments {
  /** Exact single-line command passed to the fixed shell. Never trimmed or rewritten. */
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
  command: string;   // exact single-line UTF-8 string, 1..8192 bytes
  cwd: string;       // "." or normalized project-relative POSIX path
  timeoutMs: number; // integer 1000..600000
}
```

| Limit | Value | Behavior |
|---|---:|---|
| `command` length | 1..8,192 UTF-8 bytes (schema `maxLength: 8192`) | Over limit → `INVALID_PARAMS` at proposal; no event. |
| `command` characters | Single line only | Reject CR, LF, NUL, ESC, C0 controls other than TAB, DEL, line separators, and bidi/format controls with `INVALID_PARAMS` at proposal; see §4.1 for the exact set and schema pattern. |
| `cwd` | Optional, default `"."`; max 1,024 chars | Absolute, drive-qualified, UNC, `..`, control chars → `PATH_ESCAPE` / `INVALID_PARAMS`. Must resolve inside the task worktree and be a directory. |
| `timeoutMs` | Default `120000`; min `1000`; max `600000` | Out of range/non-integer → `INVALID_PARAMS`. No infinite-timeout value. |
| Unknown fields | Rejected | `additionalProperties: false`. |

The proposal hash (`ProposalCore`, unchanged shape) is computed over:

```text
{ kind: "violette.tool-proposal",
  contractVersion: "2.1.0",  // command is admitted only in a 2.1.0 run
  projectId, taskId, runId,
  toolName: "command",
  arguments: { command, cwd, timeoutMs },   // normalized effective values
  baseContentHash: null }
```

`baseContentHash` is `null` because a command has no single base file. The
approval is bound to the exact `(toolCallId, proposalHash)` pair, which covers
method, command text, cwd, timeout, and scope. `write`/`edit` base-hash binding
is unchanged.

### 1.3 What the approval card shows verbatim

The card is rendered from the **verified local proposal blob**, not from a
durable event text field. The proposal blob is read only by the trusted
backend for the selected task, never through the runtime wire or Automation
API. The exact command string is shown in a monospace, selectable,
whitespace-preserving block with no ellipsis, markdown, or HTML interpretation.
If the proposal blob is absent, corrupt, or its recomputed canonical hash does
not equal `proposalHash`, the card disables Approve and shows
`PROPOSAL_NOT_FOUND` / `PROPOSAL_HASH_MISMATCH`.

| Card field | Content |
|---|---|
| Tool | `command` |
| Task | `taskId` (and task title when available) |
| Working directory | normalized `cwd` and the resolved absolute path inside the task worktree |
| Shell | `cmd.exe /d /s /c` (Windows) or `/bin/sh -c` (POSIX) |
| Timeout | effective `timeoutMs`, with the maximum noted |
| Command | **exact single-line command** from the proposal blob, verbatim |
| Binding | `proposalHash` (full or copyable), `base: not applicable` |
| Risk notice | “Runs with your OS user privileges inside the task worktree. **No sandbox:** it can read, change, or delete files anywhere you can (including outside the worktree) and use your network. It has no TTY or stdin. **No CPU/memory/disk/fork quotas:** a command can exhaust machine resources until you stop it or the timeout fires. Only approve if you understand it.” |
| Actions | Approve and Deny |

The durable `tool.approval_requested.summary` remains content-free:
`command (cwd: <cwd>, timeoutMs: <timeoutMs>)`. The command text never enters
Canon, logs, or notifications. The command is shown verbatim only in the
trusted local approval UI after proposal hash verification.

---

## 2. Contract delta

The exact machine-readable delta, accepted schema set, and frozen-file list are in
[CONTRACT_2_1_0_PROPOSAL.md](../contracts/CONTRACT_2_1_0_PROPOSAL.md). The
binding rules are:

- **No new event or command type.** All `command` activity reuses
  `tool.proposed`, `tool.approval_requested`, `tool.approved`, `tool.denied`,
  `tool.cancelled`, `tool.started`, `tool.finished`, `tool.failed`,
  `tool.outcome_unknown`, `tool.reconciled`, `tool.result_projected`, and the
  existing ephemeral `tool.progress` stream frame.
- **Additive payload metadata only:**
  - `ToolFinishedPayload` and `ToolFailedPayload` gain optional
    `command: CommandResultSummary | null`; for `toolName: "command"`,
    `tool.finished` requires a non-null `command` and
    `verification: "process_exit_observed"`.
  - `RunPolicy` is unchanged; run version is on `run.started`/envelope.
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
- **Schema set:** frozen v2.1 files are in
  `packages/contracts/schemas/v2.1/`; the accepted design copies remain in
  `docs/contracts/proposals/v2.1/`. `packages/contracts/schemas/v2/**` remains
  byte-identical and still validates 2.0.0 documents. A 2.1.0 validator
  dispatches by envelope `schemaVersion` to the 2.0.0 or 2.1.0 schema set; it
  never guesses.
- **RPC and Canon:** JSON-RPC protocol `2.0`, methods, and framing are
  unchanged. `initialize` accepts requested `2.0.0` or `2.1.0`, omits → 2.0.0,
  and replies with the requested version. Canon framing and `canonVersion` stay
  `2.0.0`.
- **Compile:** packet format and provenance version stay `"2.0.0"` and are
  decoupled from run contract version. `packages/compile/src/compiler.ts` uses a
  compile-format-local `COMPILE_PACKET_VERSION = "2.0.0"` constant rather than
  the global `CONTRACT_VERSION` (output byte-identical; compile tests and the
  frozen reference compiler unchanged). v2.1 `canonSnapshot.rows` is a
  version-dispatched union accepting `../v2/event.schema.json` or v2.1
  `event.schema.json` rows.

### 2.1 Run-scoped versioning and 2.0.0 compatibility

| Input | Run behavior |
|---|---|
| `command.task.start` with `schemaVersion: "2.0.0"` | **2.0.0 run.** `command` is not offered, proposed, or accepted. `run.started` and every run-scoped event use `schemaVersion: "2.0.0"`. Proposals use `contractVersion: "2.0.0"`; proposal hashes are identical to v0.4.0. |
| `command.task.start` with `schemaVersion: "2.1.0"` | **2.1.0 run.** `command` is available. `run.started` and every run-scoped event use `schemaVersion: "2.1.0"`. Proposals use `contractVersion: "2.1.0"`. |

Binding rules:

- `SidecarServer` forwards `envelope.schemaVersion` into `RuntimeCore.startTask`;
  every command targeting an existing run forwards/validates the envelope
  version against the run version. A mismatch is
  `SCHEMA_VERSION_UNSUPPORTED` and writes no row.
- `RuntimeCore.startTask` accepts `contractVersion: "2.0.0" | "2.1.0"`, stores
  it on the run record, and stamps every run-scoped event from that stored
  version — never from the global `CONTRACT_VERSION`. **Every stream frame**
  (`provider.delta`, `provider.tool_call`, and command `tool.progress`) is
  stamped with that same run `contractVersion`; `startTurn` and the frame
  builders receive the run version rather than reading the legacy constant.
- `SidecarServer`'s proposal gate and all command handlers validate tool names
  with the addressed run's `contractVersion` and
  `isToolNameForVersion(version, value)` (never legacy `isToolName`): a 2.1.0
  run accepts `command.tool.propose` with `toolName: "command"`, while a 2.0.0
  run rejects it `TOOL_NOT_ALLOWED` with no Canon row.
- Runtime-scoped events (`runtime.started`, `runtime.restarted`,
  `canon.repaired`, `canon.lease_broken`) remain 2.0.0-schema events;
  `RuntimeStartedPayload.contractVersion` stays `"2.0.0"`. A v2.1 event schema
  rejects runtime-scoped events itself so the rule is schema-enforced.
- `toolDefinitionsForRun(version)` returns legacy `read`/`write`/`edit` for
  2.0.0 and adds `command` for 2.1.0. Provider stream parsing
  (`packages/runtime-core/src/provider/openai-stream.ts` and any other parser)
  accepts raw tool names and defers name validation to the runtime's run
  allowed set; provider tool calls are validated against
  `toolDefinitionsForRun(run.contractVersion)` **before any stream frame is
  emitted**; a 2.0.0 run can never emit a frame containing `command`. Disallowed
  calls fail without a `provider.tool_call` frame.
- Host `ToolScope` carries the run's `contractVersion`; `ToolGateway.propose/
  decide/reconcile/begin/execute` use it for `ProposalCore.contractVersion` and
  every tool row they emit, never the legacy global constant. Execution
  verification and normalization (`packages/execution/src/proposal.ts`
  `verifyStoredProposal`/`normalizeArguments` and `gateway.ts`) use the
  proposal/ToolScope `contractVersion`, `isToolNameForVersion`,
  `isMutatingTool`, `requiresBaseContentHash`, and `normalizeCommandCwd`:
  `command` has `baseContentHash: null`, and no execution check compares a
  proposal against the legacy `CONTRACT_VERSION`.
- Compile packet header/provenance stay `"2.0.0"` for both run versions, via a
  compile-format-local constant decoupled from the global/run contract version.
- The frozen 2.0.0 conformance and compile suites remain byte-identical and run
  against the 2.1.0 runtime for 2.0.0 runs. A separate new 2.1.0 suite covers
  command/new-version scenarios; the verification scenario-count gate for the
  old suite remains 46 and only the new suite has its own count.
- Sequential runs on one branch may contain 2.0.0 rows followed by 2.1.0 rows.
  The 2.1.0 Canon verifier accepts both; a 2.0.0 verifier rejects 2.1.0 rows
  with `SCHEMA_VERSION_UNSUPPORTED`. **Mixed-version subscriptions are not
  supported in v0.5.0.** The app always negotiates `LATEST_CONTRACT_VERSION`
  (2.1.0); a 2.0.0 session stays on 2.0.0 runs and sees only 2.0.0 rows.
  Receiving a 2.1.0 row on a 2.0.0 session is out of contract (the current shell
  fails closed through its unsupported-version path; no typed protocol error or
  reinitialize behavior is promised).

---

## 3. Approval and policy

- **`mutations_only` extends to `command`.** Every command proposal — even
  `echo`, `pwd`, or a test command — requires a durable user approval with
  `approvedBy: "user"`. No policy approval, safe-command classifier, allowlist,
  remembered approval, or auto-approval.
- **Policy approval is hard-forbidden for `command`.** The runtime rejects
  `toolName: "command"` with `approvedBy: "policy"` using `TOOL_NOT_APPROVED`
  (details `reason: "command_requires_user_approval"`) and leaves the proposal
  unapproved; a test must assert this for host proposals and provider
  proposals. `ToolGateway.assertApprovalBinding` enforces it at the execution
  boundary too.
- **`AgentLoopOptions.approve` is not used for `command`.** The agent loop
  skips the host oracle for `toolName === "command"` or returns
  `awaiting_approval`; only the explicit user decision path can approve a
  command. `ToolApprovalOracle`/`AgentLoopOptions.approve` docs in
  `packages/contracts/src/agent.ts` are updated to say the hook applies only to
  `write`/`edit` and is never called for `command`; auto-approval attempts are
  rejected.
- Approval is bound to the exact `(toolCallId, proposalHash)` pair. If command,
  cwd, timeout, run, task, or contract version changes, the hash changes; an
  old approval is rejected with `APPROVAL_MISMATCH` and leaves the new proposal
  awaiting approval.
- Denial is terminal (`tool.denied`); the process is never spawned.
- Approval is single-use. A duplicate `command.tool.execute` with the same
  `commandId` returns the recorded result and performs no second execution. A
  new `commandId` against a terminal tool is `TOOL_ALREADY_FINISHED`.
- **No automatic retry.** Timeout, cancellation, failed start, or unknown
  outcome never causes a re-run. A retry is a new proposal with a new
  `toolCallId`, new proposal hash, and a new explicit user approval.
- `tool.approval_requested.expiresAt` remains `null` (TOOL-10).
- The policy is immutable for the run (TOOL-11); the run contract version is
  fixed at `run.started` and cannot be upgraded mid-run.
- When the task has a task-scoped unresolved outcome, `command` proposals,
  approvals, and executions are rejected with `RUN_BLOCKED`; reads and
  reconciliation remain available (RUN-7, RUN-14).

---

## 4. Execution semantics

### 4.1 Shell, working directory, environment, display

**Single-line command contract**

`command` accepts only single-line text. At proposal validation, reject with
`INVALID_PARAMS` (no event) if it contains:

- CR (U+000D), LF (U+000A), NUL (U+0000), ESC (U+001B);
- C0 controls U+0001–U+0008 and U+000B–U+001F (TAB U+0009 is allowed);
- DEL U+007F;
- line/paragraph separators U+0085, U+2028, U+2029;
- bidi/format controls U+061C, U+200E, U+200F, U+202A–U+202E,
  U+2060–U+2064, U+2066–U+2069.

The v2.1 `commandToolArguments` schema encodes this as a `pattern`; the
runtime also enforces the 8,192 UTF-8 byte limit (the schema `maxLength` is a
code-point upper bound). This removes newline splitting, terminal escape
injection, and bidi display spoofing from the approval surface.

**Shell selection**

| Platform | Shell | Invocation |
|---|---|---|
| Windows | fixed `cmd.exe` | Resolve `%SystemRoot%\System32\cmd.exe` (not user PATH). Spawn with `shell: false`, `windowsHide: true`, and the exact command line described below: `/d /s /c` followed by the single command operand. |
| POSIX | fixed `/bin/sh` | Spawn with `shell: false`, `detached: true` (new process group/session), argv `["/bin/sh", "-c", command]`; no login/rc/profile. |

**Exact Windows argv recipe (normative for implementation):**

1. Resolve `cmdPath = join(SystemRoot, "System32", "cmd.exe")`; fail with
   `COMMAND_SPAWN_FAILED` if unavailable or if the resolved path contains
   whitespace/quote characters (it cannot be quoted under verbatim argv).
2. Construct exactly one argument string:
   `cmdOperand = "/d /s /c \"" + command + "\""` — that is, `/d /s /c ` followed
   by the command wrapped in one outer pair of double quotes, with **no escaping
   or rewriting of embedded bytes**. Invoke:
   `spawn(cmdPath, [cmdOperand], { shell: false, windowsHide: true, windowsVerbatimArguments: true })`.
   `windowsVerbatimArguments: true` bypasses Node/libuv argument quoting, so
   the single pre-built argument string is passed to `cmd.exe` as written.
   `cmd /s` strips the first and last quote of that operand and parses the
   remaining bytes unchanged.
3. Implement one pure helper `buildWindowsCmdArgv(command)` returning exactly
   `[cmdPath, [cmdOperand]]`; it is the only spawn path. Do not use Node
   `shell: true`, `exec`, a different quoting helper, or a temporary `.cmd`
   file. The helper and its callers must never trim, normalize, or re-encode
   the command string; the proposal hash binds the same string shown on the
   approval card to the string passed to the helper.
4. Golden tests assert the exact command line/argv bytes for quotes, embedded
   quotes, `& | < > ^ %`, `%VAR%`, `!`, parentheses, trailing spaces, and
   commands whose arguments contain `""`; tests also assert crafted inputs
   containing `"`/metacharacters are passed verbatim and never re-quoted.
   Windows integration fixtures run each special-character command and assert
   the observed shell result equals the result of the same string supplied to
   `/d /s /c` after `/s` outer-quote stripping. Tests compare the displayed
   approval-card string to the `command` value passed to the helper (shown ==
   executed). If `cmdPath` is not usable verbatim, fail closed with
   `COMMAND_SPAWN_FAILED`.

POSIX passes `command` as the exact third argv element; no shell concatenation
by the runtime.

The approval card and execution record show the shell and effective cwd/timeout
separately; the command string itself is never altered. The card displays the
exact single-line string; because control characters are rejected, there is no
newline/bidi/ANSI display ambiguity. Tests prove shown string == argv operand
(and on Windows, the exact operand after `/s` outer-quote stripping).

**Working directory**

- `cwd` is normalized to project-relative POSIX form; omitted/`"."` means the
  task worktree root and is stored as `"."`. Absolute, drive-qualified, UNC,
  `..`, and control-character paths are rejected.
- At proposal and immediately before spawn, resolve the real path and require
  it to be inside the task worktree's real root and to be a directory. An
  escaping symlink/junction or path swap is `PATH_ESCAPE`/`PATH_CHANGED`; a
  missing directory is `INVALID_PARAMS` (a file target is `TARGET_NOT_FILE`).
  A command pre-spawn cwd/preflight rejection is returned by
  `ToolGateway.begin` as a rejected result and recorded as `tool.failed` from
  `approved` with `stage: "preflight"` and `sideEffectPossible: false`; **no
  `tool.started` is written**. A failure that occurs after `tool.started`
  (shell/child spawn failure) stays `tool.failed` with `stage: "pre_start"` and
  `sideEffectPossible: false` (see §4.3).
- The executor's `projectRoot` comes only from the host's task-scope
  configuration (the task worktree). It is never taken from model arguments or
  another task.

**Environment allowlist**

Only these inherited variables are passed; matching is exact and
case-insensitive on Windows. Everything else is dropped, including every
`VIOLETTE_*` variable, provider/automation/cloud credential patterns,
`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`, `npm_config_*`,
`SSH_AUTH_SOCK`, `GPG_AGENT_INFO`, `NODE_OPTIONS`, and other agent/socket
variables.

| Platform | Allowed variables |
|---|---|
| Windows | `PATH`, `PATHEXT`, `SystemRoot`, `WINDIR`, `SystemDrive`, `ComSpec`, `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP` |
| POSIX | `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TMPDIR` |

Precise security wording: **no runtime/provider/automation secrets are placed
in the child environment**. User files, keychains, browser profiles, credential
stores, and user-writable PATH entries remain reachable with the user's OS
privileges; environment filtering is not filesystem or credential isolation.
No extra environment variables can be supplied through arguments in v0.5.0.
`stdin` is closed (`ignore`); there is no TTY or PTY. Commands that prompt will
fail or run until timeout.

**Honest confinement limit:** `cwd` confinement is not filesystem confinement.
The command string may contain absolute paths (for example `type
C:\Users\...\file` or `cat /etc/hosts`), a child may `cd` elsewhere, and the
process runs with the user's full OS privileges. The design does not parse
commands to forbid paths and does not claim a sandbox.

### 4.2 Split-lock execution transaction (all tools) and cancellation

The previous proposal's cancellation failed because `RuntimeCore.execute` held
the runtime mutex for the entire tool await. The remediation applies to **all**
tools (`read`, `write`, `edit`, `command`):

1. **Under lock (admission/start):**
   - admit and validate the tool against the current run/task state;
   - verify run contract version and proposal/approval binding (thrown
     approval/proposal mismatches remain thrown with no tool event, unchanged
     2.0.0 behavior);
   - call the additive host-only `ToolGateway.begin` preflight (no
     spawn/mutation under the lock);
   - **pre-start rejection:** if `begin` returns
     `{ status: "rejected", error, stage: "preflight", sideEffectPossible:
     false }`, append and fsync `tool.failed` from the `approved` state using
     the existing error mapping (no `tool.started`; e.g. STALE_BASE,
     PATH_ESCAPE, TARGET_NOT_FILE, and command pre-spawn cwd/preflight
     rejection), emit any dependent run transition, release the lock, and
     return the failed result. No controller is registered and nothing is
     spawned or mutated;
   - **started:** if `begin` returns `{ status: "started", started, run }`,
     append and fsync `tool.started` (for file tools this follows/encapsulates
     the existing pre-image persistence; for command it precedes spawn);
     create/register a per-`(runId, toolCallId)` `AbortController`; mark the
     tool `executing` and record its controller in runtime state; release the
     lock.
2. **Outside lock (execution):**
   - invoke `run(signal, progress?)` returned by `begin` (or `execute` for a
     2.0-compatible host) with the registered `signal` (`ToolGateway` host input
     gains additive optional `signal?: AbortSignal`; not a wire change). For
     commands, the runtime also supplies a `CommandProgressSink` bound to
     `(runId, toolCallId, run.contractVersion)`;
   - file tools continue the filesystem mutation/read; command executes the
     shell under its timeout/process-tree controller;
   - the command executor emits redacted `CommandProgressChunk` values
     (`channel`, `chunkSeq`, `message`); the **runtime** wraps each chunk into
     the existing `tool.progress` `StreamFrame` (`durable: false`,
     `schemaVersion = run.contractVersion`, payload `{ message, toolCallId,
     channel, chunkSeq }`) and publishes it via the existing stream hub. The
     executor and gateway never construct `StreamFrame`s;
   - no state-changing runtime command is blocked while execution runs.
3. **Under lock (terminal/finalize):**
   - append the **single** terminal tool event (`tool.finished`, `tool.failed`,
     or `tool.outcome_unknown`) and fsync;
   - emit any dependent run transition (`run.blocked`, `run.unblocked`, etc.);
   - remove the controller/executing marker.

A host gateway missing `begin` fails closed with `INTERNAL_ERROR` in 2.1.0; there
is no lock-held fallback. The legacy `execute` entry point remains for 2.0
compatibility and passes `signal` through to the same execution core.

**`command.run.cancel` algorithm (normative):**

1. Under lock: emit and fsync `run.cancel_requested` (if not already
   requested), mark run `cancelling`.
2. Abort the registered tool controller synchronously while still in the
   cancellation section; release the lock.
3. Wait for the tool's terminal outcome (if a tool is executing); for a tool
   that is only `approved`/`awaiting_approval`, existing `tool.cancelled`
   applies and nothing is spawned.
4. Under lock: emit `run.cancelled(stage: "tool")` after the terminal tool
   event. The cancel command's `command.completed` receipt (and any accepted
   duplicate cancel receipt) is appended before `run.cancelled`; no command
   receipt is emitted post-terminal, and duplicate/replayed cancels after
   terminal emit no durable events. **Run-work prohibition:** no
   `provider.*`, `tool.*`, or `run.*` event may follow a terminal run event for
   that run, except the frozen task-safety exception: a post-terminal
   `tool.reconciled` for a task-scoped unresolved outcome (REC-14, erratum
   2.0.1). Complete the command ledger.

**Precedence and races:**

- The **first durable terminal outcome for a tool wins** and is recorded once.
  A cancel arriving after the tool terminal event only terminalizes the run; it
  does not emit a second tool event.
- Timeout racing cancel: whichever condition actually terminated the process
  decides the tool code (`COMMAND_TIMEOUT` vs `COMMAND_CANCELLED`). The run
  still terminalizes as cancelled when a user cancel was requested.
- Duplicate `command.run.cancel`: same `commandId` returns the recorded result;
  a new `commandId` while `cancelling`/after terminal is idempotent and emits
  at most one terminal run event. It never aborts a later run and emits no
  durable events after the terminal run event.
- Kill failure/unconfirmed termination: never record a cancelled/finished/
  timeout tool outcome; emit `tool.outcome_unknown` with `reason: "kill_failed"`
  and retain the task-scoped unresolved outcome. If the run was `running`, it
  becomes `run.blocked`; if already `cancelling`, `run.cancelled` finishes and
  the unresolved state remains task-scoped (RUN-15); terminal-run reconciliation
  remains available and may emit `tool.reconciled` after `run.cancelled` under
  the REC-14 exception.
- Timeout wall-clock covers **spawn → process tree reaped, including a bounded
  kill grace of at most 5 s**. The kill grace is inside the advertised timeout
  bound; the timeout value is hashed and shown on the approval card.
- Crash after `tool.started` before terminal: recovery emits
  `tool.outcome_unknown` (`crash_after_started`); a `cancelling` run completes
  `run.cancelled` with unresolved retained.
- A `command.run.cancel` must wait for a running command's terminal event
  before emitting `run.cancelled`; no run-work `provider.*`/`tool.*`/`run.*`
  event follows the terminal run event (except the REC-14 post-terminal
  `tool.reconciled` above).

**Serialization:** one active run per task, one outstanding tool per run
(RUN-3, RUN-10), one live command tree per task sidecar. A provider batch
containing two commands is processed strictly in order: propose 1 → approve 1
→ execute 1 to terminal → propose 2 → approve 2 → execute 2. If the first is
denied, cancelled, or blocks the run, later calls are not executed. Different
tasks have separate sidecars/worktrees and may run commands concurrently.

**Tests required (see §6.2):** cancel before start, during execute, after exit
before terminal event, timeout racing cancel, duplicate cancel, kill failure,
preflight rejection before `tool.started`, and assertion that no run-work
`provider.*`/`tool.*`/`run.*` event follows `run.cancelled` except the REC-14
post-terminal `tool.reconciled` exception (TRANS-11/erratum 2.0.1).

### 4.3 Outcomes, exit semantics, timeout, kill

| Outcome | Durable event | Tool state | `error.code` | `stage` | `sideEffectPossible` | Command summary |
|---|---|---|---|---|---|---|
| Shell exits normally, any exit code | `tool.finished` (`verification: "process_exit_observed"`) | succeeded | — | — | — | `exitCode` set; `termination: "exited"`; `timeout: false` |
| Timeout, tree killed/reaped | `tool.failed` | failed | `COMMAND_TIMEOUT` | `post_start` | `true` | `timeout: true`, `termination: "timed_out"`, `exitCode: null` |
| Run cancel, tree killed/reaped | `tool.failed` | failed | `COMMAND_CANCELLED` | `post_start` | `true` | `termination: "cancelled"`, `exitCode: null` |
| Command pre-spawn cwd/preflight rejection (`begin` rejected) | `tool.failed` from `approved` (no `tool.started`) | failed | `INVALID_PARAMS`/`PATH_ESCAPE`/`PATH_CHANGED`/`TARGET_NOT_FILE` | `preflight` | `false` | none (no spawn; command may be null) |
| Spawn failure after `tool.started` | `tool.failed` | failed | `COMMAND_SPAWN_FAILED` | `pre_start` | `false` | `termination: "spawn_failed"`, `exitCode: null` |
| Post-start internal failure (e.g., output blob persistence) | `tool.failed` | failed | `INTERNAL_ERROR` | `post_start` | `true` | `command` may carry exit/duration with null stream blobs; never success without stored output |
| Kill failure/unconfirmed termination | `tool.outcome_unknown` | outcome_unknown | — (error optional) | — | true (unresolved) | `reason: "kill_failed"` |
| Crash after `tool.started` | `tool.outcome_unknown` | outcome_unknown | — | — | true (unresolved) | `reason: "crash_after_started"` |

- **Any shell exit (including non-zero) is a completed command outcome:**
  `tool.finished`, `verification: "process_exit_observed"`, tool state
  `succeeded`, and `command.exitCode` carries the status. Non-zero exit is not
  `tool.failed` and is not an unknown outcome.
- **Reaped timeout/cancel/spawn failures are known terminal failed outcomes**
  (`tool.failed`, not task-scoped unresolved): the tree was killed/reaped or
  never started, so no unconfirmed side-effect state remains. Only kill failure/
  unconfirmed termination and crash-after-`tool.started` produce
  `tool.outcome_unknown` and the task-scoped unresolved state.
- Timeout wall-clock is spawn → tree reaped including bounded kill grace ≤ 5 s.
- Process-tree kill:
  - **Windows:** Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, no
    breakaway; close handle to kill. If job creation/assignment is unavailable,
    use `taskkill /PID <shellPid> /T /F`; record fallback in diagnostics only.
    Reap and confirm exit.
  - **POSIX:** new process-group/session leader; SIGTERM to `-pid`, wait up to
    1.5 s, SIGKILL to group, reap. A child that deliberately creates a new
    session escapes the group (documented residual).
- On normal shell exit, close the Job Object/clean up remaining process-group
  members; commands cannot leave background daemons. Long-lived servers belong
  in the terminal escape hatch.
- **Blob persistence failure after a command ran:** `tool.failed` with
  `INTERNAL_ERROR`, `stage: "post_start"`, `sideEffectPossible: true`; retain
  the known exit metadata in `CommandResultSummary` if available with
  `stdout.blob`/`stderr.blob` `null` and `truncated: true`; never report success
  without stored output.
- **Kill failure:** no cancelled/timed-out success claim; `tool.outcome_unknown`
  with `reason: "kill_failed"`, task-scoped unresolved.

### 4.4 Output handling, caps, projection, and retention

stdout and stderr are separate byte streams. Raw bytes are stored exactly in
the task-local content-addressed blob store; text projections decode UTF-8
with replacement characters.

| Layer | Cap | Notes |
|---|---:|---|
| Stored raw blob per stream | **1 MiB (1,048,576 bytes)** | Store the **prefix**; continue draining and count `totalBytes`; set `truncated: true`. Two streams separate, up to 2 MiB per command. |
| Ephemeral `tool.progress` frame | **2 KiB (2,048 bytes)** of redacted UTF-8 | Runtime-built `StreamFrame` with `durable:false`, `schemaVersion = run.contractVersion`; line-buffered where possible; split long lines at UTF-8 boundaries; `{ message, toolCallId, channel, chunkSeq }`; executor/gateway emit only `CommandProgressChunk`. |
| Ephemeral streaming per command | **64 KiB (65,536 bytes)** total across streams | After aggregate cap, progress frames stop; capture continues. |
| Provider projection | **4 KiB (4,096 bytes)** total | Redacted, UTF-8-boundary-safe, ephemeral; **this is what the model sees**. |
| UI transcript excerpt | **8 KiB (8,192 bytes)** per stream | Read from local blob, redacted locally, ephemeral. |

- **Provider projection must contain** `exitCode`, `termination`, `timeout`,
  `durationMs`, `signal` when present, and a redacted bounded stdout/stderr
  excerpt, plus blob sizes/truncation indicators. `summary` stays content-free
  (for example `command exited 1: 4096 -> 4096 bytes`). The projection content
  is ephemeral and never written to Canon; only hashes/sizes/redaction labels
  go into `tool.result_projected`.
- **Durability/order:** `tool.started` (fsynced) before spawn → spawn/capture →
  output blobs fsynced → terminal event with refs/hashes → `tool.result_projected`.
- **Retention (binding):** raw stdout/stderr blobs are task-local, kept on
  archive, counted in the per-task disk metric (existing
  `apps/ade/packages/ade-shell/src/node/tasks/metrics.ts` walks `blobs/` into
  `disk.blobBytes` and includes it in `disk.totalBytes`), and surfaced under the
  existing task disk warning (default 2 GiB). They are never auto-deleted and
  there is no GC in v0.5.0. Task removal is the explicit destructive operation.
  CMD-V08 verifies command output blobs are included in the metric.
- Redaction applies to progress chunks, provider projection, UI excerpts, and
  Automation projections. Raw blobs are exact and unredacted by design (like
  pre-images), local to the task, and sensitive.
- `CommandResultSummary` carries cwd, timeout, shell, exit code, signal,
  duration, timeout flag, termination, and stdout/stderr blob refs/bytes/
  truncation. It never contains output text. `blob` may be `null` only when
  persistence failed.

### 4.5 Crash semantics and reconciliation

- `tool.started` is appended and fsynced before the shell is spawned. A crash
  after `tool.started` with no terminal tool outcome — including a crash after
  the process exited but before `tool.finished`/`tool.failed` was durable —
  recovers as **`tool.outcome_unknown`** with `reason: "crash_after_started"`.
  A `running` run enters `run.blocked` (REC-1, REC-10); a `cancelling` run
  completes `run.cancelled` with the unresolved outcome retained task-scoped
  (RUN-15).
- For a command, `ReconciliationEvidence` carries `targetPath` = normalized
  cwd, `baseContentHash: null`, `plannedPostContentHash: null`,
  `observedContentHash: null`, `tempPresent: false`, `preImageRef: null`.
  **No temp file exists and no file hash evidence applies.**
- Recovery never calls `observedContentHash`/`tempPresent`/`cleanupTemp` for a
  command and never resolves a command from filesystem state. `tool.reconcile`
  for command accepts only `mode: "user_decision"` with non-empty `decisionId`;
  `hash_evidence` is rejected (`ILLEGAL_TRANSITION`/`INVALID_PARAMS`). No
  temp cleanup is run on the cwd.
- `resolution: "applied"` means the user confirms the command's effects should
  be treated as having occurred; `"not_applied"` means the user treats them as
  not having occurred. Neither re-executes the command. The optional note is
  user free text.
- The unresolved outcome is task-scoped (RUN-14, REC-14, REC-15): survives
  cancellation and a terminal run, blocks mutating proposals/approvals/
  executions (`write`, `edit`, `command`) in that task, causes the next run to
  start blocked (RUN-11), and remains mandatory in Compile (REC-11). Reads and
  reconciliation remain available. Reconciliation of a terminal run's command
  remains available while the task has unresolved outcomes.
- Abrupt sidecar death can leave an OS-orphaned child on platforms/fallbacks
  where job/process-group lifetime is not tied to the sidecar. The runtime
  records `tool.outcome_unknown`; it does not guess or kill by a stored PID.
  The user may need to stop an orphan manually.

---

## 5. Security posture

- **No sandbox claim.** Commands execute as the user with the user's filesystem
  and network access. The worktree is the initial cwd and bookkeeping boundary,
  not a security boundary. Environment allowlisting removes runtime/provider/
  automation secrets from the child environment; it does not prevent reading
  credential files, keychains, browser profiles, or other files the user can
  read.
- **No resource quotas (DoS non-claim).** v0.5.0 has **no CPU, memory, disk, or
  process/fork quotas**. A command can fork-bomb, allocate memory, or fill disk
  until the user stops it or the timeout fires. Commands per run are bounded by
  existing `maxToolIterations`/batch limits; output blob storage is bounded per
  command (2 MiB) and covered by the 2 GiB task disk warning. The risk notice on
  the approval card states this explicitly.
- **Explicit approval is the control.** The card displays the exact command,
  cwd, shell, timeout, and the no-sandbox/no-quota notice. There is no implicit
  allowlist, “remember this command”, policy auto-approval, or approval expiry.
  `command` is mutating under `mutations_only`; policy approval is rejected.
- **No user-terminal path.** `command` is strictly agent-triggered. The UI has
  no “run command” button; Automation adds no command-execution method and
  read-only Automation never exposes execution. The ADR-0004 terminal escape
  hatch remains separate.
- **Canon is metadata.** Canon carries proposal hashes, cwd (`targetPath`),
  timeout, shell, exit code, duration, stream blob refs/hashes/sizes,
  truncation flags, and redaction labels. It carries no command text and no
  stdout/stderr text. The local proposal blob contains the exact command (may
  contain secrets); raw output blobs contain exact bytes (may contain secrets).
  Both are task-local, per-task, and sensitive.
- **Proposal blob trust boundary.** `CommandProposalReader` is backend-only
  host-local: it derives/verifies the task from the trusted selected-task
  session, validates `proposalRef` as SHA-256, never searches another task's
  storage, and is never exposed via JSON-RPC/Automation. The renderer receives
  only the verified detail for its selected task through the trusted bridge.
- **Redaction is a heuristic, not a guarantee.** Shared patterns cover provider
  keys, cloud keys, GitHub/Slack tokens, PEM keys, bearer/basic auth, common
  `api_key`/`token`/`secret`/`password` assignments, URL credentials. It runs
  before every provider projection, progress chunk, UI excerpt, and Automation
  projection. Unknown shapes or secrets split across streaming boundaries can
  leak; raw blobs are intentionally exact. This mirrors v2 `SEC-8/SEC-9`.
- **Confined cwd, not confined command.** `cwd` is validated and
  realpath-revalidated; command text is not parsed for absolute paths or `cd`.
- **Task isolation.** Output blobs, proposal blobs, Canon, and unresolved state
  are per task. Absolute paths inside the command are an explicit OS-privilege
  limitation, not a cross-task runtime capability.

---

## 6. UI and verification

### 6.1 UI surfaces

- **Approval card:** exact single-line command, cwd, shell, timeout, risk
  notice (no sandbox + no quotas), proposal hash, `base: not applicable`,
  Approve/Deny. Scrollable monospace block, no truncation, no HTML/markdown.
  Integrity failure disables Approve.
- **Transcript:** command text from local proposal blob (if available); phase
  chip; exit code and duration; badges for `timed_out`, `cancelled`, `truncated`,
  `projection_truncated`, `redacted`, `outcome_unknown`; separate bounded,
  redacted stdout/stderr excerpts; timeout value. Non-zero exit shows
  `Exited <code>` (never “committed” or “success”).
- **Cancellation:** Stop/cancel sets “Cancelling…”, kills the tree; terminal
  state shows `Cancelled (COMMAND_CANCELLED)` and the run cancels with stage
  `tool`. If kill cannot be confirmed, show `Outcome unknown`, never cancelled.
- **Crash/reconciliation:** unresolved command shows “Outcome unknown — the
  command may have run or may still be running; no automatic retry. Inspect the
  worktree, then record your decision.” User chooses “Mark effects occurred”
  (`applied`) or “Mark no effects” (`not_applied`), optionally adds a note, and
  confirms; UI generates `decisionId`. Hash evidence is shown as not
  applicable. Task mutating controls disabled while unresolved; reads remain
  available. A terminal run's unresolved command remains reconcilable.
- **No retry affordance:** retrying requires a new model proposal and new
  approval card.

### 6.2 Verification plan

`CMD-V01`–`CMD-V12` belong in the new 2.1.0 conformance/integration suite;
`CMD-V13` is packaged Windows E2E; `CMD-V14`–`CMD-V16` are compatibility/schema
cases. `CMD-V01`–`CMD-V15` extend the original plan; added cases cover review
gaps.

| ID | Case | Expected |
|---|---|---|
| **CMD-V01** | Happy path: command stdout/stderr exit 0; approve/execute. | Card exact command/cwd/shell/timeout/risk; ordered events; `exitCode 0`, duration, blobs exact, `termination: exited`; projection includes metadata+redacted excerpts; no raw in Canon/events. |
| **CMD-V02** | Deny command. | `tool.denied`; no `tool.started`; sentinel not created; no spawn. |
| **CMD-V03** | Timeout with `timeoutMs: 1000`; inspect terminal event/process table. | `tool.failed(COMMAND_TIMEOUT)`, `timeout:true`, `termination:timed_out`, `exitCode:null`, `stage:post_start`, `sideEffectPossible:true`; tree gone; output captured; run continues with failed projection. |
| **CMD-V04** | Cancel mid-command via `command.run.cancel`. | `run.cancel_requested` durable → controller abort → kill/reap → terminal `tool.failed(COMMAND_CANCELLED)` → cancel command receipt → `run.cancelled(stage:"tool")`; no run-work `provider.*`/`tool.*`/`run.*` event after the terminal run event except REC-14 post-terminal `tool.reconciled`; no command receipt post-terminal. |
| **CMD-V05** | Process-tree kill with grandchildren (timeout + cancel; Windows/POSIX). | All recorded PIDs dead; Job Object/`taskkill /T /F` or POSIX group; no orphan; injected kill failure → `tool.outcome_unknown(kill_failed)`. |
| **CMD-V06** | Crash after `tool.started`; restart. | `tool.outcome_unknown(crash_after_started)`, all-null evidence; `run.blocked`; task unresolved; no retry; new mutations refused; reads/reconcile allowed; reconcile user_decision only. |
| **CMD-V07** | Command exits (marker written) then crash before terminal event. | Same unknown outcome; marker proves execution; no hash inference; no re-run. |
| **CMD-V08** | Output cap: 1.5 MiB each stream; inspect storage/progress/projection/task metrics. | Blob prefixes exactly 1 MiB, hashes match, `truncated:true`, `totalBytes` full; progress ≤2 KiB/frame and 64 KiB aggregate; each `tool.progress` StreamFrame is runtime-built with `durable:false`, `schemaVersion` equal to the run version (`"2.1.0"`), payload `{message,toolCallId,channel,chunkSeq}` (executor/gateway never construct StreamFrames); projection ≤4 KiB; command still completes under pipe drain; the per-task disk metric counts the output blob bytes (`blobBytes`/`totalBytes`, 2 GiB warning applies) and archiving the task retains the blobs with no auto-deletion/GC. |
| **CMD-V09** | Redaction: known secret shapes + binary output. | Raw blobs exact; progress/projection/UI/Automation have no matched secret; `redactions` kinds recorded; Canon no raw; binary not misrepresented. |
| **CMD-V10** | Env isolation: provider key, automation token, `VIOLETTE_E2E`, cloud keys, `NODE_OPTIONS`, `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, `npm_config_*`, `SSH_AUTH_SOCK`, `GPG_AGENT_INFO`, Windows case variants. | Child sees only allowlisted variables; no secret/control values; no token file path injected; case-insensitive Windows handling. |
| **CMD-V11** | Two commands in one provider batch; also deny/timeout/cancel first; mixed with read/write. | Strict sequential proposal/execution; separate approvals; second sees first effect; denial/cancel/block prevents later calls; no concurrency. |
| **CMD-V12** | Cross-task/cwd confinement: `../B`, absolute cwd, escaping symlink/junction, `cwd` file; inspect sidecar argv/blobs. | Escapes rejected before spawn; A runs in A worktree; blobs/Canon task-local; A unresolved doesn't block B; absolute path in command text documented allowed. |
| **CMD-V13** | Packaged Windows E2E deterministic provider: approve command, run `node -e`, verify transcript, restart replay. | Exact card command; worktree execution; exit/output/badges; run completes; restart replay metadata/local excerpts; no raw in Canon; normal package lacks E2E hooks. |
| **CMD-V14** | Compatibility: frozen 2.0.0 client/suite against 2.1.0 sidecar; 2.0.0 read/write/edit run; 2.1.0 command run; version mismatch probes; 2.0.0 provider requests `command`; command propose through the real JSON-RPC boundary; execution verification of 2.1.0/2.0.0 command proposals; mixed-subscription non-claim. | Frozen 2.0.0 conformance/compile suites pass unchanged for 2.0.0 runs including preflight failures before `tool.started` (`stage:"preflight"`, `sideEffectPossible:false`); `CONTRACT_VERSION` stays 2.0.0; 2.0.0 run emits only v2-valid rows, never offers command, rejects provider `command` before any frame; `SidecarServer`/command handlers accept `command.tool.propose(command)` for a 2.1.0 run and reject it `TOOL_NOT_ALLOWED` with no row for a 2.0.0 run; execution verification (`verifyStoredProposal`/`normalizeArguments`) accepts a 2.1.0 command proposal and rejects a 2.0.0 one; 2.1.0 run validates v2.1 and stamps every stream frame with the run version; version mismatch → `SCHEMA_VERSION_UNSUPPORTED`; mixed-version subscriptions are unsupported (out-of-contract 2.1 row on a 2.0.0 session fails closed, no typed error/reinitialize promise). |
| **CMD-V15** | Retry/binding: timeout/failure then retry text; duplicate execute commandId; changed args after approval; terminal new commandId; policy approval attempt and `AgentLoopOptions.approve` oracle. | New proposal+approval required; replay no second spawn; changed args APPROVAL_MISMATCH; terminal new id TOOL_ALREADY_FINISHED; policy approval for command → TOOL_NOT_APPROVED (`reason:"command_requires_user_approval"`); `AgentLoopOptions.approve` is not invoked/does not approve command; no auto-run. |
| **CMD-V16** | New race/edge matrix: preflight rejection (`begin` rejected) before `tool.started`, cancel before start, cancel after exit before terminal, timeout racing cancel, duplicate cancel, blob persistence failure, non-zero exit, pipe backpressure, Windows quoting/control chars, real JSON-RPC command propose 2.1.0/2.0.0, provider command call in 2.0.0 run, execution verification 2.1.0/2.0.0 command proposal, mixed-version snapshot/Compile, v2.1 strict schema probes. | Preflight rejection (e.g., STALE_BASE/PATH_ESCAPE/command pre-spawn cwd) appends `tool.failed` from `approved` with `stage:"preflight"`, `sideEffectPossible:false` and no `tool.started`; spawn failure stays post-started `stage:"pre_start"`; thrown approval/proposal mismatches emit no tool event; first durable terminal tool outcome wins; no command receipt and no run-work `provider.*`/`tool.*`/`run.*` event after `run.cancelled` except REC-14 post-terminal `tool.reconciled`; `command.tool.propose(command)` through `SidecarServer` is accepted in a 2.1.0 run and rejected `TOOL_NOT_ALLOWED` with no row in a 2.0.0 run; provider `command` call in a 2.0.0 run is rejected before any frame; `verifyStoredProposal`/`normalizeArguments` accept a 2.1.0 command proposal and reject a 2.0.0 one; non-zero exit `tool.finished`/`succeeded`; COMMAND_TIMEOUT vs COMMAND_CANCELLED matches actual terminator; provider and progress stream frames use run version; blob failure `tool.failed(INTERNAL_ERROR)` with known metadata/null blobs; quoting operands equal approved string; CR/LF/controls rejected; a branch containing one 2.0.0 row and one 2.1.0 row validates under v2.1 and Compiles with provenance `2.0.0`; schema probes pass (including non-command payloads cannot carry command results). |

### 6.3 Backward-compatibility statement

**2.1.0 is additive-safe under the run-scoped rules above.** `CONTRACT_VERSION`
remains `"2.0.0"`; `packages/contracts/schemas/v2/**` and the 2.0.0 validator are
untouched; a 2.0.0 `command.task.start` produces only 2.0.0-valid events and
proposal hashes; `command` is not offered or accepted in a 2.0.0 run; runtime-
scoped events stay 2.0.0 compatible; `initialize` preserves a 2.0.0 peer's
negotiated version; Compile format/provenance stay 2.0.0; the frozen 2.0.0
conformance and compile suites remain unchanged and pass against 2.1.0 for
2.0.0 runs. Mixed-version subscriptions are unsupported in v0.5.0: the app
always negotiates `LATEST_CONTRACT_VERSION` (2.1.0); a 2.0.0 session stays on
2.0.0 runs and sees only 2.0.0 rows; receiving a 2.1.0 row on a 2.0.0 session is
out of contract (the current shell fails closed through its unsupported-version
path; no typed protocol error or reinitialize promise is made). Any edit to v2
schemas, 2.1.0 stamping of a 2.0.0 run, command exposure in a 2.0.0 run, or
change to legacy constants is not additive-safe and must stop for contract
review.

---

## 7. Rejected alternatives

| Alternative | Why rejected |
|---|---|
| No shell; allowlisted command presets only | Cannot cover builds/tests/installers and creates a parser/allowlist security surface; exact-command approval is clearer. |
| Tool name `bash`/`shell` | POSIX-specific/interactive implications; `command` is OS-neutral. |
| PowerShell as Windows default | Execution policy/profile/quoting vary; `cmd.exe /d /s /c` is fixed and testable; PowerShell remains explicitly callable. |
| Auto-approve “read-only” commands | Unsound with shell metacharacters/redirection; every command is mutating. |
| Remembered/allowlisted approval | Violates explicit approval; any change needs re-approval. |
| Node `shell:true`/`exec` | Implicit quoting/env inheritance hard to audit; fixed shell + argv recipe is testable. |
| Command text/raw output in Canon/events | Violates metadata-only/secret rules and event cap. |
| Full output to provider | Unbounded context/cost/secret exposure; 4 KiB redacted projection. |
| Durable output stream events | Canon bloat/secret store; bounded ephemeral `tool.progress`. |
| Hash-based command reconciliation | No single target/planned post hash; user decision only. |
| Auto-retry timeout/cancel/crash | Side effects may be partial/ongoing; new proposal/approval required. |
| Leave background processes | Leaks processes/untrackable; close job/process group. |
| Treat worktree as sandbox | False security claim; OS privileges/absolute paths bypass cwd. |
| New `tool.command_*` events/`command.run` RPC | Unnecessary wire growth; reuse lifecycle. |
| Holding the runtime lock across tool execution | Blocks cancellation and all state changes; split-lock transaction is required. |

---

## 8. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Destructive/exfiltrating command approved by mistake | Exact card, no-sandbox/no-quota notice, explicit approval, no allowlist/auto-approval; task-local audit metadata. |
| Secret in command text/output | Command text never in Canon/events/logs; raw output local task blobs; redaction before projections/UI/Automation; env allowlist; heuristic limits documented. |
| Process tree survives timeout/cancel | Job Object + taskkill fallback; POSIX group SIGTERM→SIGKILL; wait/reap; kill failure → outcome_unknown. |
| Crash after start leaves effects unknown | Durable started before spawn; outcome_unknown; task-scoped block; user-only reconciliation; no retry. |
| Orphan process after sidecar crash | Job lifetime tied to owner where supported; residual documented; no PID auto-kill. |
| Cwd path swap/symlink escape | Realpath revalidation immediately before spawn; escaping links rejected. |
| Output/memory/disk blow-up | 1 MiB/stream stored, 64 KiB stream, 4 KiB projection, 8 KiB UI; 2 GiB task disk warning includes blobs; no GC accepted/binding. |
| Approval card deception | Single-line restriction rejects CR/LF/control/bidi; exact monospace rendering; hash-verified proposal. |
| Windows quoting mismatch | Exact argv recipe + golden fixtures; fail closed if operand cannot be byte-exact. |
| 2.0.0 peer breaks on new rows | Legacy constants/schema/suite unchanged; run-scoped version; provider tool-set validation; compatibility tests. |
| Mixed-version Compile/snapshot | v2.1 `canonSnapshot.rows` union of v2/v2.1 event schemas; Compile format stays 2.0.0; mixed-branch test. |
| Cancellation/run races | Split-lock transaction; `begin` rejected preflight before `tool.started`; first terminal wins; cancel waits terminal and appends receipt before `run.cancelled`; tests for all races; no run-work event after terminal except REC-14 post-terminal `tool.reconciled`. |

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
- CPU, memory, disk, or process/fork quotas; a command can exhaust machine
  resources until stopped/timeout;
- encryption at rest for proposal/output blobs, or automatic blob retention/GC;
- interactive commands, TTY/PTY, stdin, or long-lived background services;
- transactional command outcomes or rollback of partial effects;
- automatic retry, automatic reconciliation, or hash-based reconciliation of a
  command;
- exact reproduction of provider context after restart (projections ephemeral,
  AGENT-6);
- power-loss durability of command effects or blobs beyond blob-store fsync;
- cross-platform process-tree kill for a child that deliberately escapes its
  job/process group;
- mixed-version (2.0.0 + 2.1.0) subscriptions on one task branch; the app
  always negotiates 2.1.0, a 2.0.0 session stays on 2.0.0 runs and sees only
  2.0.0 rows, and receiving a 2.1.0 row on a 2.0.0 session is out of contract
  (the shell fails closed through its unsupported-version path; no typed
  protocol error or reinitialize promise);
- a user-facing terminal or a general Automation API shell.

---

## 10. Open product questions

The binding v0.5.0 decisions are recorded in
[COMMAND_OPEN_QUESTIONS.md](../contracts/COMMAND_OPEN_QUESTIONS.md); that file
ends with **no blocking question** and lists only deferred future items
(shell configurability, per-command env/credential injection, timeout
configurability, future blob retention changes). v0.5.0 fixes shell, env
allowlist, timeout bounds, and no-GC retention.

---

## Compliance checklist

- [x] Tool name, single-line arguments, limits, proposal hash, and `baseContentHash: null` defined.
- [x] Approval card exact-command/risk content defined; command text out of Canon/events/logs.
- [x] Explicit user approval; policy approval hard-forbidden; oracle auto-approval forbidden; no retry.
- [x] Fixed shell, exact Windows/POSIX recipes, control-character rejection, env allowlist wording, no-sandbox notice.
- [x] Split-lock execution transaction for all tools; `begin` started/rejected preflight before `tool.started`; cancellation algorithm, precedence, timeout/cancel tests, kill failure, REC-14 exception.
- [x] Any-exit semantics (`tool.finished`/succeeded), failure mappings, typed timeout/cancel/spawn codes.
- [x] Run-versioned gates across SidecarServer, provider parsers, execution verification/normalization, and all stream frames (`provider.delta`, `provider.tool_call`, runtime-built `tool.progress`).
- [x] Output caps, mandatory projection content, blob persistence/retention/disk metric, redaction.
- [x] Crash unknown only; user reconciliation; no temp/hash evidence/cleanup for command; task-scoped block.
- [x] DoS non-claim in ADR and approval card; retention binding; env precise wording.
- [x] v2.1 schemas frozen at `packages/contracts/schemas/v2.1/` strict-Ajv validated; mixed snapshot and boundary probes pass.
- [x] Frozen 2.0.0 suites unchanged plan; new 2.1.0 suite separate; exact frozen-file list and baseline update in proposal.
- [x] No product implementation or contract freeze in this design task.
