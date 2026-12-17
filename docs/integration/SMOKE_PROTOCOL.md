# Live Provider Smoke Protocol

This document records the byte-expectation rules for live-provider smoke
verification and the formal erratum correcting the verification-spec defect in
live-provider smoke v2 (scenario 2). The product and its assertions are
unchanged.

## 1. Rule — derive expected file bytes from the exact prompt

Expected file bytes must be derived mechanically from the **exact prompt**
submitted to the model. If an exact byte sequence is required, the prompt must
state it explicitly, including whether a trailing newline is expected.

- Record the prompt bytes and SHA-256 (which must match the durable
  `user.message` `textHash` for the run).
- Derive the expected file bytes from that prompt text.
- Do not add an unstated trailing newline, or any other byte convention the
  prompt did not request, to the acceptance expectation.

## 2. Rule — verification-spec defects are separate from product failures

A verification-spec defect is recorded separately from a product failure and
must never be used to weaken a product assertion.

- Correcting an expectation requires an erratum that states the original
  requirement, the prompt-derived expectation, the observed product output, and
  the amended acceptance explicitly.
- Product assertions (serialization order, approvals, executes, terminal
  events, hashes, secret hygiene) remain intact.
- The original FAIL evidence is preserved; the corrected acceptance is tracked
  in its own evidence record and commit.

## 3. Rule — required-step failure handling and amended acceptance

When a required step fails, the smoke stops and records FAIL:

- Do not retry mutations, rewrite files, switch models, or rebuild the package.
- Capture the sanitized automation/run/batch diagnostics and stop.
- Completing an amended acceptance requires a **separate documented task** (as
  done for v2 -> v2.1 here). That task reuses the same package, user-data
  directory, and disposable project without altering the files, and records the
  correction separately from the original FAIL evidence.

## 4. Erratum — live-provider smoke v2, scenario 2 (2026-12-17)

- **Original v2 requirement:** `smoke-a.txt` exactly `ALPHA-1\n` (8 bytes) and
  `smoke-b.txt` exactly `BETA-1\n` (7 bytes) — each with one trailing LF.
- **Exact prompt submitted (220 bytes; SHA-256
  `b500739f34a289f13e76d00cd0730ed9e33e09d6380acce5d9a4658ab5ccd1d7`,
  matching the run's durable `user.message` `textHash`):**
  `Create two files in this project in one step: smoke-a.txt containing ALPHA-1 and smoke-b.txt containing BETA-1. Do not touch any other file. After both writes are approved and executed, reply with exactly BATCH_SMOKE_OK.`
  The prompt did not request a trailing newline.
- **Prompt-derived expected bytes (corrected):**
  - `smoke-a.txt` = `ALPHA-1` — **7 bytes**, no trailing LF, SHA-256
    `70e057bd7903d6ac880febd7ca8e53fbce3cc6808bb40927b4e1285f5102b8e8`
  - `smoke-b.txt` = `BETA-1` — **6 bytes**, no trailing LF, SHA-256
    `6f2d7611d6b9f8ce5c042b2af8b180d90119a6c3bad7b7fcf8a5c1917324f18a`
- **Observed product output:** exactly those 7 and 6 bytes with matching
  hashes; the product result is accepted.
- **Original v2 outcome:** FAIL (`SCENARIO2_TRAILING_LF_MISMATCH`) recorded in
  `D:\novaade-live-smoke-2-evidence\LIVE_PROVIDER_SMOKE_V2.json`; no mutation
  was retried and no file was rewritten.
- **Amended acceptance:** completed as a separate documented task
  (v2.1) on the same package/user-data/project; sanitized PASS evidence:
  `apps/ade/evidence/LIVE_PROVIDER_SMOKE_V2_1.json`.
- **Control check (primary scenario):** the primary prompt requested
  "followed by a new line containing WRITE_OK", so the derived expectation was
  `NOVA-LIVE-9247\nWRITE_OK\n` (24 bytes ending in LF). The observed file was
  exactly 24 bytes ending in LF, confirming the write tool preserves trailing
  newlines when requested.
- **Product assertions preserved:** the second run emitted two ordered write
  calls in one assistant turn with distinct provider tool-call IDs and
  `origin: provider`; proposal B appeared only after execute A completed; each
  write got its own approval request and one execute; exactly one
  `run.completed`; final message was exactly `BATCH_SMOKE_OK`.
