# ERRATA — Evidence Interpretation Corrections

**Date:** 2026-12-11
**Status:** Authoritative for how the archived spike memos are read.

The independent review found that several memo headlines were broader than their own
artifacts. These corrections do not reopen the feasibility work and do not change the
approved decisions. They replace the overstatements with the supported reading.

The original spike reports remain unchanged on their branches. Archived copies are under
`docs/decisions/spikes/`.

---

## E1. P5 proves state rehydration, not interrupted-run resume

**Original wording:** The Polycode memo labels P5 “Restart/resume — PASS” and says a
second process reloaded prior Canon rows and reused the active intent.

**Correct reading:** P5 proves **state rehydration across a real process boundary**: a
second Node process reloads the Canon, verifies the chain, and sees the prior user turn
and prior witnessed commitment in its Compile Packet. It does **not** resume an
interrupted run. No in-flight model call, tool call, process memory, provider object, or
prior session identity is restored; process B starts a new turn and appends new rows.

**Evidence:** [P5 re-run result](evidence/polycode-rerun/probes/p5.json),
[independent review §3.4 and D3](FEASIBILITY_REVIEW.md).

**Downstream rule:** Do not use the word “resume” for P5 in product or architecture
documents. Interrupted-run recovery is new work covered by the durability and
reconciliation requirements in [ADR-0001](../adr/ADR-0001-polycode-pivot.md).

---

## E2. Compile is small and flat only for the tested fallback path; it is not budget-bounded

**Original wording:** The Polycode memo describes “bounded, byte-deterministic packets”
and reports “665 B at 102 rows → 667 B at 20,002 rows.”

**Correct reading:** P7 measured a **small, flat packet only on the tested fallback
selector path with synthetic history**: 658 B at 102 rows, 659 B at 1,002 and 5,002 rows,
and 660 B at 20,002 rows. This is not a budget guarantee. `compilePacket` has no
budget/size parameter, and a 200 KB user message produced a **205,316 B / 51,329
estimated-token** packet despite a nominal 8,192-token test budget. The memo’s exact
numbers differ from its own artifact by 7 bytes and should not be quoted as measurements.

**Evidence:** [P7 re-run result](evidence/polycode-rerun/probes/p7.json),
[independent review §3.5, D1, and D2](FEASIBILITY_REVIEW.md).

**Downstream rule:** Compile needs an explicit budget argument and trim policy in the
Violette ADE runtime. Until then, “bounded” is not a supported claim.

---

## E3. Determinism applies only to final assembly with fixed inputs and selector output

**Original wording:** The memo describes Compile as deterministic and byte-deterministic.

**Correct reading:** Determinism was demonstrated only for **final packet assembly given
a fixed Canon, a fixed selector output, a fixed cwd, and a fixed user message**. The
probe’s selector returned fixed row IDs and `session_summary: null`. The real compiler
appends a `session_summary` row when the selector returns one, and the packet header
includes `canon_size` and `canon_last_hash`, so a real selector changes subsequent
packets. The selector itself is LLM-dependent. Full Compile is neither deterministic nor
bounded.

**Evidence:** [P7 re-run result](evidence/polycode-rerun/probes/p7.json),
[independent review §3.5 and D5](FEASIBILITY_REVIEW.md), and the pinned reference source
at `vendor/polycode-reference/lib/compiler.mjs`.

**Downstream rule:** Characterize the assembler separately from selection. State the
fixed-input precondition wherever determinism is claimed.

---

## E4. P1 is an independently confirmed observation, not a self-contained upstream test probe

**Original wording:** The Polycode memo presents P1 as a baseline probe that is
INCONCLUSIVE.

**Correct reading:** The P1 harness does not execute `npm test`. It reads a pre-existing
log and hard-codes `exit_code: 1`; that log references a different worktree. The
independent reviewer ran `npm test` in the reviewed vendor tree and confirmed the same
`MODULE_NOT_FOUND` result, because the published tarball omits `test/`. The conclusion —
that no upstream test baseline exists — stands. The probe is not reproducible as written.

**Evidence:** [independent upstream-test attempt](evidence/polycode-rerun/npm-test.log),
[independent review §1.1 and D4](FEASIBILITY_REVIEW.md), and
[archived SOURCE.json](spikes/polycode/SOURCE.json).

**Downstream rule:** Treat P1 as an **independently confirmed observation**. Do not cite
it as a passing or self-contained upstream test.

---

## E5. Theia reconnect evidence is application-level, not a real transport-drop test

**Original wording:** The Theia memo’s T3 row reports “3 events dropped while offline,
3 replayed, 0 duplicate renders.”

**Correct reading:** The reconnect proof is **application-level**. `simulateDisconnect()`
sets a client-side flag that ignores live pushes; no websocket was killed and no backend
was restarted. The backend event log is in memory and is lost on restart. The test does
prove the `afterSeq` gap replay, duplicate suppression, and out-of-order buffering logic.
It does not prove transport-level reconnect or durable replay.

**Evidence:** [Theia re-run UI smoke](evidence/theia-rerun/ui-smoke.json),
[Theia re-run start log](evidence/theia-rerun/start.log),
[independent review §3.10 and D7](FEASIBILITY_REVIEW.md), and
[archived integration map §2](spikes/theia/INTEGRATION_MAP.md).

**Downstream rule:** Real socket drops and backend restarts remain unproven. The Windows
desktop gate and later walking skeleton must not cite T3 as transport resilience.

---

## E6. Theia has deep imports and one deprecated symbol; do not describe it as a stable public API surface

**Original wording:** The Theia memo says the extension uses “public mechanisms” and “no
private API hacks.”

**Correct reading:** The extension uses no private fields, does not monkey-patch Theia,
and does not edit generated files. However, it imports deep package paths
(`@theia/core/lib/...`) and uses one explicitly deprecated symbol,
`WebSocketConnectionProvider` (migration target: `RemoteConnectionProvider` /
`ServiceConnectionProvider`). Those are Theia’s normal convention but not a semver-stable
public façade. Separately, the spike’s `drivelist` workaround monkey-patches Node’s global
`Module._load`; it is prohibited in any shipped build under
[ADR-0002](../adr/ADR-0002-theia-conditional-shell.md).

**Evidence:** [independent review §3.9 and D6](FEASIBILITY_REVIEW.md),
[archived integration map §6](spikes/theia/INTEGRATION_MAP.md), and
[ADR-0002](../adr/ADR-0002-theia-conditional-shell.md).

**Downstream rule:** Describe the surface as “deep imports plus one deprecated symbol,”
not “stable public API.” Budget an upgrade/migration cost and remove the global shim
before any packaged build.

---

## Cross-references

- Decisions: [ADR-0001](../adr/ADR-0001-polycode-pivot.md),
  [ADR-0002](../adr/ADR-0002-theia-conditional-shell.md),
  [ADR-0003](../adr/ADR-0003-windows-first-runtime-sidecar-hypothesis.md)
- Verified commits and archived-source provenance:
  [SPIKE_BASELINE.md](SPIKE_BASELINE.md)
- Independent review: [FEASIBILITY_REVIEW.md](FEASIBILITY_REVIEW.md)
