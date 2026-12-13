# Contract Traceability Matrix

- **Contract version:** `2.0.0` (frozen)
- **Main suite:** `packages/conformance` — `npm test` (TypeScript `--noEmit` plus
  `node --test`), 71 tests, 46 scenarios.
- **Adversarial regression pack:** `packages/conformance-adversarial` — 30 tests.
  Its former failures are either ported into the main suite as scenarios or retained here
  as regression tests against the same reference.
- **Rule:** a row is `covered` only when the cited test can fail if the invariant is
  violated. Rows marked `partial` name the part that is not exercised; rows marked
  `uncovered` are documented limits, not silently claimed.

Legend:

- `S:<id>` — scenario in `packages/conformance/test/scenarios.test.ts`.
- `C:<name>` — unit test in `packages/conformance/test/contracts.test.ts`.
- `J:<name>` — schema test in `packages/conformance/test/schemas.test.ts`.
- `X:<name>` — security test in `packages/conformance/test/security.test.ts`.
- `A:<name>` — regression test in `packages/conformance-adversarial/test/**`.

## Envelopes and versioning

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| ENV-1 | All envelope fields present; command-only nulls | J:event schema validates every catalog payload; J:command schema validates every catalog payload; C:envelope validation enforces version, ids, and seq/canonRef equality | covered |
| ENV-2 | Unsupported `schemaVersion` → `SCHEMA_VERSION_UNSUPPORTED` | C:envelope validation…; A:ENV-2; S:jsonrpc-stdio-process-boundary | covered |
| ENV-3 | UUID/slug id rules | J:event schema rejects missing fields, wrong version, malformed ids… | covered |
| ENV-4 | RFC3339 UTC millisecond timestamps | J:event schema rejects missing fields… (invalid timestamp mutation) | covered |
| ENV-5 | Canonical JSON determinism and integer-only rule | C:canonical JSON is key-ordered…; C:canonical JSON rejects values… | covered |
| ENV-6 | `MAX_EVENT_BYTES` → `EVENT_TOO_LARGE` | C:envelope validation…; A:ENV-6 | covered |
| ENV-7 | Closed event/command catalogs | J:manifest enums match…; J:event schema rejects unknown type | covered |
| ENV-8 | `seq === canonRef.rowIndex`, contiguous | C:envelope validation…; C:Canon frames…; S:tampered-canon-row-hash | covered |
| ENV-9 | `runId`/`taskId` null rules incl. runtime-scoped events | J:event schema validates…; J:command schema rejects a mutating command without runId | covered |

## Command serialization

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| CMD-1 | Serialized handlers; state re-read inside the section | A:TOOL-5 concurrent decisions…; A:RUN-5/CAN-4 concurrent cancellation…; A:REC-4/REC-5 concurrent reconciliations… | covered |
| CMD-2 | Validate before append; a rejected transition never reaches Canon | A:concurrency tests (reopen verifies); S:sequential-runs-per-task | covered |
| CMD-3 | A lost race returns a typed current-state error | A:TOOL-5 concurrent decisions assert the loser is `TOOL_NOT_APPROVED`; A:REC-4/REC-5 concurrent reconciliations assert the loser is `ILLEGAL_TRANSITION`; A:RUN-5/CAN-4 concurrent cancellations assert the loser returns the same recorded stage, which RUN-6 defines as a result rather than an error | covered |

## Run lifecycle

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| RUN-1 | Legal transitions only; terminal final | C:run lifecycle transitions are explicit; A:concurrency tests | covered |
| RUN-2 | Blocked run cannot complete | C:run lifecycle…; S:unknown-outcome-blocks-mutations | covered |
| RUN-3 | One active run per task | S:duplicate-command-delivery; S:sequential-runs-per-task | covered |
| RUN-3a | Per-run state; sequential runs; immutable terminal records | S:sequential-runs-per-task; A:RUN-3 second run | covered |
| RUN-4 | Run/tool events carry run scope | J:events produced by the reference runtime…; S:restart-seq-continuity-and-replay | covered |
| RUN-5 | Exactly one terminal run event | S:cancel-races-provider-completion; S:cancel-before-tool-side-effect; A:F10 | covered |
| RUN-6 | Cancellation idempotent | S:cancel-before-tool-side-effect; A:RUN-5/CAN-4 | covered |
| RUN-7 | Blocked run blocks mutations, keeps reads/reconcile, refuses turns | S:unknown-outcome-blocks-mutations; S:unresolved-survives-cancel; A:adjudication 8 | covered |
| RUN-8 | Completion requires zero task-scoped unresolved outcomes | S:unknown-outcome-blocks-mutations; S:unresolved-survives-cancel | covered |
| RUN-9 | Terminal run rejects new commands except replay | S:cancel-before-tool-side-effect; C:admission policy… | covered |
| RUN-10 | One provider turn, one outstanding tool per run | S:one-provider-turn-and-one-outstanding-tool; S:one-outstanding-tool-per-run; A:F10 | covered |
| RUN-11 | New run starts blocked when the task has unresolved outcomes | S:unresolved-survives-cancel | covered |
| RUN-13 | Compile includes all task-scoped unresolved outcomes | S:unresolved-survives-cancel | covered |
| RUN-14 | Task-scoped unresolved set; cancel does not absolve it | S:unresolved-survives-cancel; A:REC-6/REC-10 | covered |

## Tools and approvals

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| TOOL-1 | Only read/write/edit; no bash | S:duplicate-command-delivery (`TOOL_NOT_ALLOWED`); X:secret scanning… (`TOOL_NAMES`); J:event schema… | covered |
| TOOL-2 | Scope-aware `proposalHash`, recomputed | S:approval-bound-to-exact-proposal; J:port schemas… | covered |
| TOOL-3 | Mutating tools require normalized path and base hash | S:approval-bound-to-exact-proposal (missing base); C:path normalization… | covered |
| TOOL-4 | Approval bound to exact `(toolCallId, proposalHash)` | S:approval-bound-to-exact-proposal | covered |
| TOOL-5 | Approval single-use | S:approval-bound-to-exact-proposal; A:TOOL-5 concurrent decisions | covered |
| TOOL-6 | Denial terminal | S:approval-bound-to-exact-proposal | covered |
| TOOL-7 | `commandId` idempotency; durable receipt | S:duplicate-command-delivery; S:jsonrpc-stdio-process-boundary | covered |
| TOOL-8 | No automatic retry | S:crash-before-tool-started; S:crash-after-started-before-mutation; S:crash-after-rename-before-finished | covered |
| TOOL-9 | `mutations_only`; read policy-approved, write user-approved | S:read-byte-ranges; S:agent-loop-read-write-and-limit; A:adjudication 2 | covered |
| TOOL-10 | No approval expiry; `expiresAt` null; no expiry event | J:event schema validates…; A:adjudication 1 | covered |
| TOOL-11 | Policy immutable per run | Recorded in `run.started`; no policy-change command exists | uncovered — no mutation path to test |
| TOOL-12 | Provider and runtime tool-call ids are distinct | S:agent-loop-read-write-and-limit; A:F7 | covered |

## Execution, paths, reads

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| TEX-1 | Execute only from approved + matching hash; run admission first | S:approval-bound-to-exact-proposal; C:tool proposal, approval… transitions | covered |
| TEX-2 | Duplicate execute performs no second mutation | S:duplicate-command-delivery | covered |
| TEX-3 | New command ID on terminal tool is not a retry | S:duplicate-command-delivery (`TOOL_ALREADY_FINISHED`); S:crash-before-tool-started | covered |
| TEX-4 | One terminal outcome; structured results | S:duplicate-command-delivery; J:port schemas… | covered |
| TEX-5 | No execution after unknown outcome | S:crash-after-started-before-mutation; S:unknown-outcome-blocks-mutations | covered |
| TEX-6 | Stale base rejected before mutation | S:external-modification-while-awaiting-approval; S:symlink-escape-and-stale-base-rejection | covered |
| TEX-7 | Normalization; internal links allowed, escapes rejected; revalidated | S:links-resolving-inside-allowed-and-hardlinks-rejected; S:symlink-escape-and-stale-base-rejection; A:TEX-7 | covered |
| TEX-8 | Revalidate realpath/link policy/hash before rename | S:external-modification…; S:file-mutation-durability-order | covered |
| TEX-9 | Mandatory protocol order | S:file-mutation-durability-order | covered |
| TEX-10 | `tool.started` carries reconciliation data | S:crash-after-started…; J:event schema validates… | covered |
| TEX-11 | Post hash verified and recorded | S:write-new-file-with-empty-base; S:file-mutation-durability-order | covered |
| TEX-12 | Hard-linked targets → `PATH_HARD_LINK` where nlink is exposed | S:links-resolving-inside-allowed-and-hardlinks-rejected; A:SEC-5 | covered (limited where nlink is unavailable) |
| READ-1 | Byte `offset`/`limit`; no line API | S:read-byte-ranges; J:command schema validates every catalog payload | covered |
| READ-2 | 64 KiB default; 256 KiB hard max; clamp; offset>EOF rejected | S:read-byte-ranges (clamp); A:adjudication 4 | covered |
| READ-3 | `offset`, `totalBytes`, `returnedBytes`, `truncated`, `nextOffset`; blob is the slice | S:read-byte-ranges; A:adjudication 4 | covered |
| READ-4 | UTF-8 boundary handling and CRLF preservation | S:read-byte-ranges | covered |
| READ-5 | Crashed read → `tool.aborted(crashed_during_read)`, no block | S:crashed-read-aborts-and-does-not-block | covered |

## Filesystem durability

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| FS-1 | Temp in target directory (same volume) | S:file-mutation-durability-order | covered |
| FS-2 | Temp fsync before rename | S:file-mutation-durability-order | covered |
| FS-3 | Pre-image persisted/fsynced before `tool.started` | S:file-mutation-durability-order | covered |
| FS-4 | `tool.started` fsynced before mutation | S:file-mutation-durability-order | covered |
| FS-5 | Pre-rename failure leaves original; rename all-or-nothing | S:external-modification…; S:crash-after-rename… | covered |
| FS-6 | Directory durability recorded honestly; no power-loss claim | S:file-mutation-durability-order; A:adjudication 6 | covered (claim limited by §18.4) |
| FS-7 | Post-rename verification; mismatch never false success | S:write-new-file-with-empty-base; S:file-mutation-durability-order | covered |
| FS-8 | Hashing is not CAS; race doctrine recorded | J:event schema validates…; C:envelope validation… (`RACE_DOCTRINE`) | covered (claim limited by §18.1) |
| FS-9 | Non-cooperating writer can ignore the lease | No test can prove a process obeys a contract it ignores | uncovered — documented limit (§18.5) |

## Crash recovery and reconciliation

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| REC-1 | Mutating started→unknown+blocked; read→aborted | S:crash-after-started…; S:crashed-read-aborts-and-does-not-block; A:REC-1 | covered |
| REC-2 | Hash-evidence applied/not_applied | S:crash-after-started…; S:crash-after-rename… | covered |
| REC-3 | Ambiguous evidence requires a user decision | S:ambiguous-outcome-requires-user-decision | covered |
| REC-4 | Evidence modes are distinct; one resolution | S:crash-after-started…; S:ambiguous…; A:REC-4/REC-5 | covered |
| REC-5 | No re-execution after reconciliation | S:crash-before…; S:crash-after-started…; S:crash-after-rename… | covered |
| REC-6 | Unblock only at zero unresolved | S:unknown-outcome-blocks-mutations; S:reconcile-window-is-reentrant | covered |
| REC-7 | Crash before start → aborted, no side effect | S:crash-before-tool-started; S:torn-tool-started-and-finished-appends (torn tool.started) | covered |
| REC-8 | Crash after start, before mutation → not_applied | S:crash-after-started-before-mutation | covered |
| REC-9 | Crash after rename → applied, no rewrite | S:crash-after-rename-before-finished; S:torn-tool-started-and-finished-appends (torn tool.finished) | covered |
| REC-10 | Resolution durable before dependent run events | S:crash-after-started… (ordering assertion); S:reconcile-window… | covered |
| REC-11 | Unresolved outcomes mandatory in Compile | S:unknown-outcome-blocks-mutations; S:unresolved-survives-cancel | covered |
| REC-12 | Blocked-with-zero repaired on startup | S:reconcile-window-is-reentrant; A:REC-6/REC-10 | covered |
| REC-13 | Multi-event recovery is crash-recoverable | S:reconcile-window-is-reentrant (fabricated intermediate row) | covered |
| REC-14 | Reconciliation of a terminal run's tool stays available | S:unresolved-survives-cancel reconciles while a later run is active; the terminal-run case is not exercised | partial |
| REC-15 | Cancelling a run does not clear unresolved outcomes | S:unresolved-survives-cancel | covered |

## Canon

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| CANON-1 | One writer per branch; second → `CANON_LOCKED` | S:one-writer-canon-lease; S:lease-requires-human-override | covered |
| CANON-1a | Dead ≠ PID: creation/boot identity; ambiguous ≠ live | S:lease-requires-human-override; A:adjudication 7 | covered (creation identity is null on Windows/macOS by design) |
| CANON-1b | Human override records `canon.lease_broken`; live lease never overridden | S:lease-requires-human-override | covered |
| CANON-1c | Fencing token verified before appends | Implemented in `JsonlCanon.assertFencing`; no test mutates the lock under a live writer | partial |
| CANON-2 | Chain/frame/row verification detects tampering and gaps | C:Canon frames…; S:tampered-canon-row-hash; S:malformed-and-truncated-canon-tail | covered |
| CANON-3 | Typed failure codes; fail closed | A:ENV-2/ENV-6/CANON-3; S:malformed-and-truncated-canon-tail | covered |
| CANON-4 | Canon independent of UI/transport/vendor | X:no vendor imports, network egress… | covered |
| CANON-5 | Append fsync before return | S:durable-persist-before-publication; S:file-mutation-durability-order | partial — same in-memory boundary; `fsync` is called, its physical effect is not observed |
| CANON-6 | Full envelope stored; replay exact | S:restart-seq-continuity-and-replay; S:sequential-runs-per-task | covered |
| CANON-7 | Session summary is an explicit writer | S:compile-read-only-and-deterministic | covered |
| CANON-8 | Read APIs are read-only | S:compile-read-only…; S:malformed… | covered |
| CANON-9 | Only incomplete final frame repairable; human decision; quarantine; `canon.repaired` | S:canon-repair-incomplete-final-frame; S:canon-repair-refuses-non-tail-corruption; S:torn-tool-started-and-finished-appends; A:CANON-9 | covered |
| CANON-10 | Length prefix + digest + commit marker; torn detection | C:Canon frames…; S:canon-repair-incomplete-final-frame; S:torn-tool-started-and-finished-appends | covered |
| CANON-11 | Size metric at 64 MiB; no event; no GC | S:canon-size-metric-is-not-an-event | covered |
| CANON-12 | Startup verification cost measured | S:canon-size-metric-is-not-an-event (`verificationCost`) | covered (measurement only; no target) |
| CANON-13 | Only `<branchId>.branch` verified; siblings ignored | S:malformed-and-truncated-canon-tail uses one branch; no sibling fixture exists | uncovered — stated behavior, not exercised |

## Transport

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| TRANS-1 | Durable before publish | S:durable-persist-before-publication; S:file-mutation-durability-order | partial — the in-memory transport cannot observe an OS fsync; the audit asserts the call order, not its effect |
| TRANS-2 | Replay then live, contiguous | S:reconnect-with-gap-and-out-of-order; S:jsonrpc-stdio-process-boundary | covered |
| TRANS-3 | At-least-once; consumer dedupe | S:reconnect…; S:restart-seq-continuity-and-replay | covered |
| TRANS-4 | Duplicate delivery causes no duplicate state | S:reconnect… (`OrderedEventConsumer`); C/comment alignment | covered |
| TRANS-5 | Out-of-order buffering | S:reconnect… | covered |
| TRANS-6 | Restart continues seq; restart event first | S:restart-seq-continuity-and-replay; S:jsonrpc-stdio-process-boundary | covered |
| TRANS-7 | Gap/truncation typed, never silent | S:reconnect… (`EVENT_GAP`) | covered |
| TRANS-8 | Stream frames ephemeral, no durable seq | S:cancel-during-provider-streaming; J:stream frames… | covered |
| TRANS-9 | Durable command receipts; restart behavior | S:duplicate-command-delivery; S:jsonrpc-stdio-process-boundary; S:crash-before-tool-started | covered |
| TRANS-10 | Bounded subscriber queue → `BACKPRESSURE` + last seq; resync | S:transport-backpressure-bounds-subscriber-queues | covered |
| TRANS-11 | No provider/tool/run event follows the terminal event | A:F10 (filters command receipts); S:cancel-races-provider-completion | covered |
| TRANS-12 | Advisory lease; verification detects damage | Same as FS-9 | uncovered — documented limit (§18.5) |

## Compile

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| CMP-1 | Pure/read-only; no id generation | S:compile-attestation-budget-and-purity; A:CMP-1 (two tests) | covered |
| CMP-2 | Byte budget covers user input + history; no truncation | S:oversized-user-input; S:compile-read-only-and-deterministic | covered |
| CMP-3 | Deterministic trimming; selected header charged | S:compile-attestation-budget-and-purity; A:CMP-3 | covered |
| CMP-4 | Every selected row rendered or omitted with reason | S:selected-non-renderable-rows | covered |
| CMP-5 | Missing selected row explicit | S:selected-non-renderable-rows | covered |
| CMP-6 | Byte-deterministic assembly | S:compile-read-only-and-deterministic | covered |
| CMP-7 | Unverified snapshot rejected | S:malformed-and-truncated-canon-tail; S:compile-attestation… | covered |
| CMP-7a | Runtime attestor verifies the chain; compiler trusts attestation | S:compile-attestation-budget-and-purity; A:CMP-7/CMP-12 | covered (attestor is tested; a caller can still lie about `verified`) |
| CMP-8 | Unresolved outcomes mandatory and untrimmed | S:unknown-outcome-blocks-mutations; S:unresolved-survives-cancel | covered |
| CMP-9 | No ambient dependencies; inputs explicit | S:compile-attestation…; X:Compile is pure… | covered |
| CMP-10 | Selection determinism is not claimed | S:compile-read-only-and-deterministic | covered |
| CMP-11 | Provenance completeness | S:selected-non-renderable-rows; J:port schemas… | covered |
| CMP-12 | `snapshotDigest` binds rows | S:compile-attestation…; A:CMP-7/CMP-12 | covered |
| CMP-13 | Tokens advisory, never enforced | C:token estimation…; S:compile-attestation…; A:adjudication 9 | covered |
| CMP-14 | Runtime preparation separate from pure Compile | S:compile-attestation… (no-init append, attestation); A:CMP-1 | covered |

## Provider and agent loop

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| PROV-1 | Explicit config; no env/default endpoint | S:provider-explicit-config-and-independence | covered |
| PROV-2 | AbortSignal honored | S:cancel-during-provider-streaming; A:CAN-5 | covered |
| PROV-3 | No hidden shared client | S:provider-explicit-config-and-independence | covered for the fakes; a hidden client in a real adapter is not detectable by this test |
| PROV-4 | No default network fallback | X:no vendor imports…; S:provider-explicit-config… | covered |
| PROV-5 | Delta→completed / tool_call / error; cap fails | S:cancel-during-provider-streaming; A:PROV-5; J:port schemas… | covered |
| PROV-6 | Tool definitions in the request | S:agent-loop-read-write-and-limit; J:port schemas… | covered |
| PROV-7 | Tool-call frame → proposal with distinct ids and `origin: provider` | S:agent-loop-read-write-and-limit; A:F7 | covered |
| PROV-8 | `finishReason` stop/tool_call; assistant text durable | S:agent-loop-read-write-and-limit; J:event schema… | covered |
| AGENT-1 | Iteration bound (default 8) | S:agent-loop-iteration-limit | covered |
| AGENT-2 | Proposal/approval/execute, never a bypass | S:agent-loop-read-write-and-limit; S:agent-loop-write-requires-user-approval | covered |
| AGENT-3 | Loop terminates on completion/cancel/failure/approval/limit | S:agent-loop-* (all three) | covered |
| AGENT-4 | Aborted turn executes no tool | S:aborted-turn-never-executes-a-tool-call; A:CAN-5 | covered |
| AGENT-5 | Bounded, redacted projection with metadata | S:agent-loop-projection-is-bounded-and-redacted; S:agent-loop-read-write-and-limit | covered |
| AGENT-6 | Projections are not replayed | No restart-after-tool-call fixture | uncovered — documented limit (§18.13) |

## Security

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| SEC-1 | No implicit hosted inference / env credentials | X:no vendor imports…; S:provider-explicit-config… | covered |
| SEC-2 | No witness/sync egress | X:no vendor imports, network egress… | covered |
| SEC-3 | No shell in the tool surface; only the harness spawns | X:no vendor imports…; X:secret scanning…; `rpc-client.ts` exemption asserted by that scan | covered |
| SEC-4 | No credentials in events/Canon/logs | X:provider credentials never enter events or Canon; A:adjudication 3 | covered at fixture level; the scanner is heuristic (§18.17) |
| SEC-5 | Traversal/symlink/junction/hard-link negatives | S:links-resolving-inside…; S:symlink-escape…; A:TEX-7/SEC-5 | covered |
| SEC-6 | Tests offline; no network imports | X:no vendor imports… | covered |
| SEC-7 | File contents stay out of Canon | S:file-mutation-durability-order; A:adjudication 3 | covered |
| SEC-8 | Exact canonical blobs; redacted provider projections | A:adjudication 3; S:agent-loop-projection-is-bounded-and-redacted | covered |
| SEC-9 | Guard is source-level and heuristic | Not a guarantee; stated in §18 | n/a — documented limitation |

## RPC

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| RPC-1 | LF/UTF-8 framing; split/multiple/CRLF | C:JSON-RPC newline framing… | covered |
| RPC-2 | Malformed/oversized frames typed and recoverable | C:JSON-RPC newline framing… | covered |
| RPC-3 | JSON-RPC id independent of `commandId` | C:envelope validation…; S:jsonrpc-stdio-process-boundary | covered |
| RPC-4 | Cancellation is a durable command | S:cancel-before-tool-side-effect; S:cancel-during-provider-streaming | covered |
| RPC-5 | Stable error mapping without secrets | C:envelope validation… (`rpcErrorResponse`); S:jsonrpc-stdio-process-boundary (typed code through the pipe) | covered |
| RPC-6 | Envelope validated at receipt; no row on rejection | S:jsonrpc-stdio-process-boundary (`SCHEMA_VERSION_UNSUPPORTED`, head unchanged) | covered |
| RPC-7 | Subscribe/unsubscribe/shutdown; failure notification | S:jsonrpc-stdio-process-boundary (subscribe, shutdown, restart); the `BACKPRESSURE` notification path is covered at the transport, not over the pipe | partial |
| RPC-8 | Real child process; logical multi-client dedupe | S:jsonrpc-stdio-process-boundary | covered |

---

## Coverage checks

- **No orphan invariants:** every ID in `CONTRACTS.md` appears above.
- **No orphan scenarios:** every scenario ID in `src/scenarios/index.ts` is mapped by at
  least one row or is a supporting fixture for a mapped row.
- **Uncovered rows are named:** TOOL-11, FS-9, TRANS-12, CANON-13, AGENT-6 are documented
  limits, not silent claims. Partial rows name the missing half (CANON-1c, REC-14).
- **v1 comparison:** the v1 matrix claimed coverage for ENV-2/ENV-6/CANON-3, CMP-1,
  CAN-5, PROV-3, and TRANS-1 where the cited tests could not fail. Those rows now point
  at tests that assert the code or behavior itself.
