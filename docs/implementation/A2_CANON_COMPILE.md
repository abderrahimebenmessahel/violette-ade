# A2 — Canon, Compile, and content-addressed storage

- **Worker:** A2
- **Branch / worktree:** `agent/a2-canon-compile` at
  `<workspace>-worktrees/agent-a2-canon-compile`
- **Baseline:** tag `contracts-v2.0.0`, frozen integration commit
  `1185ddae75b41862954d04aceeb2e302698ec850` (contract `2.0.0`)
- **Packages delivered:** `@violette/canon`, `@violette/compile`,
  `@violette/blob-store`
- **Frozen packages modified:** none. `packages/contracts/**`,
  `packages/conformance/**`, `packages/conformance-adversarial/**`,
  `docs/contracts/**`, `vendor/**`, and `spikes/**` are untouched.

---

## 1. Implemented behavior

### 1.1 `@violette/canon`

Single-writer, append-only Canon format `2.0.0` implementing the frozen
`CanonPort`, plus the runtime attestation component required by CMP-7a.

- **Framing** (CANON-9/10): length-prefixed, payload-digest-protected,
  commit-marked frames. The frozen codec (`encodeCanonFrame`,
  `decodeCanonFrames`, `computeCanonRowHash`) is reused so the wire format
  cannot drift; verification adds full envelope validation and the
  `canonRef.branchId` binding that the codec does not perform.
- **Verification** (CANON-2/3): every complete frame is checked for header,
  declared length, payload digest, commit digest, row shape, row hash, chain
  link, row index, `seq === rowIndex`, `canonRef.rowIndex`, envelope validity
  and branch identity. The first defect stops the scan and is mapped to
  `CANON_TRUNCATED_TAIL`, `CANON_MALFORMED_ROW`, `CANON_HASH_MISMATCH`, or
  `CANON_ROW_INDEX_GAP`. A failed branch is never appended to or attested.
  Only `<encodedBranchId>.branch` is verified (CANON-13); sibling
  `*.branch`/backup files are ignored.
- **Append** (CANON-5, ENV-1/6/8): re-reads the lease and checks the fencing
  token, validates the complete envelope (`EVENT_TOO_LARGE`,
  `SCHEMA_VERSION_UNSUPPORTED`, `ENVELOPE_INVALID`), assigns `seq` and
  `canonRef`, detects external file-size changes (`CANON_INTEGRITY`), writes
  the frame, `fsync`s the file, and records the honest directory-sync result
  before returning. Nothing is published by this package.
- **Lease** (CANON-1/1a/1b/1c): exclusive `open("wx")` lock with `ownerId`,
  `pid`, best-effort `processCreationTime`, best-effort `bootId`, random
  `fencingToken`, and `acquiredAt`. Classification is `live`, `dead`,
  `ambiguous`, or `legacy`.
  - A module-level registry makes a second store in the **same live process**
    see `live`, so a human override cannot steal a lease that is demonstrably
    held. This is required because creation identity is unavailable on
    Windows and CANON-1a forbids treating a bare PID match as live.
  - A difference between two **kernel** boot ids, a creation-identity
    difference, or an absent PID is `dead` and may be auto-taken-over. A
    differing **derived** (uptime-based) boot id is not proof — a clock jump or
    VM suspend can move it — so it is `ambiguous` unless the PID is also gone.
    Non-Linux boot ids are derived with a five-minute tolerance; only kernel
    ids are compared as proof.
  - Ambiguous/legacy ownership requires `confirmed: true` and a non-empty
    `decisionId`. A **demonstrably** live lease (held by this process, or
    matching `processCreationTime` on the same boot) is refused even with a
    human decision. A live PID with no provable creation/boot identity is
    `ambiguous` under CANON-1a, so the human override is the intended
    fail-closed boundary, not an automatic takeover.
  - The break is journaled before the stale lock is unlinked; the next append
    must be the matching `canon.lease_broken`. That record carries a
    schema-valid normalized `previous` lease.
- **Repair and quarantine** (CANON-9): only an incomplete final frame is
  repairable. Repair requires a human decision, copies the **complete original
  file** to `quarantine/` (`.frame` + `.json` metadata with original digest,
  discarded suffix bytes/digest, decision id, timestamp, directory-sync
  result), truncates to the last complete frame, and exposes a ticket. The next
  append must be the matching `canon.repaired`. A durable journal makes
  startup re-entrant if the process dies between truncation and that append:
  the next writable open re-surfaces the same ticket, and the journal is
  removed once the record is durable. This narrows, but does not eliminate,
  the documented crash window and makes **no power-loss claim**.
- **Attestation** (CMP-7a/CMP-12): `readVerified()` reads and verifies the same
  bytes once and returns the rows plus the verification result;
  `attestSnapshot()` freezes those rows and binds them with
  `snapshotDigest = SHA-256(canonical JSON of rows)`. Failure throws
  `COMPILE_UNVERIFIED_CANON`. This avoids the verify-then-read race of the
  reference fake.
- **Size** (CANON-11): `sizeMetric()` reports file bytes, rows, threshold, and
  a warning **once per crossing**. It appends nothing; there is no GC.
- **Cost observation** (CANON-12): `verificationCost()` measures a full verify;
  §6 reports the measured numbers.

### 1.2 `@violette/compile`

Pure, read-only `CompilePort.compile` implementation.

- **Purity** (CMP-1/9/14): no filesystem, path, crypto-random, clock,
  environment, dynamic import, network, Canon append, provider call, or id
  generation. `compileId` is required caller input. A source test asserts the
  absence and a synthetic guard test proves the detector works.
- **Attestation binding** (CMP-7/7a/12): `verified: true` is a caller
  attestation; the compiler recomputes `snapshotDigest` over the rows and
  rejects a mismatch. Rows must be contiguous from 0 and carry the snapshot's
  `branchId`.
- **Budget** (CMP-2/3/13): mandatory sections are header, unresolved side
  effects, session summary, active intent, user message, and footer. The exact
  assembled prompt (including `SELECTED CANON ROWS (N, ...)` and separators)
  is measured for every candidate prefix. Once a row does not fit, the prefix
  stops and remaining selections are omitted as `budget`. Mandatory overflow
  throws `COMPILE_BUDGET_EXCEEDED`; user input is never truncated. Tokens are
  `ceil(bytes/4)` advisory provenance and never reject.
- **Provenance** (CMP-4/5/11): every selected row is rendered with its byte
  count or omitted as `budget`, `unsupported_type`, `missing_from_snapshot`,
  or `duplicate_selection`. Mandatory indices, unresolved ids, section bytes,
  snapshot identity, selection mode/hash, budget, byte count, token estimate,
  and result hash are reported. `deterministicAssembly` is `true`,
  `selectionDeterministic` is `false`.
- **Unresolved outcomes** (CMP-8/REC-11/RUN-13): every task-scoped
  `tool.outcome_unknown` row without a `tool.reconciled` row is mandatory.
  Missing, extra, duplicated, or inconsistent supplied entries throw
  `COMPILE_UNRESOLVED_MISSING` / `COMPILE_UNRESOLVED_INVALID`. The section is
  never trimmed. Unresolved rows from another task are not demanded.
- **Rendering** (CMP-6): CRLF/CR normalized to LF, sections joined with `\n\n`,
  `resultHash = SHA-256(prompt UTF-8)`.

### 1.3 `@violette/blob-store`

- Exact content-addressed store keyed by SHA-256. `put` is durable before it
  returns: temp write → fsync → rename → directory fsync where supported.
  Existing content is re-verified, never overwritten with different bytes.
- `get` re-verifies the address on every read and fails closed with
  `INTERNAL_ERROR` on missing/corrupt content. The closed error catalog has no
  blob code; inventing one would be a contract change.
- **No redaction or truncation API.** Canonical pre-images stay exact (SEC-8);
  provider-bound projections are a separate ephemeral representation.
- The directory is injected; there is no hidden `.violette` path, index, or
  metadata file.

### 1.4 Toolchain and build

- TypeScript `5.9.3`, `@types/node` `24.19.5`, esbuild `0.28.2`, Ajv `8.17.1`
  (exact, with lockfiles). No global installs.
- `npm run build` emits declarations with `tsc` and a **bundled plain-JS ESM**
  file with esbuild, inlining the frozen contracts. The published runtime
  output therefore does not depend on Node type stripping and imports no
  TypeScript.
- `engines.node >= 22.18.0`. Verified under Node `22.24.0` (the production
  toolchain), Node `26.13.1` (this host), and Electron `45.4.1`'s embedded
  Node `24.22.3` with `ELECTRON_RUN_AS_NODE=1`.
- Storage roots are always injected; layout is documented in
  `packages/canon/STORAGE_LAYOUT.md`.

---

## 2. Polycode characterization and reuse report

`vendor/polycode-reference/` was inspected read-only. Characterization tests
live in `packages/canon/test/reference-characterization.test.ts`; they are
labelled reference-only and are never production requirements.

| Upstream observation | Evidence | Violette ADE v2 requirement | A2 decision |
|---|---|---|---|
| Canon is newline-delimited JSON with `row_hash = SHA-256(JSON.stringify({row_index, ts, type, payload, prev_hash}))` | executed test; exact hash recomputed | Canonical JSON, branch id, row index, framing, commit marker (CANON-2/10) | **Reimplement** |
| Malformed JSONL lines are silently skipped, including a torn final append | executed test: `verify()` reports valid and drops the line | Torn append must be detectable; repair requires a human (CANON-9/10) | **Reimplement** |
| All sibling `.jsonl` files in the directory are concatenated; only the current file's chain is verified | executed test | Only `<branchId>.branch` is verified (CANON-13) | **Reimplement** |
| `appendFileSync`; no fsync, no lease, no branch id, no repair/quarantine surface | static characterization | CANON-1/5/9 | **Reimplement** |
| Compiler imports `@anthropic-ai/sdk` and a key loader, reads `process.cwd()`, appends a `session_summary` row, estimates tokens with `prompt.length / 4`, and has no byte budget or attested snapshot | source-level characterization (the module is network-enabled, so it is not imported/executed) | CMP-1/6/7/9/13 | **Reimplement** |

- **Copied or adapted code:** none. No source from the reference tree is
  imported, copied, or adapted into the three packages. The MIT notice
  obligation for copied/adapted code is therefore not triggered. The reference
  tree remains read-only with its `LICENSE` and `SOURCE.json`; product code
  contains no vendor import (asserted by the source guard).
- **Production/provenance separation:** the characterization file is the only
  place that names the reference path. It executes only the pure Canon module;
  the network-enabled compiler is characterized statically. If a future static
  guard scans package tests, this one file must be exempted or moved to a
  dedicated reference-test job; `src/**` is clean.
- **Bug containment:** the upstream sibling-journal and silent-skip bugs are
  recorded as **observed upstream behavior**, not frozen into production tests.
  The production requirements are expressed separately in the Canon tests.

---

## 3. Test commands and results

All commands were run in the A2 worktree with the installed lockfiles.

| Package | Command | Node `26.13.1` | Node `22.24.0` |
|---|---|---|---|
| blob-store | `npm test` (build + `node --test "test/**/*.test.ts"`) | **8/8 pass** | **8/8 pass** |
| canon | `npm test` | **42 pass, 1 skipped, 0 fail** | **42 pass, 1 skipped, 0 fail** |
| canon (Electron) | `VIOLETTE_ELECTRON_BIN=<electron-45.4.1>/electron.exe node --test test/electron-node.test.ts` | **1/1 pass** | n/a |
| compile | `npm test` | **24/24 pass** | **24/24 pass** |

The single skip is the Electron smoke when `VIOLETTE_ELECTRON_BIN` is unset; it
reports the reason. With Electron 45.4.1 set it passes and the compiled
packages run on embedded Node `24.22.3`. A separate smoke run used Node
`22.24.0` directly and also passed.

Additional commands:

- `npm run typecheck` in each package: **pass**.
- Frozen main conformance suite, unchanged:
  `cd packages/conformance && npm test` → **71/71 pass, 46 scenarios**.
- Frozen adversarial suite, unchanged:
  `cd packages/conformance-adversarial && npm test` → **30/30 pass**.
- Startup measurement:
  `node packages/canon/scripts/measure-startup.mjs` → §6.

Key implementation evidence beyond happy paths:

- **Real child-process lease contention** (`canon-lease-process.test.ts`):
  a live child writer is refused with `CANON_LOCKED`; killing the child lets
  the parent take over the demonstrably dead lease; a child against a live
  parent reports `CANON_LOCKED`; a child that exits after a torn append leaves
  a repairable branch.
- **Real torn-append/repair** (`canon-repair.test.ts`,
  `canon-lease-process.test.ts`): exact original bytes preserved in
  quarantine; only the suffix discarded; `canon.repaired` gated; journal
  re-surfaces the ticket after a close before the durable record; torn
  `tool.started` and torn `tool.finished` cases covered. A simulated failed
  repair before truncation leaves the branch torn, repairable again, and the
  older quarantine evidence intact.
- **Fencing under a live writer** (`canon-lease.test.ts`): replacing the lock
  token or deleting the lock makes the next append fail `CANON_LOCKED`.
  **This closes the `CANON-1c` partial row** with implementation evidence.
- **Lease override** (`canon-lease.test.ts`): legacy and ambiguous locks
  require a human `decisionId`; the break is journaled, `canon.lease_broken`
  is schema-validated and gated; a live lease is refused even with an
  override; a dead owner is taken over automatically.
- **Attestation race avoidance** (`canon-size-attestation.test.ts`,
  `compile-attestation.test.ts`): one read supplies both verified rows and
  head; compile never changes the Canon head.
- **Frozen schema conformance** (`control-event-schema.test.ts`): every emitted
  normal event, the normalized `canon.lease_broken` payload, and the
  `canon.repaired` payload validate against `schemas/v2/event.schema.json`
  under Ajv 2020-12 `strict: true` with the full frozen schema set.
- **Purity** (`compile-purity.test.ts`, `source-guard.test.ts`): forbidden
  source patterns and synthetic-detector proof.

### 3.1 Frozen-clause mapping

The frozen end-to-end scenarios drive a full `ConformanceSystem`
(run/tool/provider/RPC). A2 does not implement those layers, so the frozen
scenarios cannot run against a Canon/Compile-only composition. The frozen
suites were run unchanged to prove the pack is green, and the Canon/Compile
clauses were ported into the implementation tests above:

| Frozen invariant | Implementation test |
|---|---|
| ENV-2, ENV-6 | `canon-framing`: oversized/wrong-version draft |
| ENV-8 | `canon-framing`: contiguous seq/canonRef |
| CANON-1 | `canon-lease`: one writer; `canon-lease-process`: real contention |
| CANON-1a | `canon-lease`: ambiguous/dead, differing derived boot id, dead PID |
| CANON-1b | `canon-lease`: legacy override, live refusal, re-entrant journal |
| CANON-1c | `canon-lease`: replaced/removed lease fencing (**closes partial row**) |
| CANON-2 | `canon-framing`: tampered payload/chain |
| CANON-3 | `canon-framing`: malformed/non-tail/truncated typed codes |
| CANON-6 | `canon-framing`: full envelopes read back; replay rows |
| CANON-8 | `canon-framing`/`canon-size-attestation`: read/verify paths append nothing |
| CANON-9, CANON-10 | `canon-repair`, `canon-lease-process`: quarantine, gate, re-entrancy, torn rows |
| CANON-11 | `canon-size-attestation`: once per crossing, no event |
| CANON-12 | `measure-startup.mjs` observation |
| CANON-13 | `canon-framing`: siblings ignored |
| CMP-1, CMP-9, CMP-14 | `compile-purity`, `compile-attestation`, `source-guard` |
| CMP-2, CMP-3 | `compile-budget`: mandatory failure, prefix policy, header charged |
| CMP-4, CMP-5, CMP-11 | `compile-provenance`, `compile-unresolved` |
| CMP-6 | `compile-purity`, `compile-budget` (CRLF) |
| CMP-7, CMP-7a, CMP-12 | `compile-purity`, `compile-attestation` |
| CMP-8 | `compile-unresolved` |
| CMP-10 | `compile-purity` (`selectionDeterministic: false`) |
| CMP-13 | `compile-budget`: advisory tokens |
| SEC-4/7/8 | `blob-store`: exact bytes, no redaction API; `source-guard` |
| FS-3/FS-4 ordering | A2 provides durable `BlobStore.put` and `CanonStore.append`; the pre-image-before-`tool.started` order is composed by A3/A4 and must be asserted in their fs audit |

The three partial frozen rows are outside A2 except CANON-1c, which now has
executable evidence. `REC-14` (A1) and `RPC-7` (A6) are untouched.

---

## 4. Integration exports and expected composition

### 4.1 Public surfaces

- `@violette/canon`
  - `CanonStore` (`CanonPort` + `readVerified`, `attestSnapshot`,
    `sizeMetric`, `verificationCost`, `takeRepairTicket`, `takeLeaseBreak`,
    `inspectLease`)
  - `inspectCanonLease`, `normalizeLeaseRecord`, `canonLockedError`,
    `scanBranchBytes`, `canonVerifyError`
  - `fsyncFile`, `fsyncDirectory`, `CanonAuditSink` (structurally compatible
    with the conformance kit's `FsAudit`)
- `@violette/compile`
  - `PureCompiler` (`CompilePort`)
- `@violette/blob-store`
  - `BlobStore`, `blobRefOf`, durability helpers/audit types

### 4.2 Startup order the runtime must follow

```ts
const canon = new CanonStore({ dir: canonDir, branchId });
await canon.init(); // acquires the lease, verifies, repairs only if authorized

const leaseBreak = canon.takeLeaseBreak();
if (leaseBreak !== null) {
  await canon.append(buildEventDraft({
    type: "canon.lease_broken",
    payload: {
      decisionId: leaseBreak.decisionId,
      previous: leaseBreak.previous,
      newOwnerId: leaseBreak.newOwnerId,
      newFencingToken: leaseBreak.newFencingToken,
      reason: leaseBreak.reason,
    },
    taskId: null, runId: null,
  }));
}

const repair = canon.takeRepairTicket();
if (repair !== null) {
  await canon.append(buildEventDraft({
    type: "canon.repaired",
    payload: repair.payload,
    taskId: null, runId: null,
  }));
}

// Only now may runtime.restarted / runtime.started and normal work append.
```

The store enforces these prefixes: while a lease break is pending, only the
matching `canon.lease_broken` is accepted; while a repair is pending, only the
matching `canon.repaired` is accepted (lease break first if both). Payload
mismatches are refused rather than written.

### 4.3 Compile composition

```ts
const snapshot = await canon.attestSnapshot(); // one read; verified + digest-bound
const result = new PureCompiler().compile({
  compileId, projectId, taskId, runId,
  canon: snapshot,
  userMessage,
  budget,
  selection,
  unresolvedSideEffects, // every task-scoped unresolved row
});
```

Runtime preparation (active-run check, `compileId` generation, reading Canon)
belongs to A1; the compiler performs none of it. `attestSnapshot` throws
`COMPILE_UNVERIFIED_CANON` (not a Canon code), matching the frozen attestor's
consumer expectation.

### 4.4 Build and packaging

- Each package: `npm ci --ignore-scripts && npm run build`.
- `dist/index.js` is a self-contained ESM bundle (contracts inlined); only
  Node built-ins remain external. `dist/index.d.ts` references
  `@violette/contracts` types.
- Build order for tests/integration: `contracts` is a file dependency;
  `compile`'s integration test also imports the built `@violette/canon`, so
  build `canon` before running `compile` tests. The Electron smoke needs all
  three `dist` outputs.
- No `node_modules` or `dist` is committed (`packages/*/.gitignore`).

### 4.5 Storage roots

Injected only. Conventional composition is
`<project>/.violette/canon` and `<project>/.violette/blobs`; the packages do not
construct either path. Exact files, frames, lease/journal/quarantine shapes,
and crash windows are in `packages/canon/STORAGE_LAYOUT.md`.

---

## 5. Accepted non-claims

1. **No power-loss durability.** `fsync` is called and the directory result is
   recorded honestly (`unsupported_platform` on Windows). Surviving a process
   restart is not surviving power loss; a lost rename is not restored.
2. **Repair is not crash-atomic.** The journal closes the truncation →
   `canon.repaired` gap for the next startup. A crash while writing the
   quarantine copy, while writing the journal, or during truncation can leave
   a torn branch plus partial evidence; the next startup then requires a fresh
   human repair (which retains the older quarantine file and overwrites the
   pending journal). No atomicity is claimed.
3. **The lease is advisory.** PID/creation/boot identity and the fencing token
   catch cooperating restarts. A non-cooperating writer can ignore or unlink
   the lease; fencing detects damage, not intent. The in-process registry only
   coordinates stores inside one process. On Windows/macOS a live PID without
   creation identity is `ambiguous`, so a human override can break a lease held
   by another live process; that is the accepted L1 boundary.
4. **Boot identity is best-effort.** On Windows/macOS it is derived from
   uptime with a tolerance. Only a kernel boot-id difference proves a different
   boot; a differing derived id with a live PID is `ambiguous`, not `dead`
   (fail-closed against clock jumps and VM suspend/resume). A reboot with a
   recycled live PID therefore requires a human override.
5. **No Canon GC, encryption, retention, or redaction.** Blob and Canon
   content may contain secrets and is treated as sensitive. Canonical
   pre-images are never redacted.
6. **The size metric is a metric.** It writes no event and truncates nothing;
   the remedy is a new task/branch.
7. **Startup performance is a single observation**, not a benchmark or a
   performance guarantee (§6).
8. **The fsync effect is not observed.** The audit proves the call order; the
   physical flush is an OS guarantee, not a test result. This is the same
   limitation the frozen CANON-5/TRANS-1 rows record.
9. **No full conformance target.** A2 delivers ports and implementation tests,
   not a `ConformanceTarget`; end-to-end scenarios require A1/A3/A4/A6.
10. **BlobStore is an internal surface**, not a frozen port. It exposes no
    redaction or projection path.
11. **`readAll()` is memory-backed.** It reflects verified rows loaded at open
    plus this writer's appends. External appends are detected by `verify()` and
    refused by `append()`, but not merged into memory.
12. **The characterization import is test-only.** Production sources contain
    no vendor reference import; see the guard test and §2.

---

## 6. Startup verification measurement (single observation)

`packages/canon/scripts/measure-startup.mjs`, Node `22.24.0`, Windows
`10.0.26300`, x64, local NVMe-class filesystem. Synthetic frames contain a
runtime row plus user-message rows (~940 bytes/row).

| Rows | Branch bytes | `init()` ms | `verify()` ms | `attestSnapshot()` ms | RSS Δ MiB | heapUsed Δ MiB |
|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 940,403 | 52.2 | 30.6 | 39.2 | 15.0 | 6.2 |
| 10,000 | 9,445,403 | 321.9 | 287.9 | 342.5 | 32.9 | 41.1 |
| 50,000 | 47,405,403 | 1,443.6 | 1,328.2 | 1,722.4 | 161.5 | 96.0 |

This observes linear-in-branch verification (CANON-12) on this host. It is not
a performance target and no other machine is characterized. The repo has no
large-branch fixture beyond this script; A6 owns end-to-end performance (L6).

---

## 7. CONTRACT_ISSUE items

**None.**

One reference-fake divergence was found and handled without a contract change:
the reference stores a partial parsed legacy lock directly in
`canon.lease_broken.previous`. The frozen schema requires a full
`CanonLeaseRecord` or `null` with `additionalProperties: false`, so the
reference can emit an invalid payload. A2 normalizes a legacy lock into a
schema-valid record (`legacy-owner-*`, `legacy-fence-*`,
`1970-01-01T00:00:00.000Z` when no timestamp exists) and documents it as a
reconstruction. The contract remains correct; no competing event or field was
invented.

A second intentional reading: `sizeMetric().warning` is implemented as **once
per crossing**, per CANON-11's wording, not once per process lifetime as in the
reference fake. The frozen scenario (first call true, second false) still
passes.

---

## 8. Exact integration risks for the coordinator

1. **Build order.** `compile` tests import the built `@violette/canon`; the
   Electron smoke needs all three `dist` outputs. Build
   `blob-store`/`canon`/`compile` before integration tests. Package exports
   point at `dist`, so `npm ci` alone is not runnable.
2. **Control-record ordering is enforced.** A1 must consume and append
   `canon.lease_broken` first, then `canon.repaired`, before
   `runtime.restarted`/`runtime.started`. Attempting a normal append first
   returns `CANON_LOCKED` or `CANON_REPAIR_REFUSED`.
3. **`attestSnapshot` throws `COMPILE_UNVERIFIED_CANON`.** A1's compile
   preparation should surface or map that code, not expect `CANON_*` from
   attestation.
4. **Do not mix `verify()` + `readAll()`.** `verify()` reads the file; `readAll`
   is memory. Use `readVerified()`/`attestSnapshot()` for a single-read
   binding. This is the CMP-7a race the reference had.
5. **Plain-object errors.** All port errors are `VioletteError` objects, not
   `Error` instances. `assert.rejects` predicates and RPC mapping must accept
   objects (the frozen suite already does).
6. **Same-process crash simulation.** A simulated in-process crash that throws
   without `close()` leaves the module registry thinking the lease is live, so
   a second in-process store is correctly refused. Use real child processes for
   crash/recovery tests (as A2 does); this is not a product limitation.
7. **Windows boot identity.** Only a dead PID or a kernel boot-id difference
   proves staleness automatically. A reboot that leaves the same live PID
   (recycled) or a differing derived boot id is ambiguous and needs a human
   override; do not build automation that assumes every restart is
   auto-recoverable on Windows.
8. **Timestamps/serialization.** Canon `append` accepts a `DurableEventDraft`
   built by A1. Timestamps and envelope fields are A1's responsibility; A2 only
   validates them. The injected `clock` is for tests.
9. **Compile's task filter.** Unresolved outcomes and the active intent are
   filtered by `request.taskId`. A1 must pass the current task id; a snapshot
   containing other tasks does not force their outcomes into this packet.
10. **Guard scope.** `packages/canon/test/reference-characterization.test.ts`
    is the only A2 file that names the vendor path. If A6 extends the frozen
    static guard to package tests, exempt that reference-characterization file
    or move it to a dedicated job. `src/**` is clean and the guard test proves
    it.
11. **Electron version.** Verified with the pinned Electron `45.4.1`
    (embedded Node `24.22.3`) and with Node `22.24.0`. The sidecar packaging
    step must ship `dist` bundles; it must not rely on loading
    `packages/contracts/src/*.ts`.
12. **No event publication.** `append` returns after fsync but does not notify.
    TRANS-1 (durable before publish) is satisfied only if A1/A6 publish after
    the `append` promise resolves; A2 does not implement the transport.
13. **Append can throw after the frame is durable.** If the file write/fsync
    succeeds but the directory fsync (or an injected audit sink) throws, the
    frame may already be on disk while `append` rejects. A1 must not treat that
    rejection as proof of "no side effect"; the durable command receipt/replay
    path must reconcile it. This is the same durability boundary as CANON-5 and
    the frozen §18.6 limitation. A retry that re-enters `append` without a
    restart will fail `CANON_INTEGRITY` because the in-memory expected size was
    not advanced; recovery must reopen the branch.

---

## 9. Files delivered

```
packages/canon/
  package.json, package-lock.json, tsconfig.json, tsconfig.build.json
  README.md, STORAGE_LAYOUT.md
  src/{index,store,lease,framing,durability}.ts
  scripts/{electron-node-smoke.mjs,measure-startup.mjs}
  test/{canon-framing,canon-repair,canon-lease,canon-lease-process,
        canon-size-attestation,control-event-schema,reference-characterization,
        source-guard,electron-node}.test.ts
  test/support/{helpers.ts,lease-process.mjs}

packages/compile/
  package.json, package-lock.json, tsconfig.json, tsconfig.build.json
  README.md
  src/{index,compiler}.ts
  test/{compile-purity,compile-budget,compile-unresolved,compile-provenance,
        compile-attestation}.test.ts
  test/support/helpers.ts

packages/blob-store/
  package.json, package-lock.json, tsconfig.json, tsconfig.build.json
  README.md
  src/{index,store,durability}.ts
  test/blob-store.test.ts
```

No file outside these packages and this report was created or modified.
