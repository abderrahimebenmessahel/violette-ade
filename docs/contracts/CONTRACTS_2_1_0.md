# Violette ADE Runtime Contracts — Version 2.1.0 (Frozen)

- **Contract version:** `2.1.0` (additive command tool)
- **Status:** **Frozen** at `2.1.0` (freeze record:
  [CONTRACTS_FREEZE_V2_1.md](CONTRACTS_FREEZE_V2_1.md)).
- **RPC protocol:** `2.0` (unchanged)
- **Canon format:** `2.0.0` (unchanged)
- **Legacy contract:** `2.0.0` remains frozen and unchanged in
  [CONTRACTS.md](CONTRACTS.md) and `packages/contracts/schemas/v2/**`.
- **Machine-readable schemas:** `packages/contracts/schemas/v2.1/` (frozen;
  the accepted design copy remains under `docs/contracts/proposals/v2.1/`).
- **TypeScript surface:** `packages/contracts/src/` (legacy 2.0.0 exports stay
  unchanged; 2.1.0 additions are explicit).
- **Design record:** [ADR-0006](../adr/ADR-0006-agent-command-execution.md),
  [CONTRACT_2_1_0_PROPOSAL.md](CONTRACT_2_1_0_PROPOSAL.md),
  [COMMAND_TOOL_INTERFACE.md](../integration/COMMAND_TOOL_INTERFACE.md),
  [COMMAND_OPEN_QUESTIONS.md](COMMAND_OPEN_QUESTIONS.md),
  [COMMAND_DESIGN_REMEDIATION.md](../decisions/COMMAND_DESIGN_REMEDIATION.md),
  [COMMAND_DESIGN_ACCEPTANCE.md](../decisions/COMMAND_DESIGN_ACCEPTANCE.md),
  [COMMAND_DESIGN_ACCEPTANCE_FIXES.md](../decisions/COMMAND_DESIGN_ACCEPTANCE_FIXES.md),
  and [COMMAND_DESIGN_ACCEPTANCE_2.md](../decisions/COMMAND_DESIGN_ACCEPTANCE_2.md).
- **Verification ownership:** `packages/conformance-2.1/` owns the contract
  2.1.0 suite (CMD-V01..V16 + schema boundaries + strict Ajv compile); the
  frozen 2.0.0 suites and their 71/30/46 scenario gates remain unchanged.

## 1. Scope and compatibility model

Contract 2.1.0 adds the agent-triggered `command` tool. It adds no durable
event type, command type, JSON-RPC method, RPC protocol version, or Canon
framing change.

- **Two frozen schema sets:** `schemas/v2/` (`2.0.0`) and `schemas/v2.1/`
  (`2.1.0`). Each set uses a `const schemaVersion`; no schema accepts both.
  A 2.1.0 validator selects the set from envelope `schemaVersion`:
  `"2.0.0"` → `schemas/v2/`, `"2.1.0"` → `schemas/v2.1/`, anything else →
  `SCHEMA_VERSION_UNSUPPORTED`.
- **Mixed Canon snapshots:** only `canonSnapshot.rows` and
  `errors.schema.json` `canonRow.envelope` accept a version-dispatched `oneOf`
  of v2/v2.1 event rows. Other v2.1 schemas require `2.1.0`.
- **Legacy constants:** `CONTRACT_VERSION = "2.0.0"`, `TOOL_NAMES`,
  `MUTATING_TOOL_NAMES`, `TOOL_DEFINITIONS`, and `isToolName` remain the
  legacy 2.0.0 surface. New exports: `CONTRACT_VERSION_2_1_0 = "2.1.0"`,
  `LATEST_CONTRACT_VERSION`, `SUPPORTED_CONTRACT_VERSIONS`,
  `ContractVersion`, `isSupportedContractVersion`.
- **Schema dispatch helpers:** `schemaSetForVersion`,
  `schemaSetForEnvelope`, `schemaDirectoryForVersion`,
  `schemaDirectoryForEnvelope`, `versionForSchemaSet` select `v2`/`v2.1`.

## 2. Run-scoped versioning

| Trigger | Run version | Behavior |
|---|---|---|
| `command.task.start` with `schemaVersion: "2.0.0"` | `2.0.0` | Legacy `read`/`write`/`edit`; all run rows and stream frames 2.0.0; `command` not offered/proposed/accepted. |
| `command.task.start` with `schemaVersion: "2.1.0"` | `2.1.0` | Adds `command`; all run rows and stream frames 2.1.0. |

- `SidecarServer` forwards `envelope.schemaVersion`; every command targeting an
  existing run verifies the envelope version against the run version
  (`SCHEMA_VERSION_UNSUPPORTED`, no Canon row on mismatch).
- The run record stores `contractVersion`; every run-scoped durable event and
  every stream frame (`provider.delta`, `provider.tool_call`, `tool.progress`)
  is stamped from it — never from the legacy global `CONTRACT_VERSION`.
- SidecarServer proposal/command handlers validate tool names with the
  addressed run version and `isToolNameForVersion`: a 2.1.0 run accepts
  `command.tool.propose` with `toolName: "command"`; a 2.0.0 run rejects it
  `TOOL_NOT_ALLOWED` with no Canon row.
- Provider stream parsers parse raw tool names and defer validation to the
  run allowed set (`toolDefinitionsForRun(run.contractVersion)`) before any
  stream frame is emitted. A 2.0.0 run can never emit a frame containing
  `command`.
- Execution verification/normalization uses proposal/ToolScope
  `contractVersion`, `isToolNameForVersion`, `isMutatingTool`,
  `requiresBaseContentHash`, and `normalizeCommandCwd`; `command` has
  `baseContentHash: null`; no check compares a proposal against legacy
  `CONTRACT_VERSION`.
- `violette/initialize` accepts `"2.0.0" | "2.1.0"` (omitted → `"2.0.0"`) and
  returns the requested version. The app always negotiates
  `LATEST_CONTRACT_VERSION` (2.1.0); explicit 2.0.0 initialization remains for
  frozen compatibility clients.
- **Mixed-version subscriptions are unsupported in v0.5.0.** A 2.0.0 session
  stays on 2.0.0 runs and sees only 2.0.0 rows. Receiving a 2.1.0 row on a 2.0.0
  session is out of contract (the current shell fails closed through its
  unsupported-version path; no typed protocol error or reinitialize promise).
  Per-session event filtering is not added.
- Compile packet format and provenance stay `"2.0.0"` for both run versions via
  a compile-format-local `COMPILE_PACKET_VERSION = "2.0.0"` constant
  (byte-identical output; compile tests unchanged).
- Runtime-scoped events (`runtime.started`, `runtime.restarted`,
  `canon.repaired`, `canon.lease_broken`) stay 2.0.0-schema events;
  `RuntimeStartedPayload.contractVersion` stays `"2.0.0"`; the v2.1 event
  schema rejects runtime-scoped event types in a 2.1.0 envelope.

## 3. Tool catalog and command arguments

- `ToolName` adds `"command"`; `TOOL_NAMES_2_1_0` = read/write/edit/command;
  `MUTATING_TOOL_NAMES_2_1_0` = write/edit/command; `TOOL_DEFINITIONS_2_1_0`
  contains inline command parameters (no unresolved `$ref`);
  `toolDefinitionsForRun(version)` selects the catalog; `isMutatingTool`
  includes `command`; `requiresBaseContentHash` is true only for write/edit.
- `CommandToolArguments`: `{ command: string, cwd?: string, timeoutMs?: number }`
  with unknown properties rejected. `NormalizedCommandToolArguments` requires
  all effective fields (`command`, `cwd`, `timeoutMs`).
- Limits: command 1..8,192 UTF-8 bytes (schema `maxLength: 8192` code-point
  upper bound); single-line pattern rejecting CR, LF, NUL, ESC, C0 controls
  other than TAB, DEL, U+0085/U+2028/U+2029, and bidi/format controls
  U+061C/U+200E/U+200F/U+202A-U+202E/U+2060-U+2064/U+2066-U+2069; `cwd`
  optional default `"."` normalized project-relative POSIX, max 1,024 chars,
  realpath inside the task worktree directory; `timeoutMs` default 120,000,
  min 1,000, max 600,000 (no infinite timeout).
- Constants: `COMMAND_DEFAULT_TIMEOUT_MS = 120_000`,
  `COMMAND_MIN_TIMEOUT_MS = 1_000`, `COMMAND_MAX_TIMEOUT_MS = 600_000`,
  `COMMAND_MAX_COMMAND_BYTES = 8_192`, `COMMAND_MAX_CWD_CHARS = 1_024`,
  `COMMAND_OUTPUT_STORE_MAX_BYTES = 1_048_576` per stream,
  `COMMAND_STREAM_MAX_BYTES = 65_536` per command,
  `COMMAND_PROGRESS_FRAME_MAX_BYTES = 2_048`,
  `COMMAND_KILL_GRACE_MAX_MS = 5_000`,
  `COMMAND_UI_EXCERPT_MAX_BYTES = 8_192`.
- `normalizeCommandCwd`: `"."`/omitted → `"."`; otherwise existing path rules
  (reject absolute, drive-qualified, UNC, `..`, control chars) and length cap;
  execution path guard still performs realpath directory/inside-worktree
  checks.
- `ProposalCore` shape is unchanged. For command: `contractVersion: "2.1.0"`,
  `toolName: "command"`, normalized arguments, `baseContentHash: null`.
  `tool.proposed.targetPath` is normalized `cwd`; raw command text lives only
  in the local proposal blob.

## 4. Approval and lifecycle

- `mutations_only` extends to `command`: every command proposal requires a
  durable explicit user approval bound to the exact `(toolCallId,
  proposalHash)` pair (`approvedBy: "user"`). No policy approval, safe-command
  classifier, allowlist, remembered approval, expiry, or oracle auto-approval.
- Policy approval for `command` is rejected with `TOOL_NOT_APPROVED` (details
  `reason: "command_requires_user_approval"`); `AgentLoopOptions.approve`/
  `ToolApprovalOracle` applies only to `write`/`edit` and is never invoked for
  `command`.
- Reuse existing lifecycle events (`tool.proposed`,
  `tool.approval_requested`, `tool.approved`, `tool.denied`, `tool.cancelled`,
  `tool.started`, `tool.finished`, `tool.failed`, `tool.outcome_unknown`,
  `tool.reconciled`, `tool.result_projected`) and ephemeral `tool.progress`.
- `tool.approval_requested.summary` is content-free:
  `command (cwd: <cwd>, timeoutMs: <timeoutMs>)`; `expiresAt: null`. The exact
  command is rendered only from the verified local proposal blob in the trusted
  approval card.
- `tool.started` keeps existing shape (null file hashes/temp/pre-image; cwd
  target) and is appended/fsynced before spawn. Approval is single-use; no
  automatic retry; denial is terminal (`tool.denied`).
- When the task has a task-scoped unresolved outcome, command proposals,
  approvals, and executions are rejected with `RUN_BLOCKED`; reads and
  reconciliation remain available.

## 5. Split-lock execution transaction and cancellation

Applies to **all tools** (`read`, `write`, `edit`, `command`):

1. Under lock: admit/validate against current run/task state; verify run
   contract version and proposal/approval binding (thrown approval/proposal
   mismatches remain thrown with no tool event); call `ToolGateway.begin`.
   - If `begin` returns `{ status: "rejected", error, stage: "preflight",
     sideEffectPossible: false }`: append+fsync `tool.failed` from `approved`
     using the existing error mapping (no `tool.started`, no controller), emit
     any dependent run transition, release the lock, return the failed result.
     STALE_BASE, PATH_ESCAPE, TARGET_NOT_FILE, and command pre-spawn
     cwd/preflight rejection use this path.
   - If `begin` returns `{ status: "started", started, run }`: append+fsync
     `tool.started`, register per-`(runId, toolCallId)` `AbortController`, mark
     executing, release lock.
2. Outside lock: await `run(signal, progress?)`. For commands the runtime
   supplies a `CommandProgressSink` bound to `(runId, toolCallId,
   run.contractVersion)`; executor emits redacted `CommandProgressChunk`s and
   the runtime wraps them into `tool.progress` `StreamFrame` (`durable:false`,
   `schemaVersion = run.contractVersion`, payload `{ message, toolCallId,
   channel, chunkSeq }`) and publishes via the existing stream hub. Executor
   and gateway never construct StreamFrames.
3. Under lock: append+fsync the single terminal tool event, emit dependent run
   transition, remove controller/executing marker.

A host gateway missing `begin` fails closed with `INTERNAL_ERROR` in 2.1.0;
there is no lock-held fallback. The legacy `execute` entry point remains for
2.0 compatibility and passes `signal` through.

`command.run.cancel`: under lock emit/fsync `run.cancel_requested` and mark
`cancelling`; abort registered tool controller synchronously; release; wait for
the tool terminal outcome (or existing `tool.cancelled` for approved/pending
tools); under lock append the cancel command receipt before `run.cancelled`,
with no command receipt post-terminal; duplicate/replayed cancels after
terminal emit no durable events. No run-work `provider.*`, `tool.*`, or
`run.*` event may follow a terminal run event for that run, except the frozen
task-safety exception: a post-terminal `tool.reconciled` for a task-scoped
unresolved outcome (REC-14, erratum 2.0.1).

Precedence: first durable terminal tool outcome wins; timeout racing cancel:
actual process terminator chooses `COMMAND_TIMEOUT` vs `COMMAND_CANCELLED`
while user cancel still terminalizes the run cancelled; duplicate cancel is
idempotent; kill failure/unconfirmed termination emits
`tool.outcome_unknown(reason:"kill_failed")` and retains task-scoped unresolved
state (running run blocks; cancelling run completes cancelled with unresolved
retained). Timeout wall-clock covers spawn → tree reaped including bounded
≤5 s kill grace. Crash after `tool.started` recovers as
`tool.outcome_unknown(crash_after_started)`; a cancelling run completes
`run.cancelled` with unresolved retained. Command reconciliation is
user-decision only, with no file hash/temp evidence and no temp cleanup on the
cwd; terminal-run unresolved command remains reconcilable.

## 6. Shell, cwd, environment, and outcome semantics

- **Shell:** Windows fixed `cmd.exe /d /s /c`, resolved from
  `%SystemRoot%\System32\cmd.exe`, `shell:false`, `shell:true` forbidden,
  `windowsHide:true`, `windowsVerbatimArguments:true`, one pure
  `buildWindowsCmdArgv(command)` returning the single `/d /s /c "<command>"`
  operand; fail closed if the path cannot be passed verbatim. POSIX fixed
  `/bin/sh -c`, argv `["/bin/sh","-c",command]`, `detached:true`,
  `shell:false`. No profile/rc/AutoRun/login shell; no rewriting/trimming of
  command bytes; approval-card shown string equals executed operand.
- **cwd:** normalized project-relative; required to resolve real path inside
  task worktree and be a directory before spawn (`PATH_ESCAPE`/`PATH_CHANGED`/
  `INVALID_PARAMS`/`TARGET_NOT_FILE`). Command pre-spawn cwd/preflight
  rejection uses the `begin`-rejected path (`tool.failed`, stage `preflight`,
  `sideEffectPossible:false`, no `tool.started`); a post-started spawn failure
  is `COMMAND_SPAWN_FAILED` with stage `pre_start`, `sideEffectPossible:false`.
- **Environment:** exact inherited allowlist only; matching case-insensitive on
  Windows. Windows: `PATH`, `PATHEXT`, `SystemRoot`, `WINDIR`, `SystemDrive`,
  `ComSpec`, `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `APPDATA`, `LOCALAPPDATA`,
  `TEMP`, `TMP`. POSIX: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`,
  `LC_CTYPE`, `TZ`, `TMPDIR`. No runtime/provider/automation secrets in child
  environment; user files, keychains, browser profiles, credential stores, and
  user-writable PATH entries remain reachable; no per-command env injection;
  stdin closed; no TTY/PTY.
- **Honest confinement:** no sandbox claim; commands run with full OS user
  privileges and may use absolute paths/network/outside-worktree access; cwd is
  bookkeeping, not a security boundary.
- **Outcomes:**

| Outcome | Durable event | State | Error code | Stage | sideEffectPossible | Summary |
|---|---|---|---|---|---|---|
| Shell exits normally, any exit code | `tool.finished` (`verification:"process_exit_observed"`) | succeeded | — | — | — | `exitCode` set; `termination:"exited"`; `timeout:false` |
| Timeout, tree killed/reaped | `tool.failed` | failed | `COMMAND_TIMEOUT` | `post_start` | `true` | `timeout:true`, `termination:"timed_out"`, `exitCode:null` |
| Run cancel, tree killed/reaped | `tool.failed` | failed | `COMMAND_CANCELLED` | `post_start` | `true` | `termination:"cancelled"`, `exitCode:null` |
| Command pre-spawn cwd/preflight rejection (`begin` rejected) | `tool.failed` from `approved` (no `tool.started`) | failed | `INVALID_PARAMS`/`PATH_ESCAPE`/`PATH_CHANGED`/`TARGET_NOT_FILE` | `preflight` | `false` | none (no spawn) |
| Spawn failure after `tool.started` | `tool.failed` | failed | `COMMAND_SPAWN_FAILED` | `pre_start` | `false` | `termination:"spawn_failed"`, `exitCode:null` |
| Post-start internal failure (e.g. blob persistence) | `tool.failed` | failed | `INTERNAL_ERROR` | `post_start` | `true` | command may carry exit/duration with null blobs; never success without stored output |
| Kill failure/unconfirmed termination | `tool.outcome_unknown` | outcome_unknown | — (error optional) | — | true (unresolved) | `reason:"kill_failed"` |
| Crash after `tool.started` | `tool.outcome_unknown` | outcome_unknown | — | — | true (unresolved) | `reason:"crash_after_started"` |

Any shell exit including non-zero is `tool.finished`/succeeded with `exitCode`;
non-zero is not `tool.failed` and not an unknown outcome. UI transcript shows
`Exited <code>` (never "committed" or "success"). Reaped timeout/cancel/spawn
failures are known failed outcomes (`tool.failed`), not unresolved. Only kill
failure/unconfirmed termination and crash-after-started produce
`tool.outcome_unknown` and the task-scoped unresolved state.

## 7. Output handling, caps, projection, retention

- stdout/stderr are separate byte streams; raw bytes stored exactly in task-local
  content-addressed blobs (prefix first 1 MiB per stream, continue draining and
  count `totalBytes`, set `truncated:true`; up to 2 MiB per command). UTF-8 text
  projections decode with replacement characters.
- Caps: stored raw blob 1 MiB (1,048,576 bytes) per stream; ephemeral
  `tool.progress` frame 2 KiB (2,048 bytes) redacted UTF-8; ephemeral streaming
  64 KiB (65,536 bytes) total per command across streams; provider projection
  4 KiB (4,096 bytes) total redacted UTF-8-boundary-safe ephemeral (what the
  model sees); UI transcript excerpt 8 KiB per stream from local blob, redacted
  locally, ephemeral.
- `CommandStreamSummary` and `CommandResultSummary` carry metadata only (blob
  ref/bytes/hash, totalBytes, truncated, cwd, timeoutMs, shell, exitCode,
  signal, durationMs, timeout, termination, stdout/stderr summaries); never
  output text. `command` is optional on `tool.finished`/`tool.failed` and
  `ToolExecuteResult`; required non-null and `verification:"process_exit_observed"`
  on a command `tool.finished`; non-command payloads may only carry null.
- Provider projection MUST include `exitCode`, `termination`, `timeout`,
  `durationMs`, `signal` when present, and redacted bounded stdout/stderr
  excerpts plus blob sizes/truncation indicators; summary is content-free;
  projection content ephemeral and never written to Canon (only hashes/sizes/
  redaction labels in `tool.result_projected`).
- Durability/order: `tool.started` fsynced before spawn → spawn/capture →
  output blobs fsynced → terminal event with refs/hashes →
  `tool.result_projected`.
- **Retention (binding):** raw stdout/stderr blobs are task-local, kept on
  archive, counted in the per-task disk metric (existing task metrics walks
  `blobs/` into `disk.blobBytes`/`totalBytes`), covered by the existing 2 GiB
  task disk soft warning, never auto-deleted; no GC in v0.5.0; task removal is
  the explicit destructive operation.
- Redaction applies to progress chunks, provider projection, UI excerpts, and
  Automation projections; raw blobs are exact/unredacted by design (like
  pre-images), local to task, sensitive. Redaction is heuristic and not a
  guarantee; unknown shapes or secrets split across streaming boundaries can
  leak.

## 8. Error codes and new invariant rules

New `VioletteErrorCode` values: `COMMAND_TIMEOUT`, `COMMAND_CANCELLED`,
`COMMAND_SPAWN_FAILED` (not in `IDEMPOTENT_RETRY_CODES`). Reused codes include
`TOOL_NOT_ALLOWED`, `INVALID_PARAMS`, `PATH_ESCAPE`/`PATH_CHANGED`,
`TOOL_NOT_APPROVED`, `APPROVAL_MISMATCH`, `TOOL_OUTCOME_UNKNOWN`, `RUN_BLOCKED`,
`SCHEMA_VERSION_UNSUPPORTED`, `TOOL_ALREADY_FINISHED`, `INTERNAL_ERROR`.
No `COMMAND_KILL_FAILED`: unconfirmed kill is
`tool.outcome_unknown(reason:"kill_failed")`.

Normative amendments/additions in the accepted design record: `TOOL-1`
(2.1.0 tool surface includes command), `TOOL-3` (base hash only write/edit;
command null), `TOOL-9` (command requires user approval; policy rejected), new
`TEX-13` (shell/cwd/env/no-sandbox, single-line), `TEX-14`
(split-lock/cancel/timeout/tree kill), `TEX-15` (output caps/projection/
retention), `TEX-16`/`REC-16` (command unknown/reconcile), `SEC-10` (env
allowlist wording/tests), `SEC-11` (raw local blobs/Canon metadata/redaction),
`ENV-10` (run-scoped versions/legacy constants), and `COMPAT-1` (frozen 2.0.0
suites unchanged). Details and exact accepted wording are in the design record
linked above.

## 9. Security non-claims and open questions

Explicit non-claims: no sandbox/container/OS-level filesystem or network
restriction or privilege drop; no prevention of absolute paths, `cd`, symlink
traversal, or writes outside worktree by the command itself; no prevention of
reading user credentials/keychains/browser data available to the OS user; no
complete secret detection in command output/command text; no CPU/memory/disk/
process-fork quotas (a command can exhaust machine resources until stopped or
timeout); no encryption at rest for proposal/output blobs or automatic blob
retention/GC; no interactive/TTY/stdin/long-lived background services; no
transactional command outcomes or rollback; no automatic retry/reconciliation
or hash-based command reconciliation; no exact provider context reproduction
after restart; no power-loss durability beyond blob-store fsync; no
cross-platform process-tree kill for a child deliberately escaping its
job/process group; no mixed-version (2.0.0 + 2.1.0) subscriptions on one task
branch (app negotiates 2.1.0; 2.0.0 session stays on 2.0.0 runs/rows; 2.1.0 row
on 2.0.0 session out of contract with shell fail-closed unsupported-version
path, no typed error/reinitialize promise); no user-facing terminal or general
Automation API shell.

[COMMAND_OPEN_QUESTIONS.md](COMMAND_OPEN_QUESTIONS.md) records no blocking
questions; only deferred future items (shell configurability, per-command
env/credential injection, timeout configurability, blob retention/GC changes,
raw-output viewer) remain.
