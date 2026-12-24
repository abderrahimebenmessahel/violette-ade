# Command Tool Interface (v0.5.0 Design — Remediated)

- **Status:** Accepted interface design record for contract `2.1.0` (historical);
  the frozen normative contract is
  [CONTRACTS_2_1_0.md](../contracts/CONTRACTS_2_1_0.md), with schemas frozen at
  `packages/contracts/schemas/v2.1/`.
- **Baseline:** `walking-skeleton-v0.4.0` (`main` `2916cf6`; product `6972680`);
  review baseline `docs/agent-command-v0.5.0-design` `7a29baf`.
- **Companion documents:**
  [ADR-0006](../adr/ADR-0006-agent-command-execution.md),
  [CONTRACT_2_1_0_PROPOSAL](../contracts/CONTRACT_2_1_0_PROPOSAL.md),
  [COMMAND_DESIGN_REMEDIATION](../decisions/COMMAND_DESIGN_REMEDIATION.md),
  [COMMAND_OPEN_QUESTIONS](../contracts/COMMAND_OPEN_QUESTIONS.md).

The tool name is `command`. It is mutating and requires explicit user approval
under `mutations_only`. It runs with the user's OS privileges inside the task
worktree and is **not sandboxed**. No CPU/memory/disk/fork quotas exist in
v0.5.0.

---

## 1. Contract constants, catalog, and arguments

```ts
// @violette/contracts (2.1.0)

export const CONTRACT_VERSION = "2.0.0" as const;                // legacy, unchanged
export const CONTRACT_VERSION_2_1_0 = "2.1.0" as const;
export const LATEST_CONTRACT_VERSION = CONTRACT_VERSION_2_1_0;
export const SUPPORTED_CONTRACT_VERSIONS = ["2.0.0", "2.1.0"] as const;
export type ContractVersion = "2.0.0" | "2.1.0";

export type ToolName = "read" | "write" | "edit" | "command";

// Legacy 2.0.0 exports stay unchanged for frozen tests/runs.
export const TOOL_NAMES = ["read", "write", "edit"] as const;
export const MUTATING_TOOL_NAMES = ["write", "edit"] as const;
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = /* read/write/edit */;

// Explicit 2.1.0 exports.
export const TOOL_NAMES_2_1_0 = ["read", "write", "edit", "command"] as const;
export const MUTATING_TOOL_NAMES_2_1_0 = ["write", "edit", "command"] as const;
export const TOOL_DEFINITIONS_2_1_0: readonly ToolDefinition[] = /* + command */;
export function toolDefinitionsForRun(version: ContractVersion): readonly ToolDefinition[];
export function isToolNameForVersion(version: ContractVersion, value: unknown): value is ToolName;
export function isMutatingTool(value: unknown): value is ToolName; // true for command
export function requiresBaseContentHash(value: unknown): value is "write" | "edit";

export const COMMAND_DEFAULT_TIMEOUT_MS = 120_000;
export const COMMAND_MIN_TIMEOUT_MS = 1_000;
export const COMMAND_MAX_TIMEOUT_MS = 600_000;
export const COMMAND_MAX_COMMAND_BYTES = 8 * 1024;
export const COMMAND_MAX_CWD_CHARS = 1024;
export const COMMAND_OUTPUT_STORE_MAX_BYTES = 1024 * 1024; // per stream
export const COMMAND_STREAM_MAX_BYTES = 64 * 1024;         // per command, ephemeral
export const COMMAND_PROGRESS_FRAME_MAX_BYTES = 2 * 1024;  // per frame
export const COMMAND_KILL_GRACE_MAX_MS = 5_000;            // inside timeout wall-clock
export const COMMAND_UI_EXCERPT_MAX_BYTES = 8 * 1024;      // per stream, local UI

/** Provider/model-facing arguments. Unknown properties rejected. */
export interface CommandToolArguments {
  /** Exact single-line command passed to the fixed shell; never trimmed/rewritten. */
  command: string;
  /** Project-relative directory inside the task worktree. Omit or "." for root. */
  cwd?: string;
  /** Wall-clock timeout (spawn -> tree reaped incl. kill grace); default 120_000. */
  timeoutMs?: number;
}

/** Effective arguments stored in the proposal blob and hashed in ProposalCore. */
export interface NormalizedCommandToolArguments {
  command: string;
  cwd: string;       // "." or normalized project-relative POSIX path
  timeoutMs: number; // 1_000..600_000
}

export function normalizeCommandCwd(input: string): string;
// "." or omitted -> "."; otherwise existing path rules plus realpath directory
// and inside-worktree checks in the execution path guard.
```

`commandToolArguments` JSON Schema (frozen v2.1 at
`packages/contracts/schemas/v2.1/common.schema.json`; accepted design copy at
`docs/contracts/proposals/v2.1/common.schema.json`):

```json
{
  "type": "object",
  "required": ["command"],
  "properties": {
    "command": {
      "type": "string", "minLength": 1, "maxLength": 8192,
      "pattern": "^[^\\u0000-\\u0008\\u000A-\\u001F\\u007F\\u0085\\u061C\\u200E\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069]*$"
    },
    "cwd": { "type": "string", "minLength": 1, "maxLength": 1024 },
    "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 600000 }
  },
  "additionalProperties": false
}
```

The pattern rejects CR/LF/NUL/ESC, C0 controls other than TAB, DEL, line
separators, and bidi/format controls. Runtime also enforces ≤8,192 UTF-8 bytes
(schema `maxLength` is a code-point upper bound). `cwd` is normalized and
realpath-checked inside the task worktree. `ProposalCore` for command uses
`contractVersion: "2.1.0"` (command is admitted only in 2.1.0 runs), normalized
arguments, and `baseContentHash: null`. `tool.proposed.targetPath` is normalized
`cwd`.
`TOOL_DEFINITIONS_2_1_0` contains the inline argument schema (never an
unresolved `$ref`).

---

## 2. Result shapes and v2.1 schema changes

```ts
import type { BlobResultRef, VioletteError, ToolName, ToolState } from "@violette/contracts";

export interface CommandStreamSummary {
  /** Exact stored prefix (<=1 MiB); null only when persistence failed. */
  blob: BlobResultRef | null;
  /** Total bytes observed on this stream, including bytes beyond stored cap. */
  totalBytes: number;
  /** true iff output was truncated or blob persistence failed. */
  truncated: boolean;
}

export interface CommandResultSummary {
  cwd: string;                 // "." for worktree root
  timeoutMs: number;           // includes spawn -> tree reaped incl. kill grace
  shell: "cmd.exe" | "sh";
  exitCode: number | null;     // integer only when termination === "exited"
  signal: string | null;       // OS signal name if any
  durationMs: number;          // spawn -> reopen/reap
  timeout: boolean;            // true iff termination === "timed_out"
  termination: "exited" | "timed_out" | "cancelled" | "spawn_failed";
  stdout: CommandStreamSummary;
  stderr: CommandStreamSummary;
}

export interface CommandProgressPayload {
  /** Redacted text chunk, <=2 KiB UTF-8. */
  message: string;
  toolCallId: string;
  channel: "stdout" | "stderr";
  chunkSeq: number;
}

export interface ToolFinishedPayload {
  // ...existing fields unchanged...
  verification: "content_hash" | "read_completed" | "process_exit_observed";
  /**
   * Required non-null and verification "process_exit_observed" for toolName
   * "command"; for other tools the value, if present, must be null and
   * verification must be "content_hash" or "read_completed".
   */
  command?: CommandResultSummary | null;
}

export interface ToolFailedPayload {
  // ...existing fields unchanged...
  /** Command summary for command failures; other toolNames may only send null. */
  command?: CommandResultSummary | null;
}

export interface ToolOutcomeUnknownPayload {
  // ...existing fields unchanged...
  reason: "crash_after_started" | "post_verify_mismatch" | "external_race" | "kill_failed";
  // command evidence: targetPath=cwd; all hashes/temp/preImage null/false
}

export interface ToolExecuteResult {
  // ...existing fields unchanged...
  command?: CommandResultSummary | null;
  // host execute input also gains additive optional signal?: AbortSignal (not wire)
}
```

New `VioletteErrorCode` values: `COMMAND_TIMEOUT`, `COMMAND_CANCELLED`,
`COMMAND_SPAWN_FAILED`.

Exact v2.1 schema deltas are frozen at
`packages/contracts/schemas/v2.1/{common,command,event,errors,ports}.schema.json`
and `index.json` (accepted design copies in `docs/contracts/proposals/v2.1/`); `v2.1` uses const `schemaVersion: "2.1.0"`, rejects
runtime-scoped event types, conditionally requires `command` +
`process_exit_observed` on `tool.finished` for command, and makes
`canonSnapshot.rows` a oneOf of v2/v2.1 event schemas.

---

## 3. Split-lock host/runtime API deltas (CR-01/CR-02)

### 3.1 Tool gateway and two-phase transaction

Frozen wire contracts are unchanged. Host-level `ToolGateway` gains an additive
`signal?: AbortSignal` on execute (as directed), plus a host-composition
two-phase start hook for the split-lock transaction. The host-only interfaces
below are declared in `packages/contracts/src/ports/tool-gateway.ts` (additive
TypeScript types, no wire fields):

```ts
export interface ToolScope {
  commandId: string;
  projectId: string;
  taskId: string;
  runId: string;
  /**
   * Additive host-only run contract version (not a wire field). The gateway
   * uses it for ProposalCore.contractVersion and every tool.* row it emits,
   * never the legacy global CONTRACT_VERSION.
   */
  contractVersion: ContractVersion;
}

export interface ToolExecuteInput extends ToolScope {
  toolCallId: string;
  proposalHash: string;
  /** Additive host-level cancellation signal; not a wire field. */
  signal?: AbortSignal;
}

export interface ToolBeginInput extends ToolScope {
  toolCallId: string;
  proposalHash: string;
}

export type ToolTerminalEvent =
  | { type: "tool.finished"; payload: ToolFinishedPayload }
  | { type: "tool.failed"; payload: ToolFailedPayload }
  | { type: "tool.outcome_unknown"; payload: ToolOutcomeUnknownPayload };

export interface ToolRunOutcome {
  terminal: ToolTerminalEvent;
  result: Omit<ToolExecuteResult, "seq" | "replayed">;
}

export interface CommandProgressSink {
  /** Runtime-owned; bound to (runId, toolCallId, run.contractVersion). */
  publish(chunk: CommandProgressChunk): void;
}

export interface ToolBeginStarted {
  status: "started";
  /** Preflight complete; runtime appends/fsyncs this under lock before release. */
  started: ToolStartedPayload;
  /**
   * Executes OUTSIDE the runtime lock; signal aborts on cancel/timeout.
   * `progress` is runtime-owned and bound to (runId, toolCallId, run version).
   */
  run(signal: AbortSignal, progress?: CommandProgressSink): Promise<ToolRunOutcome>;
}

export interface ToolBeginRejected {
  status: "rejected";
  /** Typed pre-start error; runtime appends tool.failed from approved, no tool.started. */
  error: VioletteError;
  stage: "preflight";
  sideEffectPossible: false;
}

export type ToolBeginResult = ToolBeginStarted | ToolBeginRejected;

export interface ToolGateway {
  propose(...): Promise<ProposalResult>;
  decide(...): Promise<DecisionResult>;
  /** Legacy/host-compatible path; signal is additive and ignored by old hosts. */
  execute(input: ToolExecuteInput): Promise<ToolExecuteResult>;
  /** 2.1.0 host-composition requirement for ALL tools (read/write/edit/command). */
  begin?(input: ToolBeginInput): Promise<ToolBeginResult>;
  reconcile(...): Promise<ReconcileResult>;
}
```

Normative RuntimeCore transaction for **all tools**:

1. Under lock: admit/validate against current run/task state and verify the run
   contract version and proposal/approval binding (thrown approval/proposal
   mismatches remain thrown with no tool event, unchanged 2.0.0 behavior); call
   `begin`.
   - If `begin` returns `{ status: "rejected", error, stage: "preflight",
     sideEffectPossible: false }`: append+fsync `tool.failed` from `approved`
     using the existing error mapping (no `tool.started`, no controller), emit
     any dependent run transition, release the lock, and return the failed
     result. STALE_BASE, PATH_ESCAPE, TARGET_NOT_FILE, and command pre-spawn
     cwd/preflight rejection use this path; spawn failure after started stays
     `stage: "pre_start"`.
   - If `begin` returns `{ status: "started", started, run }`: append+fsync
     `tool.started`, register a per-`(runId, toolCallId)` `AbortController`,
     mark the tool `executing`, release the lock.
2. Outside lock: await `run(controller.signal, progressSink)`; the host
   executes file/command work and checks the signal. For commands the runtime
   supplies a `CommandProgressSink` bound to `(runId, toolCallId,
   run.contractVersion)`; the executor emits redacted `CommandProgressChunk`s
   (`channel`/`chunkSeq`/`message`) and the runtime wraps each into the
   existing `tool.progress` `StreamFrame` (`durable:false`, `schemaVersion =
   run.contractVersion`, payload `{message, toolCallId, channel, chunkSeq}`) and
   publishes it via the existing stream hub. Executor and gateway never
   construct `StreamFrame`s.
3. Under lock: append+fsync `outcome.terminal` exactly once, emit any dependent
   run transition, remove controller/executing marker. No run-work
   `provider.*`/`tool.*`/`run.*` event after a terminal run event, except the
   frozen REC-14 post-terminal `tool.reconciled` for a task-scoped unresolved
   outcome.
4. A host missing `begin` fails closed with `INTERNAL_ERROR` (or implements
   `begin`); there is no lock-held fallback in 2.1.0.

`ToolGateway.execute` remains available for 2.0 compatibility and must pass
`signal` through to the same execution core when it is the entry point.

### 3.2 RuntimeCore API deltas

```ts
export interface RuntimeCore {
  init(): Promise<RuntimeCoreInitResult>;
  startTask(input: {
    objective: string; message: string; commandId?: string;
    contractVersion: ContractVersion; // forwarded from task.start envelope
  }): Promise<unknown>;
  cancel(input: {
    reason?: string | null; commandId?: string;
    contractVersion: ContractVersion; // verified against the existing run
  }): Promise<unknown>;
  propose(input: {
    toolName: ToolName; args: unknown; commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  decide(input: {
    toolCallId: string; proposalHash: string; decision: "approve" | "deny";
    approvalId: string | null; reason: string | null; commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  execute(input: {
    toolCallId: string; proposalHash: string; commandId?: string;
    contractVersion: ContractVersion;
    /** optional external observer; runtime owns the registered controller */
    signal?: AbortSignal;
  }): Promise<unknown>;
  reconcile(input: {
    toolCallId: string; resolution: "applied" | "not_applied";
    decisionId: string; note: string | null; commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  appendSessionSummary(input: {
    summary: string; commandId?: string; contractVersion: ContractVersion;
  }): Promise<unknown>;
  // runState/runId/dispose unchanged
}
```

- Run record stores `contractVersion`; every run-scoped `emit` takes the stored
  version. Runtime-scoped events use `schemaVersion: "2.0.0"` and
  `RuntimeStartedPayload.contractVersion: "2.0.0"`. **Every stream frame**
  (`provider.delta`, `provider.tool_call`, `tool.progress`) is stamped with the
  run's `contractVersion`; `startTurn` and the frame builders receive the run
  version (not global `CONTRACT_VERSION`).
- `contractVersion` is required on `startTask` and on every run-scoped method
  (`propose`, `decide`, `execute`, `reconcile`, `cancel`,
  `appendSessionSummary`); `SidecarServer` supplies `envelope.schemaVersion` for
  all wire commands and direct in-process callers pass the same version.
  Existing-run commands with a version different from the run's version return
  `SCHEMA_VERSION_UNSUPPORTED` before any Canon row/receipt.
- `SidecarServer`'s proposal gate and command handlers validate tool names with
  the addressed run's `contractVersion` and
  `isToolNameForVersion(version, value)` (never legacy `isToolName`): a 2.1.0
  run accepts `command.tool.propose` with `toolName: "command"`; a 2.0.0 run
  rejects it `TOOL_NOT_ALLOWED` with no Canon row.
- `initialize` accepts requested `"2.0.0" | "2.1.0"` (omitted → 2.0.0), records
  it per logical session, and returns that version. `SidecarServer` forwards
  `envelope.schemaVersion` for every command; `client-sdk` accepts the
  negotiated version and defaults to `LATEST_CONTRACT_VERSION` for explicit
  2.1 clients.
- Provider stream parsing (`packages/runtime-core/src/provider/openai-stream.ts`
  and any other parser) parses raw tool names without the legacy `isToolName`
  gate and defers validation to the runtime. Provider turns use
  `toolDefinitionsForRun(run.contractVersion)`; provider `tool_call` names are
  checked against the run allowed set before any `provider.tool_call` frame is
  emitted. A 2.0.0 run rejects `command` without emitting a frame.
- `ToolGateway.propose`/`decide`/`reconcile`/`begin`/`execute` receive
  `ToolScope.contractVersion` from the run record; the gateway uses that version
  for `ProposalCore.contractVersion`, `tool.proposed`/approval/reconcile rows,
  and `ToolExecuteResult` (never global `CONTRACT_VERSION`), so a 2.0.0 run
  keeps 2.0.0 proposal hashes and rows and a 2.1.0 run emits 2.1.0 rows.
- Execution verification and normalization
  (`packages/execution/src/proposal.ts` `verifyStoredProposal`/
  `normalizeArguments` and `gateway.ts`) use the proposal/ToolScope
  `contractVersion`, `isToolNameForVersion`, `isMutatingTool`,
  `requiresBaseContentHash`, and `normalizeCommandCwd`; `command` has
  `baseContentHash: null`, and no execution check compares a proposal against
  the legacy `CONTRACT_VERSION`.
- **Approval rule:** the runtime rejects an approval with `approvedBy:
  "policy"` for `toolName: "command"` with `TOOL_NOT_APPROVED` (details
  `reason: "command_requires_user_approval"`) and leaves the proposal
  unapproved; `AgentLoopOptions.approve` is not invoked for `command` and can
  never auto-approve it (`ToolApprovalOracle`/`AgentLoopOptions.approve` docs
  in `packages/contracts/src/agent.ts` state the hook applies only to
  `write`/`edit` and is never called for `command`). Host and provider
  proposals both follow this rule.
- Recovery of an orphan `command.received` task-start uses the receipt row's
  `schemaVersion` when no `run.started` exists.

### 3.3 Cancellation and timeout rules

- `command.run.cancel` acquires lock → durable `run.cancel_requested` → aborts
  registered tool controller synchronously → releases → waits for tool terminal
  outcome → lock → command receipt → `run.cancelled(stage: "tool")`.
- First durable terminal tool outcome wins; cancel after terminal only
  terminalizes the run; timeout-vs-cancel: actual process terminator selects
  `COMMAND_TIMEOUT` vs `COMMAND_CANCELLED`; user cancel still terminalizes run
  as cancelled.
- Timeout wall-clock covers spawn → tree reaped including bounded ≤5 s kill
  grace.
- Duplicate cancel is idempotent; kill failure emits
  `tool.outcome_unknown(reason: "kill_failed")` (running run blocks; cancelling
  run completes cancelled with unresolved retained).
- **Post-terminal rule:** no run-work `provider.*`, `tool.*`, or `run.*` event
  follows a terminal run event for that run, except the frozen task-safety
  exception: a post-terminal `tool.reconciled` for a task-scoped unresolved
  outcome (REC-14, erratum 2.0.1). Command receipts are completed before
  `run.cancelled`; no command receipt is emitted post-terminal, and
  duplicate/replayed cancels after terminal emit no durable events.
- Tests: preflight rejection before `tool.started`, cancel before start, during
  execute, after exit before terminal, timeout racing cancel, duplicate cancel,
  kill failure, and no run-work `provider.*`/`tool.*`/`run.*` event after
  `run.cancelled` except the REC-14 post-terminal `tool.reconciled` exception.

---

## 4. Command executor port

The command executor is a host-level port used by the `ExecutionGateway`
command branch; it is not exposed over JSON-RPC.

```ts
export interface CommandEventScope {
  projectId: string;
  taskId: string;
  runId: string;
  commandId: string;
  toolCallId: string;
}

export interface CommandBlobWriter {
  /** Must fsync before resolving. Returns content-addressed ref/hash/bytes. */
  put(bytes: Uint8Array): Promise<BlobResultRef>;
}

export interface CommandProgressChunk {
  channel: "stdout" | "stderr";
  chunkSeq: number;
  /** Redacted UTF-8 text, <=2 KiB. Executor emits chunks only; never StreamFrames. */
  message: string;
}

export interface CommandExecutionRequest {
  scope: CommandEventScope;
  /** Host-owned real path of this task's worktree; never from model args. */
  worktreeRoot: string;
  /** Normalized, validated single-line arguments from approved proposal. */
  arguments: NormalizedCommandToolArguments;
  /** Aborted by cancel/timeout; executor kills the whole tree and reaps. */
  signal: AbortSignal;
  /** Task-local content-addressed store for raw stdout/stderr prefixes. */
  blobs: CommandBlobWriter;
  /**
   * Wired by the gateway to the runtime-supplied CommandProgressSink
   * (`run(signal, progressSink)`); best-effort, bounded/redacted by executor.
   */
  onProgress?: (chunk: CommandProgressChunk) => void;
  /** Test-only boundary hooks; production leaves undefined. */
  hooks?: CommandExecutorHooks;
}

export interface CommandExecutorHooks {
  afterStarted?: () => void | Promise<void>;
  afterExitBeforeTerminal?: () => void | Promise<void>;
  beforeKill?: () => void | Promise<void>;
  failKill?: boolean;
}

export interface CommandExecutionOutcome {
  scope: CommandEventScope;
  status: "finished" | "failed" | "outcome_unknown";
  targetPath: string; // normalized cwd
  command: CommandResultSummary | null;
  error: VioletteError | null;
  sideEffectPossible: boolean;
  stage: "preflight" | "pre_start" | "post_start" | null;
  outcomeUnknownReason: "kill_failed" | null;
}

export interface CommandExecutorPort {
  execute(request: CommandExecutionRequest): Promise<CommandExecutionOutcome>;
}
```

**Progress handoff (normative):** the runtime creates a `CommandProgressSink`
bound to `(runId, toolCallId, run.contractVersion)` and passes it to
`beginResult.run(signal, progressSink)`. The gateway wires
`CommandExecutionRequest.onProgress = chunk => progressSink.publish(chunk)`.
The executor emits redacted `CommandProgressChunk`s only; the **runtime** wraps
each chunk into the existing `tool.progress` `StreamFrame` (`durable:false`,
`schemaVersion = run.contractVersion`, payload `{ message, toolCallId, channel,
chunkSeq }`) and publishes it through the existing stream hub. Executor and
gateway never construct `StreamFrame`s.

### 4.1 Executor implementation rules

- **Shell/argv:** resolve Windows `cmd.exe` from
  `%SystemRoot%\System32\cmd.exe`; use `shell:false`, `windowsHide:true`,
  `windowsVerbatimArguments:true`, and one pure `buildWindowsCmdArgv(command)`
  returning exactly the single `/d /s /c "..."` operand in ADR §4.1 (golden
  argv tests and integration fixtures prove the displayed string equals the
  executed operand; fail closed if the path cannot be passed verbatim). POSIX
  `spawn` with `["/bin/sh","-c",command]`, `detached:true`, `shell:false`.
- **cwd/env:** pass resolved directory; recheck inside worktree/directory before
  spawn. Build env from exact allowlist; no `process.env` spread; Windows
  case-insensitive dedupe; `stdin:"ignore"`, stdout/stderr pipes. Security
  wording: **no runtime/provider/automation secrets are placed in the child
  environment**; user files, credential stores, keychains, browser profiles,
  and user-writable PATH entries remain reachable with the user's OS privileges
  (env filtering is not filesystem/credential isolation). Negative env tests
  cover `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, `npm_config_*`,
  `SSH_AUTH_SOCK`, `GPG_AGENT_INFO`, `NODE_OPTIONS`, and Windows case variants.
- **Single-line:** executor receives normalized args already validated; rejects
  control/bidi/CR/LF with `INVALID_PARAMS` defensively.
- **Timeout/cancel:** Job Object / process group; kill tree, bounded ≤5 s grace,
  reap; never return until exit confirmed or kill declared failed.
- **Capture:** drain pipes, store 1 MiB prefix per stream, count `totalBytes`,
  blobs fsynced before returning; progress ≤2 KiB/frame, ≤64 KiB/command.
- **Projection:** `CommandResultSummary` never contains output text. The 4 KiB
  provider projection (in `runtime-core/src/provider/tool-result.ts`) MUST
  include `exitCode`, `termination`, `timeout`, `durationMs`, `signal` when
  present, and redacted bounded stdout/stderr excerpts; summary content-free.
  This projection is what the model sees.
- **Reconciliation:** command has no temp file/hash evidence; never call
  `collectReconciliationEvidence`, `tempPresent`, or `cleanupTempForNotApplied`;
  `targetPath` is cwd evidence only. `hash_evidence` is rejected; user_decision
  only.
- **Status mapping:** any shell exit (including non-zero) → `tool.finished`
  `verification:"process_exit_observed"`, state succeeded, exitCode carries
  status. Only timeouts/cancel/spawn/post-start INTERNAL_ERROR are `tool.failed`;
  kill failure is `tool.outcome_unknown`. `RealToolGateway` must propagate
  `sideEffectPossible`, `stage`, error, and `command` summary (never hard-code
  false/drop summary).

### 4.2 Gateway terminal mapping

| Executor outcome | Durable event | Tool state | Notes |
|---|---|---|---|
| `finished` (any exit code) | `tool.finished` | succeeded | `verification:"process_exit_observed"`, command summary, exitCode set. |
| `failed` + `COMMAND_TIMEOUT` | `tool.failed` | failed | `stage:"post_start"`, `sideEffectPossible:true`, timeout true/timed_out; reaped, so known failed (not unresolved). |
| `failed` + `COMMAND_CANCELLED` | `tool.failed` | failed | `stage:"post_start"`, `sideEffectPossible:true`, cancelled; reaped, so known failed (not unresolved); then `run.cancelled(stage:"tool")`. |
| `failed` + `COMMAND_SPAWN_FAILED` | `tool.failed` | failed | `stage:"pre_start"`, `sideEffectPossible:false`, spawn_failed. |
| `failed` + `INTERNAL_ERROR` (post-start) | `tool.failed` | failed | `stage:"post_start"`, `sideEffectPossible:true`, known summary with null blobs if available; known failed (not unresolved) but never success without stored output. |
| `outcome_unknown` (`kill_failed`) | `tool.outcome_unknown` | outcome_unknown | `reason:"kill_failed"`, null-hash evidence; run.blocked if running; cancelling run completes cancelled with unresolved retained. |

---

## 5. Local proposal presentation port (trust boundary)

```ts
export interface CommandProposalDetail {
  taskId: string;
  toolCallId: string;
  proposalHash: string;
  toolName: "command";
  contractVersion: "2.1.0";
  normalizedArguments: NormalizedCommandToolArguments;
  baseContentHash: null;
  createdAt: string;
}

export interface CommandProposalReader {
  /**
   * Backend-only; trusted selected-task session supplies sessionTaskId.
   * Validates proposalRef as SHA-256; reads only that task's blob store;
   * recomputes canonical hash and verifies scope/hash; never searches another
   * task; never exposed via JSON-RPC/Automation.
   */
  readCommandProposal(input: {
    sessionTaskId: string;
    toolCallId: string;
    proposalRef: string;
    expectedProposalHash: string;
  }): Promise<
    | { ok: true; detail: CommandProposalDetail; proposalRef: string }
    | { ok: false; error: { code: "PROPOSAL_NOT_FOUND" | "PROPOSAL_HASH_MISMATCH" | "PATH_ESCAPE"; message: string } }
  >;
}
```

The renderer receives verified detail through the trusted backend/UI bridge.
The proposal blob is local and sensitive (exact command may contain secrets);
Automation API/wire never returns it.

---

## 6. UI view models

```ts
export type CommandShell = "cmd.exe" | "sh";

export const COMMAND_RISK_NOTICE =
  "Runs with your OS user privileges inside the task worktree. No sandbox: it can read, change, or delete files anywhere you can (including outside this worktree) and use your network. It has no TTY or stdin. No CPU/memory/disk/fork quotas: a command can exhaust machine resources until you stop it or the timeout fires. Only approve if you understand it.";

export interface CommandApprovalCardView {
  taskId: string;
  toolCallId: string;
  proposalHash: string;
  toolName: "command";
  command: string;          // exact single-line string from verified blob; no truncation
  cwd: string;              // "." or normalized project-relative
  resolvedCwd: string;      // absolute path inside worktree, local display only
  shell: CommandShell;
  timeoutMs: number;
  riskNotice: string;
  expiresAt: null;
  baseContentHash: null;
  proposalIntegrity: "verified" | "missing" | "hash_mismatch";
  canDecide: boolean;
  disabledReason: string | null;
}

export type CommandBadge =
  | "truncated" | "timed_out" | "cancelled"
  | "outcome_unknown" | "redacted" | "projection_truncated";

export interface CommandTranscriptView {
  taskId: string;
  toolCallId: string;
  runId: string;
  phase: ToolState;
  command: string | null;   // from local proposal blob, null if unavailable
  cwd: string;
  timeoutMs: number | null;
  shell: CommandShell | null;
  exitCode: number | null;
  durationMs: number | null;
  timeout: boolean;
  termination: CommandResultSummary["termination"] | null;
  statusLabel: string;      // "Exited 0", "Exited 1", "Timed out", "Cancelled", "Outcome unknown"
  badges: readonly CommandBadge[];
  stdoutExcerpt: string | null; // <=8 KiB UTF-8, redacted, local ephemeral
  stderrExcerpt: string | null;
  outputTruncated: boolean;
  outputRedacted: boolean;
  projection: import("@violette/contracts").ToolResultProjectedPayload | null;
  approval: { proposalHash: string; approvalId: string | null; approvedBy: "user" | null } | null;
  reconciliation: CommandReconciliationView | null;
}

export interface CommandReconciliationView {
  required: true;
  toolCallId: string;
  proposalHash: string;
  cwd: string;
  reason: "crash_after_started" | "kill_failed" | "post_verify_mismatch" | "external_race";
  evidence: import("@violette/contracts").ReconciliationEvidence; // hashes null, temp false
  hashEvidenceApplicable: false;
  resolution: "applied" | "not_applied" | null;
  decidedBy: "user" | null;
  decisionId: string | null;
  taskBlocked: boolean;
}
```

### 6.1 Rendering rules

- Approval: exact single-line command in a scrollable monospace block with
  `white-space: pre-wrap`; no truncation/HTML/markdown. Show resolved cwd,
  shell, timeout, risk notice, proposal hash, `base: not applicable`. Approve
  disabled on integrity failure. No allow/remember/retry/terminal actions.
- Transcript: non-zero exit shows `Exited <code>` (never “committed”/success);
  show duration, timeout/cancel/truncated/redacted/outcome_unknown badges,
  separate redacted excerpts. Output excerpts loaded from local blobs and
  redacted before display; no raw-output viewer.
- Cancellation: Stop → “Cancelling…” → `Cancelled (COMMAND_CANCELLED)` or
  `Outcome unknown` if kill failure; never claim stopped on unknown.
- Reconciliation: show no-auto-retry and hash evidence not applicable; user
  chooses “Mark effects occurred” or “Mark no effects”, confirms, note optional,
  UI generates decisionId. Task mutating controls disabled while unresolved;
  reads remain available; terminal-run unresolved command remains reconcilable.
- No retry affordance.

---

## 7. Host/Automation constraints

- No new Automation API protocol method and no command-execution shell through
  Automation/renderer/MCP/preview/terminal. Read-only Automation never exposes
  execution; E2E decide/execute controls act only on existing proposals under
  the same approval flow.
- Automation responses expose sanitized metadata only: no command text, raw
  output, proposal blob, or secret values.
- `client-sdk` initialize negotiation: the app always negotiates
  `LATEST_CONTRACT_VERSION` (2.1.0); explicit 2.0.0 initialization is for
  frozen 2.0.0 compatibility clients. Accept the returned negotiated version;
  2.0.0 clients against 2.1 sidecars get 2.0.0.
- Mixed-version subscriptions are unsupported in v0.5.0: a 2.0.0 session stays
  on 2.0.0 runs and sees only 2.0.0 rows; receiving a 2.1.0 row on a 2.0.0
  session is out of contract (current shell fails closed through its
  unsupported-version path; no typed protocol error or reinitialize promise).
- Existing 2.0.0 conformance/compile suites remain unchanged and pass against
  the 2.1.0 runtime for 2.0.0 runs; new `packages/conformance-2.1/` suite has
  its own scenario-count gate; Compile format/provenance stay `2.0.0` (the
  compiler uses a compile-format-local `2.0.0` constant, byte-identical output,
  tests unchanged).

---

## 8. Compatibility and verification notes

- Use the run's contract version for every row/proposal in that run; legacy
  constants remain 2.0.0 for existing code/tests.
- Do not edit `packages/contracts/schemas/v2/**`; `packages/contracts/schemas/v2.1/` is frozen from accepted design copies in `docs/contracts/proposals/v2.1/`.
- Keep `ProposalCore` shape; command uses `baseContentHash: null`.
- Keep `CommandResultSummary` free of output text; null blob only on persistence
  failure.
- Redaction table is shared/heuristic; expand it in one place and test known
  shapes (incl. proxies/npm/agent env in negative env tests).
- New 2.1 tests: CMD-V01..V16 in ADR §6.2, including preflight rejection before
  `tool.started`, split-lock cancel matrix, timeout race/duplicate/kill failure,
  no post-terminal run-work event (REC-14 `tool.reconciled` exception only),
  non-zero exit semantics, blob persistence failure, runtime-built
  `tool.progress` frames with run-version stamping, quoting/control chars, env
  variants, task disk metric/retention including command blobs, mixed snapshot
  + Compile of a branch with one 2.0.0 and one 2.1.0 row, strict v2.1 schema
  probes, and frozen 2.0.0 suite compatibility. Real-path checks: command
  propose through JSON-RPC accepted for 2.1.0 and rejected for 2.0.0;
  provider/execution versioned gates accept 2.1.0 command and reject 2.0.0.
