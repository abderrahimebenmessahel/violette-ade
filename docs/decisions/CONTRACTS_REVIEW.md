# Violette ADE v1 Contracts — Independent Adversarial Review

- **Review branch:** `review/contracts-adversarial`
- **Reviewed commit:** `62c3b2d` (`task/contracts-conformance`)
- **Review date:** 2026-12-12
- **Reviewer posture:** adversarial. The purpose of this document is to invalidate
  invariants, not to endorse them.
- **Production packages modified:** none. This review adds
  `packages/conformance-adversarial/**` and two documents under `docs/decisions/`.
  Every proposed contract change is a diff in this document and has **not** been
  applied.

## 0. Result

The shipped pack is internally coherent as a *specification of fakes*. It is not
yet a specification a competent implementer can satisfy without inventing
missing interfaces and state, and several invariants are contradicted by the
reference implementation itself.

- Baseline claimed and reproduced: **48/48 tests pass, 0 skipped, 24 scenarios**
  (`packages/conformance`, Node 26.13.1, Windows 10.0.26300).
- Adversarial suite: **27 tests, 14 fail, 13 pass**. Each failure asserts a
  contract requirement and is evidence for a finding below. The passing tests
  are observations that document adjudication mismatches or confirmed residual
  risks.
- Findings: **2 critical, 5 high, 7 medium, 5 low, 1 informational** (20 total).
- Recommendation: **do not freeze v1**. The walking skeleton can be built
  against these documents only after F1, F2, F3, F5 and F7 are resolved or
  explicitly scoped out.

The three findings that most threaten the walking skeleton are:

1. **F2 — a task can only ever have one run.** After the first run completes or
   is cancelled, the next `command.task.start` appends `run.started` and then
   throws; the branch fails replay. The second user request bricks the project.
2. **F1 — concurrent command handlers durably append illegal transitions.**
   Two windows, a retry racing its original, or two decisions on one proposal
   write an event the state machine rejects on replay and then fail
   `CANON_INTEGRITY`. Recovery is not automatic.
3. **F5 — a torn Canon append is fatal and unrecoverable**, and it can tear the
   very `tool.started` row that reconciliation depends on. The crash matrix in
   §9 does not include a crash inside an append.

F3 (cancellation racing provider completion) is a close fourth: it is trivially
reachable by a user pressing Stop as the model finishes, and it returns
`INTERNAL_ERROR` while leaving the run stuck in `cancelling`.

## 1. Method and evidence

Read in full: `docs/contracts/CONTRACTS.md`, `TRACEABILITY.md`,
`OPEN_QUESTIONS.md`; `packages/contracts/src/**` and `schemas/v1/**`;
`packages/conformance/src/**` and `test/**`; `docs/decisions/ERRATA.md`,
`FEASIBILITY_REVIEW.md`, `SPIKE_BASELINE.md`, `docs/adr/ADR-0001..0003`; the
archived spike evidence under `docs/decisions/evidence/` and the spike memos.

The adversarial suite is in `packages/conformance-adversarial`. It depends only
on the shipped packages, does not import vendor code, does not modify the
reference, and can be run offline:

```
cd packages/conformance-adversarial
npm install
npm test
```

Failing test names are cited in each finding. A failing test in this package
means "the reference violates the contract", not "the test is broken". The
suite also contains passing *observation* tests, explicitly labelled, which
record behaviour that contradicts a proposed adjudication.

Throughout, `file:line` references are repo-relative at `62c3b2d`.

## 2. Findings

### F1 — Critical — Concurrent command handlers append illegal transitions and make the branch unreplayable

**Violated invariants:** TOOL-5 (`CONTRACTS.md:187-188`), RUN-5 (`:142-143`),
CAN-4 (`:259-260`), REC-4 (`:359-363`), TOOL-7 (`:190-192`), CANON-2
(`:444-446`).

**Evidence**

- `packages/conformance/src/reference/system.ts:512` checks
  `tool.state !== "awaiting_approval"` *before* the first `await`.
- `system.ts:522-565` then runs the handler, which calls `emit` →
  `transport.append` → `canon.append`. The transition is applied in
  `applyEvent` **after** the row is durable (`system.ts:1310-1332`).
- `applyToolEvent` rejects the second `tool.approved` from `approved`
  (`packages/contracts/src/state-machines.ts:149-183`), so the second handler
  throws `CANON_INTEGRITY` after its row is already in the file
  (`system.ts:1481-1503`).
- The same shape exists for concurrent `cancel` (`system.ts:319-383`), where a
  second handler can append a second `run.cancel_requested` / `run.cancelled`,
  and for concurrent `reconcile` (`system.ts:761`, `:769-787`).

**Reproduction (all deterministic, single process)**

- `TOOL-5: concurrent decisions approve a tool at most once and keep the branch replayable`
  — two `decide` calls in the same tick. Observed: two `tool.approved` rows,
  second call rejected, reopen fails `CANON_INTEGRITY`.
- `RUN-5/CAN-4: concurrent cancellation with distinct commandIds appends one terminal event and stays replayable`
  — observed: reopen fails `CANON_INTEGRITY`.
- `REC-4/REC-5: concurrent reconciliations resolve a tool exactly once` —
  observed: two contradictory `tool.reconciled` rows (`applied` and
  `not_applied`), second call rejected, reopen fails.

**Consequence for the walking skeleton:** the durable log is the source of
truth. One racing duplicate permanently invalidates the branch; the UI must
then refuse to open the project. This is not a lost command; it is lost
project state. A two-window UI, a retried RPC request with the same
`commandId` reaching two handlers, or a double-click on Approve is enough.

**Root cause:** read-check-await-act without serialization, plus
append-before-validate. Both must change. Validating after the durable write
is always too late.

**Proposed contract change (not applied):**

```diff
--- a/docs/contracts/CONTRACTS.md
+++ b/docs/contracts/CONTRACTS.md
@@ -186,6 +186,17 @@
 - **TOOL-5** An approval is single-use. After execution the tool is terminal; a second
   decision with a new command ID is `TOOL_NOT_APPROVED`, and a second execution is
   `TOOL_ALREADY_FINISHED` unless it is an idempotent replay of the same command ID.
+- **CMD-1** State-changing command handlers are serialized per
+  `(projectId, taskId, runId, toolCallId?)`. The state they transition from is
+  re-read **inside** the serialized section; a check performed before an `await`
+  is not admission.
+- **CMD-2** A transition is validated against the current state **before** the
+  durable append. An event that the state machine rejects must never reach
+  Canon. A handler that loses the race returns the current state or
+  `COMMAND_CONFLICT`; it does not append and then throw.
+- **CMD-3** `tool.reconciled` is single-use in the same way as `tool.approved`:
+  exactly one of `applied` / `not_applied` is durable per `toolCallId`.
```

Implementation guidance (not a contract change): a per-run command queue, or a
mutex around handler execution plus a pure `next(state, event)` computed before
`canon.append`, then `append` then commit. The append and the in-memory commit
must not be separable by an exception.

### F2 — Critical — A task cannot have a second run; the attempt corrupts Canon

**Violated invariant:** RUN-3 (`CONTRACTS.md:138-139`) as written and as
implemented; RUN-1 (`:133-135`).

**Evidence**

- `startTask` permits a new run whenever the current run is terminal:
  `system.ts:271-273`.
- The run machine has no transition from a terminal state:
  `state-machines.ts:98-121` (`cancelled: {}`, `completed: {}`, `failed: {}`).
- The handler appends `run.started` (`system.ts:285-289`) and only then calls
  `applyEvent` → `transitionRun("run.started")`, which throws `RUN_TERMINAL`
  (`state-machines.ts:131-137`), wrapped as `CANON_INTEGRITY`
  (`system.ts:1471-1479`).
- On replay the same illegal row is encountered and `init()` fails.

**Reproduction:** `RUN-3: a second run after a completed run is either rejected
cleanly or supported — never corruption`. Observed: `startTask` throws
`CANON_INTEGRITY: illegal run transition during replay: run is already
completed`; `runState()` remains `completed`; reopening fails
`CANON_INTEGRITY`.

**Consequence:** a one-request server. The walking skeleton must survive
"complete a change, ask for another". The current reference cannot. The
contract says "at most one run is *active* per task" — that implies sequential
runs are allowed; the state machine silently models one run per branch.

**Proposed contract change (not applied):**

```diff
--- a/docs/contracts/CONTRACTS.md
+++ b/docs/contracts/CONTRACTS.md
@@ -135,6 +135,15 @@
-- **RUN-3** At most one run is active per task. A second `command.task.start` while a
-  non-terminal run exists fails with `RUN_ALREADY_ACTIVE`.
+- **RUN-3** At most one run is active per task. A second `command.task.start` while a
+  non-terminal run exists fails with `RUN_ALREADY_ACTIVE`. When the current run is
+  terminal, a new run may start with a new `runId`; the previous run's state is
+  retained and never transitions again.
+- **RUN-3a** Run state is keyed by `runId`, not by the branch. Replay selects the
+  state record by the event's `runId`; a terminal run record is immutable. A
+  `run.started` from a terminal run is `RUN_TERMINAL` and must not be appended.
```

Alternative if the product intentionally forbids a second run per task: reject
`startTask` with `RUN_TERMINAL` **before** `runCommand`, and say so in RUN-3 and
§2 scope. Do not leave the current half-permitted state.

Note: `unresolvedOutcomes` and admission are also global, not per-run
(F14). Fixing F2 without F14 moves the corruption to the next run.

### F3 — High — Cancellation racing provider completion returns INTERNAL_ERROR and strands the run in `cancelling`

**Violated invariants:** CAN-1 (`CONTRACTS.md:249-251`), RUN-5
(`:142-143`), RUN-6 (`:144-146`), PROV-2 (`:536-539`).

**Evidence**

- `system.ts:336-342`:
  ```ts
  if (this.activeTurn !== null) {
    await this.ensureCancelRequested(reason);
    this.activeTurn.controller.abort();
  ```
  `ensureCancelRequested` awaits a durable append. During that await the
  provider turn can finish; `startTurn`'s `finally` sets
  `this.activeTurn = null` (`system.ts:946-948`). The next line dereferences
  `null`, producing a raw `TypeError` → `INTERNAL_ERROR`.
- `run.cancel_requested` is already durable, so the run is `cancelling`
  (`state-machines.ts:102-108`). Nothing emits `run.cancelled`; the turn
  completed normally, so the abort catch at `system.ts:926-940` never runs.
- Recovery only repairs this on restart (`system.ts:1570-1577`). Until then
  every command is rejected by `admitCommand` (`state-machines.ts:258-260`).

**Reproduction:** `CAN-1/RUN-5: cancelling as a provider turn completes leaves
one terminal state and no internal error`. Observed: cancel throws
`INTERNAL_ERROR Cannot read properties of null (reading 'controller')`;
`runState() === "cancelling"`; zero `run.cancelled`; one
`run.cancel_requested`; the turn's completion is durable.

**Consequence:** pressing Stop at the wrong instant is a visible error followed
by an unusable run. The only exit is restarting the sidecar (or, after F2,
nothing). This window is not exotic: it is the entire `message_completed`
append.

**Proposed contract change (not applied):**

```diff
--- a/docs/contracts/CONTRACTS.md
+++ b/docs/contracts/CONTRACTS.md
@@ -261,6 +261,14 @@
 - **CAN-5** An aborted provider turn emits no tool proposals, approvals, or executions.
   Partial model output is discarded; only the frame count is recorded.
 - **CAN-6** After the run is terminal, no new tool work is admitted.
+- **CAN-7** A cancellation that races a provider completion resolves to exactly one
+  terminal outcome. If the completion becomes durable first, the turn is recorded as
+  completed and the cancel finishes the run with `run.cancelled` and
+  `stage: "provider"`; if the abort wins, `provider.aborted` precedes `run.cancelled`.
+  In both cases the cancel command returns normally. `INTERNAL_ERROR` is never a
+  cancellation outcome.
+- **CAN-8** The runtime holds the turn handle across an await; a turn that clears its
+  own handle must be observed as completed or aborted, never dereferenced.
```

Implementation guidance: capture the turn before the await; after the abort,
await the turn; emit the missing terminal event from a single helper guarded by
"no terminal event yet".

### F4 — High — A crash between `tool.reconciled` and `run.unblocked` leaves a run blocked with zero unresolved outcomes

**Violated invariants:** REC-6 (`CONTRACTS.md:364-366`), REC-10
(`:375-376`), RUN-8 (`:153`).

**Evidence**

- `reconcileByEvidence` and `reconcile` emit `tool.reconciled`
  (`system.ts:1608-1627`, `:774-788`) and *then* call `afterReconciliation`
  (`system.ts:1629-1643`), which emits `run.unblocked` only if
  `this.unresolved.size === 0 && this.runLifecycle === "blocked"`.
- `recover()` (`system.ts:1505-1578`) handles executing tools, in-progress
  receipts, hash-evidence reconciliation, and a `cancelling` run. It has no
  branch for `blocked` with an empty unresolved set.
- After replay, `reconcile` requires a tool in `outcome_unknown`
  (`system.ts:761`); the tool is already terminal, so the only resolution
  command is refused. `completeRun` requires `running`
  (`system.ts:394-396`).

**Reproduction:** `REC-6/REC-10: a crash between tool.reconciled and
run.unblocked is re-entrant and recovers`. The test appends a chain-correct
`tool.reconciled` row (exactly what the runtime writes) and withholds
`run.unblocked`. Observed after restart: `runState() === "blocked"`,
`toolState === "reconciled_not_applied"`, `completeRun()` →
`ILLEGAL_TRANSITION`, `startTurn` → `RUN_BLOCKED`, `reconcile` →
`ILLEGAL_TRANSITION`. There is no path out except cancel.

**Consequence:** a crash in a two-event reconciliation is unrecoverable
without discarding the run. "Reconciliation never re-executes" is correct, but
re-entering reconciliation must be safe (the review angle asks exactly this).
It is not.

**Proposed contract change (not applied):**

```diff
--- a/docs/contracts/CONTRACTS.md
+++ b/docs/contracts/CONTRACTS.md
@@ -379,6 +379,13 @@
 - **REC-11** Every unresolved outcome is mandatory in subsequent Compile Packets until
   reconciled. Compile refuses a request that omits one (§12).
+- **REC-12** Startup recovery is idempotent for a partially applied reconciliation.
+  Before serving commands, a run in `blocked` with zero unresolved outcomes emits
+  `run.unblocked` listing the reconciled tool calls (or `run.cancelled` if the run was
+  already cancelling). A run must never be `blocked` with an empty unresolved set.
+- **REC-13** Multi-event recovery steps (unknown→blocked, reconciled→unblocked) are
+  either written atomically or repaired by the next startup; the intermediate state is
+  a crash-recoverable state, not a dead end.
```

### F5 — High — A torn Canon append is fatal and unrecoverable; the crash matrix omits the append

**Violated/unsupported:** CANON-3 (`CONTRACTS.md:447-449`), FS-4
(`:306`), REC-1 (`:349-351`), §9 startup sequence (`:339-347`), §17 #5/#17
(`:638-641`, `:669-672`).

**Evidence**

- `JsonlCanon.append` opens the branch in append mode and writes one complete
  line with one `writeFile` + `handle.sync()` (`canon.ts:302-350`). If the
  process dies during that write, the file ends mid-row.
- `verify()` reports `truncated_tail` and `init()` refuses to open
  (`canon.ts:150-300`, `:124-134`). This is fail-closed and correct for
  tampering.
- There is no truncate-to-last-valid-row, no repair command, no alternate
  branch, and no sidecar journal. The only documented recovery is "do not open".
- If the torn row is the `tool.started` append requested by
  `onStarted` (`file-mutator.ts:170-173`), the side effect may already exist
  (the pre-image is durable and the temp file may be on disk), but the runtime
  cannot reopen the Canon to reconcile it. Recovery is unreachable by
  construction.
- The in-process crash injection has no crash point inside `canon.append`, and
  §9's crash matrix starts at `tool.started`; it never considers a crash during
  the append that records `tool.started` or `tool.finished`.

**Reproduction:** `durability observation: a torn append is fatal with no
repair API` (passes, records the behaviour) and `CANON-3: a truncated tail
reports CANON_TRUNCATED_TAIL` (fails; the code is `CANON_INTEGRITY`).

**Consequence:** the most common durable operation is also the one whose
interruption strands the project. For a desktop app, "power loss during a
write makes the project unopenable" requires an explicit product decision and
a repair tool, not only a fail-closed rule.

**Proposed contract change (not applied), pick one:**

```diff
--- a/docs/contracts/CONTRACTS.md
+++ b/docs/contracts/CONTRACTS.md
@@ -449,6 +449,14 @@
 - **CANON-3** A malformed or truncated tail is an explicit failure
   (`CANON_TRUNCATED_TAIL`, `CANON_MALFORMED_ROW`), never silently skipped. A branch that
   does not verify is not opened for append and is not compiled.
+- **CANON-9** A tail torn by an interrupted append is recoverable only through an
+  explicit `command.canon.repair` (a new command type; MAJOR) that (a) verifies
+  every complete prefix row,
+  (b) records the discarded suffix digest and byte range, (c) requires a human
+  decision id, and (d) emits `canon.repaired` before any append. Untailed corruption
+  (hash mismatch, gap, envelope invalidity) remains fatal.
+- **CANON-10** `append` uses a torn-write-resistant framing (length prefix plus a
+  commit marker, or a segment file created by temp+rename and linked into the
+  branch). A single unbounded line write is not a durable append primitive.
```

If the manager prefers no repair command, §17 must say: "an interrupted append
is unrecoverable data loss of the whole project; back up the Canon directory."
That is a product statement, not a technical one, and it should be explicit.

### F6 — High — `Compile` at the system boundary mutates Canon, reads the filesystem, and reads randomness

**Violated invariant:** CMP-1 (`CONTRACTS.md:476-478`), CMP-9
(`:481-484`), and the port contract at
`packages/contracts/src/ports/compile.ts:113-127`.

**Evidence**

- `ReferenceSystem.compile` calls `ensureReady()` (`system.ts:997`), which
  runs `init()`; `init()` appends `runtime.started` (`system.ts:230-241`).
- It calls `this.canon.verify()` (`system.ts:1001`), a filesystem read.
- It generates `compileId` from the crypto id factory when the caller omits it
  (`system.ts:1017`).
- The pure `ReferenceCompiler.compile` is pure. The confusion is scoping: the
  contract and the traceability claim cover "Compile", but the executable
  method named `compile` is the impure wrapper.

**Reproduction**

- `CMP-1: compile does not append to Canon even when the system is not yet
  initialized` — fails: an attempted compile on a fresh system appends
  `runtime.started` before throwing `RUN_NOT_FOUND`.
- `CMP-1 observation: the boundary generates a new compileId on every call when
  the caller omits one` — passes and records the RNG read; prompt bytes are
  still deterministic.

**Consequence:** the read-only claim is false at the boundary the conformance
suite calls, and the "Compile is pure" security test
(`packages/conformance/test/security.test.ts:49-61`) is a substring scan of
`compiler.ts` only, so it cannot see this. A future implementation that copies
the wrapper shape fails CMP-1 by construction.

**Proposed contract change (not applied):**

```diff
--- a/docs/contracts/CONTRACTS.md
+++ b/docs/contracts/CONTRACTS.md
@@ -475,8 +475,12 @@
-Compile is a **pure, read-only function**:
+`CompilePort.compile` is a **pure, read-only function**:
@@
-- **CMP-1** Compile performs no Canon append, filesystem read, provider call, clock
-  read, or randomness. The same request produces the same prompt bytes and result hash.
-  It cannot append `session_summary`; that would be a caller command.
+- **CMP-1** `CompilePort.compile` performs no Canon append, filesystem read, provider
+  call, clock read, or randomness. The same request produces the same prompt bytes and
+  result hash. It cannot append `session_summary`; that would be a caller command.
+  A runtime may *verify* a snapshot before calling Compile and may initialize storage
+  before any work; those are not part of Compile. A wrapper that both verifies and
+  compiles must expose them as separate operations in its API and its tests.
```

Either that, or make `ReferenceSystem.compile` not call `ensureReady()` and
require a `compileId`. The current text is not satisfiable by the shipped
method.

### F7 — High — Both normative boundaries are absent: the command envelope is not on the executable path, and the provider/tool loop does not exist

**Violated/unsupported:** §3 envelope table and ENV-1..9, §15 JSON-RPC,
CAN-5 (`:261`), TOOL-2/3 ("the model based the change on", `:178-186`),
Compile's conversation content, RUN-7's "provider turns".

**Evidence**

- `validateCommandEnvelope` is used **only** by
  `packages/conformance/test/contracts.test.ts:237-240`. No runtime receives a
  command envelope; `ReferenceSystem` accepts typed method arguments. There is
  no JSON-RPC server, no `violette/initialize`, no `violette/command` handler, no
  subscription notification writer. `JsonLineDecoder` is tested as a decoder,
  not as a boundary.
- `ProviderFrame` is `delta | completed | error`
  (`packages/contracts/src/ports/provider.ts`); there is no tool-call frame.
- `buildMessages` (`system.ts:1714-1731`) includes only `user.message` and
  `provider.message_completed`. No tool proposal or tool result is ever sent
  back to the provider, and the provider request has no tool definitions.
- Consequently `CAN-5` is vacuous: no code path could emit a tool proposal
  from a provider turn. `TOOL-3`'s "the model based the change on" has no
  mechanism. The model cannot call `read`, and the result of `read` never
  reaches the model.

**Reproduction:** `CAN-5 observation: provider output cannot produce a tool
proposal` (passes; a turn whose text is a JSON tool call produces zero
`tool.proposed` events).

**Consequence:** the pack specifies the *host* half of an agent runtime, not
the agent loop. The walking skeleton will have to design the wire format for
commands, the tool-call protocol, and the tool-result feedback, and none of
that is covered by the 107 invariants or the 48 tests. That is acceptable only
if it is written down as out of scope; it is not. `CAN-5` and parts of TOOL-2/3
should not be marked "covered" today.

**Proposed contract change (not applied):**

```diff
--- a/docs/contracts/CONTRACTS.md
+++ b/docs/contracts/CONTRACTS.md
@@ -117,6 +117,10 @@
 `provider.delta` and `tool.progress` are **stream frames**, not durable events (§11).
+`provider.tool_call` is intentionally **not** in v1. The v1 runtime is
+host-driven: a caller (UI or test harness) submits `command.tool.propose`. The
+provider/tool loop — tool definitions in the request, tool-call frames, and tool
+results in the next turn — is a separate MINOR/MAJOR contract and must not be
+inferred from TOOL-2/3 or CAN-5.
@@ -261,3 +265,3 @@
-- **CAN-5** An aborted provider turn emits no tool proposals, approvals, or executions.
+- **CAN-5** [v1: vacuous while the runtime is host-driven] An aborted provider turn
+  emits no tool proposals, approvals, or executions.
```

And for §15:

```diff
@@ -589,6 +593,9 @@
 Suggested methods: ... The observable contract for the walking skeleton is the command
 envelope and event stream; the transport method names are a thin mapping.
+**Implementation status:** no sidecar or JSON-RPC server ships in this pack. The
+decoder is tested; command-envelope receipt, validation, dispatch, notification
+delivery, unsubscribe, shutdown, and backpressure are not. A walking skeleton must
+add a conformance scenario that sends a real frame over a pipe to a real handler.
```

If the manager intends the model to drive tools in the skeleton, this is not a
documentation fix; a new provider contract is required before the skeleton can
work (and before F7 can be closed).

### F8 — Medium — The budget projection omits the selected-section header, so Compile can fail instead of trimming

**Violated invariant:** CMP-3 (`CONTRACTS.md:494-501`), CMP-2
(`:489-493`).

**Evidence**

- The per-row projection adds only `overhead` (4 for the first row, 2 after)
  plus the block bytes (`compiler.ts:198-216`).
- The assembled prompt also contains
  `SELECTED CANON ROWS (${N}, in selector priority order):\n\n`
  (`compiler.ts:229-233`), whose length depends on N and is never charged to
  the budget.
- The final check throws `COMPILE_BUDGET_EXCEEDED` if the assembled prompt is
  one byte over (`compiler.ts:247-252`). It does not retry by dropping the last
  selected row.

**Reproduction:** `CMP-3: when trimming one more selected row would fit the
budget, Compile trims instead of failing`. The test compiles a fixed selection
with a huge budget to learn `fullBytes`, then compiles the same selection with
`maxPromptBytes = fullBytes - 1`. A correct prefix policy omits the last row
and succeeds; the reference throws. Dropping one row frees far more than the
header length, so the counterfactual is real.

**Consequence:** the failure is deterministic and user-visible: a packet that
has a valid trimmed form is rejected. The token projection has the same
undercount (`compiler.ts:209-216`).

**Proposed contract change (not applied):** no invariant text change is needed;
CMP-3 already says trim. Add a conformance requirement that the projection is
an upper bound on the assembled prompt for every accepted prefix. Implementation:
charge a conservative header bound before the loop, and re-check the final
budget before throwing by dropping trailing selected rows. This is an
implementation and test fix, not a contract diff.

### F9 — Medium — `REC-1` treats a crashed `read` as an unresolved side effect and blocks the run

**Violated invariants:** REC-1 as scoped (`CONTRACTS.md:349-351`), RUN-7's
promise that reads remain available (`:147-152`), RUN-8 (`:153`).

**Evidence**

- `recover()` step 1 selects every tool with `state === "executing"` and
  `started !== null` (`system.ts:1507-1512`), regardless of `toolName`.
- `read` has a durable `tool.started` (`system.ts:625-638`) with
  `baseContentHash: null`, `plannedPostContentHash: null`.
- `buildEvidence` therefore finds no decisive hash; `hash_if_decisive` leaves
  it unresolved (`system.ts:1556-1568`), and `emitUnknown` blocks the run
  (`system.ts:1599-1605`).
- The user must reconcile a no-op; the only command requires a
  `decisionId` and a tool in `outcome_unknown`.

**Reproduction:** `REC-1: a read that started but never finished does not
require a human side-effect decision`. A read is started, then a process death
is modeled; after restart the run is `blocked` and a mandatory unresolved
section appears for a tool that cannot have changed anything.

**Consequence:** a crash during a read (or a normal process restart at the
wrong point) makes the run uncompletable until the user "decides" about a
read. This is exactly the approval fatigue RUN-7 was trying to avoid.

**Proposed contract change (not applied):**

```diff
@@ -349,8 +349,10 @@
-- **REC-1** Any tool with durable `tool.started` and no terminal outcome emits
-  `tool.outcome_unknown` and puts the run into `blocked` before any further mutating
-  work is admitted.
+- **REC-1** Any *mutating* tool (`write`, `edit`) with durable `tool.started` and no
+  terminal outcome emits `tool.outcome_unknown` and puts the run into `blocked` before
+  any further mutating work is admitted. A `read` with no terminal outcome emits
+  `tool.aborted` with `reason: "crashed_during_read"` and does not block the run:
+  it cannot have changed the filesystem.
```

`tool.aborted.reason` is a closed union (`events.ts:142-145`); adding a reason
is a MINOR change and needs a schema/test update.

### F10 — Medium — Concurrent provider turns are not modeled; a terminal run can accrue a completion

**Violated invariants:** RUN-5 (`CONTRACTS.md:142-143`), CAN-6
(`:263`); the run machine has no one-turn state.

**Evidence**

- `startTurn` has no `activeTurn` guard (`system.ts:809-856`); it overwrites
  the single slot at `:856`.
- Cancellation aborts only the most recent turn; the earlier turn keeps its
  own `AbortController` and continues.
- `provider.message_completed` is appended with no run-state check
  (`system.ts:903-917`; `applyEvent` `system.ts:1372-1374` only increments a
  counter). It can land after `run.cancelled`.

**Reproduction:** `RUN-5/CAN-6: a terminal run cannot accrue a provider
completion from an earlier concurrent turn`. Observed: after cancel and
`run.cancelled`, the first turn completes and appends
`provider.message_completed` scoped to the cancelled run.

**Consequence:** the event stream contains work performed after a terminal
event, and `framesEmitted`/`turnsCompleted` are unreliable. Even if the UI
never starts two turns, the runtime must define the state; otherwise a retry
can create it.

**Proposed contract change (not applied):**

```diff
@@ -261,6 +261,8 @@
 - **CAN-6** After the run is terminal, no new tool work is admitted.
+- **RUN-10** At most one provider turn is in flight per run. A second
+  `startTurn` while a turn is in flight fails with `TURN_IN_PROGRESS` and emits no
+  event. If concurrent turns are ever allowed, the run machine must define how
+  multiple completions and one cancellation compose.
```

### F11 — Medium — An internal junction is accepted; the "no reparse point on the chain" claim is vacuous

**Violated invariants:** TEX-7 (`CONTRACTS.md:224-227`), SEC-5
(`:561-565`), Q10 option 1 (`OPEN_QUESTIONS.md:191-210`).

**Evidence**

- `resolveTarget` computes `realpath(lexical)` and then calls
  `assertNoReparsePoints(rootReal, targetResolved)` (`file-mutator.ts:338-390`).
- `targetResolved` is already fully resolved: every link has been replaced by
  its target. Walking it with `lstat` cannot find the link. The check is
  vacuous for the components that `realpath` resolved.
- The escape case is still caught by the `inside(rootReal, targetResolved)`
  check, which is why the existing scenario passes and the internal case does
  not.

**Reproduction:** `TEX-7/SEC-5: a junction on the target chain is rejected even
when it points inside the project`. Observed: `write` through `link/file.txt`
(where `link` is a junction to `sub` inside the project) succeeds and changes
`sub/file.txt`. Control test: an escaping junction is rejected.

**Consequence:** the contract currently promises more than the implementation
delivers. Either reject all reparse points (Q10 option 1) by checking the
lexical components before `realpath`, or change TEX-7/SEC-5 to "links that
escape the project"; do not leave the stronger claim untested.

**Proposed contract change (not applied):** no text change if Q10 option 1 is
kept; fix the check by walking the lexical components before `realpath`. If
option 2 is chosen, change the wording instead:

```diff
@@ -224,4 +224,4 @@
-- **TEX-7** Paths are normalized ... and Windows junctions that escape or sit on the
-  target chain are rejected with `PATH_ESCAPE` or `PATH_CHANGED`.
+- **TEX-7** Paths are normalized ... and Windows junctions that resolve outside the
+  project are rejected with `PATH_ESCAPE` or `PATH_CHANGED`. Links that resolve
+  inside the project are allowed (Q10 option 2); hard links are not detected (Q10).
```

The current wording and the code cannot both stand.

### F12 — Medium — Named error codes are not the codes the reference throws

**Violated invariants:** ENV-2 (`CONTRACTS.md:47-48`), ENV-6
(`:93-94`), CANON-3 (`:447-449`).

**Evidence**

- `JsonlCanon.append` throws `ENVELOPE_INVALID` for both an unsupported
  version and an oversized event (`canon.ts:311-316`); `validateEventEnvelope`
  returns issues, not `SCHEMA_VERSION_UNSUPPORTED` / `EVENT_TOO_LARGE`
  (`envelope.ts:149-151`, `:245-256`).
- `init()` collapses all verification failures into `CANON_INTEGRITY`
  (`canon.ts:124-134`). `CANON_TRUNCATED_TAIL` and `CANON_MALFORMED_ROW` are
  declared `VioletteErrorCode`s (`errors.ts:40-41`) but are never produced;
  `CanonFailure.kind` uses different snake_case values (`truncated_tail`,
  `malformed_row`; `packages/contracts/src/ports/canon.ts:22-29`).
- The traceability rows claim ENV-2/ENV-6/CANON-3 are covered; the tests only
  assert `ok === false` (`contracts.test.ts:209`, `:217-226`) or the generic
  `CANON_INTEGRITY` (`scenarios/canon.ts:27-30`).

**Reproduction:**

- `ENV-6: an oversized durable event is rejected with EVENT_TOO_LARGE` — actual
  `ENVELOPE_INVALID`.
- `ENV-2: an unsupported schemaVersion is rejected with SCHEMA_VERSION_UNSUPPORTED`
  — actual `ENVELOPE_INVALID`.
- `CANON-3: a truncated tail reports CANON_TRUNCATED_TAIL` — actual
  `CANON_INTEGRITY`.

**Consequence:** a caller cannot distinguish a version mismatch from a size
mismatch from a tampered row; retry/upgrade UX and telemetry are wrong. The
codes are declared in `errors.ts:7-59` and have no producer.

**Proposed contract change (not applied):** choose one and make it true for
all three:

```diff
@@ -93,2 +93,3 @@
-- Larger payloads are rejected with `EVENT_TOO_LARGE`; they are not silently truncated.
+- Larger payloads are rejected with `ENVELOPE_INVALID` and
+  `details.code = "EVENT_TOO_LARGE"`; they are not silently truncated.
```

(or make `validateEventEnvelope` return a typed code and have `append` throw
it). For CANON-3, say explicitly whether `CANON_TRUNCATED_TAIL` /
`CANON_MALFORMED_ROW` are thrown codes or only `CanonFailure.kind` values, and
document the mapping. Today the thrown code is `CANON_INTEGRITY` with
`details.failures`.

### F13 — Medium — The Canon lease is PID-only and cannot recover a same-PID restart

**Violated/unsupported:** CANON-1 (`CONTRACTS.md:441-443`), the lock caveat
(`:461-464`), Q2, and adjudication 7.

**Evidence**

- The lock file is `{ pid, branchId, startedAt }`
  (`canon.ts:27-31`); `startedAt` is a wall-clock string written by the
  process, not an OS process creation time.
- `isStaleLock` only calls `process.kill(pid, 0)` (`canon.ts:108-122`). If a
  restarted sidecar receives the same PID, the dead owner looks live forever;
  the project refuses to open and there is no override command.
- The lease prevents a second *cooperating* opener at acquire time. It does not
  prevent a non-cooperating writer, and it detects nothing at write time.

**Reproduction:** `adjudication 7 observation: a PID-reuse lock is treated as
live forever`. A lock owned by the current PID, with no live writer, yields
`CANON_LOCKED`; the JSON has exactly `branchId`, `pid`, `startedAt` — no
creation time and no boot id.

**Consequence:** on Windows, PID reuse is routine enough that a crash plus fast
restart can strand the project until a human deletes a file. Q2's supervisor
hypothesis mitigates but does not solve it (the supervisor also restarts).

**Proposed contract change (not applied):**

```diff
@@ -441,3 +441,9 @@
 - **CANON-1** Exactly one writer per branch. The writer takes an exclusive lease; a
   second opener is `CANON_LOCKED`. The lease records the owner PID and is taken over only
   when that PID is demonstrably dead; takeover races are a documented residual risk.
+- **CANON-1a** "Demonstrably dead" requires more than a PID: the lease records the OS
+  process creation time and a per-boot identifier, and takeover requires both to
+  differ. A PID match alone is `CANON_LOCKED`.
+- **CANON-1b** A local human override (for example `violette canon unlock --branch`
+  with an explicit confirmation) is part of the v1 recovery surface. It emits
+  `canon.lease_broken` (new event; MINOR) with the previous lease contents before
+  any append.
```

### F14 — Low (latent) — `unresolved` and admission are not run-scoped

**Violated/unsupported:** RUN-4 (`CONTRACTS.md:140-141`), RUN-7, RUN-8,
RUN-3's per-task wording.

**Evidence:** `ReferenceSystem.unresolved` is a single map
(`system.ts:156`), not keyed by run; `admitCommand` receives a bare count
(`state-machines.ts:237-286`); `completeRun` checks the global map
(`system.ts:388-393`); `compile` supplies every unresolved entry regardless of
the current run (`system.ts:1008-1014`). Today this is unreachable because a
second run cannot start (F2). Once F2 is fixed, a cancelled run's unresolved
tool will make the next run refuse mutating work with `RUN_BLOCKED` even
though that run never emitted `run.blocked`, and `completeRun` will fail with
`RUN_HAS_UNRESOLVED_OUTCOMES` without a visible blocked state.

**Proposed contract change (not applied):**

```diff
@@ -153,0 +154,7 @@
+- **RUN-14** An unresolved side-effect outcome belongs to the run that produced it.
+  Admission, `completeRun`, and the `blocked` transition consult only the current
+  run's unresolved set. Compile includes the current run's unresolved outcomes; a
+  project-scoped list, if one is ever needed, is supplied explicitly and separately.
+  A terminal run's unresolved outcome does not block a later run; it remains visible
+  in history and in any project-level audit.
```

Add a scenario: run A ends with an unresolved outcome; run B starts; B is not
blocked unless B has its own unresolved outcome.

### F15 — Low — No backpressure at the event boundary; `BACKPRESSURE` is dead

**Violated/unsupported:** TRANS-1..5 (`CONTRACTS.md:390-406`), §17 #12
(`:655-656`), RPC-1..5.

**Evidence:** `AsyncQueue` is an unbounded array (`transport.ts:5-32`);
`subscribe` has no high-water mark, no slow-consumer policy, and never throws
`BACKPRESSURE` (the code exists at `errors.ts:57`). `DurableTransport.append`
pushes a structured clone to every subscriber synchronously
(`transport.ts:53-62`). The sidecar/stdio boundary does not exist (F7), so the
real place backpressure must be handled is unimplemented.

**Proposed contract change (not applied), pick one:**

```diff
@@ -406,0 +407,7 @@
+- **TRANS-10** Each subscriber has a bounded buffer. When it is full, the transport
+  either applies backpressure to the producer or fails the subscription with
+  `BACKPRESSURE` and the last delivered seq; it never grows without bound. A failed
+  subscription resynchronizes with `subscribe(afterSeq)` and the normal `EVENT_GAP`
+  rules.
```

or, if backpressure is out of v1:

```diff
@@ -655,0 +656,3 @@
+  Stream backpressure at the sidecar boundary is out of v1; the UI must consume
+  events promptly. The in-memory subscriber queue is unbounded and is not a
+  production transport.
```

Do not leave `BACKPRESSURE` in the closed error set with no producer and no
documented condition.

### F16 — Low — Hard links: read escapes, write is protected by rename; §17 omits the case

**Violated/unsupported:** SEC-5, TEX-7 as written (they name symlinks and
junctions, not hard links), Q10.

**Evidence:** a hard link inside the project to a file outside is a regular
file to `lstat` and `realpath`; no path check can see it. `read` returns the
outside bytes (confidentiality escape). `write` succeeds, but the atomic
`rename(temp, target)` replaces the directory entry, so the outside inode is
unchanged — the outside file is not mutated. This narrows Q10's write risk; it
does not remove the read risk.

**Reproduction:** `SEC-5 residual risk: a hard link exposes outside content to
read but not to write` (passes; records both halves).

**Proposed contract change (not applied):**

```diff
@@ -561,4 +561,5 @@
 - **SEC-5** Path traversal and symlink/junction escapes are explicit negative cases:
   `..`, absolute, drive-qualified, UNC, control characters, symlinked targets, and
   symlinked/junction ancestors are rejected. The guard and the symlink scenario exercise
   these. On Windows, junctions are detected through `lstat` and rejected anywhere on the
   chain.
+  Hard links are **not** detected: `read` through an in-project hard link can return
+  content stored outside the project; `write` replaces the directory entry and does not
+  mutate the outside inode. Rejecting hard links requires an `nlink > 1` check where the
+  platform exposes it (Q10).
```

and add the same sentence to §17's residual-risk list (as item 18).

### F17 — Low — `OrderedEventConsumer` silently drops a conflicting event at an already-applied seq

**Violated/unsupported:** TRANS-4 (`CONTRACTS.md:396-399`); the code comment
overstates the guarantee.

**Evidence:** `accept` returns `"duplicate"` whenever
`event.seq <= this.lastSeq` (`event-consumer.ts:66-69`) without comparing
`eventId`. The conflict check for two different events at one seq only runs
for *buffered* seqs (`:71-82`). The comment says it "fails loudly when ...
two different events claim the same seq" (`:11-13`). Per TRANS-3/4, dedupe by
applied seq is allowed, so the code is compliant; the comment is not.

**Proposed contract change (not applied):** no invariant text change is
required for v1 (TRANS-3/4 allow dedupe by applied seq). Rewrite the comment to
match the code, or choose stricter behavior (retain `eventId` per applied seq
and throw `EVENT_GAP` on a mismatch); the stricter behavior is a new invariant
and a test.

### F18 — Low — `requires.symlinks` is accepted but ignored by the skip logic

**Evidence:** `ScenarioRequirements` includes `symlinks`
(`kit/target.ts:151-157`), but `scenarioRequirementsMet` checks only
`crashInjection`, `retentionSimulation`, `canonCorruptionHook`, and `fsAudit`
(`kit/target.ts:174-193`). A scenario that requires symlink support would run
on a platform that cannot create them and fail as an assertion, not skip.

**Proposed change:** implementation-only; add the capability check or remove
the unused `symlinks` field. No invariant text changes.

### F19 — Medium — `CMP-7`'s "snapshot that fails verification" is unenforceable at the pure boundary

**Violated/unsupported:** CMP-7 (`CONTRACTS.md:486-488`).

**Evidence:** `ContentSnapshot` is a plain `{branchId, rows, verified,
lastRowHash, rowCount}` (`ports/compile.ts`); the compiler checks only
`verified === true`, `rowCount === rows.length`, and `row.seq === index`
(`compiler.ts:33-40`, `:295-308`). It has no chain, so it cannot detect a
tampered snapshot. A caller can remove a `tool.outcome_unknown` row, keep
`verified: true`, and supply an empty unresolved list; the compiler then
produces a packet with no mandatory section.

**Reproduction:** `CMP-7 observation: a snapshot claiming verified:true is
trusted even when a mandatory row is absent` (passes; records the packet with
zero unresolved ids). The first half (unresolved supplied but absent from the
snapshot) does throw `COMPILE_UNRESOLVED_MISSING`, because the row is there.

**Consequence:** CMP-7 is only enforceable by the caller. `ReferenceSystem`
does the verification before compiling, so the shipped path is safe; the
*port* contract is not. A future implementation that accepts a snapshot from
an RPC caller can silently omit mandatory history.

**Proposed contract change (not applied):**

```diff
@@ -486,3 +486,6 @@
 - **CMP-7** Compile requires a verified snapshot. If `verified` is not true, or the
   caller passes a snapshot that fails verification, it throws
   `COMPILE_UNVERIFIED_CANON` rather than compiling unverified history.
+- **CMP-7a** The pure compiler cannot verify a chain. `verified: true` is an attestation
+  by the caller; the runtime that accepts a snapshot from an untrusted boundary MUST
+  verify it (hash chain, row indices, envelope validity) before setting the flag.
+  The conformance kit must test the attesting component, not only the compiler.
```

### F20 — Informational — No Canon size warning exists; adjudication 5 has no surface

**Evidence:** §17 #6 accepts unbounded growth (`CONTRACTS.md:645-647`); Q4 is
open; there is no threshold, event, field, or UI hook. A long session appends
full envelopes (provider text up to 64 KiB) and never warns. The only
"warning" is prose.

This is a decision-level gap, not a code defect. See `ADJUDICATIONS_VALIDATION.md`
§5 for the required surface.

## 3. Durability: an independently derived crash matrix

The contract's §9/§8 matrix is ordered correctly for the mutation protocol. It
is incomplete at the *edges*: around the append and around multi-event
recovery. The table below re-derives the windows from the code, not from the
prose.

| # | Window (process dies) | Durable state | What recovery can know | Spec claim | Actual gap |
|---|---|---|---|---|---|
| 1 | before pre-image persist | receipt in progress; no start row | no side effect; abort | REC-7 (abort) | safe |
| 2 | after pre-image, before `tool.started` | orphan blob | no side effect; abort | REC-7 | safe; orphan blob |
| 3 | after `tool.started`, before temp write | started, pre-image | hash = base → not_applied | REC-8 | safe |
| 4 | after temp write/fsync, before rename | started, pre-image, temp | hash = base → not_applied; remove temp | REC-8 | safe |
| 5 | between final revalidate and rename | started, pre-image, temp | external write may be overwritten; post hash = planned | FS-8 documents | accepted residual |
| 6 | after rename, before directory sync | started, target renamed | hash = planned → applied | REC-9 | visibility, not power-loss durability |
| 7 | **during the `tool.started` append** | torn tail | **nothing: `init()` refuses to open** | §9 fatal, CANON-3 | **F5: recovery unreachable** |
| 8 | **during the `tool.finished` append** | torn tail | nothing | §9 fatal | **F5** |
| 9 | after `tool.reconciled`, before `run.unblocked` | reconciled, still blocked | unresolved empty | REC-6 | **F4: stuck** |
| 10 | after `run.cancel_requested`, before `run.cancelled` | cancelling | recovery emits cancelled | REC (step 4) | safe |
| 11 | **during `run.started` for a second run** | illegal row | replay throws | RUN-3 | **F2: corruption** |
| 12 | after `tool.finished`, before `command.completed` | tool terminal, receipt in progress | reconstruct from `tool.finished` | TRANS-9 | safe |
| 13 | **during any concurrent handler's append** | two legal-looking rows, second illegal | replay throws | TOOL-5/RUN-5 | **F1: corruption** |

Answers to the specific questions:

- **Which window still exists between hash revalidation and rename?** The one
  FS-8 documents: an external writer can change the file after the last
  `readCurrent` (`file-mutator.ts:191-202`) and before `rename` (`:205`). The
  runtime will overwrite it and then report success with a post hash equal to
  the planned one. No amount of post-verification detects the lost external
  write.
- **Does post-rename verification prove anything the runtime did not already
  know?** It proves the target name maps to the bytes it just wrote and that
  no external writer clobbered the file between `rename` and `readFile`. It
  proves nothing about durability, and it is not a substitute for a directory
  fsync (see adjudication 6). On Windows the rename may be lost after a power
  cut even though post-verification succeeded.
- **Is the Windows claim worded so it cannot be read as crash safety?** Mostly
  in FS-6 ("must not claim a directory fsync it did not perform"), but the
  sentence "relies on NTFS metadata journaling plus post-rename verification"
  invites the wrong reading. Post-rename verification is pre-crash. §17 #3
  says "power-loss durability is therefore platform-dependent", which is
  honest; the pairing in FS-6 should be removed or annotated.
- **Can an interrupted reconciliation be re-entered safely?** No, if it was
  interrupted between `tool.reconciled` and `run.unblocked` (F4). Before the
  reconcile event, yes: the unknown remains and reconciliation can be retried.
  After both events, yes: the run is running and the tool is terminal.

## 4. Test audit: all 48 existing tests

Classification:

- **A** — genuinely exercises the invariant against a realistic failure; it
  would fail if the implementation violated the invariant in a plausible way.
- **B** — only exercises the fake's own behaviour or self-consistency; a real
  implementation could violate the invariant and this test would still pass.
- **C** — cannot fail even if the invariant is violated (tautology, vacuous
  path, or the failure mode is absent from the fixture).
- **A/C** or **B/C** — the test covers part of the invariant and is blind to a
  named part.

| # | Test (`packages/conformance/test/**`) | Class | Gap / note |
|---|---|---|---|
| 1 | canonical JSON is key-ordered, whitespace-free, and stable | A | — |
| 2 | canonical JSON rejects values that cannot be hashed deterministically | A | — |
| 3 | run lifecycle transitions are explicit | C | Asserts the transition table against itself; the runtime's use of it is not exercised. If `ReferenceSystem` bypassed `applyRunEvent`, this still passes. |
| 4 | tool proposal, approval, execution, and reconciliation transitions are explicit | C | Same: table-only. |
| 5 | admission policy blocks mutating work but keeps reads and reconciliation available | A | Genuine unit test of `admitCommand`; the runtime uses it. |
| 6 | token estimation and budget enforcement are deterministic | A | — |
| 7 | JSON-RPC newline framing handles partial frames, CRLF, errors, and caps | A | Decoder only; no server (F7). |
| 8 | envelope validation enforces version, ids, and seq/canonRef equality | A/C | Checks `ok` but not the required codes (F12); command envelopes are never validated at a boundary (F7). |
| 9 | path normalization rejects traversal, absolute, drive-qualified, and control paths | A | String rules only; the comment says they are necessary, not sufficient. |
| 10 | duplicate-command-delivery | A | Same `commandId` only; concurrent distinct IDs are F1. |
| 11 | cancel-before-tool-side-effect | A/C | Covers CAN-2 and same-ID replay; does not cover a second cancel with a new ID while one is in flight (F1). |
| 12 | external-modification-while-awaiting-approval | A/C | The drift is caught at the first preflight (`file-mutator.ts:138`), so the pre-rename revalidation abort branch (`:194-201`) never executes. TEX-8 is only audited for existence, not failure. |
| 13 | crash-before-tool-started | A | — |
| 14 | crash-after-started-before-mutation | A | — |
| 15 | crash-after-rename-before-finished | A | — |
| 16 | unknown-outcome-blocks-mutations | A | Also exercises Compile's unresolved refusal. |
| 17 | ambiguous-outcome-requires-user-decision | A | — |
| 18 | reconnect-with-gap-and-out-of-order | A/B | Consumer logic is real; the transport is in-memory and cannot show frame-level reconnect. |
| 19 | restart-seq-continuity-and-replay | A/B | Seq continuity is real across a new `ReferenceSystem`, not a process; replay is from an in-memory clone. |
| 20 | cancel-during-provider-streaming | B | The `FakeProvider` checks its own signal; the test proves the fake honors abort, not that the runtime propagates a real provider's cancellation. CAN-5 is vacuous (F7). |
| 21 | provider-explicit-config-and-independence | B | Constructor validation and separate call logs of the fake; cannot detect a hidden client in a real provider. |
| 22 | oversized-user-input | A | — |
| 23 | selected-non-renderable-rows | A | — |
| 24 | compile-read-only-and-deterministic | A/C | "No append" holds for an initialized system; the fresh-system append (F6) and RNG (F6) are not tested. |
| 25 | malformed-and-truncated-canon-tail | A/C | Fail-closed is real; it asserts `CANON_INTEGRITY`, legitimizing the code mismatch (F12), and no repair exists (F5). |
| 26 | tampered-canon-row-hash | A | — |
| 27 | symlink-escape-and-stale-base-rejection | A/C | Escape is real; internal junctions (F11) and hard links (F16) are not tested. |
| 28 | file-mutation-durability-order | A | Best available: asserts the audit order. The audit is emitted by the code under test, so it proves the calls were made, not that the syscalls had the claimed effect. |
| 29 | write-new-file-with-empty-base | A | — |
| 30 | approval-bound-to-exact-proposal | A/C | Sequential single-use is real; concurrent decisions are F1. |
| 31 | cancel-during-tool-execution | A | — |
| 32 | one-writer-canon-lease | B | Same-process second opener only; no cross-process, no stale/PID-reuse (F13). |
| 33 | durable-persist-before-publication | B/C | Subscribes to an in-memory transport over a Canon already written; it cannot observe publication before fsync. It only asserts the event exists in the log after delivery. |
| 34 | event schema validates every catalog payload | A | Samples are hand-written, but type drift is caught. |
| 35 | event schema rejects missing fields, wrong version, malformed ids, and negative seq | A | — |
| 36 | contract caps and version are stated | C | Asserts constants equal their definitions. |
| 37 | command schema validates every catalog payload | A | — |
| 38 | command schema rejects a mutating command without runId | A | — |
| 39 | port schemas validate provider, proposal, execute result, and compile request | A | Hand-picked samples; other shapes are not exhaustively covered. |
| 40 | stream frames are not durable events and validate against the shared schema | A | — |
| 41 | errors schema validates canon failures and RPC errors | A | — |
| 42 | manifest enums match the TypeScript contract | A | — |
| 43 | events produced by the reference runtime validate against the event schema | A | Real integration of the fake. |
| 44 | no vendor imports, network egress, shell, or credential env reads in the contract pack | A | Static imports; a dynamic `import()` or `process.binding` would evade it. |
| 45 | Compile is pure: no filesystem, clock, environment, or network access | C | Substring scan of `compiler.ts` for four literals. Misses `Date`, `performance.now`, `Math.random`, aliased imports, and the `ReferenceSystem.compile` wrapper (F6). It cannot fail for the actual invariant. |
| 46 | the static guard detects each forbidden pattern | A | Tests the guard, not the pack. |
| 47 | secret scanning catches synthetic credentials and rejects bash as a tool | A | — |
| 48 | provider credentials never enter events or Canon | B | The key is never read, so no path exists to leak it; the test would pass regardless of serialization unless the runtime echoed the config. |

**Aggregate:** 30 A, 4 B, 4 C, 7 A/C, 2 A/B, 1 B/C. The important
gaps, not a percentage:

- No test exercises the command-envelope boundary, the JSON-RPC server, or
  tool-call/result feedback (F7).
- No test exercises a crash inside an append, a provider turn, or reconciliation
  (F5, F4); the `tool.after_receipt` point exists but no shipped scenario uses it.
- No test exercises two handlers racing the same state (F1).
- No test exercises a second run (F2).
- No test exercises cancellation at the completion boundary (F3).
- No test exercises an internal link or a hard link (F11, F16).
- The "purity" test is a substring scan and cannot detect the wrapper's
  mutation (F6).
- The "durable before publish" test is self-consistent in memory and cannot
  detect publication before fsync (row 33).
- Table-only transition tests (rows 3, 4) do not prove the runtime uses the
  table; the runtime does, but the test would not catch a bypass.

## 5. Cross-check against the archived spike findings

| Spike finding | New contract response | Verdict |
|---|---|---|
| Polycode `ensureInsideCwd` is lexical, not `realpath`; symlink escape untested (`FEASIBILITY_REVIEW.md:141`, `DECISION_MEMO.md:54`) | TEX-7/SEC-5 require realpath + component checks | Escape is fixed and tested; internal links are not rejected (F11), and link *swaps* remain a documented race (§17 #2). |
| Windows bash sandbox falls back to unsandboxed `exec` (`DECISION_MEMO.md:53`, `FEASIBILITY_REVIEW.md:160`) | No bash; tool surface is read/write/edit; SEC-3 guard | Eliminated by construction; the guard test is strong for static imports. |
| Default network egress to the hosted proxy; witness Wikipedia calls (`DECISION_MEMO.md:50-51`, `FEASIBILITY_REVIEW.md:213-214`) | SEC-1/SEC-2/PROV-4: no network imports, no default endpoint | Eliminated in the pack; no runtime transport exists to enforce it (F7). The static guard does not catch dynamic imports. |
| No crash consistency in Polycode (`DECISION_MEMO.md:56`) | §8/§9 protocol with pre-image, durable start, fsync, unknown, reconciliation | Substantially improved and tested at the named crash points; the append window and the reconciliation window remain (F5, F4). |
| P7 sibling-file verification: `verify()` reports 3 rows from a sibling while the current file is empty (`evidence/polycode-rerun/probes/p7.json`) | One branch = one JSONL file; no sibling merge | The defect is eliminated, not fixed: sibling files are ignored. A stray `main.jsonl.1` or a per-day layout from an older version is invisible. This is acceptable for v1 but should be stated ("only `<branchId>.jsonl` is verified"). |
| Unbounded Canon growth; no GC (`DECISION_MEMO.md`, Q4) | §17 #6 accepts it; no GC | Acknowledged, but no size warning (F20) and no measurement. |
| Hard links not detected (Q10) | Q10 documents the open question; TEX-7/SEC-5 do not name hard links | Confirmed: read escapes; write is protected by rename (F16). §17's residual-risk list omits it. |
| Compile unbounded / no budget (`ERRATA E2`, `FEASIBILITY_REVIEW.md:279`) | CMP-2/CMP-3 byte budget, mandatory failure, trimming | Improved; the header undercount (F8) and the token ambiguity (adjudication 9) remain. |
| Determinism only for fixed inputs (`ERRATA E3`) | CMP-6/CMP-10 distinguish assembly from selection | Correct and well stated. The boundary's RNG/init (F6) is the remaining inconsistency. |
| Theia reconnect is application-level, not a socket test (`ERRATA E5`) | The runtime contract defines seq/replay; the transport is out of scope | The new pack repeats the pattern at a lower layer: the transport is an in-memory queue with no real socket (F7/F15). The ERRATA warning applies again. |

## 6. Transport realism

The contract describes "JSON-RPC over stdio to a Node sidecar, plus Theia RPC
to the UI". What exists:

- A newline decoder with partial-frame, CRLF, blank-line, `PARSE_ERROR`, and
  `FRAME_TOO_LARGE` handling (`jsonrpc.ts:102-194`). This part is good and is
  tested.
- A set of illustrative method names (`jsonrpc.ts:16-24`) with no server.
- No `initialize`/version negotiation, no `violette/command` dispatcher, no
  `violette/subscribe` writer, no `unsubscribe`, no `shutdown`, no
  request/notification framing at the process boundary, no error mapping from
  application errors to JSON-RPC responses in a live path (the helper exists,
  but nothing calls it), and no backpressure.
- `seq` monotonicity across restart is tested by constructing a second
  `ReferenceSystem` over the same directory. That is a *storage* restart, not a
  sidecar restart: no pipe is closed, no partial frame is lost, no in-flight
  request is retried. The result is still meaningful for Canon, but it is not
  the boundary claim.
- "Journal and Canon disagree" has no meaning: there is no journal separate
  from Canon. `tool.started` is the journal, and it lives in Canon. §17 #5/#17
  say "releases the Canon lease and leaves journal/temp state"; the journal
  wording should be corrected.
- Huge payloads: the frame cap is 1 MiB (`jsonrpc.ts:26`), the event cap is
  256 KiB (`envelope.ts:11`), and the provider cap is 64 KiB
  (`system.ts:130`). A `write` command with 10 MB of content is not capped by
  any contract rule (only by the frame cap if it crosses the RPC boundary);
  in-process it succeeds. There is no tool-argument size invariant.
- Slow consumers: the subscriber queue is unbounded (F15).

**Verdict:** the framing layer is specified; the sidecar lifecycle is not
implemented, and the method names are not exercised by any test. That is
allowed by §17 #12 only if the walking skeleton owns it, but the contract calls
the command envelope "the observable contract"; today the command envelope is
not observable anywhere.

## 7. Compile and Canon, adversarial checks

- **Can Compile mutate state?** Yes at the wrapper boundary (F6). The pure
  compiler does not. The read-only test is a substring scan (row 45) and does
  not see the wrapper.
- **Can a selected row be neither rendered nor represented?** I could not
  construct one. Duplicates, missing rows, unsupported types, and budget
  omissions are all recorded (`compiler.ts:173-227`); mandatory rows are in
  `renderedRows` and `mandatoryRowIndices`. The prefix policy is deterministic.
  This part of CMP-3/CMP-4/CMP-5 holds.
- **Budget with oversized user input:** mandatory overflow throws, as specified
  (CMP-2); the test is genuine.
- **Budget with oversized tool output:** a `tool.finished` row carries only a
  patch summary (hash/bytes), not content; `provider.message_completed` is
  capped at 64 KiB by the runtime and 256 KiB by the event cap. There is no
  oversized memory row to test. Q9 covers the interaction.
- **Malformed/truncated/duplicated Canon tails:** detected (F5 for the repair
  gap; F12 for the code naming). A duplicated row fails `rowIndex`/chain
  verification. A sibling file is ignored (see the spike table).
- **Sibling-file verification:** not applicable to v1's one-file branch; state
  that explicitly so the P7 finding is not silently inherited.
- **Lease:** prevents two cooperating openers at acquire time; does not prevent
  a non-cooperating writer; cannot distinguish a dead same-PID owner (F13). It
  is a lease, not an OS lock, and the contract says so.

## 8. What I could not test, and why

| Not tested | Why |
|---|---|
| Real process death, power loss, lost writes | Crash injection throws in-process at named points (`fs-audit.ts:67-92`); there is no OS-level crash, no `SIGKILL` mid-syscall, and no lost-write model. §17 #5/#17 acknowledge this. |
| Crash inside `canon.append` / provider turn / reconciliation / command receipt | No crash points exist at those boundaries. I modeled the durable state by appending a chain-correct row (F4/F9), which reproduces the recovery state but not the precise timing. |
| Real JSON-RPC sidecar over stdio | No server, spawn, pipe, handshake, notification writer, or backpressure exists (F7/F15). |
| Theia RPC / two-window routing | Theia is not integrated; `@theia` is absent. The two-window race is demonstrated with two concurrent in-process calls, which is the same handler race but not the same transport. |
| Two OS processes contending for the lease, `SIGKILL`, PID reuse | Same-process test only; PID reuse is simulated by writing a lock with the current PID (F13). |
| Same `commandId` on two different connections | There is one in-process ledger and no connection layer. With two sidecars the lease refuses; with two connections to one sidecar the ledger dedupes. The interesting case (two sidecars after a lease failure) is a corruption path, not a tested one. |
| Symlink/junction swap after the check | Requires a concurrent external process timed between `lstat` and `rename`; §17 #2 documents the residual risk. I did not build a race harness. |
| Power-loss durability / NTFS journal behavior | Cannot be tested in this environment; adjudication 6 must be decided on evidence outside the pack. |
| Canon GC/compaction, blob retention/redaction | Not implemented (Q4/Q5). |
| Approval expiry | Not implemented (Q3; adjudication 1). |
| Read ranges / 256 KB cap | Not implemented (Q6; adjudication 4). |
| Model-assisted selection, exact token counts | Selection is an input; no selector exists. Token counts are `ceil(bytes/4)`. |
| Large-Canon performance | No benchmark; the reference rewrites/reads the whole file on `verify`, and every append is O(1) but recovery is O(rows). |
| Task deletion/archival with an active run | No command exists; the state is not modeled. |
| Project path moved between restarts | The paths in Canon are project-relative and the blob store is rooted at the new directory, so it should work; I did not test a move because there is no project-identity check to break. |
| Malformed/partial tool call from a provider | No tool-call protocol exists (F7). |
| `compile` with a snapshot that is genuinely verified but semantically incomplete | The compiler trusts `verified: true`; I tested the trust boundary (F19), not a real verifier bypass. |

## 9. Freeze recommendation

**Do not freeze v1.** The documents are a good *requirements* baseline, but the
executable reference contradicts them in the state machine (F1, F2, F3, F4,
F9, F10), the append durability (F5), and the Compile boundary (F6, F8). The
traceability matrix's "covered" status is overstated for ENV-2/ENV-6/CANON-3,
CMP-1, CAN-5, PROV-3, and TRANS-1.

Minimum bar before freeze:

1. Fix or explicitly reject sequential runs (F2), and make replay per-run.
2. Serialize command handlers and validate before append (F1). Add the race
   scenarios to the main conformance suite, not only this one.
3. Resolve the provider-completion cancel race with a single terminal-outcome
   rule (F3).
4. Make reconciliation re-entrant (F4) and restrict REC-1 to mutating tools
   (F9).
5. Decide the Canon append failure model: tear-resistant framing + a repair
   command, or an explicit "unrecoverable, back up" product statement (F5).
6. Scope Compile correctly and make the read-only test able to fail (F6).
7. Either implement the command/provider boundaries or mark them out of scope
   in §1/§17 and stop claiming CAN-5/TOOL-2/3 coverage (F7).
8. Align the named error codes or the prose (F12).
9. Fix the internal-link claim or the check (F11).
10. Close the adjudication mismatches in `ADJUDICATIONS_VALIDATION.md` before
    they become release criteria.

The freeze decision is the manager's; this review does not freeze or unfreeze
anything.

## Appendix A — Adversarial test inventory

`packages/conformance-adversarial/test/`

| File | Test | Result | Finding |
|---|---|---|---|
| concurrency.test.ts | TOOL-5 concurrent decisions | fail | F1 |
| concurrency.test.ts | RUN-5/CAN-4 concurrent cancellation | fail | F1 |
| concurrency.test.ts | REC-4/REC-5 concurrent reconciliation | fail | F1 |
| lifecycle.test.ts | RUN-3 second run | fail | F2 |
| lifecycle.test.ts | CAN-1/RUN-5 cancel at completion | fail | F3 |
| recovery.test.ts | REC-6/REC-10 reconcile window | fail | F4 |
| recovery.test.ts | REC-1 crashed read | fail | F9 |
| compile.test.ts | CMP-1 fresh-system append | fail | F6 |
| compile.test.ts | CMP-3 budget undercount | fail | F8 |
| compile.test.ts | CMP-7 tampered snapshot (observation) | pass | F19 |
| compile.test.ts | CMP-1 generated compileId (observation) | pass | F6 |
| confinement.test.ts | internal junction | fail | F11 |
| confinement.test.ts | escaping junction (control) | pass | — |
| confinement.test.ts | hard link (observation) | pass | F16 |
| codes.test.ts | ENV-6 code | fail | F12 |
| codes.test.ts | ENV-2 code | fail | F12 |
| codes.test.ts | CANON-3 code | fail | F12 |
| codes.test.ts | torn append (observation) | pass | F5 |
| surface.test.ts | CAN-5 no tool-call path (observation) | pass | F7 |
| surface.test.ts | RUN-5/CAN-6 completion after terminal | fail | F10 |
| adjudications.test.ts | 1 expiry (observation) | pass | Adj. 1 |
| adjudications.test.ts | 2 approval mode (observation) | pass | Adj. 2 |
| adjudications.test.ts | 3/4 read blob/size (observation) | pass | Adj. 3/4 |
| adjudications.test.ts | 9 token cap (observation) | pass | Adj. 9 |
| adjudications.test.ts | 7 PID reuse (observation) | pass | F13/Adj. 7 |
| adjudications.test.ts | 6 directory durability (observation) | pass | Adj. 6 |
| adjudications.test.ts | 8 blocked provider turn (observation) | pass | Adj. 8 |

`npm test` in `packages/conformance-adversarial` currently reports **27 tests:
13 pass, 14 fail**. The failures are intentional evidence; the README in that
package states the convention.

## Appendix B — Diffs for the adjudication decisions

These are the precise text changes implied by `ADJUDICATIONS_VALIDATION.md`.
They are proposals; none is applied.

**Adj. 1 — approval expiry (DISAGREE as stated; this is the v2 shape):**

```diff
@@ -109,6 +109,7 @@
 `tool.denied`, `tool.cancelled`, `tool.aborted`, `tool.started`, `tool.finished`,
 `tool.failed`, `tool.outcome_unknown`, `tool.reconciled`, `command.received`,
 `command.completed`.
+`tool.approval_expired` is added by the expiry policy (MINOR).
@@ -187,2 +188,6 @@
 - **TOOL-5** An approval is single-use. ...
+- **TOOL-5a** An approval carries a durable `expiresAt`. A decision or execution after
+  `expiresAt` fails with `APPROVAL_EXPIRED` and emits `tool.approval_expired`; the tool
+  becomes terminal and the model must submit a new proposal. A tool already in
+  `executing` never expires.
```

**Adj. 2 — only `mutations_only`:**

```diff
@@ -16,2 +16,2 @@
-  approvalMode: "all" | "mutations_only";
+  approvalMode: "mutations_only";
@@ -201,3 +201,3 @@
-`RunPolicy.approvalMode` also reserves `"mutations_only"`. The reference runtime
-implements `"all"` only; auto-approving reads is **not** a v1 behavior (OPEN_QUESTIONS
-Q12).
+`RunPolicy.approvalMode` is `"mutations_only"`. A `read` proposal is approved by policy
+with a durable `tool.approved` (`approvedBy: "policy"`); `write`/`edit` still require a
+user decision. This closes Q12.
```

**Adj. 3 — provider output cap, not a tool-output/blob change:**

```diff
@@ -544,3 +544,6 @@
 - **PROV-5** Frames are `delta* → completed` or `error`. The completed message must equal
   the concatenated deltas; the runtime records the message hash, byte count, and frame
   count. Output beyond `maxOutputBytes` fails rather than truncating silently.
+- **PROV-5a** When the configured cap is exceeded, the turn fails with
+  `PROVIDER_OUTPUT_TOO_LARGE` and no `provider.message_completed` row is written. If a
+  truncated representation is ever wanted, it must carry `truncated: true` and the
+  original byte count, and it is a MINOR event change. Blob storage is unchanged (§8.3).
```

**Adj. 4 — read ranges:**

```diff
@@ -23,4 +23,8 @@
 export interface ReadToolArguments {
   /** Project-relative POSIX path after normalization. */
   path: string;
+  /** 0-based byte offset. */
+  offset?: number;
+  /** Maximum bytes to return; the runtime cap still applies. */
+  limit?: number;
 }
@@ -190,2 +194,5 @@
   directorySync: "fsynced" | "unsupported_platform" | "not_applicable";
   verification: "content_hash" | "read_completed";
+  /** Read only: the range actually returned and whether it was truncated. */
+  readRange?: { offset: number; bytes: number; totalBytes: number; truncated: boolean };
```

**Adj. 5 — Canon size warning:**

```diff
@@ -115,2 +115,3 @@
 `tool.reconciled`, `command.received`, `command.completed`.
+`canon.size_warning` is added by the retention policy (MINOR).
@@ -645,3 +646,4 @@
 6. **Canon retention is unbounded in v1.** ...
+   A documented size threshold emits one `canon.size_warning` per crossing; it never
+   truncates or changes retention.
```

**Adj. 7 — lease fields and override:**

```diff
@@ -441,3 +441,4 @@
 - **CANON-1** Exactly one writer per branch. The writer takes an exclusive lease; a
   second opener is `CANON_LOCKED`. The lease records the owner PID and is taken over only
   when that PID is demonstrably dead; takeover races are a documented residual risk.
+  The lease also records the OS process creation time and a per-boot id; a PID match
+  with a different creation time or boot id is stale. A local override requires explicit
+  confirmation and emits `canon.lease_broken` before any append.
```

**Adj. 9 — tokens:**

```diff
@@ -7,3 +7,3 @@
-  /** Advisory token cap; enforced when non-null. */
-  maxEstimatedTokens: number | null;
+  /** Optional second hard cap; enforced when non-null. Bytes remain normative. */
+  maxEstimatedTokens: number | null;
```

(or remove the enforcement and keep the field for provenance; the choice belongs
to the manager, but the comment and CMP-2 must not contradict each other.)
