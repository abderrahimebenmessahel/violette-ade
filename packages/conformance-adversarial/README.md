Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# @violette/conformance-adversarial

Regression tests for the findings of the v1 adversarial review, run against the
`2.0.0` contract and reference. This package is a **review/regression artefact**, not
production code and not part of the shipped conformance kit. It depends only on
`@violette/contracts` and `@violette/conformance`; it does not modify them.

## Convention

These tests assert the **contract**, not the reference. In v1 they recorded 14 genuine
failures. After remediation the expected state is:

```
30 tests: 30 pass, 0 fail
```

The former **observation** tests were not deleted. They were updated to the approved v2
behavior: approvals still do not expire; `mutations_only` is now the only mode; reads are
byte-ranged; canonical blobs stay exact while provider projections are redacted; tokens
are advisory; the lease carries ownership identity and needs a human override for legacy
locks.

Do not "fix" a failing test by weakening the assertion. Fix the runtime or amend the
contract, then update the test intentionally.

## Run

```
cd packages/conformance-adversarial
npm install
npm test
```

`npm test` runs `tsc -p tsconfig.json` and `node --test "test/**/*.test.ts"`.

## Coverage

| Area | Files | What it exercises |
|---|---|---|
| Concurrency | `test/concurrency.test.ts` | two decisions, two cancellations, two reconciliations on one state |
| Lifecycle | `test/lifecycle.test.ts` | second run after terminal; cancel at provider completion |
| Recovery | `test/recovery.test.ts` | crash between reconcile and unblock; crashed read |
| Compile | `test/compile.test.ts` | boundary purity; budget trimming; digest-bound snapshot; explicit compileId |
| Confinement | `test/confinement.test.ts` | internal junction allowed; escaping junction rejected; hard link rejected |
| Codes / Canon | `test/codes.test.ts` | ENV-2/ENV-6/CANON-3 typed codes; torn append and human repair |
| Surface | `test/surface.test.ts` | provider tool calls; one turn per run; aborted turns; text-only completion |
| Adjudications | `test/adjudications.test.ts` | the nine review decisions against v2 behavior |

## Helpers

`test/util.ts` provides:

- `newDir` — an isolated temp project.
- `tryReopen` — reopens a branch and returns the failure code instead of throwing.
- `readBranchRows` — decodes verified frames.
- `appendRow` — appends a chain-correct **framed** row, modelling a multi-event recovery
  state exactly as the runtime would write it (for example `tool.reconciled` without
  `run.unblocked`).

`probes/probe.ts` is an exploratory script, not part of `npm test`.

## Not covered

Real process death, power loss, OS-level locking, two OS processes, symlink-swap races,
Canon GC, blob retention/encryption, approval expiry (deferred), model-assisted selection,
and tokenizer-exact budgeting. The contract's §18 lists each limit and why it remains.

## Licence / provenance

No vendor code is imported or executed. All fixtures are generated in temp directories.
The package contains no credentials.
