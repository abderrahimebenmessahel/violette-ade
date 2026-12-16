# Open Questions

Only genuinely unresolved decisions appear here. Each one is where the contract pack
deliberately stops short of a product or platform decision. The reference makes a
documented choice so invariants are testable; that choice is **not** the answer.

Status values: `open` (no decision), `closed` (decided in the v2 remediation record),
`recommended` (a recommendation exists but is not approved).

---

## Q1 — Windows directory durability primitive

- **Status:** open
- **Decision needed:** Is `fsync(file) + atomic rename + NTFS metadata journaling +
  post-rename verification` sufficient for the first shipping target, or must the runtime
  ship a native helper to flush directory metadata?
- **Context:** Node exposes no directory fsync on Windows. The reference records
  `directorySync: "unsupported_platform"`. Post-rename verification proves visible bytes
  before a power loss; startup reconciliation decides the recovered state; neither restores
  a lost rename.
- **Options:** accept and document; native helper; or a persistence model whose durability
  boundary is a single fsynced journal.
- **Recommendation (unapproved):** accept for the skeleton, with honest UI wording
  ("committed in the running system"), and evaluate a native flush before any production
  durability claim.
- **Affects:** CONTRACTS §9/§11.2/§18.4, FS-6.

## Q2 — Runtime supervision and multi-window ownership

- **Status:** open (partially answered)
- **Decision needed:** Who owns the sidecar lifecycle and the Canon lease across crash and
  restart, and how is a stale lease recovered without a two-starter race?
- **Closed portion:** the lease now records `ownerId`, `pid`, process creation identity
  (where available), boot identity (where available), and a random fencing token; a PID
  match alone is ambiguous; ambiguous/legacy ownership requires a human override that
  records `canon.lease_broken` (CANON-1a..1c).
- **Still open:** the supervisor process, heartbeat, and the exact policy for a second
  window. The lease remains advisory and no OS lock is used.
- **Recommendation (unapproved):** one supervisor per project owns startup; the lease is
  defense-in-depth.
- **Affects:** CONTRACTS §11, §18.5, §18.12.

## Q3 — Approval expiry policy

- **Status:** closed — **deferred**
- **Decision:** v2 does not expire approvals. `tool.approval_requested.expiresAt` is always
  `null`; no expiry event, state, or sweep exists. A future expiry policy is a MINOR
  contract change with its own tests (TOOL-10).
- **Affects:** CONTRACTS §6.

## Q4 — Canon retention and compaction

- **Status:** closed for v2 / open for production
- **Decision:** no GC and no compaction in v2. Canon size is a non-Canon metric with a
  64 MiB warning, once per crossing. No `canon.size_warning` event is written (CANON-11).
  The documented remedy is to start a new task/branch; startup verification cost is
  measured (CANON-12).
- **Still open:** production retention, archival, and whether `EVENT_GAP` ever becomes a
  real compaction boundary.
- **Affects:** CONTRACTS §11, §12, §18.8.

## Q5 — Blob retention and redaction at rest

- **Status:** open (partially answered)
- **Closed portion:** canonical blobs keep exact pre-images and are never redacted;
  provider-bound projections are redacted/truncated before egress and recorded separately
  (SEC-8, AGENT-5). Credentials must never intentionally enter Canon or blobs.
- **Still open:** retention period, cleanup command, encryption at rest, and whether a
  projected copy is ever retained.
- **Recommendation (unapproved):** project-local retention with a user-visible cleanup
  path; evaluate encryption before multi-user.
- **Affects:** CONTRACTS §15, §18.11.

## Q6 — Read tool size and pagination

- **Status:** closed
- **Decision:** byte ranges. Default 64 KiB, hard maximum 256 KiB, clamp above the max,
  explicit totals/truncation/next offset, UTF-8 boundary handling, no line API
  (READ-1..4).
- **Affects:** CONTRACTS §8.

## Q7 — Recording model-assisted selection

- **Status:** open
- **Decision needed:** How is an LLM selector's output durably recorded and audited, and
  who owns selector determinism testing?
- **Context:** `SelectionInput` accepts `mode: "model"`; Compile does not claim selection
  determinism, but no durable selection record exists.
- **Options:** a `selection.recorded` event; recompute (not replayable); ephemeral UI
  state.
- **Recommendation (unapproved):** record request/response hashes and indices before
  product use of model selection.
- **Affects:** Compile provenance, event catalog (MINOR), audit story.

## Q8 — Task and run cardinality beyond the skeleton

- **Status:** open
- **Decision needed:** Multiple concurrent tasks/projects, and is one active run per task
  or per project?
- **Context:** v2 models one task per runtime and sequential runs per task
  (RUN-3/RUN-3a). Tool execution is serialized per runtime.
- **Options:** one project/one task; many tasks, serialized writes; concurrent runs with
  per-file locking.
- **Recommendation (unapproved):** many tasks with one active run per task and serialized
  tool execution; concurrency only with a real lock design.
- **Affects:** RUN-3, Canon branches, ToolGateway, UI.

## Q9 — Long assistant messages vs the event cap

- **Status:** open
- **Decision needed:** Inline `provider.message_completed`, chunked events, or a blob with
  a preview?
- **Context:** `MAX_EVENT_BYTES` is 256 KiB; the default provider cap is 64 KiB, so normal
  outputs fit. A larger configured cap can exceed the event limit and fails
  `PROVIDER_OUTPUT_TOO_LARGE`.
- **Recommendation (unapproved):** keep the provider cap below the event cap for the
  skeleton; move to blob+preview if long outputs become common.
- **Affects:** PROV-5, event catalog, Compile.

## Q10 — Symlink, junction, and hard-link policy

- **Status:** closed
- **Decision:** links that resolve inside the project are allowed; links that resolve
  outside are rejected; validation is repeated before mutation. Hard-linked targets are
  rejected where `nlink` is available (`PATH_HARD_LINK`). Residual races and filesystems
  without a link count remain documented risks (TEX-7/TEX-12, SEC-5).
- **Affects:** CONTRACTS §7, §18.2/§18.3.

## Q11 — Cancellation after rename but before `tool.finished`

- **Status:** closed
- **Decision:** the tool completes normally and the run is cancelled with `stage: "tool"`.
  A committed mutation is never auto-reverted (CAN-3). The user sees both facts.
- **Affects:** CONTRACTS §10.

## Q12 — Read approval policy

- **Status:** closed
- **Decision:** `mutations_only` is the only mode. `read` receives durable policy approval
  with `approvedBy: "policy"`; `write`/`edit` require a durable user approval bound to the
  proposal and base hash (TOOL-9). `"all"` is removed.
- **Affects:** CONTRACTS §6.

---

## How to close an open question

1. Record the decision in an ADR or a contract revision.
2. Add or update the invariant, schema, and conformance scenario.
3. Update [TRACEABILITY.md](TRACEABILITY.md); an invariant without executable evidence is
   not closed.
