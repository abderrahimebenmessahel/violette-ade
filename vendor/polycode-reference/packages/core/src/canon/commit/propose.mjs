// packages/core/src/canon/commit/propose.mjs
// AXIOM 7 (APS): role-separated commitment. This module performs EXACTLY ONE
// cognitive role — shape the tool-call bundle into a typed Proposal. It does
// not judge (no witness), it does not mutate canon (no append), it does not
// choose a certainty layer based on content (certainty arrives from the
// caller, same as the legacy mintCommitment). A Proposal is a claim + its
// context, nothing more.
//
// AXIOM 8 rationale: no criteria live here. Whether the proposal is
// conservative, grounded, rule-compliant, etc. is witness.verify's job.
// createProposal returns a value even when the inputs would obviously fail
// verification downstream — the witness module decides that, not this one.

import { createHash } from 'node:crypto';

const CERTAINTY_LAYERS = ['USER_SAID', 'HYPOTHESIZED', 'ASSUMED', 'UNKNOWN'];

// createProposal shapes a tool-call bundle into a typed Proposal object.
// Inputs mirror the fields mintCommitment accepted before the split; outputs
// are a stable-shape envelope that witness.mjs and append.mjs consume.
//
// The proposal carries a deterministic hash over its own body so downstream
// consumers (the verdict, redress invitations, tests) can reference this
// exact proposal without embedding the whole payload.
export function createProposal(toolCallBundle = {}, ctx = {}) {
  const bundle = toolCallBundle || {};
  const certaintyLayer = CERTAINTY_LAYERS.includes(bundle.certaintyLayer)
    ? bundle.certaintyLayer
    : 'UNKNOWN';

  // Phase 5D: audience gates the dormant cross-provider witness pass. Only
  // 'public' triggers the second verification. Any other value (including
  // undefined, which is the default for every existing call site) is
  // treated as non-public, so the cross-provider plumbing stays dormant.
  // Not part of the hash body — new fields must not invalidate historical
  // proposal_hashes.
  const audience = bundle.audience === 'public' ? 'public' : undefined;

  const proposal = {
    type: 'proposal',
    tool_name: bundle.toolName ?? null,
    tool_args: bundle.toolArgs ?? null,
    tool_result: typeof bundle.toolResult === 'string' ? bundle.toolResult : (bundle.toolResult ?? null),
    claim: bundle.claim ?? null,
    intent_id: bundle.intentId ?? null,
    certainty_layer: certaintyLayer,
    audience,
    proposed_at: new Date().toISOString(),
    // Carry-through context needed by the witness composer — these are not
    // judgments, they are facts the caller already holds. The witness reads
    // them as-is; the append writes a subset of them into the canon row.
    _ctx: {
      turn_id: bundle.turnId ?? null,
      substrate: bundle.substrate ?? null,
      cwd: bundle.cwd ?? null,
      packet: bundle.packet ?? null,
      rules: bundle.rules ?? null,
      mtime_before: bundle.mtimeBefore ?? null,
      files_touched: Array.isArray(bundle.filesTouched) ? bundle.filesTouched.slice() : null,
      bash_mutated: typeof bundle.bashMutated === 'boolean' ? bundle.bashMutated : null,
      user_message: bundle.userMessage ?? null,
    },
  };

  proposal.proposal_hash = hashProposal(proposal);
  return proposal;
}

// Deterministic sha256 over the proposal body. Excludes proposed_at so the
// same logical bundle produces the same hash across time (tests rely on this
// for determinism; redress invitations reference it).
export function hashProposal(proposal) {
  if (!proposal) return '';
  const body = {
    tool_name: proposal.tool_name ?? null,
    tool_args: proposal.tool_args ?? null,
    tool_result: proposal.tool_result ?? null,
    claim: proposal.claim ?? null,
    intent_id: proposal.intent_id ?? null,
    certainty_layer: proposal.certainty_layer ?? 'UNKNOWN',
  };
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}
