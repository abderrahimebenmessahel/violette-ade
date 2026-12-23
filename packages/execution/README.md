Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# @violette/execution

Walking-skeleton implementation of the Violette ADE execution boundary for contract
`2.0.0` (A4, `agent/a4-execution-durability`). This package is **not** a
production authorization; it implements the filesystem side of the frozen
`ToolGateway` port and the crash-consistent mutation protocol.

It does **not** implement the provider loop, run lifecycle, the
proposal/approval state machine, Canon framing, JSON-RPC, Theia widgets, or any
shell/process/network tool.

## Composition

The runtime kernel owns admission and the tool state machine
(`proposed → awaiting_approval → approved → executing → terminal`). It calls the
gateway only after its own `approved` check, with the stored proposal and the
approval record it durably appended:

```ts
import { ExecutionGateway, FileBlobStore } from "@violette/execution";

const blobs = new FileBlobStore({ directory: blobDir });
await blobs.init();

const gateway = new ExecutionGateway({
  projectRoot,
  blobs,
  host: {
    // Both callbacks must append the event to Canon and fsync before resolving.
    persistStarted: (payload, scope) => runtime.appendAndFsync("tool.started", payload, scope),
    persistFinished: (payload, scope) => runtime.appendAndFsync("tool.finished", payload, scope),
  },
  audit,          // optional ordered protocol audit sink
});

const outcome = await gateway.execute({
  scope: { commandId, projectId, taskId, runId },
  toolCallId,
  proposalHash,       // from command.tool.execute
  proposal,           // stored proposal loaded by the runtime
  approval: { toolCallId, proposalHash, approvalId, approvedBy }, // "policy" for read, "user" for write/edit
});
```

The runtime maps `ToolExecutionOutcome` to the frozen `ToolExecuteResult`,
supplies `seq`/`replayed` from its command ledger, and emits the terminal event:

| outcome.status | runtime action |
|---|---|
| `succeeded` | `tool.finished` was already appended by the gateway; record the result |
| `failed` (+ `sideEffectPossible: false`) | append `tool.failed` with `error`/`stage` |
| `outcome_unknown` (+ `outcomeUnknown.evidence`) | append `tool.outcome_unknown`, then `run.blocked` |
| thrown `ToolProtocolFailure` | pre-execution rejection (proposal/approval/scope/tool name); append no tool event |
| thrown other error | process-death injection or host persistence failure; route to the runtime's crash path |

`seq`, `replayed`, run state, task-scoped unresolved outcomes, and cancellation
are deliberately **not** owned here.

## API

### `ExecutionGateway`

- `execute(request: AuthorizedToolExecution): Promise<ToolExecutionOutcome>`

Re-verifies the proposal hash from the proposal's own fields, checks that the
proposal belongs to the exact tool call, validates that the `toolCallId` is a
safe file-name component, checks that the approval is bound to the exact
`(toolCallId, proposalHash)` pair, enforces `mutations_only` (`read` → policy
approval, `write`/`edit` → user approval), performs the protocol, and returns a
structured outcome. It never appends Canon, never retries, and never evaluates a
command.

The runtime should issue UUIDs for `toolCallId` (the reference does). The
accepted form is `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`; separators, leading
dots, colons, and `..` are rejected with `INVALID_PARAMS` because the id becomes
part of the temp file name.

### Proposal helpers (pure)

- `normalizeArguments(toolName, args)` — TOOL-1/TOOL-3 argument normalization.
- `buildProposalCore({ scope, toolName, normalized })` — scope-aware `ProposalCore`.
- `computeProposalHash(core)` — SHA-256 over canonical JSON.
- `verifyStoredProposal({ proposal, scope, toolName, proposalHash })` — recomputes
  the hash, validates `kind`/`contractVersion`, scope, normalized arguments, and
  base-hash consistency.

These are useful to the runtime's `propose` handler; the gateway re-runs
verification before execution.

### Paths

- `PathGuard` — realpath confinement, internal-link policy, final-component link
  policy, hard-link (`nlink > 1`) rejection, evidence-path resolution.
- `readRegularFile(path, { allowMissing })` — opens with `O_NOFOLLOW` where the
  platform supports it and returns bytes plus `fstat` link count.

### Reads

- `sliceUtf8Range(bytes, offset, limit)` — pure, contract-exact slicing.
- `readUtf8Range(handle, size, offset, limit)` — ranged read without loading the
  whole file; default 64 KiB, hard clamp 256 KiB, UTF-8 boundary advance/retreat,
  CRLF preserved, `totalBytes`/`returnedBytes`/`truncated`/`nextOffset`.

### Mutation

- `FileMutator` — the protocol itself; the gateway calls it. Exposed for tests
  and for a runtime that wants the lower-level boundary.
- `FileBlobStore` — durable content-addressed local store (`put` fsyncs the temp
  file and the blob directory where supported). Pre-images are exact and never
  redacted.
- `tempNameFor(toolCallId)` — `.violette-tmp-<toolCallId>` in the target directory.

Protocol order (audited):

1. confinement + link policy + hard-link check + current bytes/base hash
2. exact pre-image persisted and fsynced through the blob boundary
3. `tool.started` durably appended and fsynced (host callback)
4. temp file written in the target's own directory with `O_CREAT|O_EXCL`
   (an existing temp path is refused, never followed or overwritten), then
   fsynced through the same open handle;
5. realpath/link policy/base hash revalidated immediately before rename;
6. atomic `rename(temp → target)`;
7. platform directory durability (`fsynced` or `unsupported_platform`);
8. target re-read and compared to the planned post hash;
9. patch blob persisted; host appends `tool.finished`.

A pre-rename failure removes the temp file. After the rename, **every** failure
(including a missing, replaced, or hard-linked target at read-back) is
`sideEffectPossible: true` and returns evidence for `outcome_unknown`; it is
never retried. A patch-blob failure after the post hash matched does not block
the run: the mutation succeeds with `patch: null` and the loss is audited
(`patch.persist_failed`).

### Reconciliation

- `collectReconciliationEvidence(mutator, mutation)` — `ReconciliationEvidence`
  from the target hash and temp presence. The evidence read is confined but
  deliberately skips the hard-link policy (it returns only a hash, never
  content), so a hard-linked target still yields decisive evidence. Temp
  presence and cleanup consider both the resolved target directory and the
  lexical parent, covering writes through an allowed final-component symlink.
- `classifyHashEvidence(evidence)` — `applied` / `not_applied` / `ambiguous`.
  A missing or unreadable target is always `ambiguous` (REC-3).
- `hashEvidenceDecision(evidence)` / `hashEvidenceReconciledPayload(...)` —
  `mode: "hash_evidence"`, `decidedBy: "runtime"`, `decisionId: null`.
- `cleanupTempForNotApplied(mutator, path, toolCallId, resolution)` — removes a
  leftover temp only for `not_applied`.

A reconciled tool is terminal. A new attempt requires a new proposal and
approval (REC-5). The runtime owns the task-scoped unresolved set, the
`run.blocked`/`run.unblocked` transitions, and the rule that cancelling a run
does not clear unresolved outcomes (RUN-11/RUN-14/REC-15).

### Provider-safe projection

- `buildToolResultProjection({ ... })` — redacts common credential shapes
  (including the body of a PEM private-key block), caps at
  `PROVIDER_TOOL_RESULT_MAX_BYTES` (4 KiB) without splitting a code point, and
  returns ephemeral content plus durable metadata (`originalHash`,
  `projectionHash`, byte counts, `truncated`, redaction kinds, content-free
  summary).
- `redactProjectionText(text)` — the redaction table alone.
- `describeExecutionOutcome(outcome)` — structured, content-free text for
  failed/unknown outcomes.

Canonical blobs are never redacted; redaction applies only to the copy leaving
toward a provider (SEC-8).

## Error semantics

Typed failures use the frozen `VioletteErrorCode` set.

| Where | Result |
|---|---|
| proposal/approval/scope/tool-name rejection | thrown `ToolProtocolFailure` |
| path escape/changed, hard link, not a file, stale base, bad edit args | returned `failed`, `sideEffectPossible: false` |
| read rejection after its durable `tool.started` | returned `failed`, `stage: "pre_start"`, no side effect |
| any failure after the rename (mismatch, missing/replaced target) | returned `outcome_unknown`, evidence attached |
| patch-blob persistence failure after a verified rename | success with `patch: null`; audited |
| process-death injection / host append failure | thrown original error; runtime crash path |

`stage` is `preflight` (before `tool.started`), `pre_start` (started, original
untouched), or `post_start` (rename happened; reconcile).

## Tests

```bash
cd packages/execution
npm install
npm test        # tsc build + node --test dist/test/**/*.test.js
```

Coverage includes: traversal/absolute/drive/UNC/control paths, internal and
escaping junctions, internal/external file symlinks where the OS permits,
hard links (including evidence reads), stale base, link-swap races before and
after final revalidation, byte ranges and UTF-8/CRLF boundaries, protocol
durability order, empty/new files, edits, blob integrity, post-rename deletion
and tampering, patch-blob failure, temp-path collision, evidence
classification, projection bounds/redaction, approval binding, and real
child-process `SIGKILL` crashes at `before_started`, after `tool.started`, and
after `rename`.

## Non-claims

- Revalidation is not a compare-and-swap. An external writer can change the
  target between the final re-check and `rename`; that write may be overwritten
  (FS-8). The `RACE_DOCTRINE` string is recorded in every `tool.started`.
- Link checks are best-effort. Windows has no portable `openat`/`O_NOFOLLOW`;
  a replaced directory remains a residual TOCTOU risk (TEX-7/SEC-5).
- Hard-link rejection depends on the filesystem exposing `nlink`.
- Windows has no directory fsync. A rename is atomic for concurrent readers in
  the running system; power-loss survival is **not** claimed (FS-6, L5).
- The canonical blob store is not encrypted and may contain secrets; it is
  treated as sensitive.
- This package does not prove run/command serialization, Canon durability, or
  end-to-end backpressure; those belong to A1/A2/A6.
