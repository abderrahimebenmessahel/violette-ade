# Contract Freeze — Violette ADE Runtime Contracts 2.0.0

- **Decision:** `FREEZE_2.0.0`
- **Contract version:** `2.0.0` (normative; no longer a draft)
- **RPC protocol marker:** `2.0` (`initialize.protocolVersion`, `schemas/v2/index.json`)
- **Canon format:** `2.0.0` (`CANON_VERSION`, Canon row `canonVersion`, frame prefix `VIOLETTE-CANON-FRAME 2`)
- **Frozen at:** 2026-12-13
- **Target branch:** `integration/walking-skeleton-base`
- **Tag:** `contracts-v2.0.0` (annotated, on the commit that first contains this document)
- **Supersedes:** contract `1.0.0`, which was reviewed adversarially, rejected, and never
  frozen. The v1 schemas and review artifacts remain historical evidence and are not a
  compatibility promise.

This record freezes the **contract surface**: the version markers, envelopes, event and
command types, state machines, Canon framing, port shapes, error codes, and JSON Schemas.
It does not certify an implementation and does not convert conformance evidence about the
reference fakes into production evidence.

> **Rename note (2026-12-23):** The project identity was renamed to Violette ADE before 1.0 (see [RENAME_ERRATUM.md](RENAME_ERRATUM.md)). Contract
> semantic versions, catalogs and validation semantics are unchanged; wire
> identifiers carrying the project name were renamed (`VIOLETTE-CANON-FRAME 2`,
> `violette.tool-proposal`, `violette/*` JSON-RPC methods,
> `$defs/violetteError`, `VioletteError`/`VioletteErrorCode`). The digests below
> are the original pre-rename 2.0.0 freeze record; the superseding renamed-file
> digests (old and new) are listed in [RENAME_ERRATUM.md](RENAME_ERRATUM.md).

---

## 1. Frozen normative markers

| Item | Frozen value | Where it is normative |
|---|---|---|
| Contract version / `schemaVersion` | `2.0.0` | `packages/contracts/src/version.ts`, `schemas/v2/index.json`, all `const` values in `schemas/v2/**` |
| RPC protocol version | `2.0` | `RPC_PROTOCOL_VERSION`, `schemas/v2/index.json` |
| Canon row/frame version | `2.0.0` | `CANON_VERSION`, `canon-frame.ts` verification, `schemas/v2/errors.schema.json` |
| Event/command catalogs and caps | unchanged from the reviewed pack | `schemas/v2/index.json`, `event.schema.json`, `command.schema.json` |

The JSON Schema set under `packages/contracts/schemas/v2/` is the machine-readable
statement of the frozen contract. `packages/contracts/schemas/v1/` is untouched.

## 2. Schema manifest digest

The schema manifest digest is the SHA-256 of the exact committed blob bytes of
`packages/contracts/schemas/v2/index.json`:

```
a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c
```

For completeness, the schema-set digest is the SHA-256 of the UTF-8 byte string formed
by, for each `*.json` file in `schemas/v2/` in ascending filename order,
`<filename>\0<sha256(file bytes)>\n`:

```
8708b4e8e32ff9f6e37b660bdc032bc35dbccf6f48883bd064dd651890a7085a
```

Both digests are over **committed blob bytes** (LF line endings). A working checkout on a
platform with `core.autocrlf=true` has CRLF bytes on disk and will hash differently; the
committed artifact is authoritative.

Per-file SHA-256 (committed bytes):

| file | SHA-256 | bytes |
|---|---|---|
| `command.schema.json` | `ebd42166d05d9e9987c0bb2418e7d9f65b0dbf76ea8491b8d571305dedd24e56` | 8413 |
| `common.schema.json` | `e14ddd2464c8f325f0d29fa8044444512461982e18a29a2df0bebe6747529423` | 19185 |
| `errors.schema.json` | `325d8e66ad0efbee1af15bff20fc4073d0c58344f4b096a501b393c5ed2d71ab` | 5424 |
| `event.schema.json` | `b33542d38ad6131abd66eca75f2a23b19bcc68c44374547d2a5385e46bc89af1` | 35997 |
| `index.json` | `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c` | 1529 |
| `ports.schema.json` | `db6a5adfec688d36b5816ccffecaf2e5b3429582f405bf0ee2e1d93dc3faf57d` | 26603 |

## 3. Source commits

| Role | Commit | Notes |
|---|---|---|
| Integration baseline | `45cdafe17c725287808844da630fa5a8b6a89989` | `integration/walking-skeleton-base` before this finalization |
| v2 pack | `fb565493571d3b0b4b8904a1b49809f83c3e5539` | tree `12b5fa68ab8faaafa91ab044927be3d6116b29db`, 70 files |
| Remediation tip | `126147f7519a33ff049a9e117a44587e95be76de` | documentation-only successor that names the pack commit above |
| Remediation merge | `e6949c8` | merge of `126147f` into the baseline; tree identical to `126147f` |
| Standard Windows CI tested commit | `db2726aceee2e8a96c78632cde3082845901e8c9` | the commit the executed CI run tested |
| CI evidence recording | `09e56e4` | adds `docs/spikes/theia-packaged-restart/CI_RESULT.md` |
| CI branch tip | `c775f87` | docs-only wording tightening; contains `db2726a` and `09e56e4` |
| CI merge | `b14ba16` | merge of `c775f87` into the integrated branch; no contract file touched |

The CI branch was integrated at its tip `c775f87`, not at `db2726a`, because the
executed-CI record (`CI_RESULT.md`) and its wording correction are the two docs-only
commits after `db2726a`. `db2726a` is the commit the passing run actually tested; the
later commits add no code.

This freeze candidate is the commit that first contains this document (parent
`b14ba16`). A commit cannot contain its own hash; the tag `contracts-v2.0.0` is the
stable identifier.

## 4. What was verified

Verification was run twice: once from a fresh detached worktree at `126147f` (the
committed remediation artifact, before integration) and once from a fresh checkout of
the freeze candidate after this record was committed. Both runs used installed
dependencies (`npm ci --ignore-scripts`) and Node `26.13.1` on Windows
`10.0.26300`.

| Check | Command | Result |
|---|---|---|
| contracts typecheck | `npm run typecheck` in `packages/contracts` | pass |
| conformance typecheck | `npm run typecheck` in `packages/conformance` | pass |
| adversarial typecheck | `npm run typecheck` in `packages/conformance-adversarial` | pass |
| main conformance suite | `npm test` in `packages/conformance` | **71/71 pass, 0 fail, 0 skipped, 46 scenarios** |
| strict v2 schema compilation + catalog validation | `node --test test/schemas.test.ts` in `packages/conformance` | **10/10 pass** under Ajv 2020-12 `strict: true` |
| adversarial regression suite | `npm test` in `packages/conformance-adversarial` | **30/30 pass, 0 fail** |
| static guard | included in the main suite | pass: no vendor, network, shell, or credential-environment imports in the contract pack |

The committed artifact was also checked directly:

- `packages/contracts/schemas/v2/` exists and contains the five schemas plus `index.json`.
- The contract version is `2.0.0` in source, schemas, manifest, package metadata, and tests.
- `V2_REMEDIATION_REPORT.md` exists and names `fb56549` with tree `12b5fa68…`, 70 files.
- `V2_SKELETON_LIMITATIONS.md` exists and assigns every non-claim to an owner.
- The adversarial CMD-3 tests assert typed loser outcomes (`TOOL_NOT_APPROVED`,
  `ILLEGAL_TRANSITION`, or the recorded cancel stage), not a bare rejection.
- The report's provenance wording does not claim a clean-checkout run or CI attribution
  it did not have; it states that the numbers came from the then-uncommitted working
  tree whose tree hash it records. This finalization independently re-ran that tree from
  a clean checkout and reproduced the same counts.
- The CI item is marked `RESOLVED_IN_SEPARATE_WORKSTREAM` in the remediation report and
  resolved in the CI workstream's own record.

## 5. Standard Windows CI

The standard Windows toolchain CI gate is **passed** in its separate workstream:
`STANDARD_WINDOWS_BUILD_PASS`, run
[48980277777](https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/48980277777)
attempts 1 and 2 on commit `db2726a`, with the standard MSVC `14.44.35207` / Windows SDK
`10.0.26100.0` toolchain and no prebuilt fallback. It reports **12/12 unit tests** and
**58/58 packaged checks** (restart 24, multi-window 21, reopen 13). Full record:
[CI_RESULT.md](../spikes/theia-packaged-restart/CI_RESULT.md).

**Bit-for-bit rebuild identity is not claimed.** The two attempts on the same runner
produced the same package size, `app.asar` size and file count but different bytes,
because the recompiled native addons embed per-link PE timestamps and absolute PDB paths.
The CI run proves the standard toolchain path, addon provenance, and lifecycle behaviour;
it does not prove byte-for-byte reproducibility of the recompiled addons. It also does not
execute this contract pack's suites.

## 6. Accepted skeleton non-claims

These are accepted as explicit non-claims for the walking skeleton. The full statement,
including what each item does establish and which track owns it, is
[V2_SKELETON_LIMITATIONS.md](../contracts/V2_SKELETON_LIMITATIONS.md).

| # | Not claimed | Owner |
|---|---|---|
| L1 | Lease identity is exact. It is best-effort; ambiguous ownership fails closed and requires a human override (`canon.lease_broken`). | A2 |
| L2 | Repair is crash-atomic. The window between truncation and the durable `canon.repaired` append is documented, not eliminated. | A2, A6 |
| L3 | RPC backpressure works end-to-end across the child-process pipe. It is proven at the transport only. | A3, A6 |
| L4 | Physical multi-connection stdio is supported. Logical sessions on one pipe are sufficient for the skeleton. | A6 |
| L5 | Windows power-loss durability. `unsupported_platform` is recorded; surviving a process restart is not surviving power loss. | A3 |
| L6 | Performance is characterized. Startup verification is O(branch) with a scalar cost for a test-sized branch; no large-branch fixture exists. | A6 |

Adjacent non-claims also carry forward unchanged: Canon/blob content is not secret-free;
approvals never expire (`expiresAt` is `null`); there is no Canon GC or retention policy;
there is no line-range read API; there is no general shell or network tool; hard-link
rejection depends on the filesystem exposing `nlink`; the agent loop does not reproduce a
provider's private context after restart.

The three partial traceability rows remain partial and may not be promoted by editing
prose: `REC-14` (A1), `CANON-1c` (A2), `RPC-7` (A6).

## 7. Implementation ownership

Freezing the contract does not close implementation-specific gaps. Every such gap is
owned and must be tested by one of the six implementation tracks:

| Track | Owns |
|---|---|
| A1 — `agent/a1-runtime-core` | Runtime core, per-run state, command admission, task-scoped unresolved outcomes; `REC-14` |
| A2 — `agent/a2-canon-compile` | Canon framing, lease/fencing, repair and quarantine; pure Compile boundary; `CANON-1c` |
| A3 — `agent/a3-runtime-host` | Sidecar host, JSON-RPC transport, process lifecycle, Windows durability statement |
| A4 — `agent/a4-execution-durability` | Execution, file mutation ordering, crash/restart recovery, fsync boundaries |
| A5 — `agent/a5-theia-integration` | Theia backend wiring, sidecar ownership, token/port handling, UI integration |
| A6 — `agent/a6-verification` | End-to-end verification against this contract, backpressure over the pipe, large-branch performance, walking-skeleton attestation; `RPC-7` |

Requirements that survive the freeze:

1. A gap is closed only by new executable evidence in its owning track, never by
   re-reading or editing existing prose.
2. A partial traceability row stays `partial` until a test that can fail for the
   uncovered part exists.
3. The first walking-skeleton implementation must run this conformance target; the
   reference fakes are not production evidence.
4. Any newly discovered contract-level defect is a versioned contract change, not a
   silent divergence.

## 8. Freeze scope and honesty

- This finalization verified the **committed artifact** and the **objective acceptance
  checks** listed in §4. It did not perform a design or adversarial review, and it does
  not assert that no unknown defects remain.
- The remediation report's §8 advisory items are not silently closed. Their
  implementation-level content is carried as §6 non-claims and §7 ownership. No
  independent adversarial review of v2 is claimed; no walking-skeleton attestation
  against this contract is claimed.
- A passing conformance run is evidence about the reference fake. It is not evidence
  about an operating system, a device, power loss, or a production adapter.
- The walking skeleton has not yet run against this contract at freeze time.

## 9. Change control after freeze

- The tag `contracts-v2.0.0` is immutable and points at the freeze candidate. Later work
  branches from it; the tag is never moved.
- Any wire-visible change requires a new contract version and a new freeze record:
  MAJOR for breaking envelope, state-machine, framing, or durability semantics; MINOR for
  additive event/command/error types or optional payload fields; PATCH only for
  documentation or schema clarification with no wire change.
- `2.0.0` is the only version this package accepts without an explicit compatibility
  adapter. A downgrade is not negotiated.
- `main` is not modified by this freeze.
