// packages/core/src/canon/commit/witness.mjs
// AXIOM 7 + AXIOM 8 (APS): the witness runs as a pure PREDICATE over a
// Proposal and returns a Verdict. It does not append to canon. It does not
// mutate the proposal. It does not decide trust deltas or redress — that is
// append.mjs and redress.mjs respectively. Its only job is to answer
// "does this proposal pass the verification primitives as of right now?"
//
// AXIOM 8 is the structural invariant this file enforces:
//   runWitness(proposal, ctx) MUST NOT touch canon.
// There is no `canon.append` call in this module. The canon reference in the
// witness composer is read-only (g_fidelity reads prior rows by intent); the
// composer itself does not write. A test asserts canon.size() is unchanged
// before and after runWitness is called.

import { witness as runWitnessComposer } from '../../../../../lib/witness/index.mjs';
import { hashProposal } from './propose.mjs';
import {
  isCrossProviderNeeded,
  runCrossProviderVerifier,
  classifyDisagreement,
} from '../../witness/cross-provider.mjs';

// runWitness accepts a Proposal (from createProposal) and any per-call
// overrides on ctx (notably canon, which g_fidelity reads from). It returns
// a Verdict object whose shape is stable for append.mjs + redress.mjs.
//
// Phase 5D: dormant cross-provider refutation pressure. When the proposal's
// audience is 'public' AND ctx.crossProviderEnabled is true AND the primary
// verdict is VERIFIED, a second verification pass runs through a
// structurally different provider family. Disagreement downgrades the
// verdict to REFUTED with disagreement_source:'cross_provider'. The
// existing redress path then handles the REFUTED outcome. DORMANT BY
// DEFAULT: both conditions must be intentionally set by the caller. The
// cross_provider_result envelope is attached to the returned Verdict so
// the orchestrator (mintCommitment) can append a cross_provider_verdict
// row; witness.mjs still writes nothing (AXIOM 8 preserved).
export async function runWitness(proposal, ctx = {}) {
  if (!proposal || proposal.type !== 'proposal') {
    throw new Error('runWitness: expected a Proposal (createProposal output)');
  }
  const c = proposal._ctx || {};
  const composerResult = await runWitnessComposer({
    claim: proposal.claim,
    substrate: c.substrate,
    toolName: proposal.tool_name,
    toolArgs: proposal.tool_args,
    toolResult: proposal.tool_result,
    cwd: c.cwd,
    packet: c.packet,
    canon: ctx.canon || null, // read-only reference for g_fidelity
    intentId: proposal.intent_id,
    rules: c.rules,
    mtimeBefore: c.mtime_before,
    filesTouched: c.files_touched,
    bashMutated: c.bash_mutated,
    userMessage: c.user_message,
  });

  const verdict = {
    type: 'witness_verdict',
    proposal_hash: proposal.proposal_hash || hashProposal(proposal),
    verdict: composerResult.verdict,
    primitives: composerResult.primitives,
    decided_at: new Date().toISOString(),
  };

  // Phase 5D gate: only run the cross-provider pass when BOTH the proposal
  // says public AND the caller has intentionally enabled the flag. Skipping
  // when the primary already REFUTED saves money: the redress path is
  // already live from the primary verdict.
  if (isCrossProviderNeeded(proposal, ctx) && verdict.verdict === 'VERIFIED') {
    const crossResult = await runCrossProviderVerifier(proposal, verdict, ctx);
    verdict.cross_provider_result = crossResult;
    if (!crossResult.skipped) {
      const classification = classifyDisagreement(verdict, crossResult);
      verdict.cross_provider_classification = classification;
      if (classification.action === 'refute_louder') {
        verdict.verdict = 'REFUTED';
        verdict.disagreement_source = 'cross_provider';
      }
    }
  }

  return verdict;
}
