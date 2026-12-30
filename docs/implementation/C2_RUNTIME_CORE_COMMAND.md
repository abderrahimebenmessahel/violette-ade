# C2 — RuntimeCore command-tool implementation report

- **Owner:** C2 (runtime-core changes for the 2.1.0 `command` tool)
- **Branch / worktree:** `task/cmd-runtime-core` / `D:/Nova ADE-worktrees/cmd-runtime-core`
- **Baseline:** `contracts-v2.1.0` (`6f158efe9eb4a75e58b2136854c3e585f7790ccc`)
- **Owned paths:** `packages/runtime-core/**`, `docs/implementation/C2_RUNTIME_CORE_COMMAND.md`
- **Frozen paths touched:** none (`packages/contracts`, `packages/conformance*`,
  `packages/execution`, `packages/runtime-host`, `packages/client-sdk`,
  `packages/skeleton-composition`, `packages/command-exec`, `apps/**`, `tests/**`,
  CI, `docs/contracts`, `docs/adr`, `docs/decisions`, `docs/integration` unchanged).
- **Contract issues:** none blocking; no frozen file changed.

## 1. Implemented behavior

### 1.1 Run-scoped contract version

- `startTask` accepts `contractVersion: "2.0.0" | "2.1.0"` (optional in-process
  default `"2.0.0"` for frozen 2.0 callers; hosts forward the envelope version),
  emits `command.received`/`run.started` at that version, and stores it on the
  `RunRecord` read from the durable `run.started` row (`RunRecord.contractVersion`).
- Every run-scoped durable row is stamped from the run record
  (`schemaVersionForEmit` / explicit run version), never the legacy constant.
  Runtime-scoped events (`runtime.started`, `runtime.restarted`,
  `canon.repaired`, `canon.lease_broken`) stay 2.0.0 and
  `RuntimeStartedPayload.contractVersion` stays `"2.0.0"`.
- Every stream frame is stamped from the run version:
  `provider.delta`, `provider.tool_call` (`startTurn`) and `tool.progress`
  (runtime-owned progress sink bound to `(runId, toolCallId, runVersion)`).
- `propose`, `decide`, `execute`, `reconcile`, `cancel`,
  `appendSessionSummary` verify the requested envelope version against the
  addressed run before any Canon row/receipt and throw
  `SCHEMA_VERSION_UNSUPPORTED` on mismatch. Unsupported version strings reject
  the same way.
- 2.0.0 runs use the legacy three-tool catalog (`toolDefinitionsForRun`),
  reject `command` proposals with `TOOL_NOT_ALLOWED` and reject provider
  `command` tool calls before any `provider.tool_call` frame (`TOOL_NOT_ALLOWED`);
  the legacy lock-held `ToolGateway.execute` path is preserved for 2.0.0 runs.
- Recovery of an orphan `command.received` `command.task.start` receipt with no
  `run.started` emits `command.completed` with the receipt row's
  `schemaVersion` (2.0.0 or 2.1.0).

### 1.2 Provider loop and approvals

- Provider requests use `toolDefinitionsForRun(run.contractVersion)` in both
  `runAgentLoop` and `startTurn` (also the default when tools are omitted).
- `openai-stream.ts` parses raw provider tool names instead of the legacy
  `isToolName` gate; `startTurn` validates each raw name against the run's
  allowed set *before* emitting the `provider.tool_call` frame. The
  OpenAI-compatible adapter passes `request.tools` names (the run catalog) as an
  adapter-level gate; empty `request.tools` keeps the legacy standalone
  three-tool behavior required by existing provider-hardening tests.
- Command proposals require explicit user approval:
  - `AgentLoopOptions.approve` / `ToolApprovalOracle` is never invoked for
    `command` (`isCommandProposal` guard); the loop pauses at
    `awaiting_approval` and resumes only after `command.tool.decide` (approve)
    plus `command.tool.execute`.
  - A command proposal/approval that ended `approvedBy: "policy"` is rejected
    with `TOOL_NOT_APPROVED` details `reason: "command_requires_user_approval"`
    (at proposal sync and at decision sync), and `execute` refuses any command
    tool without a durable `approvedBy: "user"` approval.
- Non-zero shell exits are ordinary `tool.finished`/succeeded results with
  `exitCode`; the loop continues to the next provider turn.
- Multi-call provider batches serialize command proposals/approvals/executions
  in order; same-path batch conflict detection is now strictly `write`/`edit`
  only (`mutationTargetKey` no longer treats `command` as path-mutating).

### 1.3 Split-lock execution transaction (2.1.0 runs, all tools)

For 2.1.0 runs (`read`, `write`, `edit`, `command`):

1. Under the runtime lock: version/tool/approval-state validation, admission
   (`RUN_BLOCKED`/`RUN_TERMINAL`/etc. before any row), proposal-hash/approval
   checks (thrown with no tool event), `command.received`, then
   `ToolGateway.begin({ ..., contractVersion: run.contractVersion })`.
   - Missing `begin` fails closed with `INTERNAL_ERROR` before any row.
   - `begin` `{ status: "rejected", error, stage: "preflight",
     sideEffectPossible: false }` appends `tool.failed` from `approved`
     (`stage: "preflight"`, `sideEffectPossible: false`, `command: null` for
     command), no `tool.started`, no controller, completes the execute receipt
     as failed, and returns the failed result.
   - `begin` `{ status: "started", started, run }` appends `tool.started`
     (rebound to the runtime `toolCallId`/`commandId`/`toolName`/`proposalHash`/
     `targetPath`), registers a per-`(runId, toolCallId)` `AbortController`,
     marks the tool executing via the durable row, and releases the lock.
2. Outside the lock: `run(signal, progressSink)` is awaited. The runtime creates
   the `CommandProgressSink` bound to `(runId, toolCallId, runVersion)` and
   wraps each `CommandProgressChunk` into a `tool.progress` `StreamFrame`
   (`durable: false`, run schema version, payload
   `{ message, toolCallId, channel, chunkSeq }`) published through the existing
   stream hub (`options.streams` + `streamFrames()`). The sink closes when the
   run ends; late chunks are dropped. External `execute({ signal })` is linked
   to the runtime-owned controller.
3. Under the lock: re-sync, append the first durable terminal tool event
   (`tool.finished` / `tool.failed` / `tool.outcome_unknown`) exactly once (if
   the tool is no longer `executing`, the durable terminal row wins and is
   reconstructed into the returned result), run `afterSync()` dependent run
   transition (`run.blocked` for unresolved outcomes), complete the execute
   receipt, and remove the controller/executing marker.
- Thrown gateway run errors map to a post-start `INTERNAL_ERROR` `tool.failed`
  (`sideEffectPossible: true`) unless the error is unrecoverable (crash
  simulation leaves the executing row for restart recovery).

### 1.4 Cancellation

- `command.run.cancel` under the lock emits/fsyncs `command.received` +
  `run.cancel_requested` (marking the run `cancelling`), aborts the registered
  tool controller(s) synchronously and the provider turn controller, then
  releases the lock. It waits for the provider turn handle and every registered
  tool execution's terminal boundary, then under the lock appends the cancel
  receipt (if still pending) before `run.cancelled(stage: "tool" | ...)`.
- First durable terminal tool outcome wins: a direct outcome (timeout/exit)
  is appended once; the cancel receipt follows the tool terminal row and
  precedes `run.cancelled`. Timeout racing cancel is decided by the returned
  terminal outcome (`COMMAND_TIMEOUT` vs `COMMAND_CANCELLED`) while the run is
  still terminalized cancelled. Cancel after the tool terminal row only
  terminalizes the run; pending approval/approved tools receive `tool.cancelled`.
- Duplicate/replayed cancels (same `commandId`, or a fresh cancel after the run
  is terminal) emit no durable rows.
- `kill_failed` returns `tool.outcome_unknown(reason: "kill_failed")` with
  null-hash command evidence; the task-scoped unresolved outcome is retained
  and survives `run.cancelled`. A non-cancelled running run is blocked through
  `afterSync()`.
- No `provider.*`/`tool.*`/`run.*` event is emitted after a terminal run event,
  except the frozen REC-14 post-terminal `tool.reconciled`. `projectToolResult`
  skips its durable `tool.result_projected` row if the run is already terminal.

### 1.5 Recovery and reconciliation

- Crash after `tool.started` for `command` recovers as
  `tool.outcome_unknown(reason: "crash_after_started")` with null evidence
  (`baseContentHash`/`plannedPostContentHash`/`observedContentHash` null,
  `tempPresent: false`, `preImageRef: null`); `buildEvidence` never calls the
  file-evidence source and `recover()` never performs hash reconciliation or
  temp cleanup for command tools. The interrupted execute receipt is completed
  as `unknown`.
- Startup interruption terminalization (`run.failed`, `INTERNAL_ERROR`,
  `details.reason: "app_closed"`) is unchanged; task-scoped unresolved commands
  remain blocking and reconcilable after the terminal run (REC-14).
- Command reconciliation is `user_decision` only: the runtime rejects a gateway
  result whose `mode !== "user_decision"` (`ILLEGAL_TRANSITION`,
  `reason: "command_requires_user_decision"`), recovery skips hash-evidence
  reconciliation for commands, and `afterReconciliation` never cleans temp
  files for commands.
- Reconcile remains available after a terminal run and never reopens it; the
  terminal run version stamps `tool.reconciled` (2.1.0).

### 1.6 Provider-bound command projection

`buildToolResultProjection` in `provider/tool-result.ts` builds a deterministic
command projection:

- metadata JSON includes `toolCallId`, `providerToolCallId`, `toolName`,
  `status`, `targetPath`, error `{code,message}`, and `exitCode`, `termination`,
  `timeout`, `durationMs`, `signal`, `cwd`, `timeoutMs`, `shell` plus
  stdout/stderr `{ blob, totalBytes, truncated }` from the durable
  `CommandResultSummary` (live result or durable terminal event fallback);
- stdout/stderr excerpts are read from the injected blob store (missing blobs
  tolerated), decoded with UTF-8 replacement, each capped at 1,200 bytes, and
  redacted (`redactProjection` covers the shared secret patterns and common
  output assignment shapes);
- the full projection is capped at 4,096 bytes on a UTF-8 boundary; only hashes,
  byte counts, truncation, redaction kinds, and a content-free summary are
  written to `tool.result_projected`.

`reconstructFromEvents` carries `command` on `tool.finished`/`tool.failed`
when present and `command: null` for `outcome_unknown` command tools.

## 2. Changed interfaces (runtime-core)

Public `RuntimeCore` method inputs gained optional `contractVersion:
ContractVersion` (all existing 2.0 callers stay source-compatible; hosts must
pass the wire envelope version):

```ts
startTask({ objective, message, commandId?, contractVersion? })
cancel({ reason?, commandId?, contractVersion? })
propose({ toolName, args, commandId?, providerToolCallId?, contractVersion? })
decide({ toolCallId, proposalHash, decision, approvalId?, reason?, commandId?, contractVersion? })
execute({ toolCallId, proposalHash, commandId?, contractVersion?, signal? })
reconcile({ toolCallId, resolution, decisionId, note?, commandId?, contractVersion? })
appendSessionSummary({ summary, commandId?, contractVersion? })
```

Internal/exported model changes:

- `RunRecord.contractVersion: ContractVersion` (set from the durable
  `run.started` schema version).
- `execute()` routes 2.1.0 runs through the split-lock `begin` transaction and
  keeps 2.0.0 runs on the legacy `execute` gateway path (with `signal` passed
  through).
- `ToolGateway.begin` (contract-level optional) is required for every tool in a
  2.1.0 run; `ToolScope.contractVersion` is supplied to `propose`/`decide`/
  `begin`/`execute`/`reconcile`.
- `openai-stream.ts` `OpenAIStreamContext` gained optional `allowedToolNames`;
  `decodeOpenAIStream` parses raw names when omitted.
- `provider/tool-result.ts` `redactProjection` patterns and command projection
  path; `provider/batch.ts` mutation conflict key is write/edit only.

## 3. Required host-composition inputs (C3/C4/C5)

1. **Version forwarding:** `SidecarServer`/runtime-host must pass
   `envelope.schemaVersion` as `contractVersion` to `startTask` and every
   run-scoped runtime method (`propose`, `decide`, `execute`, `reconcile`,
   `cancel`, `appendSessionSummary`) and keep 2.0.0 sessions on 2.0.0 runs.
2. **`ToolGateway.begin` for all tools in 2.1.0 runs:** the host gateway must
   implement `begin` for `read`/`write`/`edit`/`command`, return preflight
   rejections (`STALE_BASE`, `PATH_ESCAPE`, `TARGET_NOT_FILE`, command
   cwd/pre-spawn errors) as `{ status: "rejected", error, stage: "preflight",
   sideEffectPossible: false }`, and return `run(signal, progress)` that
   executes outside the runtime lock. A 2.1.0 host without `begin` fails closed
   `INTERNAL_ERROR`. Legacy `execute` remains for 2.0.0 hosts.
3. **Progress handoff:** the gateway wires
   `CommandExecutionRequest.onProgress` to the runtime-supplied
   `CommandProgressSink`; executor emits redacted `CommandProgressChunk`s
   (≤2 KiB) and neither gateway nor executor constructs `StreamFrame`s.
4. **Approval/decision policy:** gateway `decide` for `command` must record
   `approvedBy: "user"`; a `policy` approval is rejected at the runtime
   boundary with `TOOL_NOT_APPROVED`/`command_requires_user_approval`. The host
   UI must pause command proposals for explicit user approve/deny and call
   `command.tool.execute` separately; `AgentLoopOptions.approve` is ignored for
   commands.
5. **Reconciliation:** gateway `reconcile` must return
   `mode: "user_decision"` for command (no hash evidence, no temp cleanup) and
   `decidedBy: "user"`; host passes `decisionId`.
6. **Terminal payloads and blobs:** gateway `run` must return contract-shaped
   `ToolTerminalEvent` payloads (command result summary with
   `verification: "process_exit_observed"` on finished, `stage`/
   `sideEffectPossible`/`error`/`command` on failed, null-hash evidence on
   `outcome_unknown`); runtime appends them verbatim under lock. The host
   `BlobStorePort.read(ref)` must resolve command stdout/stderr blobs for the
   provider projection; the stream hub receives `tool.progress` 2.1.0 frames.
7. **Crash simulation:** `isUnrecoverable`-classified throws during `run` leave
   the `executing` row durable so restart recovery emits
   `crash_after_started`; normal `run` throws become post-start
   `INTERNAL_ERROR` failed outcomes.

## 4. Deviations / notes (non-blocking)

- `contractVersion` on in-process RuntimeCore methods is typed optional and
  defaults to `"2.0.0"` for source compatibility with frozen 2.0 tests/direct
  callers; hosts must always supply `envelope.schemaVersion`. A 2.1.0 run
  rejects an omitted (default 2.0.0) or wrong version with
  `SCHEMA_VERSION_UNSUPPORTED`.
- The OpenAI-compatible adapter retains an adapter-level tool-name gate driven
  by `request.tools` (which RuntimeCore fills with
  `toolDefinitionsForRun(run.contractVersion)`) and falls back to legacy
  `TOOL_NAMES` only when `request.tools` is empty; this preserves the frozen
  standalone provider-hardening test while runtime validation still precedes
  any `provider.tool_call` stream frame for all providers.
- Runtime rejects policy-approved command proposals/decisions only after the
  gateway returns/syncs; the host/execution gateway must also reject policy
  approval before writing `tool.approved` so the proposal is left unapproved in
  Canon (runtime provides the required error type and checks).
- Recovery of an orphan `command.received` task-start completion uses the
  receipt row's schema version; no other orphan-row schema behavior changed.
- Command projection tolerates missing output blobs by emitting empty excerpts
  with metadata blob/size/truncation indicators; post-start blob persistence
  failures remain the executor/gateway's `INTERNAL_ERROR` responsibility.
- No contract defect required a `CONTRACT_ISSUE` record.

## 5. Tests and results

Reproduction (offline; pinned Node 22.24.0):

```sh
export PATH="/c/Users/rimob/AppData/Roaming/fnm/node-versions/v22.24.0/installation:$PATH"
cd "D:/Nova ADE-worktrees/cmd-runtime-core"
npm test --workspace @violette/runtime-core
```

Result: **71 tests, 71 pass, 0 fail** (`npm run build && npm run typecheck &&
node --test`), including all 44 pre-existing 2.0.0 runtime-core tests/semantics
and 27 new command tests:

| New suite | Tests | Coverage |
|---|---|---|
| `test/command-version.test.ts` | 4 | 2.0.0 three-tool catalog + command rejected everywhere; 2.1.0 four-tool catalog + run event/stream frame stamping; mismatched versions fail `SCHEMA_VERSION_UNSUPPORTED` with no Canon row; sequential 2.0.0 → 2.1.0 runs keep per-run versions |
| `test/command-loop.test.ts` | 4 | approval pause/resume with non-zero exit continuing; `AgentLoopOptions.approve` never invoked; policy approval rejected at propose/decide/execute boundaries; multi-command batch serialization + write/edit-only conflict check |
| `test/command-projection.test.ts` | 6 | projection metadata/excerpts/redaction/blob indicators; durable terminal summary fallback; timeout metadata; 4 KiB excerpt bounds; missing blob/invalid UTF-8 handling; shared secret redaction shapes |
| `test/command-splitlock-cancel.test.ts` | 10 | split-lock `begin` rejection (preflight, no `tool.started`); lock release + progress frame publishing + sink close; missing `begin` fail-closed; cancel mid-command ordering/abort; timeout racing cancel; cancel after exit before terminal; cancel after terminal only terminalizes; duplicate/replayed cancels; cancel while approval pending; kill failure unresolved outcome + user-decision reconciliation |
| `test/command-recovery.test.ts` | 3 | crash after `tool.started` → `outcome_unknown(crash_after_started)` null evidence + blocked task + user reconcile; orphan `command.received` receipt version recovery; startup interruption terminalization retaining unresolved outcome |

Supporting fixtures: `test/support/command-gateway.ts` (2.1.0
`ToolGateway` with `begin`, preflight rejection, progress chunks, terminal
payloads, policy-approval overrides) and `test/support/command-harness.ts`
(offline Canon/DurableTransport/BlobStore harness with evidence call counters,
unrecoverable crash classifier, provider factory, custom gateways).
