// lib/agency-receipt.mjs
// Per-turn receipt computation. Aggregates verification results across all
// commitments in the turn into a small set of numeric factors and a product.
// Reported at the end of each REPL turn in plain-text form.
//
// Phase 4D addition: payment_proofs[]. Every paid x402 tool call during the
// turn contributes a PaymentProof entry (see packages/core/src/tools/
// x402-client.mjs). The receipt carries them end-to-end so the CLI display,
// canon commitment_proof rows, and future billing surfaces all read from
// the same structure. addPaymentProof immutably returns a new receipt with
// the proof appended — safe to call on a receipt-in-progress even before
// computeAgencyReceipt runs.

export function computeAgencyReceipt({ primitivesList, wallClockMs, iterations, paymentProofs }) {
  const weights = { PASS: 1, PENDING: 0.5, FAIL: 0 };

  let witnessSum = 0;
  let witnessCount = 0;
  let fidelityScalarSum = 0;
  let fidelityScalarCount = 0;

  for (const p of primitivesList) {
    if (!p) continue;
    for (const [name, prim] of Object.entries(p)) {
      if (name === 'g_fidelity') {
        if (typeof prim.scalar === 'number') {
          fidelityScalarSum += prim.scalar;
          fidelityScalarCount++;
        }
        continue;
      }
      const w = weights[prim?.verdict];
      if (w != null) {
        witnessSum += w;
        witnessCount++;
      }
    }
  }

  const V = witnessCount > 0 ? witnessSum / witnessCount : 0;
  const G = fidelityScalarCount > 0 ? fidelityScalarSum / fidelityScalarCount : 0.5;
  const I = V * G;
  const seconds = wallClockMs / 1000;
  const E = iterations > 0 ? (seconds * 10) / iterations : seconds;
  const A = I * E;

  return {
    V, G, I, E, A,
    seconds,
    iterations,
    payment_proofs: Array.isArray(paymentProofs) ? paymentProofs.slice() : [],
  };
}

export function formatReceipt(r) {
  // Unambiguous-decimal format. Parsers can split on space-delimited keys.
  const base = `Agency: V=${r.V.toFixed(2)} G=${r.G.toFixed(2)} I=${r.I.toFixed(2)} E=${r.E.toFixed(2)} A=${r.A.toFixed(2)} . ${r.seconds.toFixed(2)}s . ${r.iterations} iter`;
  const proofs = Array.isArray(r.payment_proofs) ? r.payment_proofs : [];
  if (proofs.length === 0) return base;
  const totalUsd = proofs.reduce((s, p) => s + (Number(p.amount_usd) || 0), 0);
  return `${base} . paid=${proofs.length} ($${totalUsd.toFixed(3)})`;
}

// addPaymentProof appends a x402 payment proof to a receipt (or a receipt-
// in-progress shaped like one). Immutable by default — returns a new object
// with a fresh payment_proofs array. Rejects malformed proofs silently-loud:
// it throws so the caller doesn't accidentally record a half-proof and
// corrupt downstream surfaces.
export function addPaymentProof(receipt, proof) {
  const r = receipt && typeof receipt === 'object' ? receipt : {};
  if (!proof || typeof proof !== 'object') {
    throw new Error('addPaymentProof: proof must be an object');
  }
  const required = ['endpoint', 'method', 'tx_hash', 'chain', 'amount_usd', 'signed_at', 'signature'];
  for (const k of required) {
    if (!(k in proof)) throw new Error(`addPaymentProof: proof missing field ${k}`);
  }
  const prior = Array.isArray(r.payment_proofs) ? r.payment_proofs : [];
  return {
    ...r,
    payment_proofs: [...prior, { ...proof }],
  };
}
