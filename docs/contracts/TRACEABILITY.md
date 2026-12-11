# Contract Traceability Matrix

- **Contract version:** `1.0.0`
- **Suite:** `packages/conformance`
- **Command:** `npm test` (TypeScript `--noEmit` plus `node --test`)
- **Result at commit:** 48/48 tests pass, 0 skipped, 24 conformance scenarios.

Every invariant in [CONTRACTS.md](CONTRACTS.md) appears below with the executable
evidence that checks it. When an invariant is enforced partly by JSON Schema and partly
by the hand validator (for example `seq === canonRef.rowIndex`, which JSON Schema
2020-12 cannot express), both are listed.

Legend:

- `S:<id>` — scenario in `test/scenarios.test.ts`, named `<id>: <title>`.
- `C:<name>` — unit test in `test/contracts.test.ts`.
- `J:<name>` — schema test in `test/schemas.test.ts`.
- `X:<name>` — security test in `test/security.test.ts`.

## Envelopes and versioning

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| ENV-1 | All envelope fields present; command-only nulls | J:event schema validates every catalog payload; J:command schema validates every catalog payload; C:envelope validation enforces version, ids, and seq/canonRef equality | covered |
| ENV-2 | Unsupported `schemaVersion` rejected | C:envelope validation…; J:event schema rejects missing fields… | covered |
| ENV-3 | UUID/slug id rules | C:envelope validation…; J:event schema rejects malformed ids | covered |
| ENV-4 | RFC3339 UTC millisecond timestamps | J:event schema rejects missing fields… (invalid timestamp mutation) | covered |
| ENV-5 | Canonical JSON determinism and integer-only rule | C:canonical JSON is key-ordered…; C:canonical JSON rejects values… | covered |
| ENV-6 | `MAX_EVENT_BYTES` event cap | C:envelope validation… (oversized payload); J:contract caps and version are stated | covered |
| ENV-7 | Closed event/command catalogs | J:manifest enums match the TypeScript contract; J:event schema rejects unknown type | covered |
| ENV-8 | `seq === canonRef.rowIndex` | C:envelope validation…; Canon verification in S:malformed-and-truncated-canon-tail and S:tampered-canon-row-hash | covered |
| ENV-9 | `runId`/`taskId` null rules | C:envelope validation…; J:command schema rejects a mutating command without runId; J:events produced by the reference runtime validate | covered |

## Run lifecycle

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| RUN-1 | Legal transitions only; terminal final | C:run lifecycle transitions are explicit | covered |
| RUN-2 | Blocked run cannot complete | C:run lifecycle…; S:unknown-outcome-blocks-mutations (`completeRun` rejection) | covered |
| RUN-3 | One active run per task | S:duplicate-command-delivery (second `startTask`) | covered |
| RUN-4 | Run/tool events carry run scope | J:events produced by the reference runtime validate; S:restart-seq-continuity-and-replay | covered |
| RUN-5 | Exactly one terminal run event | S:cancel-before-tool-side-effect; S:cancel-during-provider-streaming; S:cancel-during-tool-execution | covered |
| RUN-6 | Cancellation idempotent | S:cancel-before-tool-side-effect (duplicate command ID) | covered |
| RUN-7 | Unresolved outcome blocks mutating tools; reads/reconcile remain; provider turns refused | S:unknown-outcome-blocks-mutations (write blocked, read allowed, `startTurn` → `RUN_BLOCKED`); C:admission policy blocks mutating work… | covered |
| RUN-8 | Completion requires zero unresolved outcomes | S:unknown-outcome-blocks-mutations; C:run lifecycle… | covered |
| RUN-9 | Terminal run rejects new commands | S:cancel-before-tool-side-effect (`execute` and `appendSessionSummary` → `RUN_TERMINAL`); C:admission policy… | covered |

## Tools and execution

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| TOOL-1 | Only read/write/edit; no bash | S:duplicate-command-delivery (`TOOL_NOT_ALLOWED`); X:secret scanning… (`TOOL_NAMES`); J:event schema validates… (`toolName` enum) | covered |
| TOOL-2 | Scope-aware `proposalHash`, recomputed | S:approval-bound-to-exact-proposal; J:port schemas validate… (`proposalCore`) | covered |
| TOOL-3 | Mutating tools require normalized path and base hash | S:approval-bound-to-exact-proposal (missing base); C:path normalization…; J:command schema validates… | covered |
| TOOL-4 | Approval bound to exact `(toolCallId, proposalHash)` | S:approval-bound-to-exact-proposal | covered |
| TOOL-5 | Approval single-use | S:approval-bound-to-exact-proposal; S:duplicate-command-delivery | covered |
| TOOL-6 | Denial terminal | S:approval-bound-to-exact-proposal | covered |
| TOOL-7 | `commandId` idempotency; durable receipt | S:duplicate-command-delivery; S:crash-before-tool-started | covered |
| TOOL-8 | No automatic retry | S:crash-before-tool-started; S:crash-after-started-before-mutation; S:crash-after-rename-before-finished; S:unknown-outcome-blocks-mutations | covered |
| TEX-1 | Execute only from approved + matching hash; run admission first | S:approval-bound-to-exact-proposal; C:tool proposal, approval, execution… transitions | covered |
| TEX-2 | Duplicate execute performs no second mutation | S:duplicate-command-delivery | covered |
| TEX-3 | New command ID on terminal tool is not a retry | S:duplicate-command-delivery (`TOOL_ALREADY_FINISHED`) | covered |
| TEX-4 | One terminal outcome; structured results | S:duplicate-command-delivery; J:port schemas validate… (`toolExecuteResult`) | covered |
| TEX-5 | No execution after unknown outcome | S:crash-before-tool-started (retry refused); S:crash-after-started…; S:unknown-outcome-blocks-mutations | covered |
| TEX-6 | Stale base rejected before mutation | S:external-modification-while-awaiting-approval; S:symlink-escape-and-stale-base-rejection | covered |
| TEX-7 | Path confinement, traversal/symlink negatives | S:symlink-escape-and-stale-base-rejection; C:path normalization… | covered |
| TEX-8 | Revalidate realpath and hash before rename | S:external-modification…; S:file-mutation-durability-order | covered |
| TEX-9 | Mandatory fsync/rename protocol order | S:file-mutation-durability-order | covered |
| TEX-10 | `tool.started` carries reconciliation data | S:crash-after-started…; S:crash-after-rename…; J:event schema validates… (`tool.started`) | covered |
| TEX-11 | Post hash verified and recorded | S:write-new-file-with-empty-base; S:file-mutation-durability-order | covered |

## Cancellation

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| CAN-1 | Provider abort on cancellation | S:cancel-during-provider-streaming | covered |
| CAN-2 | Cancellation before side effect | S:cancel-before-tool-side-effect | covered |
| CAN-3 | Cancellation during execution waits for the boundary | S:cancel-during-tool-execution | covered |
| CAN-4 | Cancellation idempotent | S:cancel-before-tool-side-effect | covered |
| CAN-5 | Aborted turn emits no tool work | S:cancel-during-provider-streaming | covered |
| CAN-6 | Terminal run rejects new work | S:cancel-during-tool-execution; C:admission policy… | covered |

## Durable transport

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| TRANS-1 | Durable before publish | S:durable-persist-before-publication; S:file-mutation-durability-order (`log.fsync` before temp write) | covered |
| TRANS-2 | `subscribe(afterSeq)` contiguous replay then live | S:reconnect-with-gap-and-out-of-order | covered |
| TRANS-3 | At-least-once, consumer dedupe | S:reconnect…; S:restart-seq-continuity-and-replay | covered |
| TRANS-4 | Duplicate delivery causes no duplicate state | S:reconnect… (`OrderedEventConsumer`) | covered |
| TRANS-5 | Out-of-order buffering | S:reconnect… | covered |
| TRANS-6 | Restart continues seq, no reuse, restart event first | S:restart-seq-continuity-and-replay | covered |
| TRANS-7 | Gap/truncation is a typed error, never silent | S:reconnect… (`EVENT_GAP` with retention) | covered |
| TRANS-8 | Stream frames are ephemeral, no durable seq | S:cancel-during-provider-streaming; J:stream frames are not durable events… | covered |
| TRANS-9 | Durable command receipts and restart behavior | S:duplicate-command-delivery; S:crash-before-tool-started | covered |

## Crash recovery and reconciliation

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| REC-1 | Started without terminal → unknown + block | S:crash-after-started-before-mutation; S:crash-after-rename-before-finished | covered |
| REC-2 | Hash-evidence applied/not_applied | S:crash-after-started…; S:crash-after-rename… | covered |
| REC-3 | Ambiguous evidence requires user decision | S:ambiguous-outcome-requires-user-decision | covered |
| REC-4 | Evidence modes are distinct | S:crash-after-started…; S:ambiguous… | covered |
| REC-5 | No re-execution after reconciliation | S:crash-before…; S:crash-after-started…; S:crash-after-rename… | covered |
| REC-6 | Unblock only at zero unresolved | S:unknown-outcome-blocks-mutations | covered |
| REC-7 | Crash before start → aborted, no side effect | S:crash-before-tool-started | covered |
| REC-8 | Crash after start, before mutation → not_applied | S:crash-after-started-before-mutation | covered |
| REC-9 | Crash after rename → applied, no rewrite | S:crash-after-rename-before-finished | covered |
| REC-10 | Resolution durable before dependent run events | S:crash-after-started-before-mutation (ordering assertion) | covered |
| REC-11 | Unresolved outcomes mandatory in Compile | S:unknown-outcome-blocks-mutations (`COMPILE_UNRESOLVED_MISSING`) | covered |

## Filesystem mutation

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| FS-1 | Temp file in target directory (same volume) | S:file-mutation-durability-order | covered |
| FS-2 | Temp fsync before rename | S:file-mutation-durability-order | covered |
| FS-3 | Pre-image persisted/fsynced before `tool.started` | S:file-mutation-durability-order | covered |
| FS-4 | `tool.started` fsynced before mutation | S:file-mutation-durability-order | covered |
| FS-5 | Pre-rename failure leaves original; rename is all-or-nothing | S:external-modification…; S:crash-after-rename…; S:file-mutation-durability-order | covered |
| FS-6 | Directory durability recorded honestly | S:file-mutation-durability-order (`directorySync` matches audit) | covered |
| FS-7 | Post-rename verification; mismatch never false success | S:write-new-file-with-empty-base; S:file-mutation-durability-order | covered |
| FS-8 | Hashing is not CAS; race doctrine recorded | J:event schema validates… (`raceDoctrine` const); C:envelope validation… (`RACE_DOCTRINE`) | covered (claim limited by CONTRACTS §17) |

## Canon

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| CANON-1 | One writer per branch; second → `CANON_LOCKED` | S:one-writer-canon-lease | covered |
| CANON-2 | Chain detects tamper/gaps/breakage | S:tampered-canon-row-hash; S:malformed-and-truncated-canon-tail | covered |
| CANON-3 | Malformed/truncated tail fails closed | S:malformed-and-truncated-canon-tail | covered |
| CANON-4 | Canon independent of UI/transport/vendor | X:no vendor imports, network egress… (static scan) | covered |
| CANON-5 | Append fsync before return | S:durable-persist-before-publication; S:file-mutation-durability-order | covered |
| CANON-6 | Full envelope stored; replay exact | S:restart-seq-continuity-and-replay | covered |
| CANON-7 | Session summary is an explicit writer, not Compile | S:compile-read-only-and-deterministic | covered |
| CANON-8 | Read APIs are read-only | S:compile-read-only…; S:malformed… (no repair/append) | covered |

## Compile

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| CMP-1 | Compile is pure/read-only | S:compile-read-only-and-deterministic; X:Compile is pure… | covered |
| CMP-2 | Budget covers user input + history; no truncation | S:oversized-user-input; S:compile-read-only… (historical row trim); C:token estimation and budget enforcement… (token cap) | covered |
| CMP-3 | Deterministic trimming with explicit reasons | S:oversized-user-input; S:compile-read-only… | covered |
| CMP-4 | Every selected row rendered or omitted with reason | S:selected-non-renderable-rows | covered |
| CMP-5 | Missing selected row explicit | S:selected-non-renderable-rows | covered |
| CMP-6 | Byte-deterministic assembly | S:compile-read-only-and-deterministic | covered |
| CMP-7 | Unverified Canon rejected | S:malformed-and-truncated-canon-tail | covered |
| CMP-8 | Unresolved outcomes mandatory and untrimmed | S:unknown-outcome-blocks-mutations | covered |
| CMP-9 | No ambient dependencies; inputs explicit | S:compile-read-only…; X:Compile is pure… | covered |
| CMP-10 | Selection determinism is not claimed | S:compile-read-only… (`selectionDeterministic: false`) | covered |
| CMP-11 | Provenance completeness | S:selected-non-renderable-rows | covered |

## Security

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| SEC-1 | No implicit hosted inference / env credentials | X:no vendor imports…; S:provider-explicit-config-and-independence | covered |
| SEC-2 | No witness/sync egress | X:no vendor imports, network egress… | covered |
| SEC-3 | No bash/shell/child_process | X:no vendor imports…; X:secret scanning… (`TOOL_NAMES`) | covered |
| SEC-4 | No secrets in events/Canon/logs/fixtures | X:provider credentials never enter events or Canon; X:secret scanning… | covered |
| SEC-5 | Traversal/symlink/junction negatives | S:symlink-escape-and-stale-base-rejection; C:path normalization… | covered |
| SEC-6 | Tests run offline; no network imports | X:no vendor imports, network egress… | covered |
| SEC-7 | File contents stay out of Canon | S:file-mutation-durability-order (Canon text excludes file content) | covered |

## Provider and RPC

| ID | Invariant | Evidence | Status |
|---|---|---|---|
| PROV-1 | Explicit config; no env/default endpoint | S:provider-explicit-config-and-independence | covered |
| PROV-2 | AbortSignal honored | S:cancel-during-provider-streaming | covered |
| PROV-3 | No hidden shared client | S:provider-explicit-config-and-independence | covered |
| PROV-4 | No default network fallback | X:no vendor imports…; S:provider-explicit-config-and-independence | covered |
| PROV-5 | Delta→completed protocol, completion matches stream | S:cancel-during-provider-streaming; S:provider-explicit-config-and-independence; J:port schemas… (`providerFrame`) | covered |
| RPC-1 | LF/UTF-8 framing; split/multiple/CRLF | C:JSON-RPC newline framing… | covered |
| RPC-2 | Malformed/oversized frames typed and recoverable | C:JSON-RPC newline framing… | covered |
| RPC-3 | JSON-RPC id independent of `commandId` | C:envelope validation… (id/idempotency assertion) | covered |
| RPC-4 | Cancellation is a durable command | S:cancel-before-tool-side-effect; S:cancel-during-provider-streaming | covered |
| RPC-5 | Stable error mapping without secrets | C:envelope validation… (`rpcErrorResponse`); X:provider credentials… | covered |

---

## Coverage checks

- **No orphan invariants:** every ID in CONTRACTS.md has at least one row above.
- **No orphan scenarios:** the 24 scenario IDs are all mapped:
  `duplicate-command-delivery`, `cancel-before-tool-side-effect`,
  `external-modification-while-awaiting-approval`, `crash-before-tool-started`,
  `crash-after-started-before-mutation`, `crash-after-rename-before-finished`,
  `unknown-outcome-blocks-mutations`, `ambiguous-outcome-requires-user-decision`,
  `reconnect-with-gap-and-out-of-order`, `restart-seq-continuity-and-replay`,
  `cancel-during-provider-streaming`, `provider-explicit-config-and-independence`,
  `oversized-user-input`, `selected-non-renderable-rows`,
  `compile-read-only-and-deterministic`, `malformed-and-truncated-canon-tail`,
  `tampered-canon-row-hash`, `symlink-escape-and-stale-base-rejection`,
  `file-mutation-durability-order`, `write-new-file-with-empty-base`,
  `approval-bound-to-exact-proposal`, `cancel-during-tool-execution`,
  `one-writer-canon-lease`, `durable-persist-before-publication`.
- **Documented non-claims:** §17 limitations are not mapped to positive tests because
  they are explicitly not guaranteed. They remain constraints on how results are read.
