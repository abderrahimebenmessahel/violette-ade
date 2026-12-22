# Contract 2.1.0 Proposal — Agent Command Execution

- **Status:** Proposal for an additive wire contract `2.1.0`. **Design only**; not
  frozen, not implemented, and not an authorization to change frozen 2.0.0
  artifacts.
- **Baseline:** `walking-skeleton-v0.4.0` (`main` `2916cf6`; product source
  `6972680`); frozen contract `2.0.0` at tag `contracts-v2.0.0` (`1185dda`).
- **Unchanged:** RPC protocol `2.0`; Canon format `2.0.0`; existing event and
  command catalogs; `schemas/v2/**` bytes.
- **Companion documents:**
  [ADR-0006](../adr/ADR-0006-agent-command-execution.md),
  [COMMAND_TOOL_INTERFACE](../integration/COMMAND_TOOL_INTERFACE.md).

This proposal adds the agent-triggered `command` tool to NOVAADE. It reuses the
existing `tool.*` lifecycle and ephemeral `tool.progress` stream frames. It adds
no new command type, event type, JSON-RPC method, RPC protocol version, or Canon
framing change.

---

## 1. Versioning and compatibility model

### 1.1 Two frozen schema sets

| Artifact | Version | Rule |
|---|---|---|
| `packages/contracts/schemas/v2/**` | `2.0.0` | **Byte-identical, never edited.** Still validates exactly the 2.0.0 documents. `schemas/v2/index.json` SHA-256 remains `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c` (freeze digest). |
| `packages/contracts/schemas/v2.1/**` | `2.1.0` | New schema set (six schema files + `index.json`). Validates 2.1.0 commands/events/ports and includes `command`. |
| `packages/contracts/schemas/v1/**` | historical | Untouched; never read. |

A 2.1.0 validator selects the schema set from the envelope `schemaVersion`:

- `"2.0.0"` → validate with `schemas/v2/` and execute 2.0.0 semantics.
- `"2.1.0"` → validate with `schemas/v2.1/` and execute 2.1.0 semantics.
- anything else → `SCHEMA_VERSION_UNSUPPORTED` (`ENV-2`).

No schema is loosened to “accept both”; version honesty is enforced by choosing
the matching frozen set. Stream frames follow the same rule.

### 1.2 Run-scoped contract version

Version is selected when a run starts and is immutable for that run:

| Trigger | Run version | Behavior |
|---|---|---|
| `command.task.start` envelope `schemaVersion: "2.0.0"` | `2.0.0` | Legacy tool surface (`read`/`write`/`edit`). All run-scoped events use `schemaVersion: "2.0.0"`. Proposals use `ProposalCore.contractVersion: "2.0.0"` and the exact v0.4.0 proposal-hash inputs. `command` is not offered to the provider and is rejected with `TOOL_NOT_ALLOWED` if proposed. |
| `command.task.start` envelope `schemaVersion: "2.1.0"` | `2.1.0` | Tool surface adds `command`. All run-scoped events use `schemaVersion: "2.1.0"`. Proposals use `ProposalCore.contractVersion: "2.1.0"`. |

Binding rules:

- The `run.started` event carries the run's `schemaVersion`; replay derives the
  run version from it. No new `RunPolicy` field is required.
- Every command targeting an existing run (`command.tool.propose`,
  `command.tool.decide`, `command.tool.execute`, `command.tool.reconcile`,
  `command.run.cancel`, `command.session.note`) MUST carry the addressed run's
  `schemaVersion`. A mismatch is `SCHEMA_VERSION_UNSUPPORTED` and writes no row.
- A 2.0.0 run never emits a 2.1.0 row. A 2.1.0 run emits only 2.1.0 rows
  (including its `tool.*`, `run.*`, `provider.*`, `session.*`, and command
  receipt rows).
- Runtime-scoped events (`runtime.started`, `runtime.restarted`,
  `canon.repaired`, `canon.lease_broken`) remain 2.0.0-schema events so a 2.0.0
  peer can attach to a 2.1.0 sidecar. `RuntimeStartedPayload.contractVersion`
  remains `"2.0.0"` (the v2 schema requires that const); 2.1.0 capability is
  reported by `initialize` and appears only in 2.1.0 runs.
- `command.task.start` receipts (`command.received` / `command.completed`,
  whose envelope `runId` is null) use the new run's version.
- Sequential runs on one Canon branch may therefore contain 2.0.0 rows followed
  by 2.1.0 rows. The 2.1.0 Canon verifier accepts both sets; a 2.0.0 verifier
  rejects 2.1.0 rows with `SCHEMA_VERSION_UNSUPPORTED`.

### 1.3 JSON-RPC initialize

- RPC protocol version remains **`2.0`**; no methods are added or changed.
- `novaade/initialize` accepts `contractVersion: "2.0.0" | "2.1.0"` and returns
  the requested version. Omitted means `"2.0.0"` (conservative legacy default).
- An unsupported requested version returns `SCHEMA_VERSION_UNSUPPORTED`.
- A 2.0.0 client sending a 2.0.0 task start gets a 2.0.0 run and can operate
  unchanged against a 2.1.0 sidecar. A 2.1.0 client sends 2.1.0 to obtain a
  2.1.0 run. A 2.0.0 peer that receives a 2.1.0 row rejects it typedly; that
  peer is receiving the new contract/tool and is outside the “never receives”
  compatibility promise.

**Compatibility conclusion:** 2.1.0 is additive-safe for 2.0.0 peers that stay
on 2.0.0 runs, provided §1.2 is enforced and `schemas/v2/**` is not edited.

---

## 2. Tool catalog and argument schema

### 2.1 TypeScript catalog delta

```ts
export type ToolName = "read" | "write" | "edit" | "command";
export const TOOL_NAMES: readonly ToolName[] = ["read", "write", "edit", "command"];
export const MUTATING_TOOL_NAMES: readonly ToolName[] = ["write", "edit", "command"];

export function isToolName(value: unknown): value is ToolName;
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
```

`bash`, `shell`, `exec`, and every other name remain `TOOL_NOT_ALLOWED`.

### 2.2 Argument schema (`common.schema.json` v2.1)

```json
"commandToolArguments": {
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

- `command` is exact UTF-8 text; runtime additionally enforces ≤ 8,192 UTF-8
  bytes and rejects NUL. It is never trimmed or normalized.
- `cwd` is optional. Omitted or `"."` means the task worktree root and is stored
  as `"."`. Otherwise it is normalized to project-relative POSIX form using the
  existing path rules (no absolute/drive/UNC/`..`/control chars), and must be a
  directory whose real path is inside the task worktree. New helper:
  `normalizeCommandCwd(input: string): string`.
- `timeoutMs` defaults to `120000`; normalized arguments always contain all
  three fields: `{ command, cwd, timeoutMs }`.

`TOOL_DEFINITIONS` adds:

```json
{
  "name": "command",
  "description": "Run a non-interactive OS command with your user privileges in this task's worktree. Requires explicit user approval. No sandbox; no TTY/stdin; output is bounded; not for long-lived servers.",
  "parameters": { "$ref": "commandToolArguments" }
}
```

(The provider-facing `parameters` object is the command argument schema above,
without `$ref` preserved.)

### 2.3 Proposal hash and base hash

`ProposalCore` shape is unchanged. For command:

```text
contractVersion = run contract version ("2.1.0" for a 2.1.0 run)
toolName        = "command"
arguments       = { command, cwd, timeoutMs }   // normalized effective values
baseContentHash = null
```

`baseContentHash` is null because a command has no single base file.
`TOOL-3` is amended for 2.1.0: `write`/`edit` require a base hash; `command`
requires the validated command/cwd/timeout. `TOOL-2`, `TOOL-4`, and `TOOL-5`
(scope-aware immutable hash, exact approval binding, single use) apply
unchanged. `normalizeArguments("command", ...)` is added to the execution
normalizer and `isMutatingTool` no longer implies “has a base hash” in code;
use `requiresBaseContentHash` where the file-mutation branch is required.

`tool.proposed.targetPath` is the normalized cwd (`"."` for the worktree root).
`tool.proposed.baseContentHash` is `null`. `argumentsBytes` covers the
canonical normalized arguments. The raw command is in the local proposal blob
(`proposalRef`), not in Canon.

---

## 3. Lifecycle event reuse

No event type is added. Command uses the existing state machine
(`proposed → awaiting_approval → approved → executing → succeeded/failed/
outcome_unknown → reconciled_*`), with these tool-specific payload rules:

| Event | Command payload / behavior |
|---|---|
| `tool.proposed` | Existing shape. `toolName: "command"`, `targetPath: cwd`, `baseContentHash: null`, `proposalHash` over normalized command/cwd/timeout, `proposalRef` (local proposal blob). No command text. |
| `tool.approval_requested` | Existing shape. `summary` is content-free: `command (cwd: <cwd>, timeoutMs: <timeoutMs>)`. `expiresAt: null`. Approval UI loads the exact command from `proposalRef` and verifies the hash. |
| `tool.approved` | Existing shape. `approvedBy: "user"` only (never policy). |
| `tool.denied` | Existing shape; terminal; nothing spawned. |
| `tool.cancelled` | Existing shape; only from `proposed`/`awaiting_approval`/`approved` before spawn. |
| `tool.started` | Existing shape. `toolName: "command"`, `targetPath: cwd`, `baseContentHash: null`, `plannedPostContentHash: null`, `preImageRef: null`, `tempFileName: null`, `raceDoctrine` kept at the existing const for schema uniformity. Appended and fsynced **before** spawn. |
| `tool.finished` | Existing shape plus `verification: "process_exit_observed"` and required-for-command `command: CommandResultSummary`. `result: null`, `read: null`, `patch: null`, `directorySync: "not_applicable"`, `postContentHash: null`. Emitted for any normal shell exit including non-zero `exitCode`. |
| `tool.failed` | Existing shape plus optional `command: CommandResultSummary | null`. Used for `COMMAND_TIMEOUT`, `COMMAND_CANCELLED`, `COMMAND_SPAWN_FAILED`, and post-start blob persistence failure (`INTERNAL_ERROR`, `command: null`). `sideEffectPossible`/`stage` as in §4. |
| `tool.outcome_unknown` | Existing shape. `reason: "crash_after_started"` or `"kill_failed"`. `evidence` has `targetPath: cwd` and all file hashes/temp/pre-image null/false. Blocks a `running` run; if the run was already `cancelling`, `run.cancelled` completes with the unresolved outcome retained task-scoped (RUN-15). |
| `tool.reconciled` | Existing shape. For command only `mode: "user_decision"`, `decidedBy: "user"`, non-empty `decisionId`; `resolution: "applied" | "not_applied"`. Never `hash_evidence`. |
| `tool.result_projected` | Existing shape. `toolName: "command"`; `summary` content-free; `originalHash`/`projectionHash`/sizes/truncation/redaction labels as today. Projection content remains ephemeral. |
| `tool.progress` stream frame | Existing frame type, `durable: false`, no seq/replay. Payload extends `{ message }` with optional `toolCallId`, `channel: "stdout"|"stderr"`, `chunkSeq` for command chunks. `message` is a redacted chunk ≤ 2 KiB UTF-8. |

Ordering: `tool.started` fsynced → spawn → stream/capture → output blobs
fsynced → terminal `tool.finished`/`tool.failed` fsynced → `result_projected`.
Cancellation order: `run.cancel_requested` → kill/reap → terminal `tool.failed`
(`COMMAND_CANCELLED`) → `run.cancelled(stage: "tool")`. No tool event follows a
terminal run event (`TRANS-11`).

---

## 4. New payload definitions

### 4.1 `CommandStreamSummary` and `CommandResultSummary`

Add to `common.schema.json` v2.1:

```json
"commandStreamSummary": {
  "type": "object",
  "required": ["blob", "totalBytes", "truncated"],
  "properties": {
    "blob": { "$ref": "common.schema.json#/$defs/blobResultRef" },
    "totalBytes": { "type": "integer", "minimum": 0 },
    "truncated": { "type": "boolean" }
  },
  "additionalProperties": false
},
"commandResultSummary": {
  "type": "object",
  "required": [
    "cwd", "timeoutMs", "shell", "exitCode", "signal",
    "durationMs", "timeout", "termination", "stdout", "stderr"
  ],
  "properties": {
    "cwd": { "type": "string", "minLength": 1 },
    "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 600000 },
    "shell": { "enum": ["cmd.exe", "sh"] },
    "exitCode": { "anyOf": [{ "type": "integer" }, { "type": "null" }] },
    "signal": { "anyOf": [{ "type": "string", "maxLength": 64 }, { "type": "null" }] },
    "durationMs": { "type": "integer", "minimum": 0 },
    "timeout": { "type": "boolean" },
    "termination": { "enum": ["exited", "timed_out", "cancelled", "spawn_failed"] },
    "stdout": { "$ref": "#/$defs/commandStreamSummary" },
    "stderr": { "$ref": "#/$defs/commandStreamSummary" }
  },
  "additionalProperties": false
}
```

- `blob.bytes` is the stored prefix length (≤ 1 MiB); `blob.hash`/`blob.ref` are
  the content address of the exact stored bytes. `totalBytes` is the full byte
  count observed on that stream; `truncated` is `totalBytes > blob.bytes`.
- Empty streams still have a valid empty-bytes blob ref (a zero-byte blob is
  stored/handled by the blob store).
- `exitCode` is an integer only for `termination: "exited"`; `null` for
  timed_out/cancelled/spawn_failed. `signal` is the OS-reported signal name
  when any, otherwise `null`. `termination` is authoritative for how the
  process ended.
- `timeout: true` iff termination is `timed_out`.

### 4.2 `event.schema.json` v2.1 deltas

- `ToolFinishedPayload`:
  - `command`: optional; for `toolName: "command"` it is required and non-null.
    For existing tools it is absent.
  - `verification`: enum gains `"process_exit_observed"`.
- `ToolFailedPayload`:
  - `command`: optional `CommandResultSummary | null`.
  - Error enum gains the three new codes via `common.schema.json`.
- `ToolOutcomeUnknownPayload`:
  - `reason` enum gains `"kill_failed"` (existing `crash_after_started` used for
    crashes; `post_verify_mismatch`/`external_race` stay file-tool values).
- `ToolProposedPayload`, `ToolStartedPayload`, `ToolApprovalRequestedPayload`,
  `ToolApprovedPayload`, `ToolDeniedPayload`, `ToolCancelledPayload`,
  `ToolAbortedPayload`, `ToolReconciledPayload`, `ToolResultProjectedPayload`
  keep their field sets; `toolName` references the expanded `toolName` enum.
- `RunPolicy` and `RunStartedPayload` are unchanged.
- `event.schema.json` event envelope `schemaVersion` is `const "2.1.0"`;
  `RuntimeStartedPayload.contractVersion` remains `const "2.0.0"` because
  runtime-scoped events stay 2.0.0-compatible and are not 2.1.0 runs.

### 4.3 `common.schema.json` v2.1 `streamFrame` delta

The `tool.progress` payload branch becomes:

```json
{
  "type": "object",
  "required": ["message"],
  "properties": {
    "message": { "type": "string", "minLength": 1, "maxLength": 2048 },
    "toolCallId": { "$ref": "#/$defs/uuid" },
    "channel": { "enum": ["stdout", "stderr"] },
    "chunkSeq": { "type": "integer", "minimum": 0 }
  },
  "additionalProperties": false
}
```

`streamFrame.schemaVersion` is `const "2.1.0"` in this set. The existing 2.0.0
stream-frame schema remains unchanged for 2.0.0 runs. Command progress emits
`message` (redacted text, ≤ 2 KiB UTF-8), `toolCallId`, `channel`, and
`chunkSeq`; provider-delta and provider-tool-call frames are unchanged.

### 4.4 `ports.schema.json` v2.1 deltas

- `proposalCore.contractVersion`: enum `["2.0.0", "2.1.0"]`; conditional:
  `toolName: "command"` requires `contractVersion: "2.1.0"`,
  `arguments: commandToolArguments`, `baseContentHash: null`.
  `read`/`write`/`edit` keep their existing argument/base-hash rules.
- `storedProposal`: same version enum and command condition.
- `toolExecuteResult`: optional `command` (`CommandResultSummary | null`).
- `toolResultProjection`, `unresolvedSideEffect`, `compileRequest`, and
  `compileResult` payload shapes are unchanged. `compileResult.provenance.
  contractVersion` remains `"2.0.0"` because the Compile format and prompt
  header do not change; `canonSnapshot.rows` references the v2.1 event schema.
- `toolExecuteResult` remains the `ToolGateway.execute` return shape; the
  runtime adds `command` for command outcomes.

### 4.5 No new events, commands, or RPC

- `EVENT_TYPES` and `COMMAND_TYPES` are unchanged (same 31 events / 7 commands).
- No new JSON-RPC method, notification, or protocol version.
- No new Canon row shape, frame marker, or `canonVersion`.

---

## 5. Error codes

Add to `NovaErrorCode` (TS) and `common.schema.json` v2.1 `novaError.code` enum:

| Code | Producer | Meaning |
|---|---|---|
| `COMMAND_TIMEOUT` | Command executor / gateway | Timeout elapsed and the process tree was killed and reaped. Emitted as `tool.failed`, `stage: "post_start"`, `sideEffectPossible: true`; `command.timeout: true`, `termination: "timed_out"`. |
| `COMMAND_CANCELLED` | Command executor / gateway | Run cancellation killed and reaped the process tree. Emitted as `tool.failed`, `stage: "post_start"`, `sideEffectPossible: true`; then `run.cancelled(stage: "tool")`. |
| `COMMAND_SPAWN_FAILED` | Command executor / gateway | Shell/child could not be started. Emitted as `tool.failed`, `stage: "pre_start"`, `sideEffectPossible: false`; `termination: "spawn_failed"`. |

Reused unchanged: `TOOL_NOT_ALLOWED` (2.0.0 run or unknown tool), `INVALID_PARAMS`
(args/cwd/out-of-range), `PATH_ESCAPE`/`PATH_CHANGED` (cwd realpath violations),
`TOOL_NOT_APPROVED`, `APPROVAL_MISMATCH`, `TOOL_OUTCOME_UNKNOWN`, `RUN_BLOCKED`,
`SCHEMA_VERSION_UNSUPPORTED` (run/envelope version mismatch),
`TOOL_ALREADY_FINISHED`, `INTERNAL_ERROR` (blob persistence/harness failure).

No `COMMAND_KILL_FAILED` code is added: an unconfirmed tree kill is an unknown
outcome, represented by `tool.outcome_unknown` with `reason: "kill_failed"` and
the normal task-scoped block. None of the new codes is added to
`IDEMPOTENT_RETRY_CODES`; no automatic retry is authorized.

Normative amendments/additions to invariant IDs:

- `TOOL-1` (2.1.0): tool names are `read`, `write`, `edit`, `command`; `bash`,
  shell aliases, network tools, and other process tools are rejected.
- `TOOL-3` (2.1.0): `write`/`edit` require a base hash; `command` uses the
  normalized command/cwd/timeout and `baseContentHash: null`.
- `TOOL-9` (2.1.0): `mutations_only`; `write`, `edit`, and `command` require a
  durable user approval.
- New `TEX-13`: command shell/cwd/env/allowlist/no-sandbox rules.
- New `TEX-14`: timeout/cancellation process-tree kill and terminal ordering.
- New `TEX-15`: command output caps, blob/projection separation, streaming.
- New `TEX-16` / `REC-16`: command started-without-terminal → `outcome_unknown`;
  user-decision-only reconciliation; task-scoped block.
- New `SEC-10`: command environment allowlist and no provider/automation
  secrets.
- New `SEC-11`: raw command/output only in local task blobs; Canon metadata/hash
  only; redacted projections.
- New `ENV-10`: run-scoped 2.0.0/2.1.0 version selection and 2.0.0 peer
  compatibility.

`TRACEABILITY.md` maps these to the new conformance/real/packaged evidence.

---

## 6. Manifest and package metadata

`packages/contracts/schemas/v2.1/index.json` (new):

```json
{
  "contractVersion": "2.1.0",
  "rpcProtocolVersion": "2.0",
  "canonVersion": "2.0.0",
  "maxEventBytes": 262144,
  "canonSizeWarningBytes": 67108864,
  "readDefaultLimitBytes": 65536,
  "readMaxLimitBytes": 262144,
  "providerToolResultMaxBytes": 4096,
  "toolNames": ["read", "write", "edit", "command"],
  "mutatingToolNames": ["write", "edit", "command"],
  "commandDefaultTimeoutMs": 120000,
  "commandMinTimeoutMs": 1000,
  "commandMaxTimeoutMs": 600000,
  "commandMaxCommandBytes": 8192,
  "commandOutputStoreMaxBytesPerStream": 1048576,
  "commandStreamMaxBytesPerCommand": 65536,
  "commandProgressFrameMaxBytes": 2048,
  "eventTypes": ["…same 31 types, unchanged order…"],
  "commandTypes": ["…same 7 types, unchanged order…"],
  "schemas": {
    "common": "common.schema.json",
    "command": "command.schema.json",
    "event": "event.schema.json",
    "ports": "ports.schema.json",
    "errors": "errors.schema.json"
  }
}
```

`packages/contracts/package.json` and `@novaade/conformance/package.json` move
to `2.1.0` (descriptions updated); `schemas/v2/index.json` stays `2.0.0`.
`packages/conformance-adversarial` remains the historical 2.0.0 regression
artefact and is not modified by this proposal.

---

## 7. Frozen files that must change for 2.1.0

The wire-neutrality gate currently freezes
`packages/contracts`, `packages/conformance`,
`packages/conformance-adversarial`, and `docs/contracts` (see
`packages/verification/src/wire-neutrality.ts`). The exact set of frozen files
that must change or be added for 2.1.0 is:

### `packages/contracts`

| Path | Action | Reason |
|---|---|---|
| `packages/contracts/src/version.ts` | change | `CONTRACT_VERSION = "2.1.0"`; add `LEGACY_CONTRACT_VERSION = "2.0.0"`, `SUPPORTED_CONTRACT_VERSIONS = ["2.0.0", "2.1.0"]`, and run-version helper(s). |
| `packages/contracts/src/tool-types.ts` | change | Add `command` to `ToolName`, `TOOL_NAMES`, `MUTATING_TOOL_NAMES`; `CommandToolArguments`; constants; `requiresBaseContentHash`; `TOOL_DEFINITIONS` entry. |
| `packages/contracts/src/paths.ts` | change | Add `normalizeCommandCwd` (`"."` root support; existing path rules). |
| `packages/contracts/src/events.ts` | change | Add `CommandStreamSummary`/`CommandResultSummary`; optional `command` on `ToolFinishedPayload`/`ToolFailedPayload`; `verification` value; `kill_failed` reason; command `tool.progress` payload fields. |
| `packages/contracts/src/errors.ts` | change | Add `COMMAND_TIMEOUT`, `COMMAND_CANCELLED`, `COMMAND_SPAWN_FAILED`. |
| `packages/contracts/src/ports/tool-gateway.ts` | change | Add optional `command` to `ToolExecuteResult`; update tool-surface comments. |
| `packages/contracts/src/index.ts` | change (comment) | Update package/schema-set comment from 2.0.0-only to 2.1.0 (export list unchanged). |
| `packages/contracts/schemas/v2.1/index.json` | add | 2.1.0 manifest. |
| `packages/contracts/schemas/v2.1/common.schema.json` | add | Expanded tool/error/argument/stream definitions. |
| `packages/contracts/schemas/v2.1/command.schema.json` | add | Command proposals with `commandToolArguments`. |
| `packages/contracts/schemas/v2.1/event.schema.json` | add | Optional command result metadata; `process_exit_observed`; `kill_failed`. |
| `packages/contracts/schemas/v2.1/errors.schema.json` | add | 2.1.0 copy of error schema (references common v2.1). |
| `packages/contracts/schemas/v2.1/ports.schema.json` | add | Proposal version/command conditions; optional `ToolExecuteResult.command`. |
| `packages/contracts/package.json` | change | Version `2.1.0`, description. |
| `packages/contracts/package-lock.json` | change | Root package version metadata. |
| `packages/contracts/README.md` | change | Document two schema sets and 2.1.0 status. |

**Unchanged (must remain byte-identical):** `packages/contracts/schemas/v2/**`,
`packages/contracts/schemas/v1/**`,
`packages/contracts/src/commands.ts`,
`packages/contracts/src/state-machines.ts`,
`packages/contracts/src/envelope.ts`,
`packages/contracts/src/agent.ts`,
`packages/contracts/src/ports/provider.ts`,
`packages/contracts/src/ports/compile.ts`, and all Canon framing/row/hash files.

### `packages/conformance`

| Path | Action | Reason |
|---|---|---|
| `packages/conformance/src/kit/target.ts` | change | Add `commandTool` capability; allow optional `contractVersion` on `startTask` so scenarios run 2.0.0/2.1.0 runs; add command test hooks if needed. |
| `packages/conformance/src/reference/target.ts` | change | Declare `commandTool` and construct the reference command executor. |
| `packages/conformance/src/reference/system.ts` | change | Run-scoped version emission; command proposal/execute/reconcile; crash points; user-only reconciliation; CommandResultSummary. |
| `packages/conformance/src/reference/command-executor.ts` | add | Reference process/allowlist/kill/cap/stream implementation for tests. |
| `packages/conformance/src/reference/redaction.ts` | change | Shared secret-shape patterns for command output tests. |
| `packages/conformance/src/scenarios/command.ts` | add | Additive conformance scenarios for CMD-V01–V12/CMD-V15 where applicable. |
| `packages/conformance/src/scenarios/index.ts` | change | Register/export new scenarios; update scenario count. |
| `packages/conformance/src/index.ts` | change | Export new reference helpers/scenarios if needed. |
| `packages/conformance/src/security/guard.ts` | change | Narrow, explicitly reviewed exemption for the designated command executor; update comments; no general shell exemption. |
| `packages/conformance/test/contracts.test.ts` | change | Version/catalog/approval tests for 2.0.0 and 2.1.0. |
| `packages/conformance/test/schemas.test.ts` | change | Load/validate both `schemas/v2` and `schemas/v2.1`; manifest parity for both; 2.0.0 digest assertion. |
| `packages/conformance/test/security.test.ts` | change | Update `TOOL_NAMES` expectation to `edit, command, read, write`; keep `bash` rejected; assert only designated spawn files. |
| `packages/conformance/README.md` | change | Document 2.1.0 schema set, command capabilities, new scenario count. |
| `packages/conformance/package.json` | change | Version `2.1.0`, description. |
| `packages/conformance/package-lock.json` | change | Root package version metadata. |

**Unchanged:** `packages/conformance/test/scenarios.test.ts` (auto-discovers
scenarios), `packages/conformance-adversarial/**` (historical 2.0.0 regression
artefact; no new tests required there), and `packages/verification/**` is
outside the frozen wire surface (but must update its hard-coded 46-scenario
expectation and security allowlists when implementation adds scenarios).

### `docs/contracts`

| Path | Action | Reason |
|---|---|---|
| `docs/contracts/CONTRACTS.md` | change | Normative 2.1.0 contract: version header, tool surface, lifecycle, security, compatibility, limitations. 2.0.0 remains in git history/tags. |
| `docs/contracts/TRACEABILITY.md` | change | Add `ENV-10`, `TEX-13..16`, `REC-16`, `SEC-10..11` rows and 2.1.0 evidence; update scenario counts. |
| `docs/contracts/IMPLEMENTATION_GUIDE.md` | change | A3/A4 normative command-tool obligations and reference-fake limits. |
| `docs/contracts/CONTRACT_2_1_0_PROPOSAL.md` | add | This proposal; retained as the 2.1.0 delta record. |

**Unchanged:** `docs/contracts/ERRATA_2_0_1.md`,
`docs/contracts/V2_SKELETON_LIMITATIONS.md`, and historical decision records.
`docs/adr/ADR-0006-agent-command-execution.md` and
`docs/integration/COMMAND_TOOL_INTERFACE.md` are outside the frozen wire
surface.

### Non-frozen implementation surface (for coordination, not baseline)

The actual behavior changes outside the frozen paths belong to:
`packages/execution/src/{gateway,types,proposal,path-guard,projection,errors}.ts`
plus a new command executor; `packages/runtime-core/src/{runtime-core,types}.ts`
and `state/projection.ts`; `packages/runtime-host/src/{composition/*,rpc/sidecar-server.ts}`;
`packages/skeleton-composition/src/gateway.ts` (or equivalent tool gateway);
`apps/ade/packages/ade-shell/**` approval/transcript UI; and
`packages/verification/src/{conformance,security}.ts` plus tests/E2E. These are
not frozen by MT-17 but must be changed atomically with the contract decision.

---

## 8. Wire-neutrality baseline update

`tests/fixtures/wire-neutrality-baseline.json` is a snapshot of every file in
the frozen paths. It is not in the frozen paths, but it must be regenerated when
2.1.0 lands:

1. Before implementation, verify the clean v0.4.0 tree passes
   `node scripts/wire-neutrality.mjs` and record the v2.0.0 schema digests. Do
   not modify `packages/contracts/schemas/v2/**`.
2. Implement the 2.1.0 deltas above. Keep the old v2.0.0 schema tests green and
   add an explicit assertion that every `schemas/v2/**` file is byte-identical
   to the 2.0.0 freeze (including `index.json` SHA-256
   `a8da6464…8cf5c`).
3. Run the 2.1.0 conformance suites and the 2.0.0 compatibility cases
   (`CMD-V14`). The new `schemas/v2.1/` set and 2.1.0 sources must pass; the old
   v2.0.0 schema tests must still pass.
4. After the 2.1.0 contract is reviewed and ready to freeze, run:

   ```bash
   node scripts/wire-neutrality.mjs --write-baseline
   ```

   Commit the regenerated baseline with the 2.1.0 contract/schema/conformance
   changes. Review the baseline diff to confirm it contains exactly this
   proposal's frozen-file set and no unrelated files. The baseline then denotes
   the frozen 2.1.0 surface; the 2.0.0 freeze remains tag `contracts-v2.0.0` and
   the `schemas/v2/**` digest check.

The design-only commit that adds `docs/contracts/CONTRACT_2_1_0_PROPOSAL.md`
appears as one `added` file to the current 2.0.0 snapshot. That is expected:
the baseline must not be weakened or partially updated to accept a 2.1.0
proposal; regenerate it only as part of the 2.1.0 implementation/freeze.

---

## 9. Backward-compatibility summary

- **Wire contract:** `2.0.0` artifacts remain valid and frozen; `2.1.0` is an
  additive schema set and runtime mode. No existing field is removed, renamed,
  retyped, or made mandatory.
- **Proposal hashes:** 2.0.0 runs keep `contractVersion: "2.0.0"` and exact
  v0.4.0 proposal-hash inputs. 2.1.0 runs use `contractVersion: "2.1.0"`.
- **RPC:** protocol `2.0`, methods, framing, and error shape unchanged;
  `initialize` negotiates `2.0.0`/`2.1.0`.
- **Canon:** format `2.0.0`, framing, row hashing, and `canonVersion` unchanged;
  a branch may contain 2.0.0 rows followed by 2.1.0 rows.
- **Clients:** a 2.0.0 client against a 2.1.0 sidecar that starts a 2.0.0 run
  sees only 2.0.0 events and no command tool. A 2.0.0 client that receives a
  2.1.0 row rejects it with `SCHEMA_VERSION_UNSUPPORTED` per `ENV-2`.
- **Conditional conclusion:** **2.1.0 is additive-safe if and only if** the
  run-scoped version rule, the frozen v2 schema set, and the command-only
  optional-field additions are implemented exactly as proposed. Any in-place
  edit of `schemas/v2/**`, any 2.1.0 stamping on a 2.0.0 run, or any command
  exposure in a 2.0.0 run breaks the claim and requires a separate review.
