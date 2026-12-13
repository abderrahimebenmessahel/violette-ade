# v2 Skeleton Limitations

- **Contract version:** `2.0.0` (frozen; non-claims accepted by
  [CONTRACTS_FREEZE_V2.md](../decisions/CONTRACTS_FREEZE_V2.md))
- **Applies to:** the v2 contract pack and the walking skeleton that will implement it
- **Owner vocabulary:** `A1`–`A6` are the implementation tracks defined in
  [IMPLEMENTATION_GUIDE.md](IMPLEMENTATION_GUIDE.md).
- **Companion documents:** [TRACEABILITY.md](TRACEABILITY.md),
  [V2_REMEDIATION_REPORT.md](../decisions/V2_REMEDIATION_REPORT.md)

These limitations are **accepted only as explicit non-claims** for the walking skeleton.
Each item names what the pack does not establish, what it does establish, and the
implementation track that must close it.

## 1. Standing rule

No limitation in this document may be presented as verified production behavior.

- A passing conformance run is evidence about the **reference fake**, not about a
  production adapter, an operating system, or a device.
- The walking skeleton has **not yet run against this contract**; the v2 conformance
  target is the reference implementation. Every item below therefore describes a gap
  between "the contract is testable" and "the product is proven".
- Removing an item requires new evidence in the cited track, not a re-reading of the
  existing tests.

## 2. Accepted non-claims

| # | Not claimed | What is established instead | Owner |
|---|---|---|---|
| L1 | **Lease identity is exact.** | Lease ownership is **best-effort**: the record carries owner id, PID, process-creation identity and boot identity **where the platform exposes them**, plus a fencing token. When identity is unavailable or ambiguous, the runtime fails closed and requires a **human override**, recording `canon.lease_broken`. A demonstrably live lease is never overridden. | A2 |
| L2 | **Repair is crash-atomic.** | Only an incomplete final frame is repairable, with a human `decisionId`; the original file is quarantined and `canon.repaired` is appended. The window between truncation and the durable repair record is documented, not eliminated, and **remains subject to implementation-level testing under A2/A6** (real process kill, real filesystem). | A2, A6 |
| L3 | **RPC backpressure works end-to-end.** | Subscriber queues are bounded and overflow fails with `BACKPRESSURE` plus the last delivered seq; resync uses `subscribe(afterSeq)`. This is proven **at the transport**, not across the child-process pipe. Backpressure **must be proven end-to-end by A3/A6** before it is claimed. | A3, A6 |
| L4 | **Physical multi-connection stdio is supported.** | A real child-process JSON-RPC stdio harness proves **logical** sessions: `initialize`, `command`, `subscribe`, `unsubscribe`, `ping`, `shutdown`, duplicate delivery absorption, and restart over the same branch with seq continuity. **Logical stdio sessions are sufficient for the skeleton; physical multi-connection stdio is not required.** If the product later needs two OS clients, the lease and dedupe story must be re-tested. | A6 |
| L5 | **Windows power-loss durability.** | The contract records `unsupported_platform` for directory durability on Windows and orders mutation and persistent writes. **Windows power-loss durability is not claimed**: a rename that survives process restart is not a rename that survives power loss. | A3 |
| L6 | **Performance is characterized.** | Compile has a bytes-only hard budget with advisory tokens. Startup verification is O(branch) and the reference reports a scalar cost for a test-sized branch only; no large-branch fixture exists. **Performance remains to be measured by A6.** | A6 |

## 3. Traceability rows that stay partial

`TRACEABILITY.md` marks a row `partial` when the cited test cannot fail for the uncovered
part. There are **three** such rows and **no** `uncovered` rows. They must remain honestly
marked until the named track supplies evidence; a row may not be promoted to `covered` by
editing its evidence text.

| Row | Uncovered part | Implementation owner |
|---|---|---|
| `REC-14` | Reconciling a **terminal** run's tool is implemented and reachable, but only the case with a later active run is exercised (`S:unresolved-survives-cancel`). | A1 |
| `CANON-1c` | Fencing is implemented (`JsonlCanon.assertFencing`), but no test mutates the lock under a live writer. | A2 |
| `RPC-7` | Subscribe/shutdown/restart are exercised; the `BACKPRESSURE` notification is covered at the transport, not over the pipe. | A6 |

If a later round adds rows that cannot be exercised, they must be added here in the same
change, with an owner.

## 4. Adjacent non-claims

These are stated in the remediation report and repeated here so the skeleton cannot
inherit them by silence. They are not new limitations.

- Canon and blob content are **not** secret-free; canonical blobs keep exact pre-images.
- No approval expiry exists (`expiresAt` is `null` by decision).
- No GC or retention policy exists.
- No line-range read API exists; reads are byte-ranged.
- No general shell or network tool exists.
- Hard-link rejection depends on the filesystem exposing `nlink`.
- The agent loop does not reproduce a provider's private context after restart.

## 5. What would falsify this document

This document is stale — and must be revised — if any of the following becomes true:

1. A track lands implementation-level evidence for L1–L6.
2. A partial traceability row is promoted, by new tests, to `covered`.
3. The walking skeleton runs against the v2 conformance target, which changes the status
   of every item from "reference-only" to "implemented".
