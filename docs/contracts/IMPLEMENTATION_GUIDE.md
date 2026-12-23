# Implementation Guide — A1–A6

This guide is for the six implementation workstreams that follow contract freeze. It
separates **normative** behavior (an implementation must reproduce it and conformance will
fail if it does not) from **reference-fake choices** (one executable way to satisfy the
contract, not a requirement).

Contract version: `2.0.0` (frozen; see
[CONTRACTS_FREEZE_V2.md](../decisions/CONTRACTS_FREEZE_V2.md)). See
[CONTRACTS.md](CONTRACTS.md) and [TRACEABILITY.md](TRACEABILITY.md).

**Normative** means: the ID is enforced by at least one test that can fail, and an
implementation that behaves differently fails that test.

**Reference-fake choice** means: the behavior is observable in this repository but is not
required. A different implementation may choose otherwise as long as the normative IDs
still hold.

---

## A1 — Runtime kernel: commands, runs, cancellation

### Normative

- All state-changing handlers are serialized, re-read state inside the serialized section,
  and validate the transition before the durable append (CMD-1..3).
- Run state is keyed by `runId`; sequential runs are supported; a terminal run record is
  immutable (RUN-3a).
- Exactly one terminal run event, including when cancellation races completion; never
  `INTERNAL_ERROR` for pressing Stop (RUN-5, CAN-7, CAN-8).
- At most one active run per task, one provider turn per run, one outstanding tool call
  per run (RUN-3, RUN-10).
- Cancelling a run does not clear task-scoped unresolved mutations; the next run starts
  blocked for mutations (RUN-11, RUN-14, REC-15).
- Command receipts are durable before handlers; duplicate `commandId` returns the recorded
  result and never re-executes a side effect (TOOL-7, TRANS-9).

### Reference-fake choices

- One in-process async mutex (`withLock`) rather than a queue/actor.
- The ledger and run records live in memory and are rebuilt from replay.
- `cancel()` aborts the in-memory provider signal synchronously, before the durable
  `run.cancel_requested`; a production runtime may order those differently as long as
  CAN-7 holds.
- A cancelled command's `command.completed` may follow the terminal run event; the
  contract only forbids provider/tool/run work after it (TRANS-11).

### Test first

`sequential-runs-per-task`, `cancel-races-provider-completion`,
`one-provider-turn-and-one-outstanding-tool`, `unresolved-survives-cancel`, plus the
former adversarial concurrency tests.

---

## A2 — Canon: framing, verification, repair, lease

### Normative

- Length-prefixed, payload-digest, commit-marked frames; a torn append is detectable
  (CANON-9, CANON-10).
- Only an **incomplete final frame** is repairable, and only with a human `decisionId` and
  confirmation. The original file is preserved in quarantine with the discarded suffix
  digest; `canon.repaired` is appended before normal operation (CANON-9).
- Corruption in a complete frame or earlier in the file is fatal
  (`CANON_MALFORMED_ROW`/`CANON_HASH_MISMATCH`/`CANON_ROW_INDEX_GAP`); typed codes are the
  ones thrown (CANON-3).
- One writer per branch; lease records ownership identity and a fencing token; ambiguous
  ownership requires a human override that records `canon.lease_broken` (CANON-1..1c).
- `seq` is contiguous and never reused; replay reconstructs per-run state exactly
  (ENV-8, CANON-6, TRANS-6).
- Canon size is a non-Canon metric at 64 MiB, once per crossing; no event and no GC
  (CANON-11). Startup verification cost is measured (CANON-12).

### Reference-fake choices

- One file per branch named `<encodedBranchId>.branch`; frames are three LF-terminated
  lines.
- `processCreationTime` is read from `/proc` on Linux and is `null` on Windows/macOS;
  `bootId` is the kernel id on Linux and a value derived from uptime elsewhere. Both are
  best-effort identity, not a security boundary.
- Quarantine files live under `<canonDir>/quarantine/` with a sibling `.json` metadata
  file. A production store may use a different layout.
- Fencing is verified by re-reading the lock before each append. A production runtime may
  verify per transaction/batch.
- The crash window between truncation and the `canon.repaired` append is documented; the
  quarantine survives even if the record does not.

### Test first

`canon-repair-incomplete-final-frame`, `canon-repair-refuses-non-tail-corruption`,
`lease-requires-human-override`, `tampered-canon-row-hash`, and the adversarial
`CANON-3`/`CANON-9` tests.

---

## A3 — Tool gateway and filesystem

### Normative

- Only `read`/`write`/`edit`; no shell (TOOL-1, SEC-3).
- Proposal hash is scope-aware and immutable; approval binds to `(toolCallId,
  proposalHash)`; approval is single-use (TOOL-2..5).
- `mutations_only`: reads are policy-approved, writes/edits require a user approval bound
  to the proposal and base hash (TOOL-9).
- Mutation protocol order: pre-image durable → `tool.started` durable → temp write/fsync →
  revalidate path/link/base → rename → directory durability (honest result) → post-hash
  verification → `tool.finished` (FS-1..8, TEX-9).
- Paths: internal links allowed, escapes rejected, revalidated before mutation;
  hard-linked targets rejected where `nlink` is available (TEX-7, TEX-12, SEC-5).
- Reads are byte-ranged with UTF-8 boundary handling and explicit truncation
  (READ-1..4).
- A crashed read is `tool.aborted(crashed_during_read)` and does not block; a crashed
  mutation is `tool.outcome_unknown` and blocks (REC-1).

### Reference-fake choices

- Atomic rename of a temp file in the target directory. A production implementation may
  use a different atomic primitive if the order and barriers are equivalent.
- The diff is a simple common-prefix/suffix display diff, not a minimal patch.
- Temp file name is `.violette-tmp-<toolCallId>`.
- Directory sync records `unsupported_platform` on Windows; the reference performs no
  native flush.
- The pre-image/diff blob store is a local content-addressed directory.

### Test first

`file-mutation-durability-order`, `external-modification-while-awaiting-approval`,
`links-resolving-inside-allowed-and-hardlinks-rejected`, `read-byte-ranges`,
`crashed-read-aborts-and-does-not-block`.

---

## A4 — Provider adapter and agent loop

### Normative

- Explicit provider configuration; no environment key, default endpoint, or hidden client;
  abort is honored and never converted to a completion (PROV-1..4).
- A request carries tool definitions; a `tool_call` frame becomes a proposal with a fresh
  runtime `toolCallId` and the provider id as metadata only (PROV-6, PROV-7, TOOL-12).
- The loop performs at most `maxToolIterations` (default 8) turns; one turn in flight; it
  ends on completion, cancellation, failure, declined approval, or the limit (AGENT-1..3,
  RUN-10).
- An aborted/cancelled turn executes no tool call (AGENT-4, CAN-5).
- Feedback to the model is a bounded (4 KiB), redacted projection; metadata including
  original/projection hashes, byte counts, truncation, and redaction kinds is durable;
  the content is not (AGENT-5, SEC-8).
- A tool call never bypasses propose → approve → execute (AGENT-2).

### Reference-fake choices

- `FakeProvider` scripts (one per call) and `tool_call` frames are a deterministic test
  double. A real provider adapter must map its wire format onto the same frames.
- The loop's approval hook is a host callback in the reference; a product supplies a UI
  decision.
- Tool-result projections are ephemeral and rebuilt only from durable user/assistant rows
  after restart; the contract does not require provider-context replay (AGENT-6).
- Secret redaction uses a small pattern table, not a secret classifier.

### Test first

`agent-loop-read-write-and-limit`, `agent-loop-write-requires-user-approval`,
`agent-loop-iteration-limit`, `aborted-turn-never-executes-a-tool-call`.

---

## A5 — Compile and attestation

### Normative

- `CompilePort.compile` is pure: no filesystem, clock, RNG, id generation, network, Canon
  append, or provider call; all inputs are in the request, including an explicit
  `compileId` (CMP-1, CMP-9, CMP-14).
- The runtime attests the snapshot (chain, indices, envelope validity) and supplies
  `snapshotDigest`; the pure compiler recomputes it and rejects a mismatch (CMP-7,
  CMP-7a, CMP-12).
- Bytes are the only hard budget. The selected-section header and separators are charged
  for every candidate prefix, and Compile trims rather than fails when a valid trimmed
  form exists (CMP-2, CMP-3).
- Tokens are advisory provenance and never reject (CMP-13).
- Unresolved task-scoped outcomes are mandatory and never trimmed (CMP-8, REC-11).
- Every selected row is rendered or omitted with a reason; provenance is complete
  (CMP-4, CMP-5, CMP-10, CMP-11).

### Reference-fake choices

- The prompt layout (header/intent/summary/selected/user/footer) is one valid rendering;
  the mandatory sections and byte accounting are normative.
- `ceil(bytes/4)` token estimate is a documented heuristic, not a tokenizer.
- Selection is an input; the reference implements no selector.
- The attestor runs in the same process; a production boundary may attest in the sidecar.

### Test first

`compile-attestation-budget-and-purity`, `compile-read-only-and-deterministic`,
`oversized-user-input`, and the adversarial `CMP-3`/`CMP-7` tests.

---

## A6 — Transport, JSON-RPC, and process lifecycle

### Normative

- Durable persistence precedes publication; replay then live is contiguous; delivery is
  at-least-once with consumer dedupe (TRANS-1..5).
- Subscriber queues are bounded; overflow fails with `BACKPRESSURE` and the last delivered
  seq; resync uses `subscribe(afterSeq)` (TRANS-10).
- `seq` continues across restart; `runtime.restarted` is the first new non-control event
  (TRANS-6).
- JSON-RPC over stdio validates the command envelope **at receipt**; a rejected envelope
  writes no row and returns the typed code (RPC-6).
- `initialize`, `command`, `subscribe`, `unsubscribe`, `ping`, `shutdown` are implemented;
  shutdown drains and stops; a restart over the same directory continues seq and absorbs
  duplicate commands (RPC-7, RPC-8).
- No run-scoped provider/tool/run event follows the terminal run event (TRANS-11).

### Reference-fake choices

- One LF-delimited JSON value per line; 1 MiB frame cap; a permissive decoder.
- The harness spawns a real child with `process.execPath`, fixed args, `shell: false`.
  Multiple logical clients are modelled with `initialize` session ids on one pipe; a
  physical multi-connection transport is out of scope (RPC-8).
- The server dispatches requests concurrently; the runtime's mutex provides serialization.
- Backpressure is exercised at the transport queue; the server maps it to a
  `violette/subscription_failed` notification, which the reference client surfaces as a
  typed error.

### Test first

`jsonrpc-stdio-process-boundary`, `transport-backpressure-bounds-subscriber-queues`,
`reconnect-with-gap-and-out-of-order`, `restart-seq-continuity-and-replay`,
`durable-persist-before-publication`.
