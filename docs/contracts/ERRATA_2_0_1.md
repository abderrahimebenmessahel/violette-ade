# Contract Pack Erratum — 2.0.1

- **Erratum version:** `2.0.1` (contract **pack** identifier only)
- **Freeze it amends:** `FREEZE_2.0.0` at tag `contracts-v2.0.0`
  (`1185ddae75b41862954d04aceeb2e302698ec850`)
- **Wire contract version:** `2.0.0` — **unchanged**
- **RPC protocol version:** `2.0` — **unchanged**
- **Canon format version:** `2.0.0` — **unchanged**
- **Schema contents and schema-set digest:** **unchanged**. The SHA-256 of the committed
  blob `packages/contracts/schemas/v2/index.json` is still
  `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c`, the value
  recorded in `CONTRACTS_FREEZE_V2.md` §2.
- **Status:** accepted as a behavioral/reference erratum for the walking-skeleton
  integration. It is not a new contract release, and it does not authorize changing a
  frozen schema, event catalog, or wire marker.

This document is the authority for four narrow changes. Where it conflicts with an older
prose report, this erratum and the freeze record win, and the older report is left in the
tree as historical evidence rather than rewritten.

---

## 1. REC-14 — reconciliation is a task-safety operation

### 1.1 Approved behavior

The approved product behavior is A1's behavior. It is stated here once, in normative
terms:

1. Reconciliation remains available for an `outcome_unknown` mutation while the task has
   unresolved outcomes, **including when the owning run is terminal and no later run is
   active**.
2. Cancellation never clears a task-scoped unresolved mutation (`REC-15`).
3. Reconciliation changes only the tool's `outcome_unknown` state and the task-scoped
   unresolved set. It does **not** reopen the run, emit a run transition, or alter the
   terminal run's durable record. The run record stays immutable.
4. Once the task's unresolved set is empty, a terminal run's admission gate applies again:
   reconcile is refused with `RUN_TERMINAL` because there is nothing left to resolve.

### 1.2 What was wrong

`REC-14`'s prose already said the first point. The frozen **reference admission state
machine** disagreed: `admitCommand()` in `packages/contracts/src/state-machines.ts`
rejected every non-cancel command from a terminal run with `RUN_TERMINAL`, and
`command.tool.reconcile` had no exception. The handler was already terminal-agnostic; only
the pre-handler admission policy blocked the operation.

A1 deliberately does not run `admitCommand()` for `reconcile`, so the approved product
behavior and the reference fake diverged. A6 recorded this as `CONTRACT_ISSUE-2` and made
INT-12 the only `blockingNotRun: false` exemption.

### 1.3 Amendment

`admitCommand()` now admits `command.tool.reconcile` when the task reports unresolved
outcomes, before the idle/terminal/cancelling gates:

```ts
if (commandType === "command.tool.reconcile" && input.unresolvedOutcomes > 0) {
  return { ok: true };
}
```

The exception is deliberately narrow:

- It requires `unresolvedOutcomes > 0`. With an empty task set the normal terminal/idle
  gates apply and the command is refused with `RUN_TERMINAL` / `RUN_NOT_FOUND`.
- It admits only `command.tool.reconcile`. A terminal run still refuses reads, proposals,
  approvals, execution, session notes, and task starts.
- It appends no event and changes no run state. The handler still requires a known tool in
  `outcome_unknown` and a non-empty `decisionId`; it emits exactly one `tool.reconciled`
  and no run transition.
- `run.blocked` is unaffected. A blocked run still admits reconciliation; the resolution
  unblocks the active run through the existing `run.unblocked` path when the task set
  empties.

The reference fake needs no handler change because it already delegates admission to
`admitCommand()` and its `reconcile` handler consults only tool state and `decisionId`.

### 1.4 Tests

- `packages/conformance/test/contracts.test.ts` now asserts that reconciliation is
  admitted from `cancelled`, `completed`, and `failed`, and from `idle`, **only** while
  `unresolvedOutcomes > 0`; it also asserts that every other command type remains refused
  from a terminal run and that reconcile is refused again once the task set is empty.
- A6 `INT-12` is enabled: the `blockingNotRun: false` exemption and the `CaseNotRun`
  escape hatch are removed. INT-12 must pass against the real composition; a
  `RUN_TERMINAL` rejection is now a failure, not a documented skip.
- The frozen 46-scenario suite is unchanged and must still pass. The
  `S:unresolved-survives-cancel` scenario continues to cover the later-active-run case.

### 1.5 Traceability

`docs/contracts/TRACEABILITY.md` is the machine-parsed matrix and is authoritative for
partial/uncovered rows. Its `REC-14` row remains `partial` in the frozen pack because the
frozen scenarios exercise only the later-active-run half. It is **not** rewritten here.

The real-composition verification report promotes the row through A6's existing
`closes` mechanism: `INT-12` declares `closes: ["REC-14"]`, and a passing real case is the
only accepted promoter. Editing the matrix row, or an A6 assertion, to manufacture that
result is forbidden.

---

## 2. Version identity and why there is no wire migration

| Item | Value after this erratum | Changed? |
|---|---|---|
| Contract **pack** erratum version (documentation identity) | `2.0.1` | yes, documentation only |
| Wire `contractVersion` / envelope `schemaVersion` | `2.0.0` | no |
| RPC `protocolVersion` | `2.0` | no |
| Canon `canonVersion` / frame prefix | `2.0.0` / `VIOLETTE-CANON-FRAME 2` | no |
| Event and command catalogs | closed, unchanged | no |
| JSON Schema bytes and schema-set digest | unchanged, `a8da6464…` | no |
| Envelope, payload, or error-code shapes | unchanged | no |

No wire migration is required because nothing on the wire changed:

- `command.tool.reconcile` and the `tool.reconciled` payload were already in the frozen
  catalog. This erratum changes **when a server-side reference helper admits an existing
  command**, not the command, event, envelope, or error shapes.
- A peer that previously received `RUN_TERMINAL` for a terminal-run reconciliation now
  receives the normal reconcile result. Both are legal responses to a legal request; the
  client needs no new field, code, or version negotiation.
- The Canon framing and row hashing are untouched, so an existing branch opens without
  conversion or repair.
- Schema bytes are byte-identical. A runtime that validates schemas accepts exactly the
  same documents as before.

The pack version is therefore a **behavioral/reference** erratum: `2.0.1` labels the
corrected reference admission behavior and the Node metadata below. It is not a protocol
version and is not sent on the wire.

---

## 3. Node metadata

**Node `22.24.0` is the authoritative development and CI runtime** for the walking
skeleton. The root workspace pins it exactly (`engines.node: "22.24.0"`,
`engines.npm: "10.9.9"`, `.nvmrc`, `.node-version`, `scripts/toolchain.mjs`).

The frozen contract-pack manifests previously declared `node >= 24.0.0` while the mandated
runtime was 22.24.0. That produced `EBADENGINE` warnings on every clean install. The
manifests of `@violette/contracts`, `@violette/conformance`, and
`@violette/conformance-adversarial` now declare `node >= 22.24.0`.

This was done **only after** the frozen suites ran on Node 22.24.0:

| Suite | Result on Node 22.24.0 |
|---|---|
| `@violette/conformance` main suite (includes the frozen 46 scenarios) | 71/71 pass, 0 fail, 0 skipped |
| `@violette/conformance-adversarial` regression suite | 30/30 pass, 0 fail, 0 skipped |

No runtime code was changed to silence an engine warning. `engine-strict=false` remains in
`.npmrc` so a future host with a different Node reports a warning rather than blocking an
install; the toolchain gate still fails a mismatched Node/npm exactly.

---

## 4. Documentation authority and recorded discrepancies

### 4.1 Ownership authority

For ownership, `docs/decisions/CONTRACTS_FREEZE_V2.md` is authoritative:

- **A3 owns transport, JSON-RPC, and process lifecycle.**
- **A6 owns end-to-end verification, backpressure over the pipe, large-branch
  performance, and walking-skeleton attestation.**

`docs/contracts/IMPLEMENTATION_GUIDE.md` still titles its A6 section “Transport, JSON-RPC,
and process lifecycle”. That title is wrong under the freeze record and is **not**
rewritten here (recorded as `CONTRACT_ISSUE-1`). Integration and verification work follow
the freeze record.

The freeze record itself contains a smaller inconsistency: its §6 prose lists `RPC-7`
under A6, while §7 assigns transport/RPC to A3 and end-to-end `RPC-7` evidence to A6.
`docs/verification` routes `RPC-7` to **A3 and A6**, which is the reading used here:
A3 owns the implementation and its transport-level test; A6 owns the pipe-level proof.

### 4.2 Partial/uncovered authority

The machine-parsed `docs/contracts/TRACEABILITY.md` matrix is authoritative for
partial/uncovered rows. Its actual counts are:

- **5 partial:** `REC-14`, `CANON-1c`, `CANON-5`, `TRANS-1`, `RPC-7`.
- **5 uncovered:** `TOOL-11`, `FS-9`, `TRANS-12`, `CANON-13`, `AGENT-6`.

Other frozen prose disagrees and is left as historical evidence:

| Document | Claim | Recorded discrepancy |
|---|---|---|
| `V2_SKELETON_LIMITATIONS.md` §3 | “three such rows and no `uncovered` rows”, listing `REC-14`, `CANON-1c`, `RPC-7` | omits `CANON-5`, `TRANS-1` and all five uncovered rows |
| `CONTRACTS_FREEZE_V2.md` §6 | repeats the same three partial rows | same omission |

These count discrepancies are recorded as `CONTRACT_ISSUE-3`. They are prose-only; no
schema, event, or behavior depends on them. A6 reports all ten partial/uncovered rows and
promotes none by editing text.

### 4.3 What this erratum does not do

- It does not move the frozen tag, edit a v2 schema, or change a wire marker.
- It does not rewrite `TRACEABILITY.md`, `V2_SKELETON_LIMITATIONS.md`,
  `CONTRACTS_FREEZE_V2.md`, or any historical review/remediation report.
- It does not promote a traceability row. Only a passing real case that declares
  `closes` can do that.
- It does not authorize a production runtime or Theia integration; those remain outside
  the walking-skeleton gate.
