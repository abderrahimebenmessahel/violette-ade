# Command Tool Interface (v0.5.0 Design)

- **Status:** Binding interface design for contract `2.1.0`; design only, not
  implementation authorization.
- **Baseline:** `walking-skeleton-v0.4.0` (`main` `2916cf6`; product `6972680`).
- **Companion documents:**
  [ADR-0006](../adr/ADR-0006-agent-command-execution.md),
  [CONTRACT_2_1_0_PROPOSAL](../contracts/CONTRACT_2_1_0_PROPOSAL.md).
- **Scope:** host-level command executor port, contract result shapes, local
  proposal reader, and UI view models. None of the host-local ports below is a
  new JSON-RPC method or a second runtime wire.

The tool name is `command`. It is mutating and requires explicit user approval
under `mutations_only`. It runs with the user's OS privileges inside the task
worktree and is **not sandboxed**.

---

## 1. Contract constants and arguments

```ts
// @novaade/contracts (2.1.0)

export type ToolName = "read" | "write" | "edit" | "command";

export const TOOL_NAMES: readonly ToolName[] = ["read", "write", "edit", "command"];
export const MUTATING_TOOL_NAMES: readonly ToolName[] = ["write", "edit", "command"];

export const COMMAND_DEFAULT_TIMEOUT_MS = 120_000;
export const COMMAND_MIN_TIMEOUT_MS = 1_000;
export const COMMAND_MAX_TIMEOUT_MS = 600_000;
export const COMMAND_MAX_COMMAND_BYTES = 8 * 1024;
export const COMMAND_MAX_CWD_CHARS = 1024;
export const COMMAND_OUTPUT_STORE_MAX_BYTES = 1024 * 1024; // per stream
export const COMMAND_STREAM_MAX_BYTES = 64 * 1024;         // per command, ephemeral
export const COMMAND_PROGRESS_FRAME_MAX_BYTES = 2 * 1024;  // per frame
export const COMMAND_UI_EXCERPT_MAX_BYTES = 8 * 1024;      // per stream, local UI

/** Provider/model-facing arguments. Unknown properties are rejected. */
export interface CommandToolArguments {
  /** Exact command line passed to the fixed shell. Never trimmed or rewritten. */
  command: string;
  /** Project-relative directory inside the task worktree. Omit or "." for root. */
  cwd?: string;
  /** Wall-clock timeout; defaults to 120_000, range 1_000..600_000. */
  timeoutMs?: number;
}

/** Effective arguments stored in the proposal blob and hashed in ProposalCore. */
export interface NormalizedCommandToolArguments {
  command: string;
  cwd: string;       // "." or normalized project-relative POSIX path
  timeoutMs: number; // integer in 1_000..600_000
}

export function normalizeCommandCwd(input: string): string;
// "." -> "."; otherwise same rules as normalizeProjectPath, plus a realpath
// directory/inside-worktree check in the execution path guard.

export function isMutatingTool(value: unknown): value is ToolName;
// true for "write" | "edit" | "command"

export function requiresBaseContentHash(value: unknown): value is "write" | "edit";
// command is mutating but has baseContentHash: null
```

`commandToolArguments` JSON Schema (v2.1):

```json
{
  "type": "object",
  "required": ["command"],
  "properties": {
    "command": { "type": "string", "minLength": 1, "maxLength": 8192 },
    "cwd": { "type": "string", "minLength": 1, "maxLength": 1024 },
    "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 600000 }
  },
  "additionalProperties": false
}
```

The runtime additionally enforces the 8 KiB UTF-8 byte limit and rejects NUL in
`command`. `ProposalCore` for `command` uses the run's contract version
(`"2.0.0"` or `"2.1.0"`), `toolName: "command"`, normalized arguments, and
`baseContentHash: null`. `tool.proposed.targetPath` is the normalized `cwd`.

---

## 2. Result shapes added to the contract

```ts
import type { BlobResultRef, NovaError, ToolName, ToolState } from "@novaade/contracts";

export interface CommandStreamSummary {
  /** Content-addressed exact stored bytes (first <= 1 MiB). */
  blob: BlobResultRef; // { ref, bytes, hash }
  /** Total bytes observed on this stream, including bytes beyond the stored cap. */
  totalBytes: number;
  /** true iff totalBytes > blob.bytes. */
  truncated: boolean;
}

export interface CommandResultSummary {
  /** Normalized project-relative cwd ("." for worktree root). */
  cwd: string;
  /** Effective timeout bound into the proposal. */
  timeoutMs: number;
  shell: "cmd.exe" | "sh";
  /** Integer only when termination === "exited"; otherwise null. */
  exitCode: number | null;
  /** OS-reported signal name when any, otherwise null. */
  signal: string | null;
  /** Spawn-to-reap duration in milliseconds. */
  durationMs: number;
  /** true iff termination === "timed_out". */
  timeout: boolean;
  termination: "exited" | "timed_out" | "cancelled" | "spawn_failed";
  stdout: CommandStreamSummary;
  stderr: CommandStreamSummary;
}

export interface CommandProgressPayload {
  /** Redacted text chunk, <= 2 KiB UTF-8. */
  message: string;
  toolCallId: string;
  channel: "stdout" | "stderr";
  chunkSeq: number;
}
```

Contract payload changes (all optional / command-only):

```ts
export interface ToolFinishedPayload {
  // ...existing fields unchanged...
  verification: "content_hash" | "read_completed" | "process_exit_observed";
  /** Present and non-null for toolName "command"; absent for existing tools. */
  command?: CommandResultSummary | null;
}

export interface ToolFailedPayload {
  // ...existing fields unchanged...
  /** Present for command timeout/cancel/spawn failures; null when unavailable. */
  command?: CommandResultSummary | null;
}

export interface ToolOutcomeUnknownPayload {
  // ...existing fields unchanged...
  reason: "crash_after_started" | "post_verify_mismatch" | "external_race" | "kill_failed";
  // For command: evidence.targetPath = cwd; all hashes/temp/preImage are null/false.
}

export interface ToolExecuteResult {
  // ...existing fields unchanged...
  /** Present for command execution results; null/absent otherwise. */
  command?: CommandResultSummary | null;
}

export interface StreamFrame {
  // ...existing fields...
  type: "provider.delta" | "tool.progress" | "provider.tool_call";
  durable: false;
  payload:
    | { text: string }
    | { message: string }
    | CommandProgressPayload
    | { providerToolCallId: string; toolName: ToolName; argumentsBytes: number };
}
```

New `NovaErrorCode` values:

```ts
type CommandErrorCode = "COMMAND_TIMEOUT" | "COMMAND_CANCELLED" | "COMMAND_SPAWN_FAILED";
```

`tool.finished` for a command always carries `verification:
"process_exit_observed"` and a non-null `command` summary. `tool.failed` carries
the typed error and, when a process attempt occurred, a `command` summary.
`tool.outcome_unknown` carries `reason: "crash_after_started"` or
`"kill_failed"` with null file-hash evidence.

---

## 3. Command tool port

The command executor is a host-level port used by the existing
`ExecutionGateway` branch for `toolName === "command"`. It is not exposed over
JSON-RPC.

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
  /** Redacted, UTF-8-safe text, <= 2 KiB. */
  message: string;
}

export interface CommandExecutionRequest {
  scope: CommandEventScope;
  /** Host-owned real path of this task's worktree. Never from model args. */
  worktreeRoot: string;
  /** Normalized, validated arguments from the approved proposal. */
  arguments: NormalizedCommandToolArguments;
  /** Aborted by command.run.cancel / timeout; executor kills the whole tree. */
  signal: AbortSignal;
  /** Task-local content-addressed store for raw stdout/stderr prefixes. */
  blobs: CommandBlobWriter;
  /** Best-effort ephemeral streaming; bounded by the executor. */
  onProgress?: (chunk: CommandProgressChunk) => void;
  /** Optional test-only boundary hooks; production leaves undefined. */
  hooks?: CommandExecutorHooks;
}

export interface CommandExecutorHooks {
  afterStarted?: () => void | Promise<void>;
  afterExitBeforeTerminal?: () => void | Promise<void>;
  beforeKill?: () => void | Promise<void>;
  failKill?: boolean;
}

export type CommandExecutionStatus = "finished" | "failed" | "outcome_unknown";

export interface CommandExecutionOutcome {
  scope: CommandEventScope;
  status: CommandExecutionStatus;
  /** Normalized cwd, matching tool.proposed.targetPath. */
  targetPath: string;
  /** Null only if the failure happened before a CommandResultSummary existed. */
  command: CommandResultSummary | null;
  error: NovaError | null;
  /** True for timeout/cancel/post-start failures; false for spawn/cwd preflight. */
  sideEffectPossible: boolean;
  /** Failure stage from the existing gateway vocabulary. */
  stage: "preflight" | "pre_start" | "post_start" | null;
  /** Set only when status === "outcome_unknown" and reason is command-specific. */
  outcomeUnknownReason: "kill_failed" | null;
}

export interface CommandExecutorPort {
  /**
   * Executes exactly one approved command. Never retries.
   * Appends no Canon rows itself; the gateway/runtime persists tool.started
   * before calling spawn and tool.finished/tool.failed/tool.outcome_unknown
   * after this returns.
   */
  execute(request: CommandExecutionRequest): Promise<CommandExecutionOutcome>;
}
```

### 3.1 Gateway/runtime obligations

1. **Before execute:** verify proposal scope/hash, exact `(toolCallId,
   proposalHash)` approval, `approvedBy: "user"` for `command`, run version
   `2.1.0` (command is unavailable in a 2.0.0 run), cwd realpath inside
   `worktreeRoot`, and directory type.
2. **Start:** append/fsync `tool.started` (`targetPath: cwd`, null file hashes,
   existing `raceDoctrine`) **before** spawning. Crash before start is
   `tool.aborted(crashed_before_start)`; crash after start is
   `tool.outcome_unknown(crash_after_started)`.
3. **Execute:** call `CommandExecutorPort.execute` once. Pass the persisted
   `commandId`, `toolCallId`, run scope, and host-owned worktree root.
4. **Terminal mapping:**

| Executor outcome | Durable event | Tool state | Notes |
|---|---|---|---|
| `status: "finished"` (any exit code) | `tool.finished` | succeeded | `verification: "process_exit_observed"`, `command` summary, `command.exitCode` set. |
| `status: "failed"` + `COMMAND_TIMEOUT` | `tool.failed` | failed | `stage: "post_start"`, `sideEffectPossible: true`, `command.timeout: true`, `termination: "timed_out"`. |
| `status: "failed"` + `COMMAND_CANCELLED` | `tool.failed` | failed | `stage: "post_start"`, `sideEffectPossible: true`, `termination: "cancelled"`. Then `run.cancelled(stage: "tool")`. |
| `status: "failed"` + `COMMAND_SPAWN_FAILED` | `tool.failed` | failed | `stage: "pre_start"`, `sideEffectPossible: false`, `termination: "spawn_failed"`. |
| `status: "failed"` + `INTERNAL_ERROR` (e.g. blob persistence) | `tool.failed` | failed | `stage: "post_start"`, `sideEffectPossible: true`, `command: null`; never success without stored output. |
| `status: "outcome_unknown"` (`kill_failed`) | `tool.outcome_unknown` | outcome_unknown | `reason: "kill_failed"`, null-hash evidence. A `running` run becomes `run.blocked`; a `cancelling` run completes `run.cancelled` with the unresolved outcome retained task-scoped (RUN-15). |

5. **Result projection:** after terminal event, build the existing bounded
   redacted `tool.result_projected` metadata. For command, `original` is a
   deterministic UTF-8 text built from exit metadata plus stored stdout/stderr
   (decoded with replacement); `originalHash`/`originalBytes` describe that
   unredacted text, and `content` is redacted and truncated to 4 KiB total.
   `summary` is content-free (for example `command succeeded: 4096 -> 4096
   bytes`).
6. **Reconcile:** for command, accept only `mode: "user_decision"` with
   non-empty `decisionId`; ignore/refuse hash-evidence reconciliation. A
   terminal run's unresolved command remains reconcilable while the task has
   unresolved outcomes.

### 3.2 Executor implementation rules (normative behavior)

- **Shell:** Windows `cmd.exe /d /s /c` resolved from the system root; POSIX
  `/bin/sh -c`. Direct spawn with `shell: false`, `windowsHide: true`; no user
  profile/rc/AutoRun.
- **cwd:** pass the resolved real directory to spawn. Re-check inside worktree
  and directory before spawn. Never prepend `cd` to the command string.
- **Env:** construct a fresh environment from the exact allowlist in ADR-0006
  §4.1. Never spread `process.env` wholesale. On Windows, normalize names
  case-insensitively and avoid duplicates. `stdin: "ignore"`,
  `stdout/stderr: "pipe"`.
- **Timeout/cancel:** create the Job Object / process group immediately; close
  or kill the tree and reap on timeout, cancellation, or normal shell exit.
  Do not return until exit is confirmed or the kill is declared failed. A kill
  failure returns `outcome_unknown` with `kill_failed`, never success/cancel.
- **Capture:** drain both pipes continuously so the child cannot block. Keep at
  most the first 1 MiB per stream in memory/storage; count all bytes. Write each
  stored prefix to `blobs.put` (fsynced) before returning. Emit progress chunks
  line-buffered, redacted, ≤ 2 KiB UTF-8 per frame, ≤ 64 KiB total per command.
- **Redaction:** redact progress, UI excerpts, and provider projection with the
  shared secret-shape table. Raw blobs are exact/unredacted and local-only.
- **No shell to user:** no caller outside the runtime/gateway may invoke this
  port; it is not an automation or renderer API.

---

## 4. Local proposal presentation port

The approval UI must show the exact command without putting it in Canon. The
authoritative command is the local proposal blob referenced by
`tool.proposed.proposalRef`.

```ts
export interface CommandProposalDetail {
  taskId: string;
  toolCallId: string;
  proposalHash: string;
  toolName: "command";
  contractVersion: "2.1.0";
  normalizedArguments: NormalizedCommandToolArguments; // command, cwd, timeoutMs
  baseContentHash: null;
  createdAt: string;
}

export interface CommandProposalReader {
  /**
   * Host-local read of the task's own proposal blob. Recompute canonical JSON
   * hash, verify taskId/toolCallId/toolName/scope, and reject mismatches.
   * Never searches another task's storage. Not a runtime RPC method.
   */
  readCommandProposal(input: {
    taskId: string;
    toolCallId: string;
    proposalRef: string;
    expectedProposalHash: string;
  }): Promise<
    | { ok: true; detail: CommandProposalDetail; proposalRef: string }
    | { ok: false; error: { code: "PROPOSAL_NOT_FOUND" | "PROPOSAL_HASH_MISMATCH" | "PATH_ESCAPE"; message: string } }
  >;
}
```

The renderer receives this through the trusted backend/UI bridge (not from a
runtime event payload). The proposal blob stays local to the task blob store,
is treated as sensitive because the command may contain secrets, and is never
copied into Canon, logs, notifications, or Automation responses.

---

## 5. UI view models

```ts
export type CommandShell = "cmd.exe" | "sh";

export const COMMAND_RISK_NOTICE =
  "Runs with your OS user privileges inside the task worktree. No sandbox: it can read, change, or delete files anywhere you can (including outside this worktree) and use your network. It has no TTY or stdin; interactive commands may hang until the timeout. Only approve if you understand it.";

export interface CommandApprovalCardView {
  taskId: string;
  toolCallId: string;
  proposalHash: string;
  toolName: "command";
  /** Exact command string from verified local proposal blob; no truncation. */
  command: string;
  /** normalized project-relative cwd ("." for root). */
  cwd: string;
  /** Absolute path inside the worktree, local display only. */
  resolvedCwd: string;
  shell: CommandShell;
  timeoutMs: number;
  riskNotice: string;
  expiresAt: null;
  baseContentHash: null;
  proposalIntegrity: "verified" | "missing" | "hash_mismatch";
  canDecide: boolean;
  disabledReason: string | null; // e.g. "proposal unavailable or hash mismatch"
}

export type CommandBadge =
  | "truncated"
  | "timed_out"
  | "cancelled"
  | "outcome_unknown"
  | "redacted"
  | "projection_truncated";

export interface CommandTranscriptView {
  taskId: string;
  toolCallId: string;
  runId: string;
  /** Existing ToolState mapping; command "succeeded" means process exited. */
  phase: ToolState;
  /** Exact command from local proposal blob, or null if unavailable. */
  command: string | null;
  cwd: string;
  timeoutMs: number | null;
  shell: CommandShell | null;
  exitCode: number | null;
  durationMs: number | null;
  timeout: boolean;
  termination: CommandResultSummary["termination"] | null;
  /** Human label: "Exited 0", "Exited 1", "Timed out", "Cancelled", "Outcome unknown", etc. */
  statusLabel: string;
  badges: readonly CommandBadge[];
  /** Bounded (<= 8 KiB UTF-8), redacted, ephemeral excerpts from local blobs. */
  stdoutExcerpt: string | null;
  stderrExcerpt: string | null;
  outputTruncated: boolean;
  outputRedacted: boolean;
  /** Durable projection metadata only; content is never in Canon. */
  projection: import("@novaade/contracts").ToolResultProjectedPayload | null;
  approval: {
    proposalHash: string;
    approvalId: string | null;
    approvedBy: "user" | null;
  } | null;
  reconciliation: CommandReconciliationView | null;
}

export interface CommandReconciliationView {
  required: true;
  toolCallId: string;
  proposalHash: string;
  cwd: string;
  reason: "crash_after_started" | "kill_failed" | "post_verify_mismatch" | "external_race";
  /** All file-hash fields are null/false and must be labelled not applicable. */
  evidence: import("@novaade/contracts").ReconciliationEvidence;
  hashEvidenceApplicable: false;
  resolution: "applied" | "not_applied" | null;
  decidedBy: "user" | null;
  decisionId: string | null;
  taskBlocked: boolean;
}
```

### 5.1 Approval card rendering rules

- Show the exact command in a scrollable monospace block with
  `white-space: pre-wrap`; never truncate, ellipsize, syntax-highlight with HTML
  injection, or interpret markup. Leading/trailing whitespace and newlines are
  visible.
- Show `resolvedCwd` only as local display context; the durable target is the
  normalized relative `cwd`.
- Approve/Deny send `command.tool.decide` with the displayed `toolCallId` and
  `proposalHash`. If the host binding check fails, show `APPROVAL_MISMATCH` and
  send nothing.
- While `proposalIntegrity !== "verified"` or `canDecide === false`, Approve is
  disabled; no fallback to a shorter summary.
- No “always allow”, “remember”, “retry”, or “run in terminal” actions.

### 5.2 Transcript rendering rules

- Exit code/duration: show `Exited <code>` and `<duration> ms`; non-zero exit is
  not an unknown outcome.
- Badges: `timed_out` when `timeout`; `cancelled` when `termination:
  "cancelled"`; `truncated` when either stream truncated; `redacted` when
  projection/UI redaction occurred; `projection_truncated` when the 4 KiB
  projection was truncated; `outcome_unknown` when the tool is parked.
- Output excerpts are loaded from local blobs and redacted before rendering;
  label them “local excerpt; raw output is stored only in the task’s local
  blob store.” No raw-output viewer in v0.5.0.
- If the exact command is unavailable (proposal blob missing/corrupt), show
  metadata plus “command text unavailable (proposal blob missing)”; do not
  reconstruct it from logs.
- Cancellation: show “Cancelling…” after Stop; if `COMMAND_CANCELLED` arrives,
  show cancelled; if `kill_failed`/`outcome_unknown` arrives, show outcome
  unknown and the reconciliation action, never cancelled.
- Reconciliation: show the no-auto-retry notice, `hashEvidenceApplicable:
  false`, and two explicit actions:
  - “Mark effects occurred” → `command.tool.reconcile` with `resolution:
    "applied"`;
  - “Mark no effects” → `resolution: "not_applied"`.
  Both require a confirmation step and generate a non-empty `decisionId`; the
  optional note is user-entered. No retry button is offered.
- Task-level unresolved banner: mutating actions (`write`, `edit`, `command`)
  are disabled while the task has unresolved outcomes; reads remain available;
  a terminal run’s unresolved command remains reconcilable from history.

---

## 6. Host/Automation constraints

- The command tool adds **no** Automation API protocol method. Existing
  `decideTool` / `executeTool` E2E controls can act only on a proposal already
  created by the agent/runtime and still require a decision; `getTask`,
  `getRun`, `listEvents`, and `getReview` expose sanitized metadata only (no
  command text, raw output, or secret values).
- Read-only Automation never offers execution; no general shell is exposed to
  automation, renderer, MCP, or preview surfaces.
- The user terminal escape hatch remains the ADR-0004 host-only UI operation,
  not the `command` tool and not reachable by the model.

---

## 7. Compatibility notes for implementers

- Use the **run's** contract version for every row and proposal in that run.
  A 2.0.0 run uses `CONTRACT_VERSION` legacy value `"2.0.0"` and the v2 schema
  set; a 2.1.0 run uses `"2.1.0"` and the v2.1 schema set.
- `RuntimeStartedPayload.contractVersion` stays `"2.0.0"`; do not change the
  v2 runtime-scoped event shape.
- Do not edit `packages/contracts/schemas/v2/**`; add `schemas/v2.1/**`.
- Keep `ProposalCore` shape unchanged. `command` uses `baseContentHash: null`;
  do not put a synthetic base hash on it.
- Keep `CommandResultSummary` free of output text; raw bytes live only behind
  `blob` refs in the task-local blob store.
- The regex-based redaction table is heuristic and shared; expand it in one
  place and test the known shapes, without claiming complete secret detection.
