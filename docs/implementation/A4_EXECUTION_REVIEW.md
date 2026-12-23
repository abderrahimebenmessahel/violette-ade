# A4 — Execution and Review Implementation Report

- **Track:** A4 — execution, file mutation ordering, crash/restart recovery, fsync
  boundaries, review data
- **Branch:** `agent/a4-execution-durability`
- **Baseline:** `contracts-v2.0.0` / `1185ddae75b41862954d04aceeb2e302698ec850`
- **Contract version:** `2.0.0` (frozen; not modified)
- **Packages added:** `packages/execution`, `packages/review`
- **Status:** implemented and tested at the package boundary; full walking-skeleton
  integration awaits the runtime kernel and the conformance adapter (A1/A6).

## 1. Implemented behavior

### 1.1 Execution boundary

`packages/execution` implements the filesystem half of the frozen tool surface
(`read`, `write`, `edit`). The runtime kernel keeps ownership of proposal and
approval state; the gateway accepts only a request the runtime has already
admitted from `approved`, re-verifies it, executes it, and returns a structured
outcome.

- `ExecutionGateway.execute` re-checks, before any I/O:
  - tool name is exactly `read`/`write`/`edit` (`TOOL_NOT_ALLOWED`);
  - `toolCallId` is a safe file-name component
    (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`; separators/leading dots refused with
    `INVALID_PARAMS`) and equals the stored proposal's tool call;
  - `proposalHash` recomputed from the stored proposal's own fields equals both
    the stored hash and the request hash (`PROPOSAL_HASH_MISMATCH`);
  - `kind`/`contractVersion` are the frozen proposal shape;
  - project/task/run scope matches the proposal;
  - arguments are normalized and the base hash is consistent with them;
  - approval is bound to the exact `(toolCallId, proposalHash)` pair
    (`APPROVAL_MISMATCH`);
  - `mutations_only`: `read` carries a durable policy approval, `write`/`edit` a
    durable user approval (`TOOL_NOT_APPROVED`).
- The gateway does not duplicate the state machine: it does not decide whether a
  proposal is legal, track whether a tool is outstanding, append Canon, sequence
  events, or deduplicate command IDs.
- No shell, process creation, dynamic evaluation, or network import exists in
  the package sources; a source scan test enforces that.

### 1.2 Reads

- Byte-ranged reads (`offset`, `limit`) with default 64 KiB and hard clamp
  256 KiB; a larger limit is clamped, an offset beyond EOF is `INVALID_PARAMS`.
- Ranged read without loading the whole file: fstat size, one-byte boundary
  probes, then only the returned slice is read.
- UTF-8 boundary rule: a start inside a sequence advances; an end inside a
  sequence retreats. CRLF is preserved byte-for-byte.
- Results carry `offset`, `totalBytes`, `returnedBytes`, `truncated`,
  `nextOffset`; the stored blob is exactly the returned slice.
- A read records `tool.started` before reading, so a crash mid-read is
  distinguishable from work that never began; the read itself has no external
  side effect.

### 1.3 Path security

`PathGuard` normalizes through the frozen `normalizeProjectPath`, then:

- rejects traversal, absolute, drive-qualified, UNC, and control-character paths;
- resolves `realpath` and confines the lexical path, the target, and the parent
  to the canonical project root;
- allows symlinks/junctions that resolve inside the project, including a
  final-component file link for `write` (the resolved file is replaced, the link
  is preserved);
- rejects links resolving outside (`PATH_ESCAPE`), swapped targets
  (`PATH_CHANGED`), non-regular targets (`TARGET_NOT_FILE`), broken links, and
  targets with `nlink > 1` where the platform exposes it (`PATH_HARD_LINK`);
- opens the target with `O_NOFOLLOW` where available and re-checks the link count
  from the same open handle (`fstat`), so the bytes read and the link count refer
  to one inode;
- re-resolves realpath/link policy and re-hashes the base immediately before the
  rename.

### 1.4 Mutation durability

Order implemented and audited:

1. confinement + link policy + current bytes/base hash;
2. exact pre-image persisted through the injected `BlobStorePort` (the shipped
   `FileBlobStore` fsyncs the temp file and the blob directory where supported);
3. `tool.started` appended and fsynced through the host callback;
4. temp file (`.violette-tmp-<toolCallId>`) created with `O_CREAT|O_EXCL` in the
   target's own directory (an existing temp path is refused, never followed or
   overwritten) and fsynced through the same open handle;
5. realpath/link policy/base hash revalidated immediately before rename;
6. atomic `rename(temp → target)`;
7. platform directory durability, recorded as `fsynced` or
   `unsupported_platform`;
8. target re-read and compared to the planned post hash;
9. patch blob persisted; `tool.finished` appended and fsynced through the host.

A pre-rename typed failure removes the temp file (only if this attempt created
it). **Any** failure after the rename — including a missing, replaced, or
hard-linked target at read-back — is converted to `post_start` with
`sideEffectPossible: true` and returns evidence for `outcome_unknown`; it is
never retried and never reported as `tool.failed`. A patch-blob failure after
the post hash matched does not block the run: the mutation succeeds with
`patch: null` and the loss is audited (`patch.persist_failed`), since the frozen
patch field is nullable and the review can recompute from exact state.

Windows wording is preserved: the rename is atomic for concurrent readers in the
running system; Node exposes no directory fsync, so power-loss durability is not
claimed.

### 1.5 Crash and reconciliation support

- `collectReconciliationEvidence` supplies `targetPath`, base/planned-post hashes,
  observed hash (or `null`), temp presence, and pre-image ref without touching the
  mutation. The evidence read is confined but skips the hard-link policy (hash
  only, never content), so a hard-linked target still yields decisive evidence.
- `tempPresent`/`cleanupTemp` consider both the resolved target directory and the
  lexical parent, so a temp written through an allowed final-component symlink is
  found and cleaned.
- `classifyHashEvidence` returns `applied` (observed = planned post),
  `not_applied` (observed = base), or `ambiguous` (anything else, including a
  missing/unreadable file). Ambiguity requires a user decision and is never
  auto-resolved.
- `hashEvidenceDecision` produces `mode: "hash_evidence"`, `decidedBy: "runtime"`,
  `decisionId: null`; user decisions remain the runtime's event.
- `cleanupTempForNotApplied` removes a leftover temp only for `not_applied`.
- A reconciled tool is terminal; no path re-executes a mutation, and a new
  attempt requires a new proposal and approval.

### 1.6 Provider-safe projections

`buildToolResultProjection` redacts common credential shapes — including the
body of a PEM private-key block, not only its header — caps content at the
frozen 4 KiB projection limit without splitting a code point, and returns
ephemeral content plus durable metadata (original/projection hashes, byte counts,
`truncated`, redaction kinds, content-free summary). Canonical blobs are never
redacted.

### 1.7 Review

`packages/review`:

- loads the exact pre-image from its content-addressed blob and verifies it
  against `baseContentHash`;
- returns `preImageRef`, base/post hashes, proposal/command/tool-call metadata,
  directory-sync and verification facts;
- reads the current file through the same confinement/no-follow rules and marks
  it exact only when its hash equals `postContentHash`;
- returns the recorded display patch, or recomputes a deterministic diff from
  the pre-image and an exact post-image when no patch blob exists;
- reports drift, missing files, non-regular targets, unreadable files, and
  binary content explicitly;
- refuses a record whose tool call, command, proposal hash, target path, or
  verification do not agree;
- builds an undo **request** only when the file still equals the post-image and
  the pre-image is exact UTF-8 text. The request is an ordinary `write` proposal
  (`content` = pre-image, `baseContentHash` = post hash) and requires the normal
  user approval. No event, command, or state was invented.

## 2. Test commands and results

Environment: Windows 10.0.26300 x64. The suites were run twice: with the
machine's Node `v26.13.1` / npm `12.2.2`, and with the official Node `v22.24.0`
binary (the pinned production runtime) executing the compiled JavaScript.
Results are identical.

```
cd packages/execution && npm test
  tsc build + node --test "dist/test/**/*.test.js"
  Node 26.13.1: tests 60, pass 57, fail 0, skipped 3
  Node 22.24.0: tests 60, pass 57, fail 0, skipped 3

cd packages/review && npm test
  tsc build + node --test "dist/test/**/*.test.js"
  Node 26.13.1: tests 9, pass 9, fail 0, skipped 0
  Node 22.24.0: tests 9, pass 9, fail 0, skipped 0
```

The Node 22.24.0 run also exercises the real child-process crash tests with
`process.execPath` pointing at that binary, and confirms that the compiled
packages can load the frozen `@violette/contracts` TypeScript source through
Node's enabled-by-default type stripping.

The three skips are file-symlink creation (`EPERM`) on this Windows host without
symlink privilege. Directory junction confinement and both race tests run. The
skipped branch is covered by code and by the directory-link equivalents, but is
not claimed as executed here.

Execution suites cover: traversal/absolute/drive/UNC/control paths, internal and
escaping junctions, hard links (including evidence reads), stale base, link
swaps before and after final revalidation, byte ranges and UTF-8/CRLF
boundaries, full protocol order via an ordered audit sink, empty/new files, edit
occurrence rules, non-UTF-8 edit refusal, blob integrity, post-rename deletion
and external tampering (both reconcile as unknown), patch-blob failure,
temp-path collision, ambiguous evidence, projection bounds/redaction including
PEM bodies, approval binding, `mutations_only`, tool-call id safety, and **real
child-process `SIGKILL` crashes** at `before_started_persist`,
`after_started_persist`, and `after_rename` with parent-side evidence
reconstruction. Review suites cover exact pre-image/post state, recorded and
recomputed diffs, drift, missing and non-regular targets, binary pre-images,
corrupted blobs, strict record pairing, empty-file undo, and an end-to-end undo
executed as a normal approved write.

## 3. Frozen conformance coverage

The frozen scenarios are written against a `ConformanceSystem` (run state,
events, Canon, ledger). This package cannot execute `runConformance` alone
without implementing the runtime kernel, which A4 does not own. The execution-
and path-relevant scenarios were reproduced at the package boundary:

| Scenario | Status in A4 tests |
|---|---|
| `external-modification-while-awaiting-approval` (TEX-6/8) | reproduced: stale base, no `tool.started`, file untouched |
| `file-mutation-durability-order` (FS-1..7, TEX-9/10) | reproduced with ordered audit: pre-image fsync → started persist → temp write/fsync → revalidate → rename → dir sync → read-back → finished |
| `symlink-escape-and-stale-base-rejection` (SEC-5, TEX-6/7/8) | reproduced with directory junctions and stale base |
| `links-resolving-inside-allowed-and-hardlinks-rejected` (TEX-7/12) | reproduced; hard link rejected (nlink available); internal junction allowed; internal/external file symlinks skipped here on `EPERM` |
| `read-byte-ranges` (READ-1..3) | reproduced exactly: default/clamped limits, boundary advance/retreat, CRLF, EOF/nextOffset, stored slice |
| `crash-before-tool-started` (REC-7) | reproduced with simulated and real `SIGKILL`: no durable start, no side effect |
| `crash-after-started-before-mutation` (REC-1/2/8) | reproduced with simulated and real `SIGKILL`: `not_applied` from base evidence |
| `crash-after-rename-before-finished` (REC-2/5/9) | reproduced with simulated and real `SIGKILL`: `applied` from observed post hash, no rewrite |
| `ambiguous-outcome-requires-user-decision` (REC-3/4) | classifier returns `ambiguous`; user decision/event emission is the runtime's |
| `crashed-read-aborts-and-does-not-block` (REC-1 read) | durable read start with no side effect demonstrated; abort/`run` behavior is the runtime's |
| `approval-bound-to-exact-proposal` (TOOL-2/4/9) | gateway binding and approver-policy checks reproduced; state transitions are the runtime's |
| `empty-file-write` | reproduced: empty base/post hashes, empty pre-image blob |
| `duplicate-command-delivery` (TEX-2) | **not** in this package: the command ledger is A1/A6. A test documents that a duplicate gateway call is a second attempt (`STALE_BASE`) so the runtime must dedupe |
| `unknown-outcome-blocks-mutations`, cancellation, sequential runs, task-scoped unresolved, `REC-12/14/15` | runtime ownership (A1); A4 supplies evidence and cleanup only |
| agent-loop/provider/compile/RPC scenarios | out of A4 scope |
| Canon repair/lease/size scenarios | A2 ownership |

A future `ConformanceTarget` adapter can drive the real gateway from A1's
runtime; its audit entries map one-to-one onto the reference `FsAudit` operation
names (`blob.*`, `target.read`, `temp.*`, `target.revalidate/rename/fsync_dir`,
`target.read_back`), with two additional callback markers
(`tool.started.requested/persisted`, `tool.finished.requested/persisted`).

## 4. Integration exports and expected composition

`@violette/execution` (built to `dist/src/index.js`, types in `dist/src/index.d.ts`):

- `ExecutionGateway` (`execute`)
- `FileMutator`, `PathGuard`, `readRegularFile`, `readUtf8Range`,
  `sliceUtf8Range`, `tempNameFor`
- `normalizeArguments`, `buildProposalCore`, `computeProposalHash`,
  `verifyStoredProposal`
- `FileBlobStore` (implements the exported `BlobStorePort`)
- `collectReconciliationEvidence`, `classifyHashEvidence`,
  `hashEvidenceDecision`, `hashEvidenceReconciledPayload`,
  `cleanupTempForNotApplied`
- `buildToolResultProjection`, `redactProjectionText`,
  `describeExecutionOutcome`
- `ExecutionAudit` (ordered audit sink for the conformance adapter)
- Types: `AuthorizedToolExecution`, `ApprovalBinding`, `ToolEventScope`,
  `ToolExecutionHost`, `ToolExecutionOutcome`, `ToolProtocolFailure`,
  `ProtocolHooks` (test seam; leave unset in production)

`@violette/review`:

- `ReviewService` (`getMutationReview`, `getPreImage`, `buildUndoRequest`,
  `getCurrentState`)
- `mutationRecordFrom(started, finished)`
- Types: `MutationRecord`, `MutationReview`, `ExactBlob`, `CurrentFileState`,
  `ReviewDiff`, `UndoAvailability`, `InvalidReviewRecordError`,
  `ReviewIntegrityError`

Expected composition (A1 adapter):

1. `propose`: use `normalizeArguments`/`buildProposalCore`/`computeProposalHash`;
   persist the proposal blob and `tool.proposed`.
2. `decide`: the runtime's existing state machine; produce the durable approval
   record passed to the gateway.
3. `execute`: admission/state checks; load the stored proposal; call
   `gateway.execute`; map the outcome and emit `tool.failed` or
   `tool.outcome_unknown` (+ `run.blocked`) when the gateway returns them.
4. recovery: build a `RecoverableMutation` from `tool.started`; call
   `collectReconciliationEvidence`, then `hashEvidenceDecision`; emit
   `tool.reconciled` and `cleanupTempForNotApplied` for `not_applied`.
5. review: assemble `MutationRecord` from the durable payloads and call
   `ReviewService`.

`ToolExecutionHost` callbacks must append and fsync before resolving; they must
stamp the supplied `ToolEventScope` (project/task/run/command) and nothing else.

## 5. Accepted non-claims

- Hash revalidation is not a compare-and-swap (FS-8). An external writer can
  change the target between the final recheck and `rename`; that write may be
  lost. The doctrine string is recorded.
- Link checks are best-effort; Windows has no portable `openat`/`O_NOFOLLOW`.
  A replaced directory remains a residual TOCTOU risk.
- Hard-link rejection depends on the filesystem exposing `nlink`.
- Windows power-loss durability is not claimed; directory sync reports
  `unsupported_platform`. "Committed in the running system" is the only wording
  supported.
- The canonical blob store is not encrypted and may contain secrets.
- The package does not prove runtime serialization, Canon durability,
  at-least-once delivery, backpressure, cancellation semantics, or task-scoped
  unresolved behavior. Those are A1/A2/A6.
- The review post-image is exact only while the file still matches
  `postContentHash`; the contract stores no separate post blob for successful
  mutations.
- The diff is a deterministic display diff, not a minimal patch.
- A patch blob can be absent if its persistence failed after a verified
  mutation; the mutation is still reported as succeeded and review recomputes
  from exact state while the post hash matches.
- Hash evidence for a hard-linked target may hash bytes reachable outside the
  project; only the hash is recorded, never content.
- Undo is available only while the file equals the post-image and the pre-image
  is valid UTF-8 text; execution of the undo is the ordinary approved write flow.

## 6. CONTRACT_ISSUE items

None discovered. No frozen file, schema, event, command, state, or test was
modified. The frozen `ToolGateway.execute` signature carries only
`(toolCallId, proposalHash)`; supplying the stored proposal and approval record
to the gateway is an integration requirement, not a contract defect, because
approval binding is established at `decide` and the runtime is the proposal
store.

## 7. Exact integration risks for the coordinator

1. **Runtime dependency on TypeScript sources.** `@violette/contracts` exports
   `./src/index.ts`. The packages here compile to JavaScript but import the
   frozen package at runtime. This was exercised successfully on Node 22.24.0
   (type stripping is enabled by default there) and on Node 26.13.1. The
   packaged sidecar must either rely on that Node guarantee or compile/bundle
   the contracts package. No Electron binary was present in the worktrees, so
   `ELECTRON_RUN_AS_NODE=1` was **not** exercised; the emitted ES2022 code uses
   only Node built-ins, so it is compatible by construction, not by evidence.
   Electron's embedded Node version must satisfy the contracts source-loading
   requirement (or the contracts must be bundled) before packaging is claimed.
2. **No `seq`/`replayed`.** `ToolExecutionOutcome` omits them; the runtime's
   command ledger owns ordering and idempotency. A duplicate `execute` reaching
   the gateway is a second attempt (documented by test), so A1 must absorb
   `commandId` duplicates before calling it.
3. **Thrown vs returned failures.** Proposal/approval/scope/tool-name failures
   are thrown and must not produce a tool event. Filesystem rejections are
   returned as `failed` and need `tool.failed`; `POST_HASH_MISMATCH` is returned
   as `outcome_unknown` and needs `tool.outcome_unknown` plus `run.blocked`.
   Mapping these two classes incorrectly would create an illegal transition.
4. **Read crash semantics.** The gateway appends `tool.started` for reads. A
   started read without a terminal event must be aborted with
   `crashed_during_read`, not turned into an unresolved mutation.
5. **Evidence is a snapshot.** `collectReconciliationEvidence` reads the target
   once; the runtime must persist the returned evidence in `tool.outcome_unknown`
   / `tool.reconciled` and must not re-read it later to change a decision.
6. **Reconciliation cleanup.** `cleanupTempForNotApplied` needs the exact
   `toolCallId`; call it after recording `not_applied`, never for `applied`.
7. **Blob location.** Tests place blobs under `<project>/.violette/blobs`. They
   are inside the tool-confined root, so a model with a known ref can read a
   pre-image. The blob directory is injected; move it outside the project root
   if the product wants to deny model access. Retention/encryption remain
   unspecified by the contract.
8. **Directory durability wording.** The `unsupported_platform` result must be
   surfaced honestly; do not translate it to "durable".
9. **File-symlink test gap.** Two Windows tests are skipped for `EPERM`; only
   directory junctions were executed here. Re-run on a host with symlink
   privilege (or POSIX) before relying on the file-symlink branch.
10. **Build step.** Each package has its own pinned `package.json`/lockfile and
    `npm run build`; no root build file was added. Consumers import `dist/`;
    the coordinator must build before composition.
11. **Contract version pin.** Proposals are rejected unless `contractVersion` is
    `2.0.0`; a future MINOR bump requires an explicit compatibility update here.
12. **Real crash test hygiene.** Crash tests kill the child with `SIGKILL`; on
    Windows that maps to forceful termination. The tests assert non-zero exit and
    inspect the durable log/target rather than a specific signal.
13. **Node engine declaration conflict.** The frozen `@violette/contracts`
    package declares `"node": ">=24.0.0"`, while the A4 production toolchain is
    pinned to Node 22.24.0. npm's default `engine-strict=false` treats this as a
    warning, but a CI job with `engine-strict=true` would fail installation. The
    coordinator must either relax that declaration in a future contract MINOR/
    PATCH decision or set the CI policy explicitly; A4 did not modify the frozen
    package. `@violette/execution`/`review` declare `>=22.24.0` and emit ES2022.
14. **Tool-call id shape.** The gateway requires
    `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` because the id becomes a temp file
    name. The reference runtime uses UUIDs, which satisfy it. A host proposal
    that invents an id containing `/`, `\\`, `:`, or a leading dot will be
    rejected with `INVALID_PARAMS`; A1 must issue UUID-shaped ids.
