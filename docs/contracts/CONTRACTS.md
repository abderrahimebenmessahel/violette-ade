# NOVAADE Runtime Contracts

- **Contract version:** `1.0.0`
- **Status:** Accepted for the Windows-first walking skeleton. **Not** an authorization
  to build the production runtime, import Polycode, or integrate Theia.
- **Scope:** one local project, one task with one active run, an out-of-process Node
  runtime sidecar using typed JSON-RPC over stdio, a deterministic `FakeProvider`, and
  the `read` / `write` / `edit` tool surface.
- **Implementation status:** this repository ships **contracts, executable reference
  fakes, and a conformance kit**. The reference fakes are executable specifications,
  not production code.

Every invariant below has a stable ID. [TRACEABILITY.md](TRACEABILITY.md) maps every
ID to the executable test that checks it. [OPEN_QUESTIONS.md](OPEN_QUESTIONS.md)
contains the genuinely unresolved decisions; nothing in this document should be read
as silently deciding one of those.

---

## 1. Why these boundaries exist

The approved pivot ([ADR-0001](../adr/ADR-0001-polycode-pivot.md)) rejects the
published Polycode integration boundary because it lacks cancellation, a host-controlled
tool gateway, crash consistency, budgeted Compile, and egress controls. This contract
restates those gaps as positive, testable requirements:

1. Cancellation is a first-class signal, not process termination.
2. Tool execution is host-controlled and approval-bound.
3. A crash cannot silently duplicate or lose a side effect.
4. Compile is read-only, budgeted, and auditable.
5. Network egress and shell execution are excluded by default.
6. Event replay is durable and exact, not in-memory best effort.

### Non-goals

- No production runtime implementation is authorized here.
- No Theia integration, Electron packaging, terminal, or shell execution.
- No general `bash` tool. `read`, `write`, and `edit` are the complete v1 surface.
- No hosted inference proxy, witness egress, or synchronization service.
- No multi-user, multi-writer Canon, or distributed consensus.
- No claim of POSIX-equivalent durability on Windows beyond what §9 states honestly.

---

## 2. Versioning and compatibility

- **ENV-2** Every command and durable event carries `schemaVersion`. A receiver rejects
  any version it does not support with `SCHEMA_VERSION_UNSUPPORTED`; it never guesses.
- Versioning is semantic:
  - **MAJOR**: breaking envelope, state-machine, or durability semantics.
  - **MINOR**: additive event/command type, additive optional payload field, additive
    error code.
  - **PATCH**: documentation or schema clarification with no wire change.
- The JSON Schemas under `packages/contracts/schemas/v1/` are the machine-readable
  statement of v1. TypeScript types in `packages/contracts/src/` are the normative
  developer surface. They are tested for enum parity with `schemas/v1/index.json`.
- A downgrade is not negotiated. A runtime that only speaks v1 rejects v2 input.

---

## 3. Envelopes

Both kinds of message share one field set. Nulls are explicit, never missing.

| Field | Command | Durable event |
|---|---|---|
| `schemaVersion` | `"1.0.0"` | `"1.0.0"` |
| `commandId` | required UUID | the causing command, or `null` |
| `eventId` | `null` | required UUID |
| `seq` | `null` | non-negative integer |
| `projectId` | required slug | required slug |
| `taskId` | required slug | slug or `null` only for `runtime.*` |
| `runId` | slug, or `null` only for `command.task.start` | slug, or `null` only for `runtime.*` and task-start command receipts |
| `causationId` | UUID or `null` | UUID or `null` |
| `correlationId` | UUID or `null` | UUID or `null` |
| `timestamp` | RFC3339 UTC with milliseconds | same |
| `type` | `command.*` from the closed catalog | event type from the closed catalog |
| `canonRef` | `null` | `{branchId, rowIndex}` |
| `payload` | command payload | event payload |

- **ENV-1** All fields are present. `eventId`, `seq`, and `canonRef` are `null` on
  commands; `canonRef` is never null on a durable event.
- **ENV-3** `commandId`, `eventId`, `causationId`, and `correlationId` are UUIDs.
  `projectId`, `taskId`, `runId`, and `branchId` match `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`.
  Tool call IDs and approval IDs are UUIDs or opaque bounded strings as specified.
- **ENV-4** Timestamps are UTC RFC3339 with exactly three fractional digits and `Z`.
  Receivers do not reinterpret local time.
- **ENV-5** Any hashed or deterministically assembled value uses **canonical JSON**:
  object keys sorted by UTF-16 code unit, no whitespace, only plain objects/arrays,
  strings/booleans/null, and **safe integers**. Floats, `NaN`, `Infinity`, `undefined`,
  bigints, class instances, and `-0` with meaning are rejected with
  `CanonicalJsonError`.
- **ENV-6** A durable event is limited to `MAX_EVENT_BYTES = 262,144` canonical bytes.
  Larger payloads are rejected with `EVENT_TOO_LARGE`; they are not silently truncated.
- **ENV-7** Event and command `type` catalogs are closed in v1. Unknown types are
  rejected, not passed through.
- **ENV-8** For every durable event, `seq === canonRef.rowIndex`. JSON Schema 2020-12
  cannot express data-to-data equality, so this is enforced by the hand validator and
  Canon verification, and is tested against both.
- **ENV-9** `runId`/`taskId` nullability follows the table above. `runtime.*` events have
  no task/run; a task-start receipt may precede the run; every other event has both.

### Command and event catalogs

Commands (closed): `command.task.start`, `command.run.cancel`, `command.tool.propose`,
`command.tool.decide`, `command.tool.execute`, `command.tool.reconcile`,
`command.session.note`.

Durable events (closed): `runtime.started`, `runtime.restarted`, `user.message`,
`run.started`, `run.blocked`, `run.unblocked`, `run.cancel_requested`, `run.cancelled`,
`run.completed`, `run.failed`, `provider.started`, `provider.message_completed`,
`provider.aborted`, `provider.failed`, `session.summary_appended`, `tool.proposed`,
`tool.approval_requested`, `tool.approved`, `tool.denied`, `tool.cancelled`,
`tool.aborted`, `tool.started`, `tool.finished`, `tool.failed`, `tool.outcome_unknown`,
`tool.reconciled`, `command.received`, `command.completed`.

`provider.delta` and `tool.progress` are **stream frames**, not durable events (§11).

---

## 4. Run lifecycle

```
idle ──run.started──▶ running ──run.completed──▶ completed
                        │  ▲
           run.blocked  │  │ run.unblocked
                        ▼  │
                      blocked
running/blocked ──run.cancel_requested──▶ cancelling ──run.cancelled──▶ cancelled
running/blocked ──run.failed──▶ failed
```

- **RUN-1** Only the transitions above are legal. Terminal states accept no further run
  transitions. Illegal transitions are rejected with `ILLEGAL_TRANSITION` and emit no
  state event.
- **RUN-2** A `blocked` run cannot complete. `run.completed` from `blocked` fails with
  `RUN_HAS_UNRESOLVED_OUTCOMES`.
- **RUN-3** At most one run is active per task. A second `command.task.start` while a
  non-terminal run exists fails with `RUN_ALREADY_ACTIVE`.
- **RUN-4** Every run/tool event carries the same `projectId`, `taskId`, and `runId` as
  the run that owns it.
- **RUN-5** A run emits exactly one terminal event (`completed`, `cancelled`, or
  `failed`). Duplicate cancellation must not append a second terminal event.
- **RUN-6** Cancellation is idempotent. A duplicate `command.run.cancel` is absorbed
  (same command ID returns its recorded result; a new command ID against a terminal run
  is a no-op that returns the terminal stage).
- **RUN-7** A run with at least one unresolved side-effect outcome enters `blocked`.
  While blocked:
  - mutating tool proposals, approvals, and executions are rejected with `RUN_BLOCKED`;
  - `read` proposals/executions and `tool.reconcile` remain available;
  - provider turns are refused (the model must not accrue new work against a blocked run);
  - `run.completed` is refused.
- **RUN-8** A run may complete only with zero unresolved outcomes.
- **RUN-9** A terminal run rejects new commands with `RUN_TERMINAL`, except replay of an
  already-completed command ID, which returns the recorded result.

---

## 5. Tool proposal and approval

```
proposed ──tool.approval_requested──▶ awaiting_approval ──tool.approved──▶ approved
    │                                        │                              │
    └──tool.denied / tool.cancelled          └──tool.denied / tool.cancelled│
                                                                         tool.started
                                                                             ▼
                                                                         executing
                                                                        /    |    \
                                                             finished/  failed  outcome_unknown
                                                              succeeded          │
                                                                          tool.reconciled
                                                                        applied / not_applied
```

- **TOOL-1** The only tool names are `read`, `write`, and `edit`. `bash`, shell
  execution, process execution, and network tools are rejected with `TOOL_NOT_ALLOWED`.
- **TOOL-2** A proposal is immutable. Its `proposalHash` is SHA-256 over canonical JSON
  of the scope-aware `ProposalCore`:
  `{kind, contractVersion, projectId, taskId, runId, toolName, arguments, baseContentHash}`.
  A hash is never accepted from the caller as authoritative; it is recomputed.
- **TOOL-3** `write` and `edit` require `baseContentHash` (SHA-256 of the exact bytes the
  model based the change on), and a normalized project-relative path. `read` has no base
  hash. A missing/malformed base hash is `INVALID_PARAMS`.
- **TOOL-4** An approval is valid only for the exact `(toolCallId, proposalHash)` pair.
  A mismatched hash is `APPROVAL_MISMATCH` and leaves the proposal awaiting approval.
- **TOOL-5** An approval is single-use. After execution the tool is terminal; a second
  decision with a new command ID is `TOOL_NOT_APPROVED`, and a second execution is
  `TOOL_ALREADY_FINISHED` unless it is an idempotent replay of the same command ID.
- **TOOL-6** Denial is terminal. A denied tool emits `tool.denied` and can never execute.
- **TOOL-7** Every mutating command is idempotent by envelope `commandId`. A duplicate
  delivery returns the recorded result with `replayed: true` and performs no second
  side effect. Receipts are durable before side effects (§11).
- **TOOL-8** No automatic retry. A mutation whose outcome is unknown is never re-run
  under a new command ID without a new proposal and approval, or an explicit
  reconciliation decision.

`tool.approval_requested.expiresAt` is reserved for a future expiry policy. **v1 does
not enforce expiry** (see OPEN_QUESTIONS Q3). A non-null value is metadata only until a
MINOR contract bump defines enforcement.

`RunPolicy.approvalMode` also reserves `"mutations_only"`. The reference runtime
implements `"all"` only; auto-approving reads is **not** a v1 behavior (OPEN_QUESTIONS
Q12).

---

## 6. Tool execution

- **TEX-1** `tool.execute` is admitted only from `approved`, after re-checking the
  proposal hash. Run-level admission is evaluated first: a terminal run yields
  `RUN_TERMINAL`; a blocked run yields `RUN_BLOCKED` for mutating tools.
- **TEX-2** Duplicate execution by `commandId` returns the recorded result and performs
  no second mutation. The result includes `replayed: true`.
- **TEX-3** A new command ID for a tool that is already terminal is
  `TOOL_ALREADY_FINISHED`; it is never treated as a retry.
- **TEX-4** A tool has exactly one terminal outcome. Results are structured
  (`{toolCallId, commandId, toolName, targetPath, status, postContentHash, error, seq,
  replayed}`) and errors use the closed `NovaError` code set.
- **TEX-5** After `tool.outcome_unknown`, `execute` is refused with
  `TOOL_OUTCOME_UNKNOWN` (or `RUN_BLOCKED` at run admission) until reconciliation.
- **TEX-6** A stale base is rejected before any mutation. If the file's current hash
  differs from `baseContentHash`, the result is `STALE_BASE`, `sideEffectPossible:
  false`, and the file is untouched.
- **TEX-7** Paths are normalized to project-relative POSIX form; traversal, absolute
  paths, drive-qualified paths, UNC paths, control characters, symlinks, and Windows
  junctions that escape or sit on the target chain are rejected with `PATH_ESCAPE` or
  `PATH_CHANGED`.
- **TEX-8** Realpath and base hash are revalidated immediately before the atomic rename,
  not only at approval time. A change detected there aborts with `STALE_BASE` /
  `PATH_CHANGED` and no mutation.
- **TEX-9** The mutation protocol order is mandatory (§9). Conformance inspects the
  ordered filesystem audit emitted by the reference implementation.
- **TEX-10** `tool.started` durably records everything recovery needs: target path,
  base hash, planned post hash, pre-image blob ref, temp file name, `raceDoctrine`, and
  the executing `commandId`.
- **TEX-11** On success the observed file bytes equal `plannedPostContentHash`, and that
  hash is recorded in `tool.finished`. On failure before rename, the original bytes are
  unchanged and the temp file is removed.

---

## 7. Cancellation semantics

Cancellation is a command (`command.run.cancel`), not a transport-level abort. Its
effect depends on where the run is:

- **CAN-1** During provider streaming, cancellation aborts the provider through its
  `AbortSignal`. The provider stops yielding promptly; the runtime emits
  `provider.aborted` and then `run.cancelled` with `stage: "provider"`. No completion
  event is emitted for the partial stream.
- **CAN-2** Before `tool.started`, cancellation is honored without touching the file.
  Awaiting/approved tools emit `tool.cancelled`; the run emits one `run.cancelled` with
  `stage: "approval"` (or `idle`).
- **CAN-3** Between `tool.started` and the post-rename verification, cancellation waits
  for the current durable step boundary. It does not interrupt a rename or leave a
  half-written target. The tool completes or fails normally; cancellation then emits
  `run.cancelled` with `stage: "tool"`. It never emits `tool.cancelled` for work that
  already committed.
- **CAN-4** Cancellation is idempotent: duplicate delivery produces exactly one
  `run.cancelled` and one terminal state.
- **CAN-5** An aborted provider turn emits no tool proposals, approvals, or executions.
  Partial model output is discarded; only the frame count is recorded.
- **CAN-6** After the run is terminal, no new tool work is admitted.

Cancellation is **not** a kill signal for the sidecar. Process termination is a separate
lifecycle concern covered by restart reconciliation; a terminated process may leave a
side effect in the unknown state.

---

## 8. Filesystem mutation durability protocol

The reference implementation of this protocol lives in
`packages/conformance/src/reference/file-mutator.ts` and is audited by tests. Production
implementations must reproduce the order and barriers.

### 8.1 Preconditions

1. The proposal is approved and its hash matches.
2. The path normalizes inside the project; realpath and every path component are
   checked for symlinks/junctions.
3. The current file bytes hash equals `baseContentHash` (empty-file hash for creation).
4. `edit` requires `oldText` to occur exactly once.
5. New content and `plannedPostContentHash` are computed before any mutation.

### 8.2 Ordered protocol

| Step | Action | Barrier |
|---|---|---|
| 1 | Resolve target, reject escape/symlink | `preflight` |
| 2 | Read current bytes, verify base hash | `preflight` |
| 3 | Persist pre-image in content-addressed blob store, fsync blob, fsync blob dir | **before `tool.started`** |
| 4 | Append `tool.started` to Canon, fsync log (and dir where supported) | **before any mutation** |
| 5 | Write temp file in the target's own directory | same filesystem/volume |
| 6 | fsync temp file | **before rename** |
| 7 | Re-resolve realpath; re-read and re-hash target; compare to base | **immediately before rename** |
| 8 | Atomic rename(temp → target) | platform primitive |
| 9 | Platform directory durability operation; record honest result | `fsynced` or `unsupported_platform` |
| 10 | Re-read target; compare to planned post hash | **before `tool.finished`** |
| 11 | Store diff in blob store; append `tool.finished` with post hash and patch hash, fsync | terminal |

- **FS-1** The temp file is in the target's directory (same volume); cross-volume
  renames are not presented as atomic.
- **FS-2** The temp file is fsynced before rename.
- **FS-3** The pre-image is persisted and fsynced before `tool.started`.
- **FS-4** `tool.started` is persisted and fsynced before the first mutation attempt.
- **FS-5** If the process dies before rename, the original file is unchanged. After
  rename, the new bytes are fully visible; the temp file is gone. A failed pre-rename
  step removes the temp file.
- **FS-6** On POSIX the parent directory is fsynced. On Windows, Node exposes no
  directory fsync; the implementation records `unsupported_platform` and relies on NTFS
  metadata journaling plus post-rename verification. It must not claim a directory
  fsync it did not perform.
- **FS-7** The target is re-read after rename and compared to the planned post hash. A
  mismatch produces `POST_HASH_MISMATCH` with `sideEffectPossible: true`, never a false
  success.
- **FS-8** Hashing is **not** a compare-and-swap. The implementation records
  `RACE_DOCTRINE = "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas"`
  in `tool.started`. An external writer can change the file between the final
  revalidation and the rename; that change may be overwritten. The contract detects
  drift up to the last check and verifies the post state; it does not claim to eliminate
  external-write or symlink-swap races.

### 8.3 Blobs, not Canon content

File content, proposals, read results, diffs, and pre/post images are stored as
content-addressed blobs with SHA-256 names and fsync barriers. Canon stores only hashes,
paths, sizes, and metadata. A diff is computed from the pre-image and post-image blobs
(the reference diff is intentionally simple: common prefix/suffix plus removed/added
lines; it is not a minimal patch).

- **SEC-7** Canon, events, and logs never contain file contents or credentials. Tool
  proposals carry a proposal blob ref; `tool.finished` carries post and patch hashes.

---

## 9. Crash recovery and reconciliation

On startup the runtime:

1. Opens the Canon branch under the single-writer lease.
2. Verifies the entire branch. Failure is **fatal** (`CANON_INTEGRITY`); it never
   truncates, skips, or appends to an invalid log.
3. Replays rows into run/tool/command state using the same state machines.
4. Emits `runtime.restarted` (or `runtime.started` for a new branch) as the first new
   durable event, with the previous runtime ID and recovery counts.
5. Reconciles in-flight work.

- **REC-1** Any tool with durable `tool.started` and no terminal outcome emits
  `tool.outcome_unknown` and puts the run into `blocked` before any further mutating
  work is admitted.
- **REC-2** Reconciliation by **hash evidence** is decisive when the observed target
  hash equals the planned post hash (`applied`) or the base hash (`not_applied`). The
  runtime records `tool.reconciled` with `mode: "hash_evidence"`, `decidedBy:
  "runtime"`, `decisionId: null`, and the observed hash.
- **REC-3** If neither hash matches (including a missing file or external interference),
  the tool remains `outcome_unknown`. Only an explicit user decision resolves it:
  `mode: "user_decision"` with a non-empty `decisionId`.
- **REC-4** The two modes are distinct and always recorded. Hash evidence cannot carry a
  `decisionId`; user decisions cannot claim runtime authority.
- **REC-5** Reconciliation never re-executes the mutation. A reconciled tool is terminal
  (`reconciled_applied` / `reconciled_not_applied`). A new attempt requires a new
  proposal and approval.
- **REC-6** The run leaves `blocked` only when the unresolved set is empty. Each
  reconciliation records its evidence and then `run.unblocked` lists the reconciled
  tool calls.
- **REC-7** A crash **before** `tool.started` proves no side effect occurred (the
  protocol forbids mutation before that barrier). Recovery emits `tool.aborted` with
  `reason: "crashed_before_start"` and a failed/unknown command receipt. It does not
  retry.
- **REC-8** A crash **after** `tool.started` but before mutation reconciles as
  `not_applied` from base-hash evidence and removes any temp file.
- **REC-9** A crash **after** the atomic rename but before `tool.finished` reconciles as
  `applied` from the observed post hash. The file is never rewritten.
- **REC-10** Resolution events are durable before the run-state events that depend on
  them: `tool.outcome_unknown` precedes `run.blocked`; `tool.reconciled` precedes
  `run.unblocked`.
- **REC-11** Every unresolved outcome is mandatory in subsequent Compile Packets until
  reconciled. Compile refuses a request that omits one (§12).

A run with an unresolved outcome is never silently completed. It must be reconciled or
cancelled.

---

## 10. Durable event transport

Canon is the durable log; the transport publishes from it.

- **TRANS-1** Durable persistence precedes publication. `append` writes and fsyncs the
  Canon row, then notifies subscribers. A subscriber never observes an event that is not
  already durable.
- **TRANS-2** `subscribe(afterSeq)` yields durable events with `seq > afterSeq`, in
  ascending order, contiguous in the retained range. Replay is followed by live delivery
  with no gap at the join.
- **TRANS-3** Delivery is at-least-once. Replay after restart or reconnect may
  redeliver. Consumers deduplicate by `eventId` and by applied `seq`.
- **TRANS-4** Duplicate delivery causes no duplicate state change. The reference
  `OrderedEventConsumer` tracks applied IDs and rejects duplicates.
- **TRANS-5** Out-of-order delivery is handled defensively by buffering until contiguous.
  The transport itself publishes in order; the consumer must not assume it.
- **TRANS-6** After restart, `seq` continues from the last durable row (`head + 1`);
  no sequence number is reused. `runtime.restarted` is the first new event.
- **TRANS-7** A subscription whose requested position predates retained history fails
  with `EVENT_GAP` and the earliest available seq. It never silently skips rows.
- **TRANS-8** `provider.delta` and `tool.progress` are ephemeral stream frames. They
  carry `frameSeq`, `durable: false`, no durable `seq`, and are never replayed. Their
  content is not authoritative; the durable completion event is.
- **TRANS-9** Command receipts are durable before handlers run. `command.received`
  identifies the command and, for execute commands, the tool call. A duplicate command
  after restart returns the recorded outcome, a reconstructed result, or
  `COMMAND_OUTCOME_UNKNOWN`/`COMMAND_IN_PROGRESS`; it never re-executes a side effect.

The reference transport exposes a retention simulation for conformance
(`retainFromSeq`). Production retention/compaction is an open decision (Q4).

---

## 11. Canon

A branch is one append-only JSONL file plus a writer lease.

```
CanonRow {
  canonVersion: "1.0.0",
  branchId,
  rowIndex,
  prevRowHash: string | null,
  rowHash,
  envelope: EventEnvelope
}

rowHash = SHA-256(canonicalJson({
  canonVersion, branchId, rowIndex, prevRowHash, envelope
}))
```

`canonRef` is `{branchId, rowIndex}` only; it does not contain `rowHash`, so the row can
be hashed exactly as stored. `prevRowHash` is `null` only for row 0.

- **CANON-1** Exactly one writer per branch. The writer takes an exclusive lease; a
  second opener is `CANON_LOCKED`. The lease records the owner PID and is taken over only
  when that PID is demonstrably dead; takeover races are a documented residual risk.
- **CANON-2** Verification recomputes the chain and detects: malformed JSON, missing
  newline at EOF, row index gaps, chain breaks, envelope invalidity, seq/canonRef
  mismatch, and payload tampering. Editing any row breaks the chain at that row.
- **CANON-3** A malformed or truncated tail is an explicit failure
  (`CANON_TRUNCATED_TAIL`, `CANON_MALFORMED_ROW`), never silently skipped. A branch that
  does not verify is not opened for append and is not compiled.
- **CANON-4** Canon is independent of UI and transport. Its read surface takes and
  returns domain events; it has no Theia, RPC, or vendor imports.
- **CANON-5** `append` fsyncs the row before returning. An in-memory copy is not a
  durability claim.
- **CANON-6** Each row stores the complete event envelope. Replay reconstructs events
  exactly; no side table is required for ordering.
- **CANON-7** One branch is one writer. `session.summary_appended` is written only by the
  explicit `command.session.note` handler (or an equivalent explicit writer), never as a
  hidden Compile side effect.
- **CANON-8** Read APIs are read-only. No read path appends, repairs, or rewrites rows.

Lock recovery caveat: an ordinary lock file is not an OS lock. If a process dies between
acquiring the lease and releasing it, a restarted process relies on PID liveness. PID
reuse and a takeover race between two starters remain possible; the intended deployment
has the sidecar supervisor own startup (Q2).

---

## 12. Compile

Compile is a **pure, read-only function**:

```
compile(CompileRequest) -> CompileResult
```

- **CMP-1** Compile performs no Canon append, filesystem read, provider call, clock
  read, or randomness. The same request produces the same prompt bytes and result hash.
  It cannot append `session_summary`; that would be a caller command.
- **CMP-9** All inputs arrive in the request: verified Canon snapshot, unresolved side
  effects, user message, budget, selection output, assembly inputs. The compiler has no
  ambient dependencies.
- **CMP-6** Final assembly is byte-deterministic for fixed selected rows and fixed
  assembly inputs. Strings are normalized to LF; sections are joined with `\n\n`; no
  timestamps, locale, or working directory are read. The reference compiler is tested
  for identical output across repeated calls.
- **CMP-7** Compile requires a verified snapshot. If `verified` is not true, or the
  caller passes a snapshot that fails verification, it throws
  `COMPILE_UNVERIFIED_CANON` rather than compiling unverified history.
- **CMP-2** The budget covers the user message **and** all historical/mandatory
  sections. The hard limit is UTF-8 bytes (`maxPromptBytes`). Estimated tokens are
  `ceil(utf8Bytes / 4)` and are also enforced when `maxEstimatedTokens` is non-null.
  User input is never truncated: if mandatory content exceeds the budget, Compile
  throws `COMPILE_BUDGET_EXCEEDED`.
- **CMP-3** Trimming is deterministic and priority-based:
  1. header, unresolved side effects, session summary, active intent, user message,
     footer are mandatory;
  2. selected rows are considered in selector priority order, with a stable prefix
     policy: once one selected row does not fit, all remaining selected rows are
     omitted as `budget`;
  3. every omitted row is recorded in provenance with a reason. Nothing is silently
     dropped.
- **CMP-4** Every selected row is either rendered (with its byte count) or listed in
  `provenance.omittedRows` as `unsupported_type`, `missing_from_snapshot`, or
  `budget`. Selecting a non-renderable row does not fail the packet; it is represented
  as non-rendered.
- **CMP-5** A selected index absent from the snapshot is recorded as
  `missing_from_snapshot`, never ignored.
- **CMP-8** Unresolved side effects are mandatory. They are rendered in their own
  section, never trimmed, and every unresolved row in the snapshot must be supplied in
  the request with the matching `unknownEventId`. Missing or inconsistent entries throw
  `COMPILE_UNRESOLVED_MISSING` / `COMPILE_UNRESOLVED_INVALID`.
- **CMP-10** `provenance.deterministicAssembly` is `true` only for final assembly;
  `provenance.selectionDeterministic` is always `false`. LLM-assisted selection is an
  input and is not claimed to be deterministic.
- **CMP-11** Provenance is complete: branch/row count/last hash, selection mode/hash,
  section byte counts, rendered rows with byte sizes, omitted rows with reasons,
  mandatory row indices, unresolved tool call ids, budget, prompt bytes, token estimate,
  and result hash.

The reference assembler's sections are: header, mandatory unresolved effects, session
summary (caller-provided), active intent, selected rows, current user message, footer.
The header contains only request-derived values (IDs, canon position, selection mode),
so it changes only when its inputs do.

---

## 13. ProviderPort

```
stream(request, { signal }) -> AsyncIterable<ProviderFrame>
```

- **PROV-1** Providers require explicit configuration (`providerId`, `model`,
  `transport`, `maxOutputBytes`; `baseUrl` for HTTP; credential as a `SecretRef`).
  Missing configuration is `PROVIDER_CONFIG_REQUIRED`. No environment variable, default
  endpoint, or module-level default client is used.
- **PROV-2** The `AbortSignal` is honored. Abort stops further frames and throws an
  abort error promptly; the runtime records `provider.aborted`. Partial output is never
  turned into a completed message.
- **PROV-3** Two provider instances share no hidden client or mutable state. The
  deterministic `FakeProvider` proves independent scripts, call logs, and frames.
- **PROV-4** There is no default network fallback. A hosted proxy, witness call, or
  synchronization service requires an explicit future contract and security review.
- **PROV-5** Frames are `delta* → completed` or `error`. The completed message must equal
  the concatenated deltas; the runtime records the message hash, byte count, and frame
  count. Output beyond `maxOutputBytes` fails rather than truncating silently.

---

## 14. Security defaults

- **SEC-1** No implicit hosted inference. Provider credentials are `SecretRef`s resolved
  by the host; the runtime never reads `*_API_KEY`, `*_TOKEN`, or vendor key files.
- **SEC-2** No witness/sync egress. No HTTP, TLS, DNS, datagram, or fetch import in the
  contract pack. The static guard enforces this over contracts, conformance, and tests.
- **SEC-3** No bash or shell. The tool surface is exactly `read`, `write`, `edit`; no
  `child_process`, `execSync`, `spawnSync`, or equivalent. The guard flags them.
- **SEC-4** No secrets in events, Canon, logs, or fixtures. The runtime has no raw
  credentials to serialize; a secret-like-content scan runs over Canon in tests. Error
  `details` must be redacted metadata, never credentials or file contents.
- **SEC-5** Path traversal and symlink/junction escapes are explicit negative cases:
  `..`, absolute, drive-qualified, UNC, control characters, symlinked targets, and
  symlinked/junction ancestors are rejected. The guard and the symlink scenario exercise
  these. On Windows, junctions are detected through `lstat` and rejected anywhere on the
  chain.
- **SEC-6** Tests run without network access. The guard rejects network imports/globals
  in the contract pack.
- **SEC-7** File contents stay out of Canon. Blob storage is content-addressed and
  local; only hashes and metadata appear in events.

---

## 15. JSON-RPC over stdio

The sidecar boundary is JSON-RPC 2.0, one JSON value per line, UTF-8.

- **RPC-1** Framing: LF-terminated frames; a trailing CR is tolerated; blank lines are
  ignored; multiple frames per chunk and split frames are supported.
- **RPC-2** A malformed or oversized frame is a typed error (`PARSE_ERROR`,
  `FRAME_TOO_LARGE`) and does not corrupt the decoder. An unterminated frame at EOF is an
  error.
- **RPC-3** JSON-RPC `id` correlates the request/response. The durable idempotency key is
  the envelope `commandId`; retries may use a new JSON-RPC id with the same `commandId`.
- **RPC-4** Cancellation is the `command.run.cancel` command, not `$/cancelRequest`. This
  keeps cancellation durable and replayable.
- **RPC-5** Application errors map to JSON-RPC error `data` with the stable `NovaError`
  `code` and `retryable`; messages and details must not contain secrets or file content.

Suggested methods: `novaade/initialize`, `novaade/command`, `novaade/subscribe`,
`novaade/unsubscribe`, `novaade/ping`, `novaade/shutdown`; server notifications use
`novaade/event`. The observable contract for the walking skeleton is the command
envelope and event stream; the transport method names are a thin mapping.

---

## 16. Conformance kit

`@novaade/conformance` exports:

- `ConformanceTarget` / `ConformanceSystem`: an adapter surface for future
  implementations.
- `scenarios`: 24 executable scenarios with stable IDs and invariant tags.
- `runConformance(target)` / `runScenario(...)`: run the suite and return structured
  results.
- Reference fakes: `ReferenceSystem`, `JsonlCanon`, `DurableTransport`, `FakeProvider`,
  `ToolFileMutator`, `ReferenceCompiler`, `BlobStore`.
- `scanSourceFiles` / `findSecretLikeStrings`: the security guard.

Run:

```
cd packages/conformance
npm install
npm test        # tsc --noEmit + node --test
```

A new implementation supplies a `ConformanceTarget` and runs the same scenarios. Crash
injection and Canon-corruption hooks are optional capabilities; unsupported scenarios
are reported as `skipped` with a reason, never as passes.

---

## 17. Known limitations and residual risks

These are deliberate, documented limits. They are not claims that the problem is solved.

1. **Hash revalidation is not a CAS (FS-8).** An external writer can change the target
   between the last revalidation and `rename`; that write may be lost. Post-rename
   verification proves what the runtime wrote, not that no concurrent writer existed.
2. **Symlink/junction races.** The reference rejects symlinks/junctions on the current
   path chain, but a component can be swapped after the check. Windows has no portable
   `openat`/`O_NOFOLLOW` equivalent through Node.
3. **Windows directory durability.** Node cannot fsync a directory on Windows. The
   contract records `unsupported_platform` and relies on NTFS journaling plus post
   verification. Power-loss durability is therefore platform-dependent (Q1).
4. **Canon writer lease.** PID-based stale-lock takeover has PID-reuse and two-starter
   races. The intended supervisor owns startup; this is not a distributed lock (Q2).
5. **Reference crash simulation is in-process.** It releases the lease and leaves
   journal/temp state, but a real power cut, kernel crash, or file handle flush failure
   is outside the test model. The protocol order is audited; physical durability claims
   are limited to what `fsync` guarantees on the platform.
6. **Canon retention is unbounded in v1.** Gap detection is exercised with a simulated
   retention boundary; production compaction is undecided (Q4).
7. **Token counts are estimates.** `ceil(bytes/4)` is a stated heuristic, not a model
   tokenizer. A host that needs exact tokens must supply a different budget metric via a
   future contract.
8. **Secret detection is heuristic.** The scanner catches common key shapes and
   credential environment reads; it cannot prove the absence of every secret.
9. **The reference diff is not minimal.** It trims common prefix/suffix and emits
   removed/added lines for display; it is not a patch-generation algorithm.
10. **Approval expiry is metadata-only.** `expiresAt` is not enforced in v1 (Q3).
11. **Blob retention and redaction are unspecified.** Pre-images, post-images, read
    results, and diffs may contain user secrets; their retention and redaction policy is
    an open product/security decision (Q5).
12. **Sidecar supervision, backpressure, and multi-window routing are not implemented
    here.** They are walking-skeleton responsibilities, outside this contract pack.
13. **Read results are not size-capped by the contract.** The reference reads the whole
    file and stores it as a blob. A production implementation needs a cap/pagination
    decision (Q6).
14. **One task and one active run.** Multi-task/multi-project scheduling is not modeled
    (Q8).
15. **The reference implementation is not production code.** It uses a JSONL file and
    in-process fakes to make invariants executable. It does not prove performance,
    concurrency, or OS-level locking behavior.
16. **Packages ship TypeScript source.** `packages/contracts` and
    `packages/conformance` export `.ts` entry points and rely on Node's type stripping
    (`node >= 24`). A production distribution needs a build step or a bundler; this pack
    intentionally has none so the types, schemas, fakes, and tests stay in one place.
17. **In-process crash injection models process death, not hardware failure.** It
    releases the Canon lease and leaves journal/temp state, which is what the recovery
    protocol must handle. It does not model lost writes below the OS/durable-media
    boundary.

---

## 18. Independent review checklist

Items that should be reviewed outside this task:

- The mutation protocol order and Windows durability claims (§8, FS-1..8).
- The Canon hash format, malformed-tail policy, and writer-lease takeover (§11).
- Whether `blocked` should also refuse provider turns (RUN-7); this contract chooses the
  stricter behavior.
- Approval expiry and blob retention decisions (Q3, Q5).
- The RPC method names and sidecar lifecycle are illustrative; the durable envelope and
  event stream are the normative part.
- Every "not claimed" statement in §17 must remain not claimed until new evidence
  exists.
