# Adjudications Validation

- **Review branch:** `review/contracts-adversarial`
- **Reviewed commit:** `62c3b2d`
- **Scope:** the nine decisions supplied with the review request, validated
  against `docs/contracts/CONTRACTS.md`, the executable reference fakes, the
  JSON Schemas, and the archived spike evidence.
- **Rule applied:** a decision is **AGREE** only when the v1 contract and the
  reference already implement it, **DISAGREE** when they contradict it or make
  it unimplementable as stated, and **AGREE_WITH_CONDITION** when the intent is
  sound but a named condition must be met (usually a schema/event/test change).
- No contract or production package was modified. Every amendment below is a
  proposal.

## Summary

| # | Decision (short) | Verdict | Blocking finding |
|---|---|---|---|
| 1 | Approvals expire at 15 min; `permission.expired`; re-proposal and re-hash | **DISAGREE** | Approval expiry is explicitly not v1; `permission.expired` is not in the catalog; the reference emits `expiresAt: null`. |
| 2 | Only `approvalMode: "mutations_only"` exists and is the default | **DISAGREE** | The contract declares both modes, defaults to `"all"`, and implements `"all"` only. |
| 3 | No blob store; 64 KB tool-output truncation + sha256 + byte count; redact before persistence | **DISAGREE** | v1 stores blobs by design; the 64 KB cap is *provider* output and fails rather than truncates; redaction is Q5 and would break content addressing. |
| 4 | `read_file` capped at 256 KB / 2000 lines with offset/limit and a truncated flag | **DISAGREE** | The tool is `read` with `{path}` only; no cap, no range, no flag. Q6 is open. |
| 5 | No Canon GC; unbounded growth with a documented size warning | **AGREE_WITH_CONDITION** | No GC is true; **no size warning exists** anywhere. |
| 6 | Windows: record `unsupported_platform`; rely on post-rename verification + startup reconciliation; claim nothing stronger | **AGREE_WITH_CONDITION** | The recording is correct; the stated rationale is not a durability argument and can be misread. |
| 7 | Lease = PID + creation time + boot id; refuse live takeover; human override | **DISAGREE** | The lock is `{pid, branchId, startedAt}`; a same-PID restart is unrecoverable; no override exists. |
| 8 | RUN-7 refuses provider turns while blocked; mandatory UI resolution path | **AGREE_WITH_CONDITION** | The refusal is implemented and tested; the resolution path does not exist for every blocked state (F4/F9). |
| 9 | Bytes normative; tokens advisory only | **AGREE_WITH_CONDITION** | Bytes are normative; tokens are a **second hard cap** when non-null, not advisory. |

No decision is **AGREE** as stated. Five contradict the shipped v1 contract;
four have the right intent but require a named amendment.

---

## 1. Approval expiry

**Decision as stated:** approvals expire (default 15 minutes) and produce
`permission.expired`, requiring re-proposal and re-hash.

**Verdict: DISAGREE.**

**Evidence**

- `CONTRACTS.md:197-199` says: "`tool.approval_requested.expiresAt` is
  reserved for a future expiry policy. **v1 does not enforce expiry** ... A
  non-null value is metadata only until a MINOR contract bump defines
  enforcement."
- Q3 (`OPEN_QUESTIONS.md:59-79`) is open, with option 2 (15 min TTL) only a
  recommendation.
- The reference emits `expiresAt: null` (`system.ts:464-468`) and has no
  clock-driven sweep. `ToolApprovalRequestedPayload.expiresAt` is `string |
  null` (`events.ts:116-121`).
- `EVENT_TYPES` (`events.ts:287-316`) has no `permission.expired`. The closed
  catalog in `CONTRACTS.md:109-115` does not contain it. The error code
  `APPROVAL_EXPIRED` exists (`errors.ts:22-23`) but is never produced;
  `APPROVAL_CONSUMED` is likewise dead.
- The state machine has no `approval_expired` state and no transition to it
  (`state-machines.ts:35-47`, `:149-183`).
- "Re-hash" is a conceptual error. `proposalHash` covers the immutable
  `ProposalCore` (`CONTRACTS.md:177-181`); expiry invalidates the *approval*,
  not the proposal hash. Re-proposing identical arguments produces the
  identical hash by design. A new hash appears only if the content or the base
  changes. If the decision means "require a fresh approval for the same
  proposal", say that; if it means "the hash must change", it cannot be
  implemented without breaking TOOL-2's immutability.

**Observed test:** `adjudication 1 observation: approvals do not expire and no
permission.expired event exists` (passes; records the gap).

**What would make it true**

1. Open the catalog: add `tool.approval_expired` (preferred, consistent with
   `tool.*`) or `permission.expired`. This is a MINOR bump and a schema change.
2. Add `approval_expired` to `ToolState`, with transitions from
   `proposed`/`awaiting_approval` (and from `approved` only before
   `tool.started`). A tool in `executing` must never expire.
3. Make `expiresAt` non-null and durable on `tool.approval_requested`; define
   clock source and skew policy. The runtime already has a `clock` dependency
   (`system.ts:179`); the contract must state that expiry is allowed to read it
   even though Compile is not.
4. Enforce on `decide` and on `execute` (before the mutation preflight), and
   on recovery for a durable `approved` row whose `expiresAt` passed while the
   process was down.
5. Define the re-proposal path: a new `command.tool.propose` with a new
   `toolCallId`; the old proposal is terminal (`approval_expired`) and cannot
   be resurrected. Re-hash only if the base/contents changed.
6. Add scenarios: decide after expiry; execute after expiry; a crash between
   approval and expiry; a duplicate `decide` at the boundary (F1 applies).
7. UI: an expired row must be visible and actionable; the model must see a
   typed "re-propose" result, not a silent rejection.

**If adopted as written:** the closed catalog rejects the new event, no state
can represent the outcome, and the "re-hash" clause contradicts TOOL-2. The
decision is a reasonable *future* policy (Q3 option 2), not a v1 statement.

## 2. Only `mutations_only` exists and is the default

**Decision as stated:** only `approvalMode: "mutations_only"` exists in v1 and
is the default.

**Verdict: DISAGREE.**

**Evidence**

- `RunPolicy.approvalMode` is `"all" | "mutations_only"`
  (`events.ts:11-19`). The schema enumerates both
  (`schemas/v1/common.schema.json:125-133`).
- `DEFAULT_POLICY` is `{ approvalMode: "all", maxOutputBytes: 64 * 1024 }`
  (`system.ts:130`), and `run.started` records it (`system.ts:285-289`).
- `CONTRACTS.md:201-203`: "`RunPolicy.approvalMode` also reserves
  `"mutations_only"`. The reference runtime implements `"all"` only;
  auto-approving reads is **not** a v1 behavior (Q12)."
- Q12 (`OPEN_QUESTIONS.md:232-249`) is open; option 2 is a recommendation,
  not a decision.
- The approval path has no policy branch: `decide` always emits
  `approvedBy: "user"` (`system.ts:528-538`). The `approvedBy: "policy"` union
  member (`events.ts:127`) has no producer.

**Observed test:** `adjudication 2 observation: the only implemented mode is
all, and it is the default` (passes; `run.started.policy.approvalMode ===
"all"`, and a `read` proposal remains `awaiting_approval`).

**What would make it true**

1. Change `DEFAULT_POLICY` and the documented default to `"mutations_only"`.
2. Implement the policy in the approval path: a `read` proposal is
   auto-approved with a durable `tool.approved` carrying
   `approvedBy: "policy"` and an `approvalId` that identifies the policy
   decision. TOOL-4/TEX-1 still require an approval row; skipping the row
   would break them.
3. Decide whether a policy approval can be audited and revoked; define the
   event for a policy change (does a live run's policy change?).
4. Remove `"all"` from the union, or keep it as an opt-in mode. "Only
   mutations_only exists" means a MAJOR/breaking narrowing of
   `RunPolicy.approvalMode`; a schema `enum` change is not additive.
5. Update Q12 to `closed` and the traceability row.
6. Add scenarios: read auto-approved under the default; write still requires a
   user decision; a policy-approved read is rejected if the policy flips
   mid-run (or define that it is not).

**If adopted as written:** the default and the union contradict the decision,
and a policy-approved read has no durable approval event, so `execute` would
fail TEX-1.

## 3. No blob store; 64 KB truncation; redaction before persistence

**Decision as stated:** no blob store in v1; tool output truncated at 64 KB
with sha256 and byte count; redaction before persistence.

**Verdict: DISAGREE.**

**Evidence**

- Blobs are mandatory in v1: `CONTRACTS.md:324-334` (§8.3) says file content,
  proposals, read results, diffs, and pre/post images are stored as
  content-addressed blobs with fsync barriers; Canon stores only hashes,
  paths, sizes, and metadata. `BlobStore` implements it
  (`blob-store.ts:8-78`). Pre-images are persisted before `tool.started`
  (`file-mutator.ts:151-153`); read results are blobs (`system.ts:639-653`);
  diffs are blobs (`file-mutator.ts:227-235`).
- There is no 64 KB *tool output* cap. The 64 KB constant is the default
  **provider** output cap (`RunPolicy.maxOutputBytes`, `system.ts:130`); the
  runtime fails with `PROVIDER_OUTPUT_TOO_LARGE` rather than truncating
  (`system.ts:864-871`; PROV-5 `CONTRACTS.md:544-546`). The read tool stores
  the whole file: the adversarial 300 KB read succeeds and the blob is 300 KB
  (`adjudication 3/4 observation`).
- The `BlobResultRef` already carries `{ref, bytes, hash}`
  (`events.ts:168-172`), and `provider.message_completed` carries
  `messageHash`/`textBytes` (`events.ts:84-93`). The hash-and-count mechanism
  exists; the truncation does not.
- Redaction before persistence is Q5, open
  (`OPEN_QUESTIONS.md:98-114`). The reference does not redact; Canon can
  contain provider text, and blobs can contain file content. Content-addressed
  storage makes "redact before persistence" lossy: redacting changes the bytes,
  so the stored hash no longer names the original content and the pre-image /
  diff / post-hash relationships break. Redaction would have to happen at
  *render time* or on a separate copy, with a policy for which hash is
  authoritative.
- `SEC-4` says no secrets in events/Canon/logs, but the only enforcement is a
  heuristic test scan (`security.test.ts:95-117`), not a runtime filter.

**What would make it true**

- If the intent is "cap the provider's output at 64 KB, hash it, and record
  bytes": that is already v1 (except truncation). Change PROV-5 to say
  "truncate with an explicit `truncated: true` and the original byte count",
  add the flag to `provider.message_completed`, and test the boundary. Keep
  blobs.
- If the intent is "no blobs": rewrite §8.3, remove `BlobStore`, store content
  in Canon (violating MAX_EVENT_BYTES for anything large), and lose pre-images.
  That is a MAJOR change and a worse design; it should not be called v1.
- If the intent is "redact before persistence": decide *which* representation
  is canonical (redacted or original), where the original lives, and how
  content addressing, replay, and diff verification survive. This is a
  security/product decision (Q5), not a wording change. Note that `SEC-4`'s
  "no secrets in Canon" is currently enforced only by a fixture scan: a model
  that echoes a credential into its text writes that text to
  `provider.message_completed` unredacted.

**If adopted as written:** v1 would have no pre-image, so REC-8/REC-9 and the
whole crash story lose their evidence; the "no blob store" sentence directly
contradicts §8.3; and truncating tool output to 64 KB would make `read`
useless for normal source files.

## 4. `read_file` at 256 KB / 2000 lines

**Decision as stated:** `read_file` is limited to 256 KB / 2000 lines per call
with explicit `offset`/`limit` and a `truncated` flag.

**Verdict: DISAGREE.**

**Evidence**

- The tool is named `read`, not `read_file` (`tool-types.ts:8`).
- `ReadToolArguments` is `{ path: string }` only (`tool-types.ts:23-26`). The
  proposal hash covers `arguments` (`tool-types.ts:60-70`); adding
  `offset`/`limit` changes every read proposal hash and is a MINOR bump.
- Q6 (`OPEN_QUESTIONS.md:117-130`) is open; option 2 (range reads) is a
  recommendation.
- `CONTRACTS.md:657-659` (§17 #13): "Read results are not size-capped by the
  contract. The reference reads the whole file and stores it as a blob."
- The adversarial 300 KB read succeeds; the blob contains all 300,000 bytes.
- The `tool.finished` result for a read is `BlobResultRef | null`
  (`events.ts:181-192`); there is no `truncated`, `totalBytes`, `offset`, or
  `lineCount` field.
- A 256 KB *byte* cap and a 2000-*line* cap are different limits. The decision
  does not say which is normative when they disagree, nor whether the cap is
  applied before or after UTF-8 decoding, nor how a partial multibyte
  character is handled.
- The model never receives the read result in the reference
  (`buildMessages`, `system.ts:1714-1731`, only includes user/assistant text;
  F7). A range read would still not reach the model without the missing tool
  result channel.

**What would make it true**

1. Add `offset` (0-based byte or line?) and `limit` to `ReadToolArguments`;
   define the unit, the default, and the maximum. Hash them (they are already
   part of `arguments`).
2. Add `truncated`, `totalBytes`, `returnedBytes`, `totalLines`, and
   `returnedLines` to the read result (new `.tres`? no: a new payload shape or
   a wider `BlobResultRef`).
3. Decide the cap semantics: reject (`READ_TOO_LARGE`) vs truncate with a
   flag. The decision says "limited ... with a truncated flag", so truncate.
   Then update CMP-2's "user input is never truncated" distinction: tool
   output is truncatable, user input is not.
4. Add a `read` crash point and a `truncated` rendering in Compile; add
   scenarios for a file exactly at the cap, one byte over, a multibyte
   boundary, and CRLF.
5. If the model must see the result, add the tool-result channel (F7) first.

**If adopted as written:** no schema field can express the range; a caller
cannot request it; the result cannot report truncation; and the current
proposal hash would be stable only if the fields are omitted. It is a new
feature, not a v1 clarification.

## 5. No Canon GC; unbounded growth with a documented size warning

**Decision as stated:** no Canon GC in v1; unbounded growth accepted with a
documented size warning.

**Verdict: AGREE_WITH_CONDITION.**

**What is already true**

- No GC/compaction exists. `CONTRACTS.md:645-647` (§17 #6) accepts unbounded
  growth; Q4 (`OPEN_QUESTIONS.md:80-95`) is open with "full retention" as the
  unapproved recommendation.
- `JsonlCanon` appends one row per event and never truncates, compacts, or
  archives (`canon.ts:302-350`).
- `EVENT_GAP` has only a simulated retention boundary
  (`transport.ts:72-83`); production compaction is undecided.

**Condition**

The "documented size warning" does not exist. There is no threshold, no
metric, no event, no field, and no UI hook. A long session appends full
envelopes (provider text up to 64 KiB each) and grows without any signal.
Add:

1. A documented threshold (for example 64 MiB or 100k rows) and the measurement
   (file bytes, row count, or both).
2. A warning surface. A new durable event (`canon.size_warning`) is a MINOR
   bump; a runtime metric/UI notification avoids a schema change but must be
   specified. The warning must not truncate, block, or silently change
   retention.
3. A test that crosses the threshold and observes exactly one warning per
   threshold (not one per append), plus a recovery test (the warning is not
   a Canon state that replay must reconstruct).
4. A documented manual archive/cleanup path (Q4 option 3) or an explicit
   statement that the only remedy is to start a new branch. "No GC" without a
   remedy is not a retention policy.
5. A startup-time measurement: `verify()` reads the whole branch
   (`canon.ts:150-300`), so startup cost is linear in rows; state the budget.

**Why not DISAGREE:** the substantive decision (no GC, accept growth) matches
the contract. The condition is the missing warning surface, which is part of
the decision as stated.

## 6. Windows directory durability

**Decision as stated:** record `unsupported_platform`, rely on post-rename
verification plus startup reconciliation, and claim nothing stronger.

**Verdict: AGREE_WITH_CONDITION.**

**What is already true**

- `fsyncDirectory` returns `"unsupported_platform"` on Windows
  (`fs-audit.ts:111-123`); `tool.finished.directorySync` records it
  (`events.ts:190`), and the durability-order test asserts the event matches
  the audit (`scenarios/crash.ts:331-336`).
- `CONTRACTS.md:310-313` (FS-6) says Node exposes no directory fsync on
  Windows, that the implementation records `unsupported_platform`, and that it
  must not claim a directory fsync it did not perform.
- §17 #3 (`:634-636`) says power-loss durability is platform-dependent (Q1).
- The adversarial observation confirms `unsupported_platform` on this Windows
  host.

**Condition**

The stated *rationale* is not a durability argument and must be corrected:

- Post-rename verification happens **before** a power loss. It proves the
  bytes at the target at that instant, not that the rename survives a crash.
  It cannot substitute for a directory flush.
- Startup reconciliation reads whatever survived. If the rename was lost, it
  can report `not_applied` (base hash) or remain ambiguous (missing file). It
  does not restore the write. A user who saw "succeeded" can see the change
  vanish and then be told it was never applied.
- NTFS metadata journaling may persist the rename; the contract cannot claim
  it does. "Relies on" is an implementation hope, not a guarantee.

Therefore:

1. Keep `unsupported_platform` and "claim nothing stronger".
2. Rewrite FS-6 to remove "plus post-rename verification" as a durability
   substitute. Say: "the runtime records `unsupported_platform`; the rename is
   atomic with respect to concurrent readers in the running system, but its
   survival across power loss is not guaranteed by Node. Post-rename
   verification proves the visible bytes; startup reconciliation decides the
   recovered state; neither restores a lost rename."
3. Amend §17 #3 to say explicitly: "on Windows, a mutation reported successful
   may be lost after a power failure; reconciliation may then report
   `not_applied`. Do not present this as crash-safe."
4. Until Q1 is decided, do not use the word "durable" for a Windows mutation in
   UI or docs; use "committed in the running system".
5. If a stronger claim is ever needed, choose Q1 option 2 (native directory
   flush) or option 3 (a single append-only journal with its own fsync), and
   add the test.

**Why not AGREE:** the recording is right, but the decision as written pairs it
with a verification step that cannot support the implied claim. The wording,
not the mechanism, is the blocker.

## 7. Canon lease: PID + creation time + boot id; refuse live takeover; human override

**Decision as stated:** the lease records PID + creation time + boot id;
takeover is refused while the holder is live; a human override is required.

**Verdict: DISAGREE** for v1 as shipped; the decision is a reasonable v2
target.

**Evidence**

- The lock file is `{ pid, branchId, startedAt }` (`canon.ts:27-31`).
  `startedAt` is a wall-clock string written by the process, not an OS process
  creation time, and there is no boot id.
- `isStaleLock` only calls `process.kill(pid, 0)` (`canon.ts:108-122`). It
  cannot distinguish a live owner from a recycled PID. A restarted sidecar
  that receives the dead owner's PID sees the lock as live forever.
- There is no override command. `CANON_LOCKED` is terminal
  (`canon.ts:97-101`); the only remedy is deleting the lock file by hand.
- `CONTRACTS.md:441-443` says "The lease records the owner PID and is taken
  over only when that PID is demonstrably dead"; the lock caveat
  (`:461-464`) and Q2 (`:37-56`) defer the supervisor/takeover design.
- The lease is advisory: a non-cooperating writer can ignore or unlink it. It
  prevents a second *cooperating* opener at acquire time; it does not prevent
  concurrent writes by a process that ignores it, and it detects nothing at
  write time.

**Observed test:** `adjudication 7 observation: a PID-reuse lock is treated as
live forever` (passes; `CANON_LOCKED`, keys exactly `branchId`, `pid`,
`startedAt`).

**What would make it true**

1. Record an OS process creation time where the platform exposes it. Node does
   not expose it portably; this implies a native helper or a platform command,
   which is a new build/signing surface (Q1-adjacent). A per-boot token file
   (created in a temp directory at boot, random per boot) is a portable
   alternative for the boot id.
2. Record the boot id and compare both. A PID match with a different creation
   time or boot id is stale. A PID match with the same creation time is live.
3. Define the human override: a command with an explicit confirmation, a
   durable `canon.lease_broken` event containing the previous lease, and a
   refusal if the branch does not verify.
4. Test: SIGKILL the owner, restart with a recycled PID, verify takeover;
   then verify that a live owner is never taken over. The second half is the
   safety property; the first is the availability property.
5. State the residual risk without euphemism: "the lease is not an OS lock; a
   process that ignores it can write. The supervisor is expected to prevent
   that."

**Why DISAGREE:** the decision describes a lease the implementation does not
have, and the missing fields are the difference between "refuses forever after
a crash" and "recovers safely". The "refuse while live" half is implemented;
the field set and override are not.

## 8. RUN-7: fail-closed provider turns with a mandatory UI resolution path

**Decision as stated:** RUN-7 refuses provider turns while a run is blocked,
with a mandatory UI resolution path.

**Verdict: AGREE_WITH_CONDITION.**

**What is already true**

- `startTurn` checks `runLifecycle !== "running"` and throws `RUN_BLOCKED`
  (`system.ts:813-816`); `RUN-7` (`CONTRACTS.md:147-152`) states the refusal,
  and the adversarial observation confirms it on a blocked run.
- `admitCommand` rejects mutating work on a blocked run while admitting reads
  and `command.tool.reconcile` (`state-machines.ts:271-283`).
- `tool.outcome_unknown` precedes `run.blocked`; `tool.reconciled` precedes
  `run.unblocked` (`system.ts:1580-1643`; REC-10).

**Conditions**

1. The resolution path must cover every blocked state. Today it does not:
   - F4: a crash between `tool.reconciled` and `run.unblocked` leaves a
     `blocked` run with zero unresolved outcomes. `reconcile` refuses
     (`ILLEGAL_TRANSITION`), `completeRun` refuses, `startTurn` refuses.
     Cancellation is the only exit, and it silently abandons the run.
   - F9: a crashed `read` becomes `outcome_unknown` and blocks the run; the
     user must "decide" about a no-op because no hash evidence is decisive.
2. The UI contract is outside the pack, but the *sidecar* contract must be
   explicit: the blocked state must expose each unresolved tool with
   `targetPath`, `baseContentHash`, `plannedPostContentHash`,
   `observedContentHash`, `tempPresent`, and `preImageRef`; the decision must
   carry a non-empty `decisionId`; and the UI must offer "cancel run" as a
   documented escape.
3. "Mandatory" needs an enforcement point. Today a run can sit blocked
   forever; that is safe but not a resolution path. Define whether the runtime
   emits reminders, whether a new turn is refused (yes), and whether a session
   can be closed with unresolved outcomes (it can; the next startup re-blocks).
4. Add a scenario for the full command sequence (blocked → read still works →
   reconcile with a decisionId → unblocked → new mutation admitted), not only
   the fake's method calls. The current suite tests the sequence, but not
   through a command envelope (F7).
5. `run.cancel_requested` from `blocked` is admitted
   (`state-machines.ts:247-252`); document that cancellation does not resolve
   the side effect and that the unresolved tool remains in the branch.

**Why not AGREE:** the refusal is real; the "mandatory resolution path" is not
implemented for the two blocked states above, and the UI surface is undefined.

## 9. Bytes normative, tokens advisory

**Decision as stated:** bytes are the normative Compile budget; token counts
are advisory only.

**Verdict: AGREE_WITH_CONDITION.**

**Evidence**

- `CompileBudget.maxPromptBytes` is "Hard limit in UTF-8 bytes.
  Authoritative." (`ports/compile.ts:4-6`). Bytes are the required budget;
  `assertRequest` rejects a non-positive value (`compiler.ts:302-304`).
- `CompileBudget.maxEstimatedTokens` is documented as "Advisory token cap;
  enforced when non-null" (`ports/compile.ts:7-9`) — a contradiction in one
  sentence. `CMP-2` (`CONTRACTS.md:489-493`) says it is "also enforced when
  `maxEstimatedTokens` is non-null". The compiler enforces it at three points
  (`compiler.ts:152-162`, `:209-216`, `:254-261`).
- The adversarial observation sets `maxPromptBytes: 1_000_000` and
  `maxEstimatedTokens: 1`; the compile throws `COMPILE_BUDGET_EXCEEDED`. Tokens
  are a hard second cap, not advice.
- `estimateTokensFromBytes = ceil(bytes / 4)` is a heuristic, not a tokenizer
  (`CONTRACTS.md:644-646`, §17 #7). Enforcing a heuristic can reject a packet
  that fits the byte budget and would fit the model.

**Condition**

Choose one and make the type comment, CMP-2, the compiler, and the tests
agree:

- **Option A (recommended for the skeleton):** bytes only. Make
  `maxEstimatedTokens` advisory: record the estimate in provenance, never
  throw on it. Delete the three token checks or gate them behind an explicit
  `enforceTokens: true`.
- **Option B:** keep both as hard caps, and say so: "bytes are the required
  normative budget; tokens are an optional second hard cap with the same
  failure mode." Change the comment to "optional hard cap" and add a test for
  the interaction (bytes pass, tokens fail).

Either way, state that the token estimate is not a model tokenizer and that a
host needing exact tokens must supply a different metric (Q-§17 #7).

**Why not AGREE:** the first clause is true, the second is false in v1. A
decision cannot be accepted when half of it is contradicted by the code and
the schema comment.

---

## Cross-reference: decisions that require new contract surface

| Decision | New event/state | Schema bump | New test |
|---|---|---|---|
| 1 expiry | `tool.approval_expired`, state `approval_expired` | MINOR | decide/execute at expiry, recovery |
| 2 mutations_only | `approvedBy: "policy"` producer, default change | MAJOR (enum) / behavior | read auto-approve, write still gated |
| 3 no blobs/truncation/redaction | `truncated` on provider message; or a MAJOR redesign | MINOR / MAJOR | boundary + replay |
| 4 read ranges | `offset`/`limit`; `truncated`/totals in result | MINOR | cap, multibyte, CRLF |
| 5 size warning | `canon.size_warning` or a metric | MINOR / none | threshold, one-shot |
| 6 durability wording | none (prose) | none | none (evidence outside) |
| 7 lease fields/override | `canon.lease_broken` | MINOR (event) | SIGKILL + PID reuse |
| 8 resolution path | none if F4/F9 fixed | none | full command sequence |
| 9 tokens | none (behavior) | none | bytes-pass/tokens-fail |

## Bottom line

The adjudication list reads like a set of *targets for a later contract*, not
a description of v1. Five of the nine are contradicted by the shipped contract
or reference. If the manager adopts any of them, the contract version must
move and the traceability matrix must be updated; a PATCH is not sufficient
for 1, 2, 3, 4, or 7.

The decisions I would accept with the named conditions are 5, 6, 8, and 9;
5 and 8 need code fixes (size warning; F4/F9), 6 needs honest wording, and 9
needs the token clause resolved one way or the other.
