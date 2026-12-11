// packages/core/src/canon/commit/append.mjs
// AXIOM 7 (APS): role-separated commitment. This module writes the canon
// row and NOTHING ELSE. It does not run the witness (already ran in
// witness.mjs), it does not decide the verdict (already on the Verdict
// object), and it does not propose redress (redress.mjs owns that).
//
// Structural invariant: the only side effect of appendCommitted is a single
// canon.append('witnessed_commitment', ...). A grep-assert test verifies
// that the body of this function does not reference `runWitness` or `witness`
// composer imports — the verdict MUST have arrived pre-computed.
//
// Back-compat: the returned shape (row, verdict, primitives, trustDelta,
// certaintyLayer) exactly matches legacy mintCommitment's return so existing
// call sites in lib/agentic.mjs keep working unchanged.

const CERTAINTY_LAYERS = ['USER_SAID', 'HYPOTHESIZED', 'ASSUMED', 'UNKNOWN'];

function trustDelta(verdict) {
  return (
    verdict === 'SURVIVED' ? 3 :
    verdict === 'VERIFIED' ? 1 :
    verdict === 'REFUTED' ? -2 :
    verdict === 'CHALLENGED' ? -1 :
    verdict === 'PENDING' ? -0.1 : 0
  );
}

// appendCommitted writes the witnessed_commitment row. Takes a verified
// Proposal + Verdict pair (already paired upstream). Returns the object
// shape mintCommitment used to return so back-compat callers see no change.
export function appendCommitted(canon, proposal, verdict) {
  if (!canon || typeof canon.append !== 'function') {
    throw new Error('appendCommitted: canon must expose append()');
  }
  if (!proposal || proposal.type !== 'proposal') {
    throw new Error('appendCommitted: expected a Proposal');
  }
  if (!verdict || verdict.type !== 'witness_verdict') {
    throw new Error('appendCommitted: expected a Verdict (runWitness output)');
  }

  const toolResult = proposal.tool_result;
  const toolResultSnippet = typeof toolResult === 'string' ? toolResult.slice(0, 400) : null;

  const layer = CERTAINTY_LAYERS.includes(proposal.certainty_layer)
    ? proposal.certainty_layer
    : 'UNKNOWN';

  const delta = trustDelta(verdict.verdict);

  const turnId = proposal._ctx?.turn_id ?? null;

  const row = canon.append('witnessed_commitment', {
    intent_id: proposal.intent_id,
    turn_id: turnId,
    claim: proposal.claim,
    tool_name: proposal.tool_name || null,
    tool_args: proposal.tool_args || null,
    tool_result_snippet: toolResultSnippet,
    verdict: verdict.verdict,
    primitives: verdict.primitives,
    trust_delta: delta,
    certainty_layer: layer,
  });

  return {
    row,
    verdict: verdict.verdict,
    primitives: verdict.primitives,
    trustDelta: delta,
    certaintyLayer: layer,
  };
}
