// packages/core/src/canon/commitment-proof.mjs
// Commitment-proof canon row — written after every paid x402 tool call so
// the session log carries the settlement trail alongside the commitment
// trail. A commitment_proof is advisory like provenance_link: it records a
// fact, does not re-verify, and carries no trust_delta. It exists so the
// CLI's /replay, the web log viewer, and the agency-receipt payment_proofs[]
// plane can reconstruct "which tool calls moved USDC" without crawling the
// raw witnessed_commitment payload.
//
// Row shape:
//   type: 'commitment_proof'
//   payload: {
//     tool_called:            string     — polycode tool name (e.g. 'evaluate_service')
//     tx_signature:           string     — 0x signature from the proof
//     trust_score_before:     number|null — optional, set only when the paid
//                                           call was an evaluate_service
//     settlement_confirmed:   boolean    — true on a live-verified proof,
//                                           false for mock proofs (by design)
//     block_number:           number|null
//     chain_id:               string
//     created_at:             ISO
//   }

// Pure payload shaper. No canon access, no side effects. Callers pass the
// polycode-side tool name (not the warehouse endpoint) plus the proof object
// returned by callPaidTool; the helper normalizes the shape for canon.
export function createCommitmentProof({
  tool_called,
  payment_proof,
  trust_score_before = null,
  settlement_confirmed,
  block_number = null,
}) {
  if (!tool_called || typeof tool_called !== 'string') {
    throw new Error('createCommitmentProof: tool_called required');
  }
  if (!payment_proof || typeof payment_proof !== 'object') {
    throw new Error('createCommitmentProof: payment_proof required');
  }

  // settlement_confirmed auto-resolves from the proof's mock flag when the
  // caller does not set it explicitly. Mock proofs are never "confirmed" —
  // they never hit the chain. Real proofs default to confirmed true so the
  // Phase 5 chain-verifier can downgrade them if it later finds a mismatch.
  const confirmed = typeof settlement_confirmed === 'boolean'
    ? settlement_confirmed
    : !payment_proof.mock;

  const chainId = typeof payment_proof.chain === 'string' && payment_proof.chain
    ? payment_proof.chain
    : 'unknown';

  return {
    type: 'commitment_proof',
    tool_called,
    tx_signature: String(payment_proof.signature || ''),
    trust_score_before: trust_score_before == null ? null : Number(trust_score_before),
    settlement_confirmed: confirmed,
    block_number: block_number == null ? null : Number(block_number),
    chain_id: chainId,
    created_at: new Date().toISOString(),
  };
}

// appendCommitmentProof writes a commitment_proof row to the canon using the
// canon.append(type, payload) contract. Returns the appended row. No-ops
// defensively if the canon is missing — keeps the agentic loop's post-tool
// branch simple (it can call this unconditionally after any paid call).
export function appendCommitmentProof(canon, {
  tool_called,
  payment_proof,
  trust_score_before = null,
  settlement_confirmed,
  block_number = null,
} = {}) {
  if (!canon || typeof canon.append !== 'function') return null;
  const row = createCommitmentProof({
    tool_called,
    payment_proof,
    trust_score_before,
    settlement_confirmed,
    block_number,
  });
  // Drop the 'type' key from the payload so canon.append can set it itself.
  const { type, ...payload } = row;
  return canon.append(type, payload);
}
