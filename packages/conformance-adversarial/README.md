# @novaade/conformance-adversarial

Adversarial tests for the NOVAADE v1 runtime contracts. This package is a
**review artefact**, not production code and not part of the shipped
conformance kit. It depends only on `@novaade/contracts` and
`@novaade/conformance`; it does not modify them.

## Convention: failures are findings

The tests assert the **contract**, not the reference. A failing test means the
shipped reference violates the contract in the way the test describes. The
expected state of this package against commit `62c3b2d` is:

```
27 tests: 13 pass, 14 fail
```

The 13 passing tests are explicitly labelled **observation**. They record
behaviour that contradicts a proposed adjudication or confirms a residual risk
(for example: approvals do not expire; a hard link lets `read` see outside
content; the Windows directory sync is `unsupported_platform`). They are
expected to pass.

Do not "fix" a failing test by weakening the assertion. Fix the runtime or
amend the contract, then update the test intentionally.

## Run

```
cd packages/conformance-adversarial
npm install
npm test
```

`npm test` runs `tsc -p tsconfig.json` and `node --test "test/**/*.test.ts"`.
It exits nonzero when findings are present, which is expected at `62c3b2d`.

## Coverage

| Area | Files | What it exercises |
|---|---|---|
| Concurrency | `test/concurrency.test.ts` | two decisions, two cancellations, two reconciliations on one state |
| Lifecycle | `test/lifecycle.test.ts` | second run after terminal; cancel at provider completion |
| Recovery | `test/recovery.test.ts` | crash between reconcile and unblock; crashed read |
| Compile | `test/compile.test.ts` | boundary purity; budget projection; tampered snapshot; compileId generation |
| Confinement | `test/confinement.test.ts` | internal junction; escaping junction control; hard link |
| Codes / Canon | `test/codes.test.ts` | ENV-2/ENV-6/CANON-3 error codes; torn append |
| Surface | `test/surface.test.ts` | no tool-call provider frame; completion after terminal |
| Adjudications | `test/adjudications.test.ts` | the nine review decisions against the shipped behaviour |

## Helpers

`test/util.ts` provides:

- `newDir` — an isolated temp project.
- `tryReopen` — reopens a branch and returns the failure code instead of
  throwing, for replay assertions.
- `appendRow` — appends a chain-correct row to a branch. This models a
  multi-event recovery state exactly as the runtime would write it (for
  example `tool.reconciled` without `run.unblocked`).

`probes/probe.ts` is an exploratory script, not part of `npm test`. It prints
the raw observed behaviour for the same sequences and was used to derive the
findings.

## Not covered

Real process death, power loss, a real JSON-RPC sidecar, Theia RPC, two OS
processes, symlink-swap races, Canon GC, blob retention/redaction, approval
expiry, read ranges, model-assisted selection, and tokenizer-exact budgeting.
The review document lists each gap and why it could not be executed.

## Licence / provenance

No vendor code is imported or executed. All fixtures are generated in temp
directories. The package contains no credentials.
