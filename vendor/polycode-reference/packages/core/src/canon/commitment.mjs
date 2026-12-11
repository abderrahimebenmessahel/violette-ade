// packages/core/src/canon/commitment.mjs
// Back-compat entry point for the role-separated commitment pipeline
// (POLYCODE_V2_SPEC §L3 3, APS AXIOM 7 + AXIOM 8).
//
// Structure after the 2026-04-18 split:
//   commit/propose.mjs  — createProposal  (no judgment, no canon writes)
//   commit/witness.mjs  — runWitness      (no canon writes, pure predicate)
//   commit/append.mjs   — appendCommitted (no witness calls, pure append)
//   commit/redress.mjs  — proposeRedress  (only on REFUTED verdicts)
//
// This file keeps the legacy public API (mintCommitment, promoteCertainty,
// CERTAINTY_LAYERS) so every call site in lib/agentic.mjs keeps working
// unchanged. New call sites that want fine-grained control can import from
// commit/propose, commit/witness, commit/append, commit/redress directly.
//
// AXIOM 7 is enforced structurally: each submodule performs exactly one
// cognitive role. AXIOM 8 is enforced structurally: runWitness does not
// write, appendCommitted does not judge. Splitting made hallucinated
// task_done impossible by construction — an invented success claim has to
// shape into a Proposal, survive the witness predicate, and only then
// lands as a canon row. A refuted claim gets a redress invitation instead.

import { createProposal, hashProposal } from './commit/propose.mjs';
import { runWitness } from './commit/witness.mjs';
import { appendCommitted } from './commit/append.mjs';
import { proposeRedress } from './commit/redress.mjs';

// Certainty layer — POLYCODE_V2_SPEC §3.4. Every claim carries a tag that
// records where its content came from. USER_SAID is the ceiling (came
// directly from the user's turn); HYPOTHESIZED is an inference the agent
// made that the user has not yet confirmed; ASSUMED is an unverified
// default; UNKNOWN is the floor for unsourced content. Invisible promotion
// (HYPOTHESIZED summarized as USER_SAID inside a task_done claim) is the
// bug class this layer exists to structurally prevent.
export const CERTAINTY_LAYERS = ['USER_SAID', 'HYPOTHESIZED', 'ASSUMED', 'UNKNOWN'];

// promoteCertainty enforces the structural rules for promoting a claim's
// certainty_layer to a higher tier. It is pure — no side effects, returns
// the new layer string. Rules (see POLYCODE_V2_SPEC §3.4):
//   - USER_SAID stays USER_SAID (nothing promotes higher).
//   - HYPOTHESIZED → USER_SAID only when evidence.user_confirmed is true,
//     which happens via a resolution_event row on the matching key.
//   - ASSUMED → HYPOTHESIZED requires evidence.inference_support.
//   - UNKNOWN → ASSUMED requires any evidence at all.
// Bare calls without evidence never promote; they return the current layer
// unchanged. This is how "invisible promotion" becomes impossible.
export function promoteCertainty(current, evidence) {
  const cur = CERTAINTY_LAYERS.includes(current) ? current : 'UNKNOWN';
  if (cur === 'USER_SAID') return 'USER_SAID';
  const ev = evidence || {};
  if (cur === 'HYPOTHESIZED') {
    if (ev.user_confirmed === true) return 'USER_SAID';
    return 'HYPOTHESIZED';
  }
  if (cur === 'ASSUMED') {
    if (ev.user_confirmed === true) return 'USER_SAID';
    if (ev.inference_support === true) return 'HYPOTHESIZED';
    return 'ASSUMED';
  }
  // UNKNOWN
  if (ev.user_confirmed === true) return 'USER_SAID';
  if (ev.inference_support === true) return 'HYPOTHESIZED';
  if (ev.any === true || Object.keys(ev).length > 0) return 'ASSUMED';
  return 'UNKNOWN';
}

// Back-compat mintCommitment. The bundle shape is identical to the pre-split
// API; the return shape is identical to the pre-split return. The only
// change is internal: the three roles now live in three files, and a
// redress_invitation row is auto-written when the verdict is REFUTED.
//
// Phase 5D: if the Verdict carries a cross_provider_result envelope from the
// dormant cross-provider pass, mintCommitment appends a cross_provider_verdict
// canon row. The witness itself does not write (AXIOM 8); mintCommitment is
// the structurally correct place because it already orchestrates the four
// APS roles (propose/witness/append/redress).
export async function mintCommitment(canon, bundle = {}) {
  const proposal = createProposal(bundle, { canon });
  const verdict = await runWitness(proposal, { canon });
  const result = appendCommitted(canon, proposal, verdict);
  if (verdict.cross_provider_result && !verdict.cross_provider_result.skipped) {
    canon.append('cross_provider_verdict', {
      proposal_hash: proposal.proposal_hash,
      verifier_model: verdict.cross_provider_result.verifier_model,
      verifier_provider: verdict.cross_provider_result.verifier_provider,
      agree: verdict.cross_provider_result.agree === true,
      reason: verdict.cross_provider_result.reason || '',
      created_at: new Date().toISOString(),
    });
  }
  if (verdict.verdict === 'REFUTED') {
    proposeRedress(canon, proposal, verdict);
  }
  return result;
}

// Re-export the sub-module entry points so new call sites can reach them
// through the same '@polycode/core'-style import path as the legacy API.
export { createProposal, hashProposal, runWitness, appendCommitted, proposeRedress };
