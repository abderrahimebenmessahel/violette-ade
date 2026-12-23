# Violette ADE Runtime Contracts

- **Contract version:** `2.0.0`
- **Status:** **Frozen** at `2.0.0` for the walking skeleton (freeze record:
  [CONTRACTS_FREEZE_V2.md](../decisions/CONTRACTS_FREEZE_V2.md)). Not an authorization
  to build the production runtime, import Polycode, or integrate Theia.
- **Supersedes:** `1.0.0`, which was reviewed adversarially, rejected, and never frozen.
  The v1 schemas under `packages/contracts/schemas/v1/` and the v1 review artifacts are
  retained as historical evidence; they are not a compatibility promise.
- **Scope:** one local project, one task with sequential runs, an out-of-process Node
  runtime sidecar using typed JSON-RPC over stdio, a deterministic `FakeProvider`, a
  minimal model-driven tool loop, and the `read` / `write` / `edit` tool surface.
- **Implementation status:** this repository ships **contracts, executable reference
  fakes, and a conformance kit**. The reference is an executable specification, not
  production code. [IMPLEMENTATION_GUIDE.md](IMPLEMENTATION_GUIDE.md) separates what an
  implementation must reproduce from what is only a fake's choice.

Every invariant has a stable ID. [TRACEABILITY.md](TRACEABILITY.md) maps each ID to the
executable evidence that can fail when it is violated, or marks it uncovered.
[OPEN_QUESTIONS.md](OPEN_QUESTIONS.md) lists genuinely unresolved decisions.

---

## 1. Why these boundaries exist

The approved pivot ([ADR-0001](../adr/ADR-0001-polycode-pivot.md)) rejects the
published Polycode integration boundary because it lacks cancellation, a host-controlled
tool gateway, crash consistency, budgeted Compile, and egress controls. v1 restated
those gaps as requirements but contradicted several of them in its own reference; the
adversarial review ([CONTRACTS_REVIEW.md](../decisions/CONTRACTS_REVIEW.md)) and
[V2_REMEDIATION_REPORT.md](../decisions/V2_REMEDIATION_REPORT.md) record the correction.

### Non-goals

- No production runtime implementation is authorized here.
- No Theia integration, Electron packaging, terminal, or shell execution.
- No general `bash` tool. `read`, `write`, and `edit` are the complete surface.
- No hosted inference proxy, witness egress, or synchronization service.
- No multi-user, multi-writer Canon, or distributed consensus.
- No claim of power-loss durability on Windows beyond what §11 states honestly.
- No approval expiry in v2; it is deferred, not forgotten (§6).
- No line-range read API; ranges are bytes (§8).
- No Canon GC; size is a non-Canon metric (§11).

---

## 2. Versioning and compatibility

- **ENV-2** Every command and durable event carries `schemaVersion`. A receiver rejects
  any version it does not support with `SCHEMA_VERSION_UNSUPPORTED`; it never guesses.
- Versioning is semantic:
  - **MAJOR**: breaking envelope, state-machine, framing, or durability semantics.
  - **MINOR**: additive event/command type, additive optional payload field, additive
    error code.
  - **PATCH**: documentation or schema clarification with no wire change.
- The JSON Schemas under `packages/contracts/schemas/v2/` are the machine-readable
  statement of v2. TypeScript types in `packages/contracts/src/` are the normative
  developer surface and are tested for enum parity with `schemas/v2/index.json`.
- `schemas/v1/` remains in the tree as the reviewed historical artifact. Nothing in v2
  reads or accepts it.
- A downgrade is not negotiated. A runtime that only speaks v2 rejects v1 input.

---

## 3. Envelopes

Both kinds of message share one field set. Nulls are explicit, never missing.

| Field | Command | Durable event |
|---|---|---|
| `schemaVersion` | `"2.0.0"` | `"2.0.0"` |
| `commandId` | required UUID | the causing command, or `null` |
| `eventId` | `null` | required UUID |
| `seq` | `null` | non-negative integer |
| `projectId` | required slug | required slug |
| `taskId` | required slug | slug or `null` only for runtime-scoped events |
| `runId` | slug, or `null` only for `command.task.start` | slug, or `null` only for runtime-scoped events and task-start receipts |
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
- **ENV-4** Timestamps are UTC RFC3339 with exactly three fractional digits and `Z`.
- **ENV-5** Any hashed or deterministically assembled value uses **canonical JSON**:
  object keys sorted by UTF-16 code unit, no whitespace, only plain objects/arrays,
  strings/booleans/null, and safe integers. Floats, `NaN`, `Infinity`, `undefined`,
  bigints, class instances, and `-0` with meaning are rejected.
- **ENV-6** A durable event is limited to `MAX_EVENT_BYTES = 262,144` canonical bytes.
  It is rejected with `EVENT_TOO_LARGE`; it is not truncated. This is the code `append`
  throws, not only the schema's description (F12).
- **ENV-7** Event and command `type` catalogs are closed in v2. Unknown types are
  rejected, not passed through.
- **ENV-8** For every durable event, `seq === canonRef.rowIndex`, and `seq` is contiguous
  from 0. Enforced by the hand validator, Canon verification, and the framing reader.
- **ENV-9** `runId`/`taskId` nullability follows the table. Runtime-scoped events are
  `runtime.started`, `runtime.restarted`, `canon.repaired`, and `canon.lease_broken`.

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
`tool.reconciled`, `tool.result_projected`, `command.received`, `command.completed`,
`canon.repaired`, `canon.lease_broken`.

`provider.delta`, `provider.tool_call`, and `tool.progress` are **stream frames**, not
durable events (§14).

`canon.unlock` and Canon repair are **control-surface operations**, not RPC commands:
a branch that does not open cannot receive a command. They are startup options with an
explicit human `decisionId` and a durable record written before normal operation (§11).

---

## 4. Command serialization

- **CMD-1** State-changing handlers are serialized per runtime instance for one project
  and task. The state they transition from is re-read **inside** the serialized section;
  a check performed before an `await` is not admission.
- **CMD-2** A transition is validated against current state **before** the durable
  append. An event the state machine rejects never reaches Canon. The append and the
  in-memory commit are not separable by an exception.
- **CMD-3** A handler that loses a race returns the current state's typed error
  (`TOOL_NOT_APPROVED`, `ILLEGAL_TRANSITION`, …) or the recorded result. It does not
  append and then throw.

The reference implements this with one mutex per system. A production implementation may
use a queue, an actor, or a serialized event loop; the ordering guarantee is normative,
the mutex is not.

---

## 5. Run lifecycle

```
(no run) ──run.started──▶ running ──run.completed──▶ completed
                            │  ▲
               run.blocked  │  │ run.unblocked
                            ▼  │
                          blocked
running/blocked ──run.cancel_requested──▶ cancelling ──run.cancelled──▶ cancelled
running/blocked ──run.failed──▶ failed
```

- **RUN-1** Only the transitions above are legal. A terminal run accepts no further
  transition. Illegal transitions are rejected with `ILLEGAL_TRANSITION` and emit no
  state event.
- **RUN-2** A `blocked` run cannot complete (`RUN_HAS_UNRESOLVED_OUTCOMES`).
- **RUN-3** At most one run is **active** per task. A second `command.task.start` while a
  non-terminal run exists fails with `RUN_ALREADY_ACTIVE`.
- **RUN-3a** Run state is keyed by `runId`. When the current run is terminal, a new run
  may start with a new `runId`; the previous run's record is retained and never
  transitions again. Replay selects the run record by the event's `runId`. A second
  `run.started` for one `runId` is corruption.
- **RUN-4** Every run/tool event carries the same `projectId`, `taskId`, and `runId` as
  the run that owns it.
- **RUN-5** A run emits exactly one terminal event (`completed`, `cancelled`, or
  `failed`). Duplicate cancellation never appends a second.
- **RUN-6** Cancellation is idempotent. A duplicate `command.run.cancel` with the same
  command ID returns its recorded result; a new command ID against a terminal run is a
  no-op that returns the terminal stage.
- **RUN-7** A run with at least one unresolved side-effect outcome enters `blocked`.
  While blocked: mutating proposals/approvals/executions are rejected with `RUN_BLOCKED`;
  `read` proposals/executions and `tool.reconcile` remain available; provider turns are
  refused; `run.completed` is refused.
- **RUN-8** A run may complete only with zero unresolved outcomes in its task.
- **RUN-9** A terminal run rejects new commands with `RUN_TERMINAL`, except replay of an
  already-completed command ID, which returns the recorded result.
- **RUN-10** At most one provider turn is in flight per run. A second `startTurn` fails
  with `TURN_IN_PROGRESS` and emits no provider event. At most one tool call is
  outstanding (awaiting approval, approved, or executing); a second proposal fails with
  `TOOL_IN_PROGRESS`. A parked `outcome_unknown` tool is not outstanding.
- **RUN-11** A new run starts `blocked` when its task already has unresolved mutating
  outcomes (§6 of the decision record). Cancelling the previous run does not clear them.
- **RUN-13** Compile for a run includes **all task-scoped unresolved outcomes**, not only
  the current run's.
- **RUN-14** An unresolved mutating outcome belongs to the **task** that produced it.
  Admission, `completeRun`, and the `blocked` transition consult the task-scoped set; a
  terminal run's unresolved outcome remains visible in history and continues to block
  mutations in later runs until reconciled.

---

## 6. Tool proposal and approval

```
proposed ──tool.approval_requested──▶ awaiting_approval ──tool.approved──▶ approved
    │  ▲                                     │                              │
    │  └──────────── tool.approved (policy, read)                          tool.started
    └── tool.denied / tool.cancelled         └── tool.denied/cancelled        ▼
                                                                          executing
                                                                         /    |    \
                                                                  finished/ failed  outcome_unknown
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
  model based the change on) and a normalized project-relative path. `read` has no base
  hash. A missing/malformed base hash is `INVALID_PARAMS`.
- **TOOL-4** An approval is valid only for the exact `(toolCallId, proposalHash)` pair.
  A mismatched hash is `APPROVAL_MISMATCH` and leaves the proposal awaiting approval.
- **TOOL-5** An approval is single-use. After execution the tool is terminal; a second
  decision with a new command ID is `TOOL_NOT_APPROVED`.
- **TOOL-6** Denial is terminal. A denied tool emits `tool.denied` and can never execute.
- **TOOL-7** Every mutating command is idempotent by envelope `commandId`. A duplicate
  delivery returns the recorded result with `replayed: true` and performs no second side
  effect. Receipts are durable before handlers run.
- **TOOL-8** No automatic retry. An unknown outcome is never re-run under a new command ID
  without a new proposal and approval, or an explicit reconciliation decision.
- **TOOL-9** `RunPolicy.approvalMode` is **`mutations_only`**, and it is the only value.
  A `read` proposal is approved by durable policy approval with `approvedBy: "policy"` and
  an `approvalId` that identifies the policy decision. `write`/`edit` require a durable
  user approval. There is no `"all"` mode in v2.
- **TOOL-10** `tool.approval_requested.expiresAt` is always `null`. Approval expiry is
  **deferred**: no `expiresAt` enforcement, no expiry event, and no expiry state exists.
- **TOOL-11** The policy is immutable for the lifetime of a run. It is recorded in
  `run.started`; changing it requires a new run.
- **TOOL-12** `tool.proposed` distinguishes the provider's identifier from the runtime's:
  `providerToolCallId` is metadata (nullable for a host proposal), `toolCallId` is the
  runtime authority, and `origin` is `provider` or `host`. Neither may be used to forge
  the other.

---

## 7. Tool execution and paths

- **TEX-1** `tool.execute` is admitted only from `approved`, after re-checking the
  proposal hash. Run-level admission is evaluated first.
- **TEX-2** Duplicate execution by `commandId` returns the recorded result and performs
  no second mutation.
- **TEX-3** A new command ID for a terminal tool is `TOOL_ALREADY_FINISHED`; never a retry.
- **TEX-4** A tool has exactly one terminal outcome. Results are structured and errors
  use the closed `VioletteError` code set.
- **TEX-5** After `tool.outcome_unknown`, `execute` is refused with
  `TOOL_OUTCOME_UNKNOWN` (or `RUN_BLOCKED` at run admission) until reconciliation.
- **TEX-6** A stale base is rejected before any mutation. If the file's current hash
  differs from `baseContentHash`, the result is `STALE_BASE`, `sideEffectPossible:
  false`, and the file is untouched.
- **TEX-7** Paths are normalized to project-relative POSIX form. Traversal, absolute,
  drive-qualified, UNC, and control-character paths are rejected. Symlinks and Windows
  junctions are resolved with `realpath`; links that resolve **inside** the project are
  allowed, links that resolve **outside** are rejected with `PATH_ESCAPE` or
  `PATH_CHANGED`. Validation is repeated immediately before mutation, because a path that
  was inside at proposal time may resolve elsewhere at mutation time.
- **TEX-8** Realpath, link policy, and base hash are revalidated immediately before the
  atomic rename, not only at approval time.
- **TEX-9** The mutation protocol order is mandatory (§9). Conformance inspects the
  ordered filesystem audit.
- **TEX-10** `tool.started` durably records everything recovery needs: target path, base
  hash, planned post hash, pre-image blob ref, temp file name, `raceDoctrine`, and the
  executing `commandId`.
- **TEX-11** On success the observed file bytes equal `plannedPostContentHash`, and that
  hash is recorded in `tool.finished`. On failure before rename, the original bytes are
  unchanged and the temp file is removed.
- **TEX-12** A target with `nlink > 1` is rejected with **`PATH_HARD_LINK`** where the
  platform exposes the link count. A hard link is a regular file to every path check, so
  a read through one can return content stored outside the project; rejecting it is the
  only available defense. Links whose count cannot be read remain a documented residual
  risk (§17).

---

## 8. Reads

- **READ-1** `read` accepts `{path, offset?, limit?}`. `offset` is a 0-based **byte**
  offset; `limit` is a byte count. There is no line-range API in v2.
- **READ-2** The default limit is `64 KiB`; the hard maximum is `256 KiB`. A request above
  the maximum is clamped, not rejected. `offset` beyond EOF is `INVALID_PARAMS`.
- **READ-3** The result reports `offset`, `totalBytes`, `returnedBytes`, `truncated`, and
  `nextOffset` (null at EOF) in `tool.finished.read`. The stored blob is exactly the
  returned slice.
- **READ-4** A range never splits a UTF-8 code point: an offset inside a sequence advances
  to the next boundary; an end inside a sequence retreats to the previous boundary. CRLF
  is preserved byte-for-byte.
- **READ-5** A crashed read is `tool.aborted` with `reason: "crashed_during_read"`. It has
  no external side effect and does not block the run (§10).

---

## 9. Filesystem mutation durability protocol

The reference implementation lives in
`packages/conformance/src/reference/file-mutator.ts` and is audited by tests. Production
implementations must reproduce the order and barriers.

| Step | Action | Barrier |
|---|---|---|
| 1 | Resolve target, apply link policy, reject escape | `preflight` |
| 2 | Read current bytes, verify base hash | `preflight` |
| 3 | Persist pre-image in content-addressed blob store, fsync blob and blob dir | **before `tool.started`** |
| 4 | Append `tool.started` to Canon, fsync log (and dir where supported) | **before any mutation** |
| 5 | Write temp file in the target's own directory | same filesystem/volume |
| 6 | fsync temp file | **before rename** |
| 7 | Re-resolve realpath/link policy; re-read and re-hash target; compare to base | **immediately before rename** |
| 8 | Atomic rename(temp → target) | platform primitive |
| 9 | Platform directory durability operation; record honest result | `fsynced` or `unsupported_platform` |
| 10 | Re-read target; compare to planned post hash | **before `tool.finished`** |
| 11 | Store diff in blob store; append `tool.finished`, fsync | terminal |

- **FS-1** The temp file is in the target's directory (same volume).
- **FS-2** The temp file is fsynced before rename.
- **FS-3** The pre-image is persisted and fsynced before `tool.started`.
- **FS-4** `tool.started` is persisted and fsynced before the first mutation attempt.
- **FS-5** If the process dies before rename, the original is unchanged. After rename the
  new bytes are fully visible; the temp file is gone. A failed pre-rename step removes the
  temp file.
- **FS-6** On POSIX the parent directory is fsynced. On Windows, Node exposes no directory
  fsync; the implementation records `unsupported_platform` and claims nothing more. **A
  rename is atomic with respect to concurrent readers in the running system; its survival
  across power loss is not guaranteed by Node. Post-rename verification proves the visible
  bytes before a power loss; startup reconciliation decides the recovered state; neither
  restores a lost rename.** UI wording is "committed in the running system", never
  "power-loss durable".
- **FS-7** The target is re-read after rename and compared to the planned post hash. A
  mismatch produces `POST_HASH_MISMATCH` with `sideEffectPossible: true`.
- **FS-8** Hashing is **not** a compare-and-swap. `RACE_DOCTRINE` is recorded in every
  `tool.started`; an external writer can change the file between the final revalidation
  and the rename, and that change may be overwritten. Post-rename verification proves what
  the runtime wrote, not that no concurrent writer existed.
- **FS-9** A non-cooperating process that ignores the advisory lease can write the same
  branch. The lease is not an OS lock (§11, §17).

---

## 10. Crash recovery and reconciliation

On startup the runtime:

1. Opens the Canon branch under the fenced single-writer lease.
2. Verifies every complete frame. Non-tail failure is fatal; an incomplete final frame is
   repairable only via the human repair flow (§11).
3. Replays rows into per-`runId` run state, tool state, and the command ledger using the
   same state machines as live handling.
4. Appends `canon.lease_broken` / `canon.repaired` when those control operations ran,
   then `runtime.restarted` (or `runtime.started` for a new branch).
5. Reconciles in-flight work and repairs partially applied state.

- **REC-1** A **mutating** tool (`write`, `edit`) with durable `tool.started` and no
  terminal outcome emits `tool.outcome_unknown` and blocks the active run. A `read` in the
  same position emits `tool.aborted` with `reason: "crashed_during_read"` and does not
  block.
- **REC-2** Reconciliation by **hash evidence** is decisive when the observed target hash
  equals the planned post hash (`applied`) or the base hash (`not_applied`). It records
  `mode: "hash_evidence"`, `decidedBy: "runtime"`, `decisionId: null`.
- **REC-3** If neither hash matches (including a missing file or external interference),
  the tool remains `outcome_unknown`. Only an explicit user decision resolves it:
  `mode: "user_decision"` with a non-empty `decisionId`.
- **REC-4** The two modes are distinct. Hash evidence cannot carry a `decisionId`; user
  decisions cannot claim runtime authority.
- **REC-5** Reconciliation never re-executes the mutation. A reconciled tool is terminal.
  A new attempt requires a new proposal and approval.
- **REC-6** The run leaves `blocked` only when the task's unresolved set is empty. Each
  reconciliation records its evidence, then `run.unblocked` lists the reconciled calls.
- **REC-7** A crash **before** `tool.started` proves no side effect occurred. Recovery
  emits `tool.aborted` with `reason: "crashed_before_start"` and a failed command receipt.
  It does not retry.
- **REC-8** A crash **after** `tool.started` but before mutation reconciles as
  `not_applied` from base-hash evidence and removes any temp file.
- **REC-9** A crash **after** the atomic rename but before `tool.finished` reconciles as
  `applied` from the observed post hash. The file is never rewritten.
- **REC-10** Resolution events are durable before the run-state events that depend on
  them: unknown precedes blocked; reconciled precedes unblocked.
- **REC-11** Every task-scoped unresolved outcome is mandatory in subsequent Compile
  packets until reconciled. Compile refuses a request that omits one (§13).
- **REC-12** Startup recovery is idempotent for a partially applied reconciliation. Before
  serving commands, a run in `blocked` with zero unresolved outcomes emits `run.unblocked`
  listing the reconciled calls (or is cancelled if it was cancelling). A run must never be
  `blocked` with an empty unresolved set.
- **REC-13** Multi-event recovery steps (unknown→blocked, reconciled→unblocked) are either
  written atomically or repaired by the next startup. The intermediate state is
  crash-recoverable, not a dead end.
- **REC-14** Reconciliation of a terminal run's tool remains available while the task has
  unresolved outcomes; the resolution is task-scoped and the next active run observes it.
- **REC-15** A run that is cancelled with unresolved outcomes does not clear them. This is
  the deliberate asymmetry: per-run run state, task-scoped mutation safety.

---

## 11. Canon: framing, verification, repair, lease, size

A branch is one append-only file of framed rows plus a fenced writer lease.

### 11.1 Frame

```
VIOLETTE-CANON-FRAME 2 <payloadBytes> <payloadDigest>
<canonical JSON row, exactly payloadBytes bytes>
COMMIT <frameDigest>
```

`frameDigest = SHA-256(header + "\n" + payload + "\n")`. The canonical row shape is:
`{canonVersion: "2.0.0", branchId, rowIndex, prevRowHash, rowHash, envelope}`;
`rowHash = SHA-256(canonical JSON of {canonVersion, branchId, rowIndex, prevRowHash, envelope})`.

- **CANON-1** Exactly one writer per branch. The writer takes an exclusive lease; a second
  opener is `CANON_LOCKED`. The lease records `ownerId`, `pid`,
  `processCreationTime` (where available), `bootId` (where available), a random
  `fencingToken`, and `acquiredAt`.
- **CANON-1a** "Demonstrably dead" requires more than a PID. A different boot id, or a
  different process creation identity on the same boot, proves staleness. A PID match
  without creation identity is **ambiguous**, not live.
- **CANON-1b** Ambiguous or legacy ownership requires a human override: a control-surface
  operation with explicit confirmation and a non-empty `decisionId`. It records a durable
  `canon.lease_broken` with the previous lease before any other append. A demonstrably
  live lease is never overridden, even by a human.
- **CANON-1c** The fencing token is verified before appends where practical. The reference
  re-reads the lock; a mismatch is `CANON_LOCKED`.
- **CANON-2** Verification recomputes every frame digest, row hash, chain link, row index,
  envelope validity, and `seq`/`canonRef` equality. Editing any complete frame is detected
  at that frame.
- **CANON-3** Failure is explicit and typed: an incomplete final frame is
  `CANON_TRUNCATED_TAIL`; a malformed complete frame/row is `CANON_MALFORMED_ROW`; a
  digest or chain mismatch is `CANON_HASH_MISMATCH`; an index gap is
  `CANON_ROW_INDEX_GAP`. A branch that does not verify is not appended to and not
  compiled.
- **CANON-4** Canon is independent of UI and transport. It has no Theia, RPC, or vendor
  imports.
- **CANON-5** `append` fsyncs the frame before returning. An in-memory copy is not a
  durability claim.
- **CANON-6** Each frame stores the complete event envelope. Replay reconstructs events
  exactly.
- **CANON-7** `session.summary_appended` is written only by `command.session.note`, never
  as a Compile side effect.
- **CANON-8** Read APIs are read-only. No read path appends, repairs, or rewrites rows.
- **CANON-9** Only an **incomplete final frame** is eligible for repair. Repair requires a
  human `decisionId` and explicit confirmation; it copies the complete original file to a
  quarantine area with a metadata record (original digest, discarded suffix bytes and
  digest, decision id), truncates to the last valid frame boundary, and appends
  `canon.repaired` before normal operation resumes. Corruption in a complete frame or
  earlier in the file remains fatal and is refused with `CANON_REPAIR_REFUSED` /
  `CANON_MALFORMED_ROW`.
- **CANON-10** Framing is length-prefixed, digest-protected, and commit-marked. This makes
  a torn append detectable. Detectable is not recoverable, recoverable is not durable, and
  the frame is not claimed to be power-loss-proof.
- **CANON-11** Canon size is a **non-Canon metric**. Crossing `64 MiB` reports a warning
  once per crossing through `sizeMetric()`; it writes no event, truncates nothing, and
  changes no retention. The documented remedy is to start a new task/branch. No GC exists.
- **CANON-12** Startup verification cost is linear in branch bytes and rows. It is measured
  by the conformance harness; no performance guarantee is implied by the fake.
- **CANON-13** Only `<branchId>.branch` is verified. Sibling files from older or buggy
  layouts are ignored; this is stated so the P7 sibling-verification finding is not
  silently inherited.

### 11.2 Write-protection wording

Post-rename verification proves visible bytes at the target at that instant. It is not a
durability argument and does not restore a lost rename after power loss. Startup
reconciliation reads what survived and may report `not_applied`; a user who saw
"succeeded" can see the change vanish and then be told it was never applied. Do not
present this as crash-safe.

---

## 12. Durable event transport

- **TRANS-1** Durable persistence precedes publication. `append` writes and fsyncs the
  Canon frame, then notifies subscribers.
- **TRANS-2** `subscribe(afterSeq)` yields durable events with `seq > afterSeq`, ascending
  and contiguous in the retained range, then live delivery with no gap at the join.
- **TRANS-3** Delivery is at-least-once. Consumers deduplicate by `eventId` and by applied
  `seq`.
- **TRANS-4** Duplicate delivery causes no duplicate state change. `OrderedEventConsumer`
  drops a duplicate at an already-applied seq without comparing ids; that is the stated
  contract, not a hidden conflict check.
- **TRANS-5** Out-of-order delivery is handled defensively by buffering until contiguous.
- **TRANS-6** After restart, `seq` continues from the last durable row; no seq is reused.
  `runtime.restarted` is the first new non-control event.
- **TRANS-7** A subscription whose requested position predates retained history fails with
  `EVENT_GAP` and the earliest available seq. It never silently skips rows.
- **TRANS-8** Stream frames are ephemeral, carry `frameSeq`/`durable: false`, no durable
  `seq`, and are never replayed.
- **TRANS-9** Command receipts are durable before handlers run. A duplicate after restart
  returns the recorded outcome, a reconstructed result, or
  `COMMAND_OUTCOME_UNKNOWN`/`COMMAND_IN_PROGRESS`; it never re-executes a side effect.
- **TRANS-10** Every subscriber queue is bounded. On overflow the subscription **fails**
  with `BACKPRESSURE` and the last delivered `seq`; it never grows without bound. The
  caller resynchronizes with `subscribe(afterSeq)` and the normal `EVENT_GAP` rules.
- **TRANS-11** Command receipts for a long-running cancel may follow or precede the
  terminal event; they are not run work. No `provider.*`, `tool.*`, or `run.*` event may
  follow a terminal run event for that run.
- **TRANS-12** A non-cooperating writer can ignore the advisory lease. Canon verification
  detects its damage; it does not prevent it.

---

## 13. Compile

`CompilePort.compile` is a **pure, read-only function**:

```
compile(CompileRequest) -> CompileResult
```

- **CMP-1** Compile performs no Canon append, filesystem read, provider call, clock read,
  id generation, or randomness. The same request produces the same prompt bytes and result
  hash. It cannot append `session_summary`; that is a caller command.
- **CMP-9** All inputs arrive in the request: the attested snapshot, task-scoped unresolved
  outcomes, user message, budget, selection output, and an explicit `compileId`. The
  compiler has no ambient dependencies.
- **CMP-6** Final assembly is byte-deterministic for fixed selected rows and fixed assembly
  inputs. Strings are normalized to LF; sections are joined with `\n\n`; no timestamp,
  locale, or working directory is read.
- **CMP-7** Compile requires a snapshot with `verified: true`. If it is not true, Compile
  throws `COMPILE_UNVERIFIED_CANON`.
- **CMP-7a** The pure compiler cannot verify a hash chain. `verified: true` is a caller
  attestation; the runtime component that accepts a snapshot from storage or a boundary
  must verify the chain, row indices, and frame validity before setting it. The
  conformance kit tests the **attesting component**, not only the compiler.
- **CMP-12** `CanonSnapshot.snapshotDigest = SHA-256(canonical JSON of rows)`.
  The pure compiler recomputes it and rejects a mismatch with
  `COMPILE_UNVERIFIED_CANON`, so a caller cannot attest a snapshot and then remove
  mandatory rows.
- **CMP-2** The hard budget is UTF-8 bytes (`maxPromptBytes`) and covers the user message
  and all historical/mandatory sections. User input is never truncated; if mandatory
  content exceeds the budget, Compile throws `COMPILE_BUDGET_EXCEEDED`.
- **CMP-3** Trimming is deterministic and priority-based:
  1. header, unresolved side effects, session summary, active intent, user message, footer
     are mandatory;
  2. selected rows are considered in selector priority order with a **prefix policy**: once
     one row does not fit, all remaining selected rows are omitted as `budget`;
  3. the `SELECTED CANON ROWS (N, ...)` header and separators are charged to the budget
     for every candidate prefix, so an accepted prefix always fits. Compile does not fail
     a request that has a valid trimmed form (F8).
- **CMP-4** Every selected row is rendered (with its byte count) or listed in
  `provenance.omittedRows` with a reason.
- **CMP-5** A selected index absent from the snapshot is `missing_from_snapshot`, never
  ignored.
- **CMP-8** Unresolved side effects are mandatory, rendered in their own section, never
  trimmed. Every task-scoped unresolved row in the snapshot must be supplied with the
  matching `unknownEventId`; missing or inconsistent entries throw
  `COMPILE_UNRESOLVED_MISSING` / `COMPILE_UNRESOLVED_INVALID`.
- **CMP-10** `provenance.deterministicAssembly` is `true` only for final assembly;
  `provenance.selectionDeterministic` is always `false`.
- **CMP-11** Provenance is complete: branch/row count/last hash/snapshot digest, selection
  mode/hash, section bytes, rendered/omitted rows, mandatory indices, unresolved ids,
  budget, prompt bytes, token estimate, result hash.
- **CMP-13** Bytes are the **only** hard budget. `maxEstimatedTokens` is advisory
  provenance: it is recorded and never causes rejection. `ceil(bytes/4)` is not a model
  tokenizer.
- **CMP-14** Runtime preparation is separate from Compile: it verifies Canon, reads rows,
  checks the active run, and may generate the `compileId` the caller supplies. Those steps
  are impure; the pure port never performs them.

---

## 14. Provider and the model-driven tool loop

```
stream(request, { signal }) -> AsyncIterable<ProviderFrame>
```

Frames: `delta* → completed` **or** `delta* → tool_call` **or** `error`. A `tool_call`
frame carries `{providerToolCallId, toolName, arguments}` and is a request, not an
execution.

- **PROV-1** Providers require explicit configuration (`providerId`, `model`, `transport`,
  `maxOutputBytes`; `baseUrl` for HTTP; credential as a `SecretRef`). Missing
  configuration is `PROVIDER_CONFIG_REQUIRED`. No environment variable, default endpoint,
  or module-level default client is used.
- **PROV-2** The `AbortSignal` is honored. Abort stops further frames and throws an abort
  error promptly; the runtime records `provider.aborted`. Partial output is never turned
  into a completed message.
- **PROV-3** Two provider instances share no hidden client or mutable state.
- **PROV-4** There is no default network fallback.
- **PROV-5** A completed message equals the concatenated deltas; the runtime records the
  message hash, byte count, and frame count. Output beyond `maxOutputBytes` fails with
  `PROVIDER_OUTPUT_TOO_LARGE` rather than truncating silently.
- **PROV-6** A provider request carries explicit **tool definitions** (name, description,
  argument JSON Schema). Tool definitions contain no file content or credentials.
- **PROV-7** A `tool_call` frame is converted into a durable `tool.proposed` with
  `origin: "provider"`, the provider's identifier as metadata, and a fresh runtime
  `toolCallId`. The provider's identifier is never used as runtime authority.
- **PROV-8** `provider.message_completed.finishReason` is `"stop"` or `"tool_call"`. A
  turn that requests a tool may still have assistant text; that text is durable before the
  proposal.
- **AGENT-1** The reference agent loop performs at most `RunPolicy.maxToolIterations`
  provider turns per run (default 8). One turn is in flight at a time (RUN-10).
- **AGENT-2** A returned tool call is proposed, approved by policy (`read`) or by the host
  oracle (`write`/`edit`), executed, and its bounded projection is fed back in the next
  turn. The loop never bypasses proposal/approval/execute to touch a file.
- **AGENT-3** The loop ends on provider completion, cancellation, failure, an approval the
  host declined to give, or the iteration limit. The iteration limit is a returned status,
  not a run failure.
- **AGENT-4** An aborted or cancelled turn executes no tool call, even if the provider
  delivered a `tool_call` frame in the same turn.
- **AGENT-5** Tool-result feedback is a **bounded, redacted projection**: at most 4 KiB of
  UTF-8, secret-like patterns replaced, with `originalHash`, `projectionHash`, byte counts,
  truncation, and redaction kinds recorded in `tool.result_projected`. The projection
  content is ephemeral and never written to Canon.
- **AGENT-6** Tool-result projections are not replayed. A restarted runtime reconstructs
  conversation from durable user/assistant/summary rows only; it does not claim to
  reconstruct a provider's private context.

---

## 15. Security defaults

- **SEC-1** No implicit hosted inference. Provider credentials are `SecretRef`s resolved by
  the host; the runtime never reads `*_API_KEY`, `*_TOKEN`, or vendor key files.
- **SEC-2** No witness/sync egress. No HTTP, TLS, DNS, datagram, or fetch import in the
  contract pack. The static guard enforces this.
- **SEC-3** No bash or shell in the tool surface. The runtime tools are exactly `read`,
  `write`, `edit`. The only process creation in the pack is the conformance harness's
  `rpc-client.ts`, which spawns the fixed sidecar with `process.execPath` and
  `shell: false`; a test asserts that shape and the guard exempts only that file.
- **SEC-4** No credentials in events, Canon, or logs. Canonical blobs may contain user
  content, including secrets, and are treated as sensitive. Canon and events carry hashes
  and metadata, not file content.
- **SEC-5** Path traversal and link escapes are explicit negative cases: `..`, absolute,
  drive-qualified, UNC, control characters, escaping symlinks/junctions, and hard-linked
  targets (`PATH_HARD_LINK`) are rejected. Internal links are allowed (TEX-7). Residual
  races and unreadable link counts remain (§17).
- **SEC-6** Tests run without network access. The guard rejects network imports/globals.
- **SEC-7** File contents stay out of Canon; blobs are content-addressed and local.
- **SEC-8** Canonical blobs keep **exact pre-images** and are never redacted: redaction
  would break recovery and content addressing. Provider-bound projections are redacted and
  truncated **before egress**; the two representations are separate. This does not claim
  that all user/model/file content is secret-free.
- **SEC-9** The static guard is source-level and heuristic. It does not catch dynamic
  imports, runtime code generation, or a secret that does not match a known pattern.

---

## 16. JSON-RPC over stdio

The sidecar boundary is JSON-RPC 2.0, one JSON value per line, UTF-8.

- **RPC-1** Framing: LF-terminated frames; a trailing CR is tolerated; blank lines are
  ignored; multiple frames per chunk and split frames are supported.
- **RPC-2** A malformed or oversized frame is a typed error (`PARSE_ERROR`,
  `FRAME_TOO_LARGE`) and does not corrupt the decoder. An unterminated frame at EOF is an
  error.
- **RPC-3** JSON-RPC `id` correlates the request/response. The durable idempotency key is
  the envelope `commandId`; retries may use a new JSON-RPC id with the same `commandId`.
- **RPC-4** Cancellation is the `command.run.cancel` command, not `$/cancelRequest`.
- **RPC-5** Application errors map to JSON-RPC error `data` with the stable `VioletteError`
  `code` and `retryable`; messages/details must not contain secrets or file content.
- **RPC-6** `violette/command` validates the command envelope **at receipt** with the same
  validator used by tests. An invalid version is `SCHEMA_VERSION_UNSUPPORTED`; an
  oversized or malformed envelope is `ENVELOPE_INVALID`/`EVENT_TOO_LARGE`. A rejected
  envelope writes no Canon row.
- **RPC-7** `violette/subscribe` returns a subscription id and streams `violette/event`
  notifications from `afterSeq`; `violette/unsubscribe` ends one; `violette/shutdown`
  responds, drains in-flight requests, and stops the sidecar. On `BACKPRESSURE` the server
  sends `violette/subscription_failed` with the error; the client resyncs with a new
  subscription.
- **RPC-8** The reference harness spawns a real child process over stdio. It models
  multiple **logical** clients with `initialize` session ids on one pipe; a physical
  multi-connection transport is out of scope for this pack. Duplicate `commandId`
  delivery from two sessions is absorbed by the runtime ledger.

Suggested methods: `violette/initialize`, `violette/command`, `violette/subscribe`,
`violette/unsubscribe`, `violette/ping`, `violette/shutdown`; server notifications use
`violette/event`, `violette/subscription_failed`, `violette/subscription_ended`.

---

## 17. Conformance kit

`@violette/conformance` exports:

- `ConformanceTarget` / `ConformanceSystem`: an adapter surface for future implementations.
- `scenarios`: the main suite, including the former adversarial findings as normative
  scenarios (sequential runs, cancellation race, task-scoped unresolved, re-entrant
  reconciliation, crashed read, Canon repair, lease override, backpressure, reads, links,
  agent loop, real stdio RPC, Compile attestation/budget).
- `runConformance(target)` / `runScenario(...)`: run the suite and return structured
  results.
- Reference fakes: `ReferenceSystem`, `JsonlCanon`, `DurableTransport`, `FakeProvider`,
  `ToolFileMutator`, `ReferenceCompiler`, `BlobStore`, `VioletteRpcServer`,
  `StdioRpcClient`, `redactProjection`.
- `scanSourceFiles` / `findSecretLikeStrings`: the security guard.

Run:

```
cd packages/conformance
npm install
npm test        # tsc --noEmit + node --test
```

A new implementation supplies a `ConformanceTarget` and runs the same scenarios. Crash
injection, retention simulation, Canon corruption, fs audit, symlinks, repair, and the
agent loop are optional capabilities; unsupported scenarios are reported as `skipped` with
a reason, never as passes.

---

## 18. Known limitations and residual risks

1. **Hash revalidation is not a CAS (FS-8).** An external writer can change the target
   between the last revalidation and `rename`; that write may be lost.
2. **Link races.** Links are resolved and revalidated, but a component can be swapped
   between the check and the rename. Windows has no portable `openat`/`O_NOFOLLOW`.
3. **Hard-link detection is partial.** `nlink` is rejected where available; a filesystem
   that does not expose it leaves the read escape in place.
4. **Windows directory durability.** Node cannot fsync a directory on Windows. The
   contract records `unsupported_platform`; power-loss survival is not claimed, and
   reconciliation may report `not_applied` for a mutation the user saw succeed.
5. **The lease is advisory.** PID/creation/boot identity plus a fencing token catch
   cooperating restarts; a non-cooperating writer can ignore or unlink the lease. This is
   not a distributed lock.
6. **Reference crash simulation is in-process.** It releases the lease and leaves
   temp/Canon state, but a real power cut, kernel crash, or file-handle flush failure is
   outside the test model. The protocol order is audited; physical durability claims are
   limited to what `fsync` guarantees.
7. **Repair is human and terminal-frame-only.** Non-tail corruption is fatal by design.
   A crash between truncation and the `canon.repaired` append leaves the quarantine
   on disk without the durable record; that window is documented, not claimed atomic.
8. **Canon retention is unbounded (no GC).** The 64 MiB warning is a metric, not an event.
   The remedies are a new branch/task or an external archive; neither is automated.
9. **Startup verification is O(branch).** Large branches make startup slower; no
   performance target is established.
10. **Token counts are estimates.** `ceil(bytes/4)` is not a tokenizer and is never
    enforced.
11. **Blob retention and redaction-at-rest are unspecified.** Canonical blobs may contain
    secrets. Provider projections are redacted, the store is not encrypted.
12. **Sidecar supervision and multi-window routing are not implemented here.** They are
    walking-skeleton responsibilities.
13. **Tool-result projections are ephemeral.** After restart, the model does not receive
    old tool outputs from Canon.
14. **One task and sequential runs.** Multi-task/multi-project scheduling is not modeled.
15. **The reference implementation is not production code.** It uses a framed file and
    in-process fakes to make invariants executable. It does not prove performance,
    concurrency, or OS-level locking behavior.
16. **Packages ship TypeScript source.** They rely on Node's type stripping
    (`node >= 24`). A production distribution needs a build step.
17. **Secret detection is heuristic.** The scanner catches common shapes; it cannot prove
    the absence of every secret.
18. **The reference diff is not minimal.** It trims common prefix/suffix for display.

---

## 19. Independent review checklist

- The framing, repair, and lease protocols (§11) and their residual windows.
- The Windows durability wording (FS-6, §11.2, §18.4).
- Command serialization and per-run replay (§4, §5, CMD-1..3, RUN-3a).
- The provider/tool loop and its ephemeral feedback (§14, AGENT-1..6).
- The read range and UTF-8 boundary rules (§8).
- Compile purity, attestation, and budget trimming (§13).
- Every "not claimed" statement in §18 must remain not claimed until new evidence exists.
