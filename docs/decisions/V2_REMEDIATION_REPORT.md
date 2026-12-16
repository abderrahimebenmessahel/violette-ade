# V2 Remediation Report

> **Finalization note (2026-12-13).** The pack described here was committed as
> `fb56549` (tip `126147f`) and then frozen as contract `2.0.0` by
> [CONTRACTS_FREEZE_V2.md](CONTRACTS_FREEZE_V2.md). This report records the pre-freeze
> self-assessment; its §8 advisory items are not production evidence and remain owned
> by the A1–A6 tracks as recorded in the freeze document and
> [V2_SKELETON_LIMITATIONS.md](../contracts/V2_SKELETON_LIMITATIONS.md).

- **Contract:** `1.0.0` (rejected, never frozen) → `2.0.0-draft` (draft, not frozen)
- **Branch:** `task/contracts-v2-remediation`
- **Governing record:** [V2_REMEDIATION_DECISIONS.md](V2_REMEDIATION_DECISIONS.md)
- **Review inputs:** [CONTRACTS_REVIEW.md](CONTRACTS_REVIEW.md) (F1–F20),
  [ADJUDICATIONS_VALIDATION.md](ADJUDICATIONS_VALIDATION.md)
- **Limitations:** [V2_SKELETON_LIMITATIONS.md](../contracts/V2_SKELETON_LIMITATIONS.md)
  (explicit non-claims; nothing there is production evidence)
- **Scope:** contracts, executable reference, conformance kit, schemas, documents. No
  Theia, vendor, production app, CI, or build-script changes.
- **Report status:** self-assessment. The v2 pack has **not** had an independent
  adversarial review; that is a freeze blocker (§8).

---

## 1. Result

The reviewed findings are resolved in the executable reference, not only in prose.

- Main conformance suite: **71/71 tests pass, 0 skipped, 46 scenarios**.
- Adversarial regression pack: **30/30 tests pass** (grown from 27). The 14 former
  failures are now passing regressions. The former observation tests were **not all
  edited in place**: most were reworded into contract-positive tests, one group was
  replaced wholesale, and three were split under the approved decisions — `adjudication
  3/4` became separate adjudication 3 and adjudication 4 tests, the single `CAN-5`
  observation became `F7`, `F10`, `CAN-5`, and `PROV-5`, and `CANON-3` became a
  repairable-tail test plus the `CANON-9` quarantine test. No observation was dropped
  without a replacement.
- Typecheck passes for `packages/contracts`, `packages/conformance`, and
  `packages/conformance-adversarial`.
- Schemas: `schemas/v2/` compiles under Ajv 2020-12 strict mode and validates every
  catalog payload. `schemas/v1/` is retained untouched as historical evidence.
- No contract or conformance source imports Theia, Polycode, a vendor tree, a network
  module, or a shell. The only `node:child_process` import is the conformance harness's
  process-boundary client (`shell: false`, fixed executable); a test asserts that shape.
- Contract version is `2.0.0-draft` in source, schemas, manifest, package metadata, and
  tests.

v2 is **not frozen**. §8 lists what remains before a freeze decision.

---

## 2. What changed, by area

### 2.1 Command path and run state (F1, F2, F3, F4, F10, F14)

- One serialized command path: every handler runs under a per-system mutex, re-reads
  state inside it, computes the transition, validates it, appends, then commits
  (CMD-1..3). A rejected transition cannot reach Canon.
- Run state is keyed by `runId`; sequential runs are supported; a terminal record is
  immutable. Replay selects the run by the event's `runId` (RUN-3a).
- Cancellation has exactly one terminal outcome. The provider signal is aborted before the
  durable cancel request, the completion path checks for terminal/cancelling state, and
  the terminal helper is guarded. Pressing Stop as the model finishes is not
  `INTERNAL_ERROR` (CAN-7, CAN-8).
- Startup recovery repairs a `blocked` run with zero unresolved outcomes (REC-12) and
  finishes a crashed cancellation. Multi-event recovery is re-entrant (REC-13).
- At most one provider turn and one outstanding tool call per run (RUN-10). A crashed read
  becomes `tool.aborted(crashed_during_read)` and does not block (REC-1).
- Unresolved mutating outcomes are **task-scoped**: cancelling a run does not clear them;
  the next run starts blocked; Compile includes all of them (RUN-11, RUN-13, RUN-14,
  REC-15).

### 2.2 Canon framing, repair, and lease (F5, F13)

- Frames are length-prefixed, payload-digest protected, and commit-marked. A torn append
  is detectable (CANON-9, CANON-10).
- Only an incomplete final frame is repairable, with a human `decisionId` and
  confirmation. The original file goes to quarantine with the discarded suffix digest;
  `canon.repaired` is appended before normal operation. Non-tail corruption is fatal.
- Verification throws the named codes: `CANON_TRUNCATED_TAIL`, `CANON_MALFORMED_ROW`,
  `CANON_HASH_MISMATCH`, `CANON_ROW_INDEX_GAP` (CANON-3).
- The lease records owner id, PID, process-creation identity where available, boot
  identity where available, and a fencing token. A PID match alone is ambiguous. Ambiguous
  or legacy ownership needs a human override and records `canon.lease_broken`; a
  demonstrably live lease is never overridden (CANON-1..1c).
- Canon size is a non-Canon 64 MiB metric, once per crossing, with no event and no GC
  (CANON-11). Startup verification cost is measured (CANON-12).

### 2.3 Compile (F6, F8, F19)

- The pure port takes an explicit `compileId`, an attested snapshot, and all inputs. It
  performs no filesystem read, clock/RNG read, initialization, or Canon append. Calling it
  on a fresh runtime throws `RUN_NOT_FOUND` and appends nothing.
- Runtime preparation is separate: the attestor verifies the chain, reads rows, and
  computes `snapshotDigest`; the compiler recomputes the digest and rejects a mismatch
  (CMP-7a, CMP-12). A caller can still lie about `verified: true` for a snapshot it
  fabricates, but the runtime path is tested and documented.
- The budget is charged against the exact assembled prompt, including the selected-section
  header and separators. A valid trimmed form is returned instead of
  `COMPILE_BUDGET_EXCEEDED` (CMP-3).
- Bytes are the only hard budget; `maxEstimatedTokens` is advisory provenance and never
  rejects (CMP-13).

### 2.4 Provider, agent loop, and command envelope (F7)

- A provider request carries tool definitions; `ProviderFrame` adds `tool_call`; a durable
  `tool.proposed` records `origin`, `providerToolCallId` (metadata), and a fresh runtime
  `toolCallId`.
- `runAgentLoop` performs at most 8 turns (policy), proposes, approves by policy (read) or
  a host oracle (write/edit), executes, and feeds back a 4 KiB redacted projection with
  durable hashes/metadata. The loop ends on completion, cancellation, failure, declined
  approval, or the limit.
- An aborted turn cannot execute a tool. The reference now has a non-vacuous CAN-5 test.
- A real child-process JSON-RPC stdio harness implements `initialize`, `command`,
  `subscribe`, `unsubscribe`, `ping`, and `shutdown`; validates the command envelope at
  receipt; streams replay+live events; absorbs duplicate `commandId` delivery across
  logical sessions; and restarts over the same branch with seq continuity.

### 2.5 Other approved adjudications

- `mutations_only` is the only approval mode; reads get durable policy approval; writes
  need a user decision bound to proposal and base hash (TOOL-9).
- Approval expiry is deferred: `expiresAt` is null, no expiry event/state exists
  (TOOL-10).
- Canonical blobs keep exact pre-images and are never redacted; provider-bound projections
  are redacted/truncated before egress and recorded separately (SEC-8, AGENT-5).
- Reads are byte-ranged: 64 KiB default, 256 KiB hard max, UTF-8 boundary handling, CRLF
  preserved, explicit totals/truncation/next offset (READ-1..4).
- Internal links are allowed; escaping links are rejected and revalidated before mutation.
  Hard-linked targets are rejected where `nlink` is available (TEX-7, TEX-12, SEC-5).
- Subscriber queues are bounded; overflow fails with `BACKPRESSURE` and the last delivered
  seq; resync uses `subscribe(afterSeq)` (TRANS-10).
- `OrderedEventConsumer`'s comment now matches its behavior: it deduplicates by applied seq
  without comparing ids (F17).
- `requires.symlinks` is honored by the scenario skip logic (F18).

---

## 3. Finding coverage (F1–F20)

Disposition values: **FIXED** (implemented and tested), **SCOPED_OUT** (deliberately
outside this contract, with a reason), **REJECTED_WITH_REASON**.

| Finding | Severity | Disposition | Evidence / reason |
|---|---|---|---|
| F1 concurrent handlers append illegal transitions | Critical | **FIXED** | CMD-1..3; serialized handlers; validate-before-append. `A:TOOL-5`, `A:RUN-5/CAN-4`, `A:REC-4/REC-5` all pass, each asserts the losing handler's typed outcome (CMD-3), and reopen verifies. |
| F2 no second run per task | Critical | **FIXED** | RUN-3a; per-run records. `S:sequential-runs-per-task` (four runs, exact replay). |
| F3 cancel races provider completion | High | **FIXED** | CAN-7/CAN-8; single terminal helper. `S:cancel-races-provider-completion`, `A:CAN-1/RUN-5`. |
| F4 blocked run with zero unresolved outcomes | High | **FIXED** | REC-12/REC-13; startup repair. `S:reconcile-window-is-reentrant`, `A:REC-6/REC-10`. |
| F5 torn Canon append fatal/unrecoverable | High | **FIXED** | CANON-9/CANON-10; frames, repair, quarantine. `S:canon-repair-incomplete-final-frame`, `S:canon-repair-refuses-non-tail-corruption`. |
| F6 Compile impure at the boundary | High | **FIXED** | CMP-1/CMP-14; pure port + separate attestation/preparation. `S:compile-attestation-budget-and-purity`, `A:CMP-1` (two). |
| F7 command envelope and provider/tool loop absent | High | **FIXED** | RPC-6/RPC-8; PROV-6..8, AGENT-1..5. `S:jsonrpc-stdio-process-boundary`, `S:agent-loop-*`, `A:F7`. |
| F8 budget omits selected-section header | Medium | **FIXED** | CMP-3; exact prefix measurement. `A:CMP-3`. |
| F9 crashed read blocks the run | Medium | **FIXED** | REC-1/READ-5. `S:crashed-read-aborts-and-does-not-block`, `A:REC-1`. |
| F10 concurrent provider turns unmodeled | Medium | **FIXED** | RUN-10. `S:one-provider-turn-and-one-outstanding-tool`, `A:F10`. |
| F11 internal junction accepted while claim says rejected | Medium | **FIXED** | Approved policy: internal links allowed, escapes rejected (TEX-7). `S:links-resolving-inside-allowed-and-hardlinks-rejected`, `A:TEX-7`. |
| F12 named error codes not thrown | Medium | **FIXED** | ENV-2/ENV-6/CANON-3 now throw their named codes. `A:ENV-2`, `A:ENV-6`, `A:CANON-3`. |
| F13 PID-only lease, same-PID restart | Medium | **FIXED** (identity is best-effort) | CANON-1..1c; fencing + human override. `S:lease-requires-human-override`, `A:adjudication 7`. Creation identity is `null` on Windows/macOS; such a lock is ambiguous and needs override. |
| F14 unresolved/admission not run-scoped | Low (latent) | **FIXED** | Approved asymmetry: per-run run state, task-scoped mutation safety (RUN-11/13/14). `S:unresolved-survives-cancel`. |
| F15 no backpressure, `BACKPRESSURE` dead | Low | **FIXED** | TRANS-10; bounded queue. `S:transport-backpressure-bounds-subscriber-queues`. |
| F16 hard links, read escape | Low | **FIXED where detectable** | TEX-12; `PATH_HARD_LINK` when `nlink > 1`. `S:links-…`, `A:SEC-5`. A filesystem without a link count retains the read escape (§18.3). |
| F17 `OrderedEventConsumer` drops conflicting seq | Low | **FIXED (wording)** | The comment now states that dedupe is by applied seq and that id-conflict detection is not performed. No behavior change; TRANS-4 permits it. |
| F18 `requires.symlinks` ignored | Low | **FIXED** | Capability check added and used by `S:links-…`. |
| F19 `CMP-7` unenforceable at pure boundary | Medium | **FIXED** | CMP-7a/CMP-12; runtime attestor + snapshot digest. `S:compile-attestation…`, `A:CMP-7/CMP-12`. |
| F20 no Canon size warning | Informational | **FIXED (metric only)** | CANON-11; `sizeMetric()` at 64 MiB, once per crossing, no event. `S:canon-size-metric-is-not-an-event`. |

No finding was rejected. Two are qualified: F13 because OS process creation identity is
not portably available (best-effort, human override required when absent), and F16 because
hard-link detection depends on the filesystem exposing `nlink`.

---

## 4. Adjudication coverage

### 4.1 The nine supplied adjudications

| # | Decision | v1 verdict | v2 disposition | Where |
|---|---|---|---|---|
| 1 | Approvals expire at 15 min | DISAGREE | **SCOPED_OUT — deferred.** `expiresAt` stays `null`; no expiry event/state/sweep. | TOOL-10; `A:adjudication 1` |
| 2 | Only `mutations_only` | DISAGREE | **FIXED.** The only mode; reads policy-approved, writes user-approved. | TOOL-9; `A:adjudication 2` |
| 3 | No blob store; truncate/redact before persistence | DISAGREE | **FIXED as split.** Canonical blobs exact; provider projections redacted/truncated separately. | SEC-8, AGENT-5; `A:adjudication 3` |
| 4 | `read_file` 256 KB / 2000 lines | DISAGREE | **FIXED as superseded.** Byte ranges, 64 KiB default, 256 KiB max, no line API. | READ-1..4; `A:adjudication 4` |
| 5 | No GC, documented size warning | AGREE_WITH_CONDITION | **FIXED.** Non-Canon 64 MiB metric, once per crossing; no event; no GC. | CANON-11; `S:canon-size-metric…` |
| 6 | Windows `unsupported_platform` | AGREE_WITH_CONDITION | **FIXED.** Records `unsupported_platform`; wording no longer implies post-rename verification is durability. | FS-6, §11.2; `A:adjudication 6` |
| 7 | Lease = PID + creation + boot id; human override | DISAGREE | **FIXED with best-effort identity.** Fencing token, ambiguity detection, override, `canon.lease_broken`. | CANON-1..1c; `A:adjudication 7` |
| 8 | Blocked runs refuse provider turns; resolution path | AGREE_WITH_CONDITION | **FIXED.** Refusal plus re-entrant repair (REC-12) and read abort (REC-1) close the dead ends. | RUN-7; `S:reconcile-window…`, `S:crashed-read…` |
| 9 | Bytes normative, tokens advisory | AGREE_WITH_CONDITION | **FIXED.** Tokens recorded, never enforced. | CMP-13; `A:adjudication 9` |

### 4.2 The remediation mandate's adjudications (§7)

| Adjudication | Disposition | Evidence |
|---|---|---|
| `mutations_only` only | **FIXED** | TOOL-9; schema const; `A:adjudication 2` |
| No approval expiry | **FIXED** | TOOL-10; `A:adjudication 1` |
| Exact private blobs + redacted provider projections | **FIXED** | SEC-8, AGENT-5; `A:adjudication 3`, `S:agent-loop-read-write-and-limit` |
| Byte-ranged reads | **FIXED** | READ-1..5; `S:read-byte-ranges`, `A:adjudication 4` |
| Bytes-only hard Compile budget | **FIXED** | CMP-2/CMP-13; `S:compile-attestation…`, `A:adjudication 9` |
| Canon size metric warning | **FIXED** | CANON-11; `S:canon-size-metric-is-not-an-event` |
| Stronger lease and human override | **FIXED** | CANON-1..1c; `S:lease-requires-human-override` |
| Internal links allowed, escaping links rejected | **FIXED** | TEX-7; `S:links-…`, `A:TEX-7` |
| Hard-link rejection where detectable | **FIXED** | TEX-12; `S:links-…`, `A:SEC-5` |
| Bounded subscriber queues | **FIXED** | TRANS-10; `S:transport-backpressure…` |

---

## 5. Test inventory

### 5.1 Main suite (`packages/conformance`)

`npm test` = `tsc --noEmit` + `node --test "test/**/*.test.ts"` → 71 tests.

- `test/contracts.test.ts` — canonical JSON, state machines, admission, budget/token
  semantics, JSON-RPC decoder, envelope validation and typed codes, path normalization,
  Canon frame round-trip/torn-tail/tamper.
- `test/schemas.test.ts` — every event/command payload against `schemas/v2`, port shapes,
  stream frames, error objects, manifest parity, reference-runtime events.
- `test/security.test.ts` — static guard (vendor/network/shell/env), Compile purity scan,
  synthetic secret detection, credentials absent from Canon.
- `test/scenarios.test.ts` — 46 scenarios:

  *v1 scenarios updated to v2 behavior (24):* duplicate-command-delivery,
  cancel-before-tool-side-effect, external-modification-while-awaiting-approval,
  crash-before-tool-started, crash-after-started-before-mutation,
  crash-after-rename-before-finished, unknown-outcome-blocks-mutations,
  ambiguous-outcome-requires-user-decision, reconnect-with-gap-and-out-of-order,
  restart-seq-continuity-and-replay, cancel-during-provider-streaming,
  provider-explicit-config-and-independence, oversized-user-input,
  selected-non-renderable-rows, compile-read-only-and-deterministic,
  malformed-and-truncated-canon-tail, tampered-canon-row-hash,
  symlink-escape-and-stale-base-rejection, file-mutation-durability-order,
  write-new-file-with-empty-base, approval-bound-to-exact-proposal,
  cancel-during-tool-execution, one-writer-canon-lease,
  durable-persist-before-publication.

  *Former adversarial findings as normative scenarios (22):*
  sequential-runs-per-task, cancel-races-provider-completion,
  one-provider-turn-and-one-outstanding-tool, unresolved-survives-cancel,
  reconcile-window-is-reentrant, crashed-read-aborts-and-does-not-block,
  canon-repair-incomplete-final-frame, canon-repair-refuses-non-tail-corruption,
  torn-tool-started-and-finished-appends,
  lease-requires-human-override, transport-backpressure-bounds-subscriber-queues,
  canon-size-metric-is-not-an-event, read-byte-ranges,
  links-resolving-inside-allowed-and-hardlinks-rejected,
  agent-loop-read-write-and-limit, agent-loop-projection-is-bounded-and-redacted,
  agent-loop-write-requires-user-approval,
  agent-loop-iteration-limit, aborted-turn-never-executes-a-tool-call,
  compile-attestation-budget-and-purity, jsonrpc-stdio-process-boundary,
  one-outstanding-tool-per-run.

### 5.2 Adversarial regression pack (`packages/conformance-adversarial`)

`npm test` → 30 tests, all passing:

- `concurrency.test.ts` (3) — F1 races; each asserts CMD-3's typed loser outcome
  (`TOOL_NOT_APPROVED`, `ILLEGAL_TRANSITION`, or the recorded cancel stage).
- `lifecycle.test.ts` (2) — F2, F3.
- `recovery.test.ts` (2) — F4, F9.
- `compile.test.ts` (4) — F6, F8, F19.
- `confinement.test.ts` (3) — F11, F16.
- `codes.test.ts` (4) — F5, F12.
- `surface.test.ts` (4) — F7, F10, CAN-5, PROV-5.
- `adjudications.test.ts` (8) — adjudications 1–9.

The pack grew from 27 to 30 tests. Two files changed shape: `adjudications.test.ts`
7 → 8 (adjudication 3/4 split) and `surface.test.ts` 2 → 4 (the CAN-5 observation split
into F7/F10/CAN-5/PROV-5). `codes.test.ts` stayed at 4 because `CANON-3` was replaced by
a repaired-tail test plus the `CANON-9` quarantine test, and the old durability
observation had no separate successor.

---

## 6. Verification procedure and results

There is no "clean checkout" step for this pack. The reviewed v2 pack was verified **from
the branch working tree while it was still uncommitted**; a fresh clone cannot contain
uncommitted files, so claiming a clean-checkout run would be false. The procedure below
is what was actually executed, and it is re-runnable from any checkout that contains the
pack commit.

Prerequisites: Node 24+ (verified on 26.13.1) and installed dependencies in each package
(`npm ci --ignore-scripts`, or an existing `node_modules`).

```
# 1. typechecks
cd packages/contracts           && npm run typecheck
cd ../conformance               && npm run typecheck
cd ../conformance-adversarial   && npm run typecheck

# 2. main conformance suite (includes the schema tests)
cd ../conformance               && npm test

# 3. strict v2 schema compilation and catalog validation, on their own
cd ../conformance               && node --test test/schemas.test.ts

# 4. adversarial regression suite
cd ../conformance-adversarial   && npm test
```

Observed on the `task/contracts-v2-remediation` working tree (Windows 10.0.26300,
Node 26.13.1):

| step | result |
|---|---|
| contracts typecheck | pass |
| conformance typecheck | pass |
| adversarial typecheck | pass |
| main conformance suite | **71 tests, 71 pass, 0 fail, 0 skipped**, 46 scenarios |
| `schemas/v2` strict compile + catalog validation | **10/10 schema tests pass** (Ajv 2020-12 strict); every event and command catalog payload validates |
| adversarial regression suite | **30 tests, 30 pass, 0 fail** |
| static guard | pass — no forbidden imports/network/shell/env reads (the harness exemption is asserted) |

- **Pack commit:** `fb565493571d3b0b4b8904a1b49809f83c3e5539` on
  `task/contracts-v2-remediation`, tree `12b5fa68ab8faaafa91ab044927be3d6116b29db`,
  70 files. It is the commit that contains the whole v2 pack, including
  `packages/contracts/schemas/v2/`, this report, and
  `docs/contracts/V2_SKELETON_LIMITATIONS.md`. This paragraph — which names its own
  commit's hash — is added by the documentation-only commit that follows, because a
  commit cannot contain its own hash. `git log -2 --oneline` shows both.
- **Provenance of these numbers:** they come from this working tree's own run, not from a
  CI job, and not from an earlier commit or a different branch. The commit tree recorded
  above is the tree those runs were executed on. The CI run cited in §8.11 belongs to a
  separate workstream and does **not** test this pack.

These are the only acceptance results claimed. They do not prove production behavior,
OS-level execution, power-loss durability, or performance
([V2_SKELETON_LIMITATIONS.md](../contracts/V2_SKELETON_LIMITATIONS.md)).

---

## 7. What this round deliberately did not do

- **No Theia integration.** The decision record forbids it in the contract pack.
- **No Polycode/vendor import.** Reference only, as before.
- **No production runtime.** The sidecar harness is a conformance harness.
- **No freeze.** v2 is a draft; §8 lists blockers.
- **No claim that Canon/blob content is secret-free.** Blobs are sensitive by definition.
- **No claim of Windows power-loss durability.**
- **No GC or retention policy.**
- **No approval expiry.**
- **No line-range read API.**
- **No general shell/network tool.**

---

## 8. Remaining blockers to freezing `2.0.0`

These are the reasons this report does not recommend a freeze.

1. **Independent adversarial review of v2 is absent.** This round was implemented by the
   same workstream that wrote the remediation; the v1 review found two critical defects in
   a pack that had 48 green tests. A fresh reviewer must attempt to invalidate CMD-1..3,
   CAN-7/8, REC-12, CANON-9, CMP-12, and the agent loop before freeze.
2. **New MAJOR surface needs product/schema sign-off.** Byte-ranged reads, the provider
   `tool_call` frame, the model-driven loop, `tool.result_projected`, `canon.repaired`,
   `canon.lease_broken`, and `PATH_HARD_LINK` are additive but substantial. They should be
   reviewed as a wire change, not only as code.
3. **Lease identity is best-effort.** Process creation identity is unavailable through
   Node on Windows/macOS; boot identity there is derived from uptime. The result is
   fail-closed (ambiguous requires a human override), but the product must accept that a
   PID-reuse restart can require a human. No OS lock or supervisor exists here.
4. **The repair crash window is documented, not eliminated.** A crash between truncation
   and the `canon.repaired` append leaves the quarantine bytes without the durable record.
   Decide whether that window is acceptable or whether repair must be a single atomic
   rename of a repaired copy.
5. **Several invariants remain uncovered or only partly covered:** TOOL-11 (policy
   immutability has no mutation path), FS-9/TRANS-12 (a non-cooperating writer), CANON-13
   (sibling files are ignored but untested), AGENT-6 (projection replay across restart),
   plus the partial rows CANON-1c (fencing verification is implemented but not exercised
   against a live writer stealing the lock), REC-14 (reconciling a *terminal* run's tool),
   RPC-7 (backpressure notification over the pipe), and the in-memory fsync boundary for
   TRANS-1/CANON-5. Each must be either tested or explicitly accepted as a documented
   limit.
6. **RPC backpressure is tested at the transport, not end-to-end through the pipe.** The
   server maps overflow to `novaade/subscription_failed`, but no scenario forces a slow
   subscriber across the child process and observes the notification.
7. **Physical multi-connection transport is not modeled.** The harness proves a real
   process boundary with multiple logical sessions on one pipe. If the product needs two
   OS processes/clients, the lease and dedupe story must be re-tested.
8. **Windows durability (Q1) is still an open product decision.** The contract is honest
   but the walking skeleton needs a user-facing statement ("committed in the running
   system").
9. **Performance is unmeasured.** Startup verification is O(branch); the reference reports
   a scalar cost for a test-sized branch, nothing more. No large-branch fixture exists.
10. **The walking skeleton has not run against this contract.** The conformance target is
    the reference fake; no production adapter exists. The first real implementation will
    find contract gaps the fakes cannot.
11. **Native-toolchain CI: `RESOLVED_IN_SEPARATE_WORKSTREAM`.** Closed in the CI
    workstream, not in this pack. Evidence: `docs/spikes/theia-packaged-restart/CI_RESULT.md`
    on branch `task/ci-standard-toolchain` (tip `c775f87`), private GitHub Actions run
    [48980277777](https://github.com/abderrahimebenmessahel/nova-ade-ci/actions/runs/48980277777)
    at commit `db2726a` — attempts 1 and 2 both succeeded. Standard MSVC/SDK compilation
    succeeded with no prebuilt fallback; **12/12 unit tests** and **58/58 packaged checks**
    (restart 24, multi-window 21, reopen 13) passed. Bit-for-bit rebuild identity was
    **not** claimed by that run, and it does not execute this pack's suites.

The accepted non-claims in §8.3–§8.9 are restated with an implementation owner in
[V2_SKELETON_LIMITATIONS.md](../contracts/V2_SKELETON_LIMITATIONS.md), and the partial
traceability rows named in §8.5 are mapped there row by row.

A freeze should follow: independent review, resolution or explicit acceptance of §8.1–8.7,
and a first walking-skeleton attestation against the v2 conformance target.

---

## 9. What is not claimed

- That v2 is complete, frozen, or free of unknown defects.
- That the tests are mutation-complete; they are evidence, not proof.
- That the reference is production code or a performance model.
- That Canon or blob content is secret-free.
- That a Windows rename survives power loss.
- That the lease prevents a non-cooperating writer.
- That the agent loop reproduces a provider's private context after restart.
- That the review findings listed above are the only defects.
