// packages/core/src/canon/commit/redress.mjs
// AXIOM 7 (APS): role-separated commitment. This module writes a single
// redress_invitation row when a witness verdict is REFUTED. It does not
// retry, does not mutate the refuted proposal, and does not decide what the
// next turn should do — it names the failing primitives and drops a
// one-line suggested_action for the agent to read on the next turn.
//
// The agent is the one who corrects: redress is an invitation, not an
// imperative. The invitation points at the proposal_hash so the redress
// row is linked back to the refuted proposal for replay + UI surfacing.

// Per-primitive one-liner. When multiple primitives fail, the suggested
// action corresponds to the first failing primitive from this ranked list
// (the rank follows the order primitives are evaluated in the composer; the
// earlier a primitive runs, the earlier a redress should steer toward it).
const ACTION_BY_PRIMITIVE = {
  capability_claim: 'Run the matching tool (bash/write/edit) before claiming the external-world change.',
  edit_intent_compliance: 'User asked for an edit. Apply at least one write_file / edit_file before task_done.',
  prose_function_leak: 'Emit a real tool call instead of writing <function>...</function> prose in the claim.',
  sibling_link_integrity: 'Fix or remove broken sibling links before task_done.',
  template_inheritance: 'Inherit the canonical template (stylesheet + nav + footer) before writing the sibling page.',
  ground_truth: 'Verify the file/URL/tool exit on disk; the ground_truth check did not find evidence.',
  conservativity: 'Claim exceeds substrate. Narrow the claim to only what the tool output contains.',
  rule_compliance: 'Remove the forbidden library / command / pattern named by rule_compliance.',
  g_fidelity: 'The claim is not grounded in the compiled context for this intent. Reduce or cite.',
  falsification: 'At least one testable sub-claim failed falsification. Revise or drop.',
  cross_provider: 'A second verifier from a different provider family disagreed with the task_done summary. Re-examine the claim: either the tool calls do not support it, or you need a narrower summary.',
};

const DEFAULT_ACTION = 'Revise the claim so at least one verification primitive passes on retry.';

// proposeRedress writes a redress_invitation canon row. Returns the row or
// null when no redress is warranted (verdict was not REFUTED, or no
// failing primitives were found).
export function proposeRedress(canon, proposal, verdict) {
  if (!canon || typeof canon.append !== 'function') {
    throw new Error('proposeRedress: canon must expose append()');
  }
  if (!proposal || proposal.type !== 'proposal') {
    throw new Error('proposeRedress: expected a Proposal');
  }
  if (!verdict || verdict.type !== 'witness_verdict') {
    throw new Error('proposeRedress: expected a Verdict (runWitness output)');
  }
  if (verdict.verdict !== 'REFUTED') return null;

  const failing = [];
  const primitives = verdict.primitives || {};
  for (const [name, result] of Object.entries(primitives)) {
    if (result && result.verdict === 'FAIL') failing.push(name);
  }

  // Phase 5D: when a REFUTED verdict originates from a cross-provider
  // disagreement (not a primitive FAIL), name it as a synthetic primitive
  // so the redress invitation still fires. The primary primitives may all
  // pass; the refutation came from the second provider family.
  if (verdict.disagreement_source === 'cross_provider' && !failing.includes('cross_provider')) {
    failing.push('cross_provider');
  }

  if (failing.length === 0) return null;

  const lead = failing[0];
  const suggested = ACTION_BY_PRIMITIVE[lead] || DEFAULT_ACTION;

  return canon.append('redress_invitation', {
    refuted_proposal_hash: proposal.proposal_hash,
    failing_primitives: failing,
    suggested_action: suggested,
    created_at: new Date().toISOString(),
  });
}
