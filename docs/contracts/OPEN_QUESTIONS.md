# Open Questions

Only genuinely unresolved decisions appear here. Each one is a place where the
contract pack deliberately stops short of a product or platform decision. The reference
implementation makes a documented choice so the invariants are testable, but that choice
is **not** presented as the answer.

Status values: `open` (no decision), `recommended` (a recommendation exists but is not
approved).

---

## Q1 — Windows directory durability primitive

- **Status:** open
- **Decision needed:** Is `fsync(file) + atomic rename + NTFS metadata journaling +
  post-rename verification` sufficient for the first shipping target, or must the
  runtime ship a native helper to flush directory metadata?
- **Context:** Node exposes no directory fsync on Windows. The reference implementation
  records `directorySync: "unsupported_platform"` and verifies the post-rename bytes. It
  does not claim power-loss directory durability.
- **Options:**
  1. Accept the documented limitation for the walking skeleton; rely on NTFS journaling
     and post-verification. Cheapest; honest.
  2. Add a small native helper (or a platform-specific call) to flush directory
     metadata. Stronger claim, new build/signing surface.
  3. Change the persistence model (for example a single append-only journal file with
     its own fsync) so directory entries are not the durability boundary.
- **Recommendation (unapproved):** option 1 for the skeleton, with option 3 evaluated
  before any production durability claim.
- **Why it matters:** this decides whether the contract may ever say "the rename is
  durable after power loss" on Windows. Today it may not.
- **Affects:** CONTRACTS §8/§17, FS-6, ADR-0003 walking-skeleton evidence.

---

## Q2 — Canon writer lease and supervisor ownership

- **Status:** open
- **Decision needed:** Who owns the single-writer lease, and how is a stale lease
  recovered without a two-starter race?
- **Context:** The reference uses an exclusive lock file with an owner PID. A restarted
  process takes over only when the PID is dead. PID reuse and two processes starting at
  the same instant are not solved.
- **Options:**
  1. The sidecar supervisor owns startup and guarantees one runtime process per project;
     the lease is defense-in-depth.
  2. An OS-level advisory lock (platform-specific) instead of a PID file.
  3. A lease with a generation token + heartbeat and a documented takeover protocol
     (more moving parts).
- **Recommendation (unapproved):** option 1 for the skeleton; revisit if a second writer
  is ever allowed.
- **Why it matters:** a wrong takeover can corrupt the branch; refusing to start can
  strand a project after a crash.
- **Affects:** CONTRACTS §11/§17, CANON-1, sidecar supervision tests.

---

## Q3 — Approval expiry policy

- **Status:** open
- **Decision needed:** Do approvals expire? If so, after what interval, and what is the
  user-visible behavior when one expires?
- **Context:** `tool.approval_requested.expiresAt` exists but v1 does not enforce it
  (TOOL-5/§5). An approval is currently valid until the tool executes or is cancelled.
- **Options:**
  1. No expiry: an approval remains valid until execution/cancellation. Simplest, but a
     stale approval can sit forever.
  2. Fixed TTL (for example 15 minutes), after which the tool becomes
     `approval_expired` and the model must re-propose.
  3. TTL plus a re-validation prompt that preserves the proposal but requires a fresh
     approval ID.
- **Recommendation (unapproved):** option 2 with a short TTL and a visible expired state.
- **Why it matters:** affects safety (stale approvals) and UX (lost work when a user
  steps away).
- **Affects:** CONTRACTS §5, tool state machine, UI approval flow (outside this pack).

---

## Q4 — Canon retention, compaction, and `EVENT_GAP`

- **Status:** open
- **Decision needed:** Is Canon retained forever, or compacted? If compacted, what is
  the retention boundary and how do subscribers recover from `EVENT_GAP`?
- **Context:** v1 retains the full branch. The transport exposes `retainFromSeq` only to
  simulate a retention boundary for conformance (TRANS-7). No compaction exists.
- **Options:**
  1. Full retention. Simple, unbounded growth.
  2. Snapshot + tail compaction with a documented `EVENT_GAP` recovery (full resync).
  3. Per-run archival with a replayable manifest.
- **Recommendation (unapproved):** option 1 until storage measurements justify more.
- **Why it matters:** changes the meaning of `subscribe(afterSeq)` and the replay
  guarantee.
- **Affects:** CONTRACTS §10/§11, TRANS-2/TRANS-7, storage design.

---

## Q5 — Blob retention and redaction

- **Status:** open
- **Decision needed:** How long are pre-images, post-images, read results, proposals, and
  diffs retained, and what redaction applies before they are written or shown?
- **Context:** Canon stores only hashes, but blobs can contain user secrets. The
  reference stores them content-addressed under the project and does not redact.
- **Options:**
  1. Project-local retention with a user-visible cleanup command; no automatic
     redaction.
  2. Redact known secret patterns before blob write (lossy; may corrupt diffs).
  3. Encrypt blobs at rest with a project key; retention policy separate.
- **Recommendation (unapproved):** option 1 for the skeleton, with a documented cleanup
  path; evaluate option 3 before any multi-user or cloud story.
- **Why it matters:** "no secrets in Canon" is not "no secrets on disk".
- **Affects:** CONTRACTS §8.3/§14, SEC-4/SEC-7, diff/read UX.

---

## Q6 — Read tool size and pagination

- **Status:** open
- **Decision needed:** What is the maximum read result size, and how are larger files
  represented (error, truncation with an explicit marker, or range reads)?
- **Context:** The reference reads the whole file and stores it as a blob. The contract
  does not cap read size.
- **Options:**
  1. Hard cap with `INVALID_PARAMS`/`READ_TOO_LARGE`.
  2. Range reads (`offset`, `limit`) with explicit truncation metadata.
  3. Full read with a large blob and no cap (rejected for production).
- **Recommendation (unapproved):** option 2; a coding tool needs deterministic ranges.
- **Why it matters:** affects model context quality, memory, and blob size.
- **Affects:** tool arguments schema (MINOR bump), ToolGateway, Compile.

---

## Q7 — Recording model-assisted selection

- **Status:** open
- **Decision needed:** How is an LLM selector's output durably recorded and audited, and
  who owns selector determinism testing?
- **Context:** `SelectionInput` accepts `mode: "model"` and an optional `selectionHash`.
  The contract explicitly does not claim selection determinism, but it does not define a
  durable selection record.
- **Options:**
  1. Record the selector request/response hashes and selected indices as a
     `selection.recorded` event (new event type).
  2. Recompute selection at Compile time (non-deterministic; not replayable).
  3. Treat selection as ephemeral UI state and accept that packets are not reproducible.
- **Recommendation (unapproved):** option 1 before any product use of model selection.
- **Why it matters:** without a record, a packet cannot be reproduced or audited.
- **Affects:** Compile provenance, event catalog (MINOR), audit story.

---

## Q8 — Task and run cardinality beyond the skeleton

- **Status:** open
- **Decision needed:** Does the product allow multiple concurrent tasks/projects, and if
  so, is one active run per task or per project?
- **Context:** v1 models one task and one active run. RUN-3 is written per task.
- **Options:**
  1. One project, one task, one run (skeleton only).
  2. Many tasks per project, one active run per task, serialized tool execution per
     project.
  3. Concurrent runs with per-file locking.
- **Recommendation (unapproved):** option 2 next, option 3 only with a real lock design.
- **Why it matters:** changes the writer/concurrency model and the meaning of
  `RUN_ALREADY_ACTIVE`.
- **Affects:** RUN-3, Canon branches, ToolGateway serialization, UI.

---

## Q9 — Long assistant messages vs the event cap

- **Status:** open
- **Decision needed:** When a provider output is large, is it stored inline in
  `provider.message_completed`, chunked into multiple events, or stored as a blob with a
  preview?
- **Context:** `MAX_EVENT_BYTES` is 256 KiB and the default provider cap is 64 KiB, so
  normal outputs fit. A larger configured cap can exceed the event limit.
- **Options:**
  1. Keep the provider cap below the event cap and fail on overflow
     (`PROVIDER_OUTPUT_TOO_LARGE`).
  2. Add `provider.message_part` events with reassembly rules.
  3. Store the message as a blob and keep a preview + hash in Canon.
- **Recommendation (unapproved):** option 1 for the skeleton; option 3 if long outputs
  become common.
- **Why it matters:** affects replay, Compile rendering, and Canon size.
- **Affects:** PROV-5, event catalog (MINOR/MAJOR), Compile.

---

## Q10 — Symlink, junction, and hard-link policy

- **Status:** open
- **Decision needed:** Does the product reject all reparse points on the path, or only
  those that escape the project? What about hard links?
- **Context:** The reference rejects symlinks/junctions anywhere on the target chain,
  including links that point inside the project. Hard links are not detected: a hard
  link inside the project to an outside file has the same bytes and no link metadata
  distinguishable by a path check.
- **Options:**
  1. Reject all reparse points (current reference).
  2. Allow internal links, reject only escapes.
  3. Reject links and add a device/inode/hard-link-count check where the platform
     exposes it.
- **Recommendation (unapproved):** option 1 + document hard links as a residual risk;
  option 3 only with a platform-specific implementation.
- **Why it matters:** affects usability (some repos use junctions) and the escape
  guarantee.
- **Affects:** CONTRACTS §7/§8/§17, SEC-5, TEX-7.

---

## Q11 — Cancellation after rename but before `tool.finished`

- **Status:** open
- **Decision needed:** If the user cancels after the rename committed but before the
  terminal event, should the UI report "cancelled" or "completed despite cancel"?
- **Context:** CAN-3 says cancellation waits for the boundary and the tool completes or
  fails normally; then the run is cancelled. The file has changed. The current reference
  reports the tool as succeeded and the run as cancelled (`stage: "tool"`).
- **Options:**
  1. Keep the current split: tool succeeded, run cancelled, UI explains the boundary.
  2. Treat the tool as failed/cancelled and offer a compensating reverse-apply
     (dangerous, another side effect).
  3. Delay cancellation acknowledgement until the user sees the committed result.
- **Recommendation (unapproved):** option 1; never auto-revert a committed mutation.
- **Why it matters:** user trust after pressing Stop.
- **Affects:** CAN-3, run/tool result UX.

---

## Q12 — Read approval policy

- **Status:** open
- **Decision needed:** Does `read` require an explicit approval in the walking skeleton,
  or are reads auto-approved while mutations require approval?
- **Context:** `RunPolicy.approvalMode` has `"all"` and `"mutations_only"`. The reference
  defaults to `"all"` and implements only that behavior; `"mutations_only"` is declared
  but not honored.
- **Options:**
  1. Approve everything (`"all"`), including reads.
  2. Auto-approve reads, require approval for write/edit (`"mutations_only"`).
  3. Per-project/user setting with a default.
- **Recommendation (unapproved):** option 2 for usability, with an audit event recording
  policy approval. Until implemented, the contract must not advertise the mode as
  active.
- **Why it matters:** approval fatigue vs visibility into what the model reads.
- **Affects:** RunPolicy, tool approval flow, event payload (`approvedBy: "policy"`),
  UI.

---

## How to close an open question

1. Record the decision in an ADR or a new minor/major contract revision.
2. Add or update the invariant, schema, and conformance scenario.
3. Update [TRACEABILITY.md](TRACEABILITY.md); an invariant without executable evidence
   is not closed.
