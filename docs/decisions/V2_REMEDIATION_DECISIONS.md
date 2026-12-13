# V2 Remediation Decisions

> **Finalization note (2026-12-13).** These remediation targets were implemented. The
> resulting contract is frozen as `2.0.0` by
> [CONTRACTS_FREEZE_V2.md](CONTRACTS_FREEZE_V2.md). The body below records the decisions
> taken before the freeze and is unchanged.

- **Recorded:** 2026-12-12
- **Status:** Approved. These are decisions, not proposals.
- **Contract under decision:** `1.0.0` (rejected, never frozen) → next contract `2.0.0-draft`
- **Governing review:** [CONTRACTS_REVIEW.md](CONTRACTS_REVIEW.md) (20 findings: 2 critical,
  5 high, 7 medium, 5 low, 1 informational) and
  [ADJUDICATIONS_VALIDATION.md](ADJUDICATIONS_VALIDATION.md)
- **Inputs:** `task/contracts-conformance` (`62c3b2d`), `review/contracts-adversarial`
  (`781012b`), `task/theia-windows-desktop-gate` (`75fd2c3`),
  `task/build-repro-and-packaged-restart` (`c4418ac`), baseline `fdd80a2`
- **Scope of this record:** contract remediation targets for `2.0.0-draft`, plus the
  walking-skeleton topology decisions. It authorizes no production implementation.

This record does **not** claim that v1 was correct, that the review was complete, or
that the findings below are the only defects. It records what was decided.

---

## 0. Integrated baseline decisions

These four statements are the integration decisions for the walking skeleton. They
govern how the merged artifacts in this branch may be used.

### 0.1 Theia is accepted for the walking skeleton

Theia is accepted as the desktop shell for the walking skeleton. This follows
[DESKTOP_DECISION_MEMO.md](../spikes/theia-windows-desktop-gate/DESKTOP_DECISION_MEMO.md)
(THEIA WALKING-SKELETON GO; SHELL PIVOT not recommended) and
[ADR-0002](../adr/ADR-0002-theia-conditional-shell.md).

Acceptance is conditional on the walking-skeleton scope, not on production readiness.
The gate evidence was produced with a deterministic fake runtime.

### 0.2 Standard native toolchain CI remains a release blocker

The CI workflow is committed (`.github/workflows/windows-packaged-lifecycle.yml`) but
was **never executed**: the repository has no git remote and publishing one was not
authorized. The recorded native build used an explicit `prebuilt-fallback` because the
gate machine had no VS Build Tools/SDK and no admin rights.

Standard native toolchain CI — clean install, native rebuild on the pinned MSVC/Windows
SDK, production build, packaging, packaged lifecycle smoke — remains an **open release
blocker** until that workflow runs green on a standard toolchain image. Inconclusive is
not passing.

Integration observation, recorded without being fixed here: the committed workflow's
`push` trigger names `task/build-repro-and-packaged-restart`, so a push to an
integration or release branch does not trigger it. It remains reachable through
`workflow_dispatch` and through `pull_request` on the listed paths. Correcting the
trigger set belongs to the standard-toolchain CI task, not to this integration.

### 0.3 The packaged multi-writer journal harness is test infrastructure

The packaged restart gate drives two `BrowserWindow`s against one journal to prove
multi-window behaviour and restart recovery. That harness is **test infrastructure**.
It is **not** the production topology, and its journal is a fake-runtime artifact, not
a Canon implementation.

### 0.4 One canonical writer per task event stream and Canon branch

The production runtime has **one canonical writer per task event stream and Canon
branch**. Single-writer is an architectural invariant, not a performance preference.

For the walking skeleton, the **Theia backend owns the runtime sidecar lifetime**:

- Backend shutdown stops the sidecar.
- Restart creates a new **sole writer** only after lease acquisition and recovery.
- The shell **never** allocates runtime event `seq` values. `seq` allocation belongs to
  the writer, inside the lease, after recovery.

---

## 1. Contract version

- v1 is rejected and was never frozen.
- The next contract is `2.0.0-draft`.
- No v1 migration is required.

The v1 schemas, types, reference fakes, and conformance kit stay in the repository as
**historical evidence of what was reviewed**. They are not a compatibility promise.
The physical layout of the `2.0.0-draft` schema set and package surface is a
remediation-task decision, not a decision of this record. This record does not instruct
an in-place edit of `packages/contracts/schemas/v1/**`.

---

## 2. Critical and high findings

### F1 — Serialize state-changing commands per run/tool

Serialize state-changing commands per run/tool. Re-read and validate state **inside**
the serialized section before durable append. A rejected transition must **never**
reach Canon.

A check performed before an `await` is not admission. Append-then-validate is
prohibited: the append and the in-memory commit must not be separable by an exception.

### F2 — Allow sequential runs

Allow sequential runs. At most one **active** run per task. Run state is keyed by
`runId`, and terminal run records are **immutable**.

A terminal run never transitions again. A new run starts with a new `runId`; the
previous run's state is retained and replay selects the run record by the event's
`runId`.

### F3 — Cancellation racing provider completion

Cancellation racing provider completion produces **exactly one valid terminal outcome**
and **never** `INTERNAL_ERROR`.

Pressing Stop while the model finishes is an ordinary race, not an internal fault. It
must resolve to a terminal run state with one terminal event.

### F4 — Reconciliation recovery is re-entrant

Reconciliation recovery is re-entrant. A **blocked run with zero unresolved outcomes**
is repaired on startup.

A crash between `tool.reconciled` and `run.unblocked` must not strand a run in
`blocked` forever.

### F5 — Crash-detectable Canon framing and explicit repair

Add crash-detectable Canon framing and an explicit human-approved repair path. **Never**
silently truncate corruption.

### F6 — Separate pure Compile from runtime work

Separate pure `CompilePort.compile` from runtime snapshot verification, initialization,
and ID generation.

The pure boundary does not mutate Canon, does not read the filesystem, and does not
read randomness.

### F7 — Minimal model-driven provider/tool loop

Add the minimal model-driven provider/tool loop and exercise a **real JSON-RPC command
path**.

Both normative boundaries must be on the executable path, not only in documentation:
the command envelope actually carried over JSON-RPC, and a provider that actually
requests tools.

### F8/F12 — Compile budget accounting and named error codes

Fix Compile budget accounting and named error-code behavior.

Budget accounting must include the selected-section header so that Compile **trims**
under budget instead of failing after projection. Named error codes must be the codes
the implementation actually throws.

### F9 — A crashed local read becomes `tool.aborted`

A crashed local read becomes `tool.aborted` and **does not block the run**.

A read has no external side effect; treating it as an unresolved outcome blocks a run
that has nothing to reconcile.

### F10 — At most one provider turn and one outstanding tool call per run

At most one provider turn and one outstanding tool call per run.

---

## 3. F14 safety decision

Run state is **per-run**, but unresolved **mutating** outcomes are **task-scoped**.

- Cancelling a run does **not** clear unresolved effects.
- A later run starts **blocked for mutations** if its task has unresolved outcomes.
- Reads, cancellation, audit, and reconciliation remain available.
- Compile for the new run must include **all task-scoped unresolved outcomes**.

This is the deliberate asymmetry: per-run run state, task-scoped mutation safety. A
cancel is a UI action, not an absolution of an unknown side effect.

---

## 4. Canon append and repair

- Use **length-prefixed records** with a **payload digest** and an explicit **commit
  marker**.
- Only an **incomplete final frame** is eligible for repair.
- Corruption in a **complete frame** or **earlier in the file** remains **fatal**.
- Repair requires a **human `decisionId`**.
- Preserve the **original file** and the **discarded suffix digest** in a **quarantine
  area**.
- Append a `canon.repaired` record **before** normal operation resumes.
- Do **not** describe framing as power-loss-proof.

The commit marker makes a torn append detectable. Detectable is not the same as
recoverable, and recoverable is not the same as durable.

---

## 5. Provider/tool loop

- Add provider **tool definitions**, **tool-call frames**, and **tool-result feedback**.
- Use separate `providerToolCallId` and runtime `toolCallId`.
- Support **read/write/edit only**.
- **One outstanding tool call at a time.**
- Add a bounded **tool-iteration limit, default 8 per run**.
- Feed **bounded provider-safe tool-result projections** back to the model.
- Add a **real child-process JSON-RPC-over-stdio conformance harness** with
  `initialize`, `command`, `subscribe`, `unsubscribe`, and `shutdown`.
- Do **not** integrate Theia in this contract pack.

The two ID spaces are distinct on purpose: the provider's identifier is not the
runtime's authority, and neither may be used to forge the other.

---

## 6. Approvals

- **Defer approval expiry.** Keep `expiresAt` **null** in v2.
- Do **not** add approval-expiry events.
- `approvalMode` is **`mutations_only`** only.
- The policy is **immutable** for the lifetime of a run.
- **Reads** receive durable policy approval with `approvedBy: policy`.
- **Writes/edits** require durable **user** approval bound to the **exact proposal and
  base hash**.

Reads are policy-approved so that reading does not demand a click. Mutations are not:
the approval is bound to the proposal and its base, so a changed base invalidates the
approval rather than silently applying it.

---

## 7. Blobs and secrets

- Keep the **content-addressed blob store** and **exact pre-images**.
- Do **not** redact canonical pre-images: that would break recovery and hashes.
- **Separate** private canonical local blobs from provider-bound projections.
- **Redact and truncate provider-bound projections before egress.**
- Record `originalHash`, `projectionHash`, byte counts, truncation, and redaction
  metadata as appropriate.
- Do **not** claim that all user/model/file content is guaranteed secret-free.
- Credentials from credential stores must **never** intentionally enter Canon or blobs.
- Treat **all** local Canon/blob content as sensitive.

---

## 8. Reads

- Add **byte-ranged** reads with `offset`/`limit`.
- Default limit **64 KiB**; hard maximum **256 KiB**.
- Return `totalBytes`, `returnedBytes`, `truncated`, and `nextOffset`.
- Define **UTF-8 boundary behaviour** and test multibyte and CRLF cases.
- Do **not** add a line-range API in v2.

Ranges are bytes because bytes are what the budget, the blob hash, and the file
position are measured in. A line API can be added later without contradicting this.

---

## 9. Compile

- **Bytes are the only hard budget.**
- **Token estimates are advisory provenance** and never cause rejection.
- Fix **selected-section header accounting and trimming**.
- `verified: true` is a **caller attestation**; test the runtime component that
  creates it.

---

## 10. Canon size

- **No GC.**
- Add a **non-Canon** metric/UI warning at **64 MiB**.
- Do **not** add a durable size-warning event.
- Document **starting a new task/branch** as the v2 remedy and **measure startup
  verification cost**.

The warning is a metric, not an event: writing a warning row to a Canon that is too
large makes the problem worse.

---

## 11. Windows durability

- Post-rename verification proves **visible bytes**, not **power-loss survival**.
- Startup reconciliation does **not** restore a lost rename.
- Use **"committed in the running system"** in UI, **not** "power-loss durable".
- Record `unsupported_platform` **honestly**.

---

## 12. Lease

- Record `ownerId`, `pid`, **process creation identity where available**, **boot
  identity where available**, and a **random fencing token**.
- Automatic takeover is allowed **only** when the old owner is **demonstrably dead**.
- **PID alone is never proof.**
- **Ambiguous ownership requires a human override.**
- Add an explicit **`canon.unlock`/lease-break flow** with confirmation and a durable
  **`canon.lease_broken`** event.
- **Verify the fencing token before appends** where practical.
- Document that a **non-cooperating process can ignore an advisory lease**.

---

## 13. Paths

- **Allow** symlinks/junctions that **resolve inside** the project.
- **Reject** links resolving **outside** the project.
- **Revalidate before mutation.**
- **Reject hard-linked tool targets** where `nlink > 1` is available.
- Document **residual races**.

Validation is not a one-time admission check: a path that was inside the project at
proposal time may resolve elsewhere at mutation time.

---

## 14. Transport

- **Bound subscriber queues.**
- On overflow, **fail the subscription with `BACKPRESSURE` and the last delivered
  `seq`**.
- Resynchronize through **`subscribe(afterSeq)`**.
- **Never** grow subscriber queues without bound.

---

## 15. Remaining findings

- Fix **F17** comment/behavior mismatch.
- Fix **F18** capability handling.
- Add **F19** runtime-attestation tests.
- Update **all traceability claims honestly**.

"Honestly" means: a traceability row may point at a test that fails, or be marked
uncovered. It may not point at a test that does not assert the invariant.

---

## 16. Finding coverage index

Every review finding maps to a decision section above. No finding is silently dropped.

| Finding | Severity | Decision section |
| --- | --- | --- |
| F1 concurrent handlers append illegal transitions | Critical | §2 F1 |
| F2 no second run per task | Critical | §2 F2 |
| F3 cancel races provider completion | High | §2 F3 |
| F4 blocked run with zero unresolved outcomes | High | §2 F4 |
| F5 torn Canon append fatal/unrecoverable | High | §2 F5, §4 |
| F6 Compile is not pure at the boundary | High | §2 F6 |
| F7 command envelope and provider/tool loop absent | High | §2 F7, §5 |
| F8 budget omits selected-section header | Medium | §2 F8/F12, §9 |
| F9 crashed read blocks the run | Medium | §2 F9 |
| F10 concurrent provider turns unmodeled | Medium | §2 F10, §5 |
| F11 internal junction accepted | Medium | §13 |
| F12 named error codes not thrown | Medium | §2 F8/F12 |
| F13 PID-only lease, same-PID restart | Medium | §12 |
| F14 unresolved/admission not run-scoped | Low (latent) | §3 |
| F15 no backpressure, `BACKPRESSURE` dead | Low | §14 |
| F16 hard links, read escape | Low | §13 |
| F17 `OrderedEventConsumer` drops conflicting seq | Low | §15 |
| F18 `requires.symlinks` ignored | Low | §15 |
| F19 `CMP-7` unenforceable at pure boundary | Medium | §15, §9 |
| F20 no Canon size warning | Informational | §10 |

### Adjudication coverage

[ADJUDICATIONS_VALIDATION.md](ADJUDICATIONS_VALIDATION.md) recorded nine supplied
decisions, none of which was `AGREE` as stated. Their dispositions here:

| # | Decision | v1 verdict | v2 disposition |
| --- | --- | --- | --- |
| 1 | Approvals expire at 15 min | DISAGREE | **Deferred**; `expiresAt` stays null, no expiry events (§6) |
| 2 | Only `mutations_only` | DISAGREE | **Adopted**; `mutations_only` is the only mode (§6) |
| 3 | No blob store; truncate/redact before persistence | DISAGREE | **Split**: canonical blobs kept, provider projections redacted/truncated (§7) |
| 4 | `read_file` 256 KB / 2000 lines | DISAGREE | **Superseded**: byte ranges, 64 KiB default, no line API (§8) |
| 5 | No GC, documented size warning | AGREE_WITH_CONDITION | **Adopted** as non-Canon metric at 64 MiB (§10) |
| 6 | Windows `unsupported_platform` | AGREE_WITH_CONDITION | **Adopted** with restricted wording (§11) |
| 7 | Lease = PID + creation + boot id | DISAGREE | **Adopted** with fencing token + human override (§12) |
| 8 | Blocked runs refuse provider turns | AGREE_WITH_CONDITION | **Adopted**: re-entrant repair (F4) + read abort (F9) close the gap (§2) |
| 9 | Bytes normative, tokens advisory | AGREE_WITH_CONDITION | **Adopted**: tokens are provenance only (§9) |

---

## 17. What this record does not authorize

- No production runtime implementation.
- No promotion of anything under `spikes/` to a production package.
- No Theia integration in the contract pack.
- No import of Polycode reference code (`vendor/polycode-reference/` is reference-only).
- No claim that v2 is complete, frozen, or free of the findings above.
- No claim of power-loss durability on Windows.
- No claim that Canon/blob content is secret-free.
