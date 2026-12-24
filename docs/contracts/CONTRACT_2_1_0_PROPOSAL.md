# Contract 2.1.0 Proposal — Agent Command Execution (Remediated)

- **Status:** Accepted design record for additive wire contract `2.1.0`; the
  frozen normative contract is [CONTRACTS_2_1_0.md](CONTRACTS_2_1_0.md) and
  its freeze record is [CONTRACTS_FREEZE_V2_1.md](CONTRACTS_FREEZE_V2_1.md).
  This proposal is retained as historical design evidence; it does not modify
  frozen 2.0.0 artifacts.
- **Baseline:** `walking-skeleton-v0.4.0` (`main` `2916cf6`; product `6972680`);
  review baseline `docs/agent-command-v0.5.0-design` `7a29baf`; frozen contract
  `2.0.0` at tag `contracts-v2.0.0` (`1185dda`).
- **Remediation:** applies every binding manager decision from the review
  ([COMMAND_CONTRACT_REVIEW](../decisions/COMMAND_CONTRACT_REVIEW.md),
  [COMMAND_ADJUDICATIONS](../decisions/COMMAND_ADJUDICATIONS.md)); mapping in
  [COMMAND_DESIGN_REMEDIATION](../decisions/COMMAND_DESIGN_REMEDIATION.md).
- **Unchanged:** RPC protocol `2.0`; Canon format `2.0.0`; existing event and
  command catalogs; `schemas/v2/**` bytes; legacy `CONTRACT_VERSION`; frozen
  2.0.0 conformance/compile suites; Compile packet format/provenance `2.0.0`.
- **Companion documents:**
  [ADR-0006](../adr/ADR-0006-agent-command-execution.md),
  [COMMAND_TOOL_INTERFACE](../integration/COMMAND_TOOL_INTERFACE.md),
  [COMMAND_OPEN_QUESTIONS](COMMAND_OPEN_QUESTIONS.md).

This proposal adds the agent-triggered `command` tool to Violette ADE. It reuses the
existing `tool.*` lifecycle and ephemeral `tool.progress` frames. It adds no new
command/event type, JSON-RPC method, RPC protocol version, or Canon framing
change.

The validated v2.1 JSON Schemas are frozen at
`packages/contracts/schemas/v2.1/{common,command,event,errors,ports}.schema.json`
plus `index.json`; the accepted design copies remain at
`docs/contracts/proposals/v2.1/`. They strict-compile under Ajv 8 and passed the
54 boundary probes recorded in
[COMMAND_DESIGN_REMEDIATION](../decisions/COMMAND_DESIGN_REMEDIATION.md); the
frozen copies are unchanged from those design copies.

---

## 1. Versioning and compatibility model

### 1.1 Two frozen schema sets

| Artifact | Version | Rule |
|---|---|---|
| `packages/contracts/schemas/v2/**` | `2.0.0` | **Byte-identical, never edited.** Still validates exactly the 2.0.0 documents. `schemas/v2/index.json` LF/git-blob SHA-256 remains `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c` (freeze digest). Baseline hashing is canonical LF (see §8). |
| `packages/contracts/schemas/v2.1/**` | `2.1.0` | New frozen schema set (five schema files + `index.json`), copied unchanged from accepted design copies under `docs/contracts/proposals/v2.1/`. Validates 2.1.0 commands/events/ports and includes `command`. |
| `packages/contracts/schemas/v1/**` | historical | Untouched; never read. |

A 2.1.0 validator selects the schema set from envelope `schemaVersion`:

- `"2.0.0"` → validate with `schemas/v2/` and execute 2.0.0 semantics.
- `"2.1.0"` → validate with `schemas/v2.1/` and execute 2.1.0 semantics.
- anything else → `SCHEMA_VERSION_UNSUPPORTED` (`ENV-2`).

Each schema set uses a `const` schemaVersion (`2.0.0` or `2.1.0`); no schema is
loosened to accept both. For mixed-version Canon snapshots, only the
version-dispatched union in `canonSnapshot.rows` (see §4.4) and the matching
`errors.schema.json` `canonRow.envelope` union accept both row versions; all
other v2.1 schemas require version `2.1.0`.

### 1.2 Version constants (CR-03)

`packages/contracts/src/version.ts` keeps the legacy constant and adds explicit
versioned exports:

```ts
/** Legacy 2.0.0 constant used by existing 2.0.0 code and frozen tests. */
export const CONTRACT_VERSION = "2.0.0" as const;
export const CONTRACT_VERSION_2_1_0 = "2.1.0" as const;
export const LATEST_CONTRACT_VERSION = CONTRACT_VERSION_2_1_0;
export const SUPPORTED_CONTRACT_VERSIONS = ["2.0.0", "2.1.0"] as const;
export type ContractVersion = "2.0.0" | "2.1.0";
export function isSupportedContractVersion(value: unknown): value is ContractVersion;
```

`packages/contracts/src/tool-types.ts` keeps legacy exports and adds versioned
ones:

```ts
export const TOOL_NAMES = ["read", "write", "edit"] as const;          // legacy 2.0.0
export const MUTATING_TOOL_NAMES = ["write", "edit"] as const;         // legacy 2.0.0
export const TOOL_NAMES_2_1_0 = ["read", "write", "edit", "command"] as const;
export const MUTATING_TOOL_NAMES_2_1_0 = ["write", "edit", "command"] as const;
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = /* read/write/edit */;
export const TOOL_DEFINITIONS_2_1_0: readonly ToolDefinition[] = /* + command */;
export function toolDefinitionsForRun(version: ContractVersion): readonly ToolDefinition[];
export function isToolNameForVersion(version: ContractVersion, value: unknown): value is ToolName;
```

Frozen 2.0.0 tests importing `TOOL_NAMES`, `CONTRACT_VERSION`, and
`TOOL_DEFINITIONS` continue to see the legacy 3-tool/2.0.0 values and pass
unchanged. New 2.1.0 code uses `LATEST_CONTRACT_VERSION`/version parameters.

### 1.3 Run-scoped contract version (CR-02)

Version is selected when a run starts and immutable for that run:

| Trigger | Run version | Behavior |
|---|---|---|
| `command.task.start` envelope `schemaVersion: "2.0.0"` | `2.0.0` | Legacy tool surface (`read`/`write`/`edit`). All run-scoped events and stream frames use `schemaVersion: "2.0.0"`. Proposals use `ProposalCore.contractVersion: "2.0.0"`; v0.4.0 proposal hashes unchanged. `command` not offered/proposed/accepted. |
| `command.task.start` envelope `schemaVersion: "2.1.0"` | `2.1.0` | Tool surface adds `command`. All run-scoped events and stream frames use `schemaVersion: "2.1.0"`. Proposals use `contractVersion: "2.1.0"`. |

Binding API deltas:

- `SidecarServer` forwards `envelope.schemaVersion` into
  `RuntimeCore.startTask` and into every command targeting an existing run.
  Its proposal gate and command handlers validate tool names with the addressed
  run's `contractVersion` and `isToolNameForVersion(version, value)` — never
  legacy `isToolName`: a 2.1.0 run accepts `command.tool.propose` with
  `toolName: "command"`; a 2.0.0 run rejects it `TOOL_NOT_ALLOWED` with no
  Canon row.
- `RuntimeCore.startTask` accepts
  `contractVersion: ContractVersion`, stores it on the run record, and stamps
  every run-scoped event and stream frame from that stored version — never
  from the global `CONTRACT_VERSION`.
- `RuntimeCore.propose/decide/execute/reconcile/cancel/appendSessionSummary`
  accept the command envelope version and verify it equals the addressed run's
  version; mismatch is `SCHEMA_VERSION_UNSUPPORTED` with no Canon row.
- **Stream frames:** `provider.delta`, `provider.tool_call`, and command
  `tool.progress` frames are stamped with the run's `contractVersion`;
  `startTurn` and the frame builders receive the run version rather than
  reading the legacy constant. The runtime supplies a `CommandProgressSink`
  bound to `(runId, toolCallId, run.contractVersion)` into
  `begin.run(signal, progressSink)`; the executor emits `CommandProgressChunk`
  values and the runtime wraps them into `tool.progress` StreamFrames and
  publishes via the existing stream hub. Executor/gateway never construct
  StreamFrames.
- The runtime emits `toolDefinitionsForRun(run.contractVersion)` in provider
  requests. Provider stream parsing (`packages/runtime-core/src/provider/
  openai-stream.ts` and any other parser) parses raw tool names and defers
  validation to the runtime; provider `tool_call` frames are validated against
  the run's allowed set **before any stream frame is emitted**; a 2.0.0 run
  can never emit a frame containing `command`. Disallowed calls fail with
  `PROVIDER_FAILED` (or `TOOL_NOT_ALLOWED` at proposal if somehow admitted)
  without emitting a frame.
- Host `ToolScope` carries `contractVersion`; `ToolGateway.propose/decide/
  reconcile/begin/execute` use it for `ProposalCore.contractVersion` and every
  tool.* row they emit, never the global `CONTRACT_VERSION`.
- Execution verification/normalization (`packages/execution/src/proposal.ts`
  `verifyStoredProposal`/`normalizeArguments` and `gateway.ts`) uses the
  proposal/ToolScope `contractVersion`, `isToolNameForVersion`,
  `isMutatingTool`, `requiresBaseContentHash`, and `normalizeCommandCwd`;
  `command` has `baseContentHash: null`, and no execution check compares a
  proposal against legacy `CONTRACT_VERSION`.
- Runtime-scoped events (`runtime.started`, `runtime.restarted`,
  `canon.repaired`, `canon.lease_broken`) remain 2.0.0-schema events;
  `RuntimeStartedPayload.contractVersion` stays `"2.0.0"`. The v2.1 event
  schema explicitly rejects runtime-scoped event types
  (`packages/contracts/schemas/v2.1/event.schema.json` top-level
  `if type in runtime-scoped then not schemaVersion=2.1.0`), so the rule is
  schema-enforced.
- `command.task.start` receipts (`command.received`/`completed`, runId null)
  use the new run's version. A crash after receipt before `run.started` uses
  the receipt row's `schemaVersion` as the recovery fallback (MD-03).
- Sequential runs on one branch may contain 2.0.0 rows then 2.1.0 rows; v2.1
  Canon verification accepts both, v2.0 rejects 2.1.0 rows with
  `SCHEMA_VERSION_UNSUPPORTED`.
- **Mixed-version subscriptions are unsupported in v0.5.0.** The app always
  negotiates `LATEST_CONTRACT_VERSION` (2.1.0); a 2.0.0 session stays on 2.0.0
  runs and sees only 2.0.0 rows. Receiving a 2.1.0 row on a 2.0.0 session is
  out of contract: the current shell fails closed through its
  unsupported-version path, with no typed protocol error or reinitialize
  promise. Per-session event filtering is not added.

### 1.4 JSON-RPC initialize

- RPC protocol remains **`2.0`**; no methods added/changed.
- `violette/initialize` accepts `contractVersion: "2.0.0" | "2.1.0"` and returns
  the requested version; omitted means `"2.0.0"`.
- Unsupported requested version returns `SCHEMA_VERSION_UNSUPPORTED`.
- `packages/client-sdk/src/client.ts` must accept the negotiated version; the
  app always negotiates `LATEST_CONTRACT_VERSION` (2.1.0), while explicit
  `2.0.0` initialization remains for frozen 2.0.0 compatibility clients. Never
  compare against the legacy global as the only supported version.
- A 2.0.0 client/suite against a 2.1.0 sidecar starts 2.0.0 runs and sees only
  2.0.0-valid rows.

### 1.5 Frozen 2.0.0 conformance and Compile

- `packages/conformance/**` and `packages/conformance-adversarial/**` stay
  byte-identical and must pass unchanged against a 2.1.0 runtime for 2.0.0 runs.
- A separate new **`packages/conformance-2.1/`** suite is added for command/2.1
  scenarios. The existing 46-scenario gate in
  `packages/verification/src/conformance.ts` remains 46 for the frozen suite;
  only the new suite has a separate count gate.
- `packages/compile` remains decoupled from run/global contract version:
  `packages/compile/src/compiler.ts` stops using the global `CONTRACT_VERSION`
  for its packet header and provenance and uses a compile-format-local
  `COMPILE_PACKET_VERSION = "2.0.0"` (or equivalent constant exported from
  `@violette/contracts` as a compile-only constant). The emitted header remains
  `[violette compile-packet v2.0.0]` and provenance remains `contractVersion:
  "2.0.0"`, byte-identical to v0.4.0; no compile packet/format change is
  introduced. `packages/compile/test/**` is unchanged and
  `packages/compile/test/compile-provenance.test.ts` continues to expect
  `[violette compile-packet v2.0.0]` and provenance `2.0.0`. The frozen
  reference compiler in `packages/conformance/src/reference/compiler.ts` stays
  unchanged and still reads legacy `CONTRACT_VERSION` (`"2.0.0"`).
- `packages/contracts/schemas/v2.1/ports.schema.json` `canonSnapshot.rows` is a
  version-dispatched union of `../v2/event.schema.json` and
  `event.schema.json`, so a branch with one row of each validates. A dedicated
  Compile test over such a branch (one 2.0.0 row and one 2.1.0 row) is required
  (CMD-V16).

---

## 2. Tool catalog and argument schema

### 2.1 Catalog

- `ToolName` becomes `"read" | "write" | "edit" | "command"`.
- Legacy `TOOL_NAMES`, `MUTATING_TOOL_NAMES`, `TOOL_DEFINITIONS` remain
  unchanged; `TOOL_NAMES_2_1_0`, `MUTATING_TOOL_NAMES_2_1_0`,
  `TOOL_DEFINITIONS_2_1_0`, `toolDefinitionsForRun` are new.
- `isToolName` (legacy helper) remains true for the 3 legacy tool names unless
  callers use `isToolNameForVersion`; SidecarServer, runtime/provider, and
  execution/proposal code use the versioned predicate. `isMutatingTool` returns
  true for `command`; a separate `requiresBaseContentHash` returns true only
  for `write`/`edit`. Execution normalizes command arguments with
  `normalizeCommandCwd` and accepts `baseContentHash: null` for `command`.
- `bash`, `shell`, `exec`, and every other name remain `TOOL_NOT_ALLOWED`.

### 2.2 Argument schema (`common.schema.json` v2.1)

```json
"commandToolArguments": {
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

`normalizedCommandToolArguments` requires all three fields (`command`, `cwd`,
`timeoutMs`) and is used in `ports.proposalCore`/`storedProposal` for command
proposals. The pattern rejects CR, LF, NUL, ESC, C0 controls other than TAB,
DEL, line separators (U+0085/U+2028/U+2029), and bidi/format controls
(U+061C/U+200E/U+200F/U+202A–202E/U+2060–2064/U+2066–2069). Runtime also
enforces ≤ 8,192 UTF-8 bytes (schema `maxLength` is a code-point upper bound).

- `cwd` optional; omitted/`"."` = worktree root stored as `"."`; otherwise
  normalized project-relative POSIX, realpath inside worktree and directory.
- `timeoutMs` defaults 120000.
- `TOOL_DEFINITIONS_2_1_0` contains the inline `command` argument schema (no
  unresolved `$ref`); `command` description states no-sandbox/no-quota/no-TTY.

### 2.3 Proposal hash

`ProposalCore` shape unchanged. For command:

```text
contractVersion = "2.1.0"          // command is admitted only in 2.1.0 runs
toolName        = "command"
arguments       = { command, cwd, timeoutMs }   // normalized effective values
baseContentHash = null
```

`tool.proposed.targetPath` is the normalized cwd (`"."` for root);
`baseContentHash` is null; `argumentsBytes` covers canonical normalized args.
Raw command is only in the local proposal blob (`proposalRef`). `TOOL-2/4/5`
unchanged; `TOOL-3` amended: `write`/`edit` base hash; `command` validated
command/cwd/timeout with null base hash.

---

## 3. Lifecycle event reuse and split-lock transaction

No event type is added. Command uses the existing state machine and `tool.*`
events.

| Event | Command payload / behavior |
|---|---|
| `tool.proposed` | Existing shape; `toolName: "command"`, `targetPath: cwd`, `baseContentHash: null`, proposal hash/ref, `argumentsBytes`. No command text. |
| `tool.approval_requested` | Existing shape; `summary` content-free `command (cwd: <cwd>, timeoutMs: <timeoutMs>)`; `expiresAt: null`. UI loads exact command from verified local proposal blob. |
| `tool.approved` | `approvedBy: "user"` only. Policy approval for command is rejected (`TOOL_NOT_APPROVED`, details `reason: "command_requires_user_approval"`). |
| `tool.denied` | Existing shape; terminal; no spawn. |
| `tool.cancelled` | Existing shape; only `proposed`/`awaiting_approval`/`approved`, before spawn. |
| `tool.started` | Existing shape; `toolName: "command"`, `targetPath: cwd`, null file hashes/temp/pre-image, existing `raceDoctrine` const for schema uniformity. Appended/fsynced before spawn. |
| `tool.finished` | `verification: "process_exit_observed"`, required non-null `command: CommandResultSummary`; `result/read/patch` null; `directorySync: "not_applicable"`. Emitted for **every normal shell exit including non-zero**. |
| `tool.failed` | Existing shape + optional `command`; used for `COMMAND_TIMEOUT`, `COMMAND_CANCELLED`, `COMMAND_SPAWN_FAILED`, post-start `INTERNAL_ERROR` with exact stage/sideEffectPossible in §4.3. |
| `tool.outcome_unknown` | Existing shape; `reason: "crash_after_started"` or `"kill_failed"`; evidence `targetPath: cwd`, all hashes/temp/preImage null/false. |
| `tool.reconciled` | Existing shape; for command only `mode: "user_decision"`, `decidedBy: "user"`, non-empty `decisionId`; `hash_evidence` rejected. |
| `tool.result_projected` | Existing shape; `toolName: "command"`, content-free summary; metadata hashes/sizes/truncation/redaction labels; 4 KiB projection content is ephemeral. |
| `tool.progress` stream frame | Existing `durable:false` frame; payload extends `{message}` with optional `toolCallId`, `channel`, `chunkSeq`; runtime-built and version-stamped (`schemaVersion = run.contractVersion`), redacted ≤2 KiB UTF-8 command chunks; executor emits `CommandProgressChunk` only and never constructs StreamFrames. |

**Split-lock execution transaction for ALL tools (CR-01):**

1. Under lock: admit/validate the tool, verify run contract version and
   proposal/approval binding (thrown approval/proposal mismatches remain thrown
   with no tool event, unchanged 2.0.0 behavior), then call `ToolGateway.begin`.
   - If `begin` returns `{status:"rejected", error, stage:"preflight",
     sideEffectPossible:false}`: append+fsync `tool.failed` from `approved`
     using the existing error mapping (no `tool.started`, no controller), emit
     any dependent run transition, release the lock, and return the failed
     result. STALE_BASE, PATH_ESCAPE, TARGET_NOT_FILE, and command pre-spawn
     cwd/preflight rejection use this path.
   - If `begin` returns `{status:"started", started, run}`: append+fsync
     `tool.started` (for file tools this follows/encapsulates existing
     pre-image persistence; for command it precedes spawn), register per
     `(runId, toolCallId)` `AbortController`, mark executing, release lock.
2. Execute outside lock, passing additive `signal?: AbortSignal` (inside
   `run(signal, progressSink)`) to the host gateway input (not a wire change).
   For commands the runtime supplies a `CommandProgressSink` bound to
   `(runId, toolCallId, run.contractVersion)`; the executor emits
   `CommandProgressChunk`s and the runtime wraps them into `tool.progress`
   StreamFrames (`durable:false`, `schemaVersion = run.contractVersion`) and
   publishes them via the existing stream hub.
3. Under lock: append/fsync the single terminal tool event, then any run
   transition; remove controller/executing marker. Spawn failure after
   `tool.started` remains `stage: "pre_start"`.

`command.run.cancel` locks, durably emits `run.cancel_requested`, aborts the
registered controller synchronously, releases, waits for the tool terminal
outcome, then locks and appends the cancel command receipt before emitting
`run.cancelled(stage: "tool")`. First durable terminal outcome wins; cancel
after terminal only terminalizes the run; no command receipt is emitted
post-terminal (duplicates/replays after terminal emit no durable events). No
run-work `provider.*`/`tool.*`/`run.*` event follows a terminal run event,
except the frozen task-safety exception: post-terminal `tool.reconciled` for a
task-scoped unresolved outcome (REC-14, erratum 2.0.1). Timeout racing cancel:
actual terminator decides `COMMAND_TIMEOUT` vs `COMMAND_CANCELLED`; user cancel
still terminalizes run cancelled. Duplicate cancel is idempotent; kill failure
is `tool.outcome_unknown(kill_failed)`. Timeout wall-clock covers spawn → tree
reaped including bounded ≤5 s kill grace. Details in ADR §4.2–4.3 and
[COMMAND_TOOL_INTERFACE](COMMAND_TOOL_INTERFACE.md).

---

## 4. Accepted v2.1 schema deltas

Accepted design files: `docs/contracts/proposals/v2.1/common.schema.json`,
`command.schema.json`, `event.schema.json`, `errors.schema.json`,
`ports.schema.json`, `index.json` (frozen unchanged at
`packages/contracts/schemas/v2.1/`). They are copies of v2 extended as follows;
frozen v2 files are unchanged. A runtime validator registers the v2 and v2.1
sets under sibling bases (`v2/...`, `v2.1/...`) so the v2.1 mixed-snapshot
references (`../v2/event.schema.json`) resolve exactly as validated.

### 4.1 `common.schema.json` v2.1

- Title/description 2.1.0; `commandEnvelope.schemaVersion`,
  `eventEnvelope.schemaVersion`, and `streamFrame.schemaVersion` const `"2.1.0"`.
- `toolName.enum` adds `"command"`; `violetteError.code.enum` adds
  `COMMAND_TIMEOUT`, `COMMAND_CANCELLED`, `COMMAND_SPAWN_FAILED`.
- New `commandToolArguments`, `normalizedCommandToolArguments`,
  `commandStreamSummary`, `commandResultSummary`.
- `commandStreamSummary`: `blob` is `BlobResultRef | null` (null only when
  persistence failed), `totalBytes` non-negative integer, `truncated` boolean.
- `commandResultSummary`: required `cwd`, `timeoutMs`, `shell` (`cmd.exe`|`sh`),
  `exitCode` integer|null, `signal` string≤64|null, `durationMs`,
  `timeout`, `termination` (`exited|timed_out|cancelled|spawn_failed`),
  `stdout`/`stderr` stream summaries; `additionalProperties:false`.
- `streamFrame.payload` `tool.progress` branch: required `message` (1..2048),
  optional `toolCallId` uuid, `channel` stdout|stderr, `chunkSeq` integer ≥0;
  `additionalProperties:false`. Every stream frame (`provider.delta`,
  `provider.tool_call`, `tool.progress`) is runtime-built and stamped with the
  run `contractVersion`; executor/gateway never construct StreamFrames.
- Existing `readResultSummary`, `blobResultRef`, `runPolicy`, etc. unchanged.

### 4.2 `command.schema.json` v2.1

- Copy of v2 command schema with v2.1 common ref; `ToolProposePayload.allOf`
  adds `toolName: "command"` → `arguments: commandToolArguments`.
- `ToolDecidePayload`, `ToolExecutePayload`, `ToolReconcilePayload`,
  `TaskStartPayload`, `RunCancelPayload`, `SessionNotePayload` unchanged.

### 4.3 `event.schema.json` v2.1

- Copy of v2 event schema with v2.1 common ref; `ToolFinishedPayload`:
  - `command` property `CommandResultSummary | null`;
  - `verification` enum adds `"process_exit_observed"`;
  - `allOf` conditional: when `toolName: "command"`, `command` is required
    non-null and `verification` is `"process_exit_observed"`; when
    `toolName !== "command"`, `command` (if present) must be `null` and
    `verification` is restricted to `content_hash`/`read_completed`.
- `ToolFailedPayload`: optional `command: CommandResultSummary | null`; an
  `allOf` conditional requires `command` (if present) to be `null` when
  `toolName !== "command"`, so command summaries cannot appear on file-tool
  failures.
- `ToolOutcomeUnknownPayload.reason` adds `"kill_failed"`.
- Top-level `allOf` rejects runtime-scoped event types
  (`runtime.started`, `runtime.restarted`, `canon.repaired`,
  `canon.lease_broken`) in a 2.1.0 envelope (`then not schemaVersion 2.1.0`),
  enforcing the rule that runtime-scoped events stay 2.0.0.
- `RuntimeStartedPayload.contractVersion` remains const `"2.0.0"` (v2 events).
- Other event payloads unchanged except `toolName` enum via common.

### 4.4 `ports.schema.json` v2.1

- `proposalCore.contractVersion` and `storedProposal.contractVersion` are
  **const `"2.1.0"`** (no schema is loosened to accept both versions; 2.0.0
  proposals validate only against `schemas/v2/`). Conditional `toolName:
  "command"` requires `arguments: normalizedCommandToolArguments` and
  `baseContentHash: null`.
- `storedProposal` carries the same const `"2.1.0"` + command condition.
- `toolExecuteResult` adds optional `command: CommandResultSummary | null`.
- `canonSnapshot.rows.items` is `oneOf`:
  `{"$ref":"../v2/event.schema.json"}` or `{"$ref":"event.schema.json"}` —
  mixed 2.0.0/2.1.0 branch snapshots validate (HI-01).
- `compileResult.provenance.contractVersion` remains const `"2.0.0"`;
  Compile format/provenance unchanged. `compileRequest`/`unresolvedSideEffect`
  shapes unchanged.
- `toolResultProjection`, `rpcRequest`/responses unchanged.

### 4.5 `errors.schema.json` v2.1

- Copy of v2 errors schema with 2.1.0 description; `canonRow.properties.envelope`
  is `oneOf` `../v2/event.schema.json` or `event.schema.json` so mixed rows
  validate. `canonVersion` remains `2.0.0`.

### 4.6 `index.json` v2.1 manifest

`contractVersion: "2.1.0"`, `rpcProtocolVersion: "2.0"`,
`canonVersion: "2.0.0"`, unchanged caps (`maxEventBytes`, disk warning, read
limits, provider projection 4096), `toolNames` = read/write/edit/command,
`mutatingToolNames` = write/edit/command, command caps
(`default 120000`, `min 1000`, `max 600000`, `maxCommandBytes 8192`,
`store 1048576/stream`, `stream 65536/command`, `progress 2048/frame`), same
31 eventTypes / 7 commandTypes, schema file map.

---

## 5. Error codes and invariants

New `VioletteErrorCode` values:

| Code | Producer | Meaning |
|---|---|---|
| `COMMAND_TIMEOUT` | command executor/gateway | Timeout elapsed and tree was killed/reaped. `tool.failed`, `stage: "post_start"`, `sideEffectPossible: true`, `command.timeout:true`, `termination:"timed_out"`. |
| `COMMAND_CANCELLED` | command executor/gateway | Run cancellation killed/reaped tree. `tool.failed`, `stage:"post_start"`, `sideEffectPossible:true`, `termination:"cancelled"`; cancel command receipt appended before `run.cancelled(stage:"tool")`. |
| `COMMAND_SPAWN_FAILED` | command executor/gateway | Shell/child could not start. `tool.failed`, `stage:"pre_start"`, `sideEffectPossible:false`, `termination:"spawn_failed"`. |

Reused: `TOOL_NOT_ALLOWED` (2.0.0/unknown), `INVALID_PARAMS` (args/single-line/
cwd/timeout), `PATH_ESCAPE`/`PATH_CHANGED` (cwd realpath),
`TOOL_NOT_APPROVED` (including policy approval attempt for command),
`APPROVAL_MISMATCH`, `TOOL_OUTCOME_UNKNOWN`, `RUN_BLOCKED`,
`SCHEMA_VERSION_UNSUPPORTED`, `TOOL_ALREADY_FINISHED`, `INTERNAL_ERROR`
(post-start blob persistence/harness). No `COMMAND_KILL_FAILED`: unconfirmed
kill is `tool.outcome_unknown(reason:"kill_failed")`. New codes are not in
`IDEMPOTENT_RETRY_CODES`.

Normative amendments/additions: `TOOL-1` (2.1.0 tool surface includes command),
`TOOL-3` (base hash only write/edit; command null), `TOOL-9` (command requires
user approval; policy rejected); new `TEX-13` (shell/cwd/env/no-sandbox,
single-line), `TEX-14` (split-lock/cancel/timeout/tree kill), `TEX-15` (output
caps/projection/retention), `TEX-16`/`REC-16` (command unknown/reconcile),
`SEC-10` (env allowlist wording/tests), `SEC-11` (raw local blobs/Canon
metadata/redaction), `ENV-10` (run-scoped versions/legacy constants), plus
`COMPAT-1` (frozen 2.0.0 suites unchanged).

---

## 6. Frozen files that must change for 2.1.0

The wire-neutrality gate currently freezes `packages/contracts`,
`packages/conformance`, `packages/conformance-adversarial`, `docs/contracts`
(`packages/verification/src/wire-neutrality.ts`). Exact change set:

### `packages/contracts`

| Path | Action | Reason |
|---|---|---|
| `src/version.ts` | change | Keep `CONTRACT_VERSION="2.0.0"`; add `CONTRACT_VERSION_2_1_0`, `LATEST_CONTRACT_VERSION`, supported list, `ContractVersion`; no default change. |
| `src/tool-types.ts` | change | `ToolName` adds command; legacy constants/defs unchanged; add versioned constants/defs, `toolDefinitionsForRun`, `isToolNameForVersion`, command args/limits/`requiresBaseContentHash`. |
| `src/paths.ts` | change | Add `normalizeCommandCwd` (`.` root support; existing path rules). |
| `src/events.ts` | change | Add command result/stream types; optional `command` on finished/failed; `process_exit_observed`; `kill_failed`; command progress payload fields. |
| `src/errors.ts` | change | Add 3 command codes. |
| `src/agent.ts` | change (comments) | `ToolApprovalOracle`/`AgentLoopOptions.approve` docs: hook is for `write`/`edit` only and is never invoked for `command` (no type-level wide-open command oracle). |
| `src/ports/tool-gateway.ts` | change | Host-level additive only: `ToolScope.contractVersion: ContractVersion` (gateway ProposalCore/tool-event rows use the run version, not the global); optional `signal?: AbortSignal` on `ToolExecuteInput`/`execute`; optional `command?: CommandResultSummary \| null` on `ToolExecuteResult`; optional two-phase `begin?(input: ToolBeginInput): Promise<ToolBeginResult>` with host-only `ToolBeginInput`/`ToolBeginResult` (discriminated `started` with `run(signal, progress?: CommandProgressSink)` or `rejected` with typed `error`, `stage:"preflight"`, `sideEffectPossible:false`)/`ToolRunOutcome`/`ToolTerminalEvent`/`CommandProgressSink` types. No wire change. |
| `src/index.ts` | change (comment) | Update package comment to 2.1.0/two schema sets; export list unchanged. |
| `schemas/v2.1/{index,common,command,event,errors,ports}.*` | add | Copy the accepted design schemas from `docs/contracts/proposals/v2.1/` unchanged (frozen). |
| `package.json`, `package-lock.json`, `README.md` | change | Version 2.1.0 and two-schema-set description. |

**Byte-identical unchanged:** `schemas/v2/**`, `schemas/v1/**`,
`src/commands.ts`, `src/state-machines.ts`, `src/envelope.ts`,
`src/ports/provider.ts`, `src/ports/compile.ts`, all Canon framing/row/hash
files.

### `packages/conformance` and new suite

- **`packages/conformance/**` and `packages/conformance-adversarial/**` are
  byte-identical unchanged.** The frozen 46-scenario 2.0.0 suite and its schema,
  envelope, state-machine, RPC, Canon, security, and compile tests must pass
  unchanged against a 2.1.0 runtime for 2.0.0 runs.
- New `packages/conformance-2.1/**` suite (new files, not part of the frozen
  2.0.0 baseline) covers command/new-version cases CMD-V01..V16 and has its own
  scenario-count gate in `packages/verification`; the existing 46 gate remains.

### `docs/contracts`

| Path | Action | Reason |
|---|---|---|
| `CONTRACTS.md` | change | 2.1.0 contract: legacy/version constants, command tool, split lock, security, compatibility. |
| `TRACEABILITY.md` | change | Add new invariant rows/evidence; old 2.0 rows/evidence unchanged. |
| `IMPLEMENTATION_GUIDE.md` | change | Split-lock A1/A3/A4 obligations, command executor, version threading. |
| `CONTRACT_2_1_0_PROPOSAL.md` | change | This remediated proposal. |
| `COMMAND_OPEN_QUESTIONS.md` | add | No blocking questions; deferred items labeled. |
| `proposals/v2.1/{common,command,event,errors,ports}.schema.json`, `index.json` | add | Accepted design copy of the schema set (frozen copies are `packages/contracts/schemas/v2.1/`). |

**Byte-identical unchanged in `docs/contracts`:** `ERRATA_2_0_1.md`,
`OPEN_QUESTIONS.md`, `V2_SKELETON_LIMITATIONS.md`, and historical
review/decision records. `docs/adr/ADR-0006`,
`docs/integration/COMMAND_TOOL_INTERFACE`, and
`docs/decisions/COMMAND_DESIGN_REMEDIATION.md` are outside the frozen wire
surface.

### Non-frozen implementation surface

- `packages/runtime-core/src/{runtime-core,types}.ts`,
  `runtime-core/src/provider/{tool-result,batch,openai-stream,openai-compatible}.ts`,
  `runtime-core/src/state/projection.ts`: split-lock transaction/cancel
  controller (including `begin` rejected/started and `CommandProgressSink`
  wiring), run version stamping for events and stream frames, per-run tool
  definitions/provider raw-name parsing and call validation before frames,
  command projection, recovery/reconcile without file evidence, command
  status/exits.
- `packages/runtime-host/src/composition/types.ts`, `compose.ts`,
  `rpc/sidecar-server.ts`: forward/validate envelope versions, initialize
  negotiation, versioned `isToolNameForVersion` proposal/command handler gate
  (accept `command` for 2.1.0, reject `TOOL_NOT_ALLOWED` with no row for 2.0.0),
  expose `contractVersion`/signal/progress sink in host APIs.
- `packages/skeleton-composition/src/gateway.ts`: two-phase split-lock host
  gateway (`started`/`rejected`), signal/progress wiring to the runtime sink,
  command summary/sideEffect/error mapping, skip temp/evidence cleanup for
  command.
- `packages/execution/src/{gateway,types,proposal,path-guard,projection,errors}.ts`
  + new command executor (shell/argv/env/kill/caps/stream): use proposal/
  ToolScope `contractVersion`, `isToolNameForVersion`, `isMutatingTool`,
  `requiresBaseContentHash`, and `normalizeCommandCwd`; command base hash null;
  never compare against legacy `CONTRACT_VERSION`.
- `packages/client-sdk/src/client.ts`: negotiated version acceptance/default.
- `packages/compile/src/compiler.ts`: **source-only decoupling** — replace the
  global `CONTRACT_VERSION` used for the packet header/provenance with a
  compile-format-local `COMPILE_PACKET_VERSION = "2.0.0"` constant. Emitted
  bytes, packet format, header `[violette compile-packet v2.0.0]`, provenance
  `contractVersion: "2.0.0"`, and `packages/compile/test/**` are unchanged.
- `packages/verification/src/{conformance,security,wire-neutrality}.ts`:
  separate 2.1 suite count, command-executor security allowlist, canonical LF
  baseline hashing.
- `apps/ade/packages/ade-shell/**` approval/transcript/status UI and
  `packages/automation-api/**` sanitizer/projection checks as needed.
- New `packages/conformance-2.1/**` and tests/E2E.

---

## 7. Wire-neutrality baseline update

1. Before implementation, verify clean v0.4.0 tree passes
   `node scripts/wire-neutrality.mjs` and record canonical LF SHA-256 digests of
   every `schemas/v2/**` file. Keep `packages/conformance/**` unchanged.
2. Keep `CONTRACT_VERSION = "2.0.0"`; do not change frozen 2.0.0 conformance or
   compile tests. Add a regression assertion that canonical LF digests of
   `schemas/v2/**` equal the 2.0.0 freeze (including `index.json`
   `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c`).
3. Change `packages/verification/src/wire-neutrality.ts` to hash **canonical LF
   bytes** (normalize CRLF→LF before SHA-256, or hash git blobs) so Windows and
   POSIX checkouts produce the same baseline; keep paths/format compatible.
   This fixes MD-01 (the current baseline records Windows CRLF
   `57265d42…` while the freeze record uses LF `a8da…`).
4. Run the new 2.1 suite and the frozen 2.0.0 suite (unchanged) against a 2.1.0
   runtime for 2.0.0 runs; run strict Ajv on the frozen v2.1 schemas/boundary docs.
5. At 2.1 freeze, copy the accepted design schemas to `packages/contracts/schemas/v2.1/`, run
   `node scripts/wire-neutrality.mjs --write-baseline`, review that the baseline
   diff contains exactly §6's frozen-file set, and commit with the 2.1 contract.
   The 2.0 freeze remains tag `contracts-v2.0.0` and the canonical v2 digest
   check. The design-only addition of `docs/contracts/proposals/v2.1/**` and
   this proposal appears as added files to the current 2.0 snapshot until that
   regeneration; do not weaken the 2.0 baseline for them.

---

## 8. Backward-compatibility summary

- **Wire:** 2.0.0 schemas remain frozen/byte-identical; 2.1.0 is additive via
  a separate schema set and run-scoped version.
- **Constants:** `CONTRACT_VERSION` stays `"2.0.0"`; legacy `TOOL_NAMES`,
  `MUTATING_TOOL_NAMES`, `TOOL_DEFINITIONS`, proposal hashes, and Compile
  format/provenance stay 2.0.0. The Compile compiler uses its own
  `COMPILE_PACKET_VERSION = "2.0.0"` constant rather than the global contract
  constant (byte-identical output, tests unchanged). New code uses explicit 2.1
  constants/parameters.
- **RPC:** protocol 2.0, methods/framing unchanged; `initialize` negotiates
  requested 2.0.0/2.1.0.
- **Canon:** format/framing 2.0.0 unchanged; branches may contain 2.0.0 then
  2.1.0 rows; v2.1 verifier accepts both, v2.0 rejects 2.1.0 typed.
- **Suites:** frozen 2.0.0 conformance/compile suites pass unchanged for 2.0.0
  runs; new 2.1 suite separate with its own count gate.
- **Peers:** a 2.0.0 peer starting/joining a 2.0.0 run sees only 2.0.0 rows and
  no command. Mixed-version subscriptions are unsupported in v0.5.0: the app
  always negotiates `LATEST_CONTRACT_VERSION` (2.1.0); a 2.0.0 session stays
  on 2.0.0 runs and sees only 2.0.0 rows. Receiving a 2.1.0 row on a 2.0.0
  session is out of contract (current shell fails closed through its
  unsupported-version path; no typed protocol error or reinitialize promise).
- **Conclusion:** **2.1.0 is additive-safe under this remediated design**,
  assuming implementation follows the run-scoped version threading, legacy
  constants, unchanged frozen suites/schemas, split-lock transaction, and
  exact schema set. Any edit to v2 schemas, change to legacy constants, 2.1.0
  stamping of 2.0.0 runs, or command exposure in 2.0.0 runs breaks the claim.
