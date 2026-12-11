// packages/core/src/witness/cross-provider.mjs
// Phase 5D — cross-provider witness plumbing. DORMANT BY DEFAULT.
//
// The single-provider witness (lib/witness/*) runs its primitives inside the
// same provider family that generated the claim. When the proposal's audience
// is 'public' (a deploy artifact, a published paper, a client-facing
// reveal), a second pass routed through a STRUCTURALLY DIFFERENT provider
// family adds independent refutation pressure. Two provider families that
// agree κ=1.000 is evidence (Polybrain Axiom: substrate cannot witness
// itself). Two that disagree is louder than any single-family refutation,
// because the only way the disagreement can be wrong is if BOTH primary and
// cross-provider were wrong in the same direction — structurally unlikely.
//
// AXIOM 8: this module is a pure predicate. It does not touch canon, does
// not mutate the proposal, does not decide redress. It returns a verdict
// envelope the witness/commitment pipeline can read. Canon writes and verdict
// overrides happen in commit/witness.mjs (Phase 4A integration).
//
// Default: OFF. Every existing code path gets `audience === undefined`
// (treated as non-public) and `ctx.crossProviderEnabled === false`
// (settings default). Phase 6 or 2.1 flips the default for public-audience
// turns. This phase ships plumbing only.

import { loadAnthropicKeys } from '../../../../lib/inference-router.mjs';

// Structural families. Two providers are "structurally different" iff they
// do not share a family. The generator family is inferred from the model
// name string (best-effort; we never guess beyond these prefixes).
//
// We deliberately keep this table small: the point is refutation pressure,
// not exhaustive coverage. Adding a family is one row.
const FAMILIES = Object.freeze({
  groq: { name: 'groq', prefixes: ['llama', 'mixtral', 'moonshot', 'kimi', 'gpt-oss'] },
  anthropic: { name: 'anthropic', prefixes: ['claude'] },
  openai: { name: 'openai', prefixes: ['gpt-4', 'gpt-3.5', 'gpt-5', 'o1', 'o3'] },
  google: { name: 'google', prefixes: ['gemini'] },
  deepseek: { name: 'deepseek', prefixes: ['deepseek'] },
});

// Preferred verifier family ordering by primary family. The verifier MUST
// come from a different family. Order inside each list is the first-available
// preference: we walk the list, pick the first with a loadable API key.
const VERIFIER_PREFERENCE = Object.freeze({
  groq: ['openai', 'google', 'deepseek', 'anthropic'],
  anthropic: ['openai', 'google', 'deepseek'],
  openai: ['anthropic', 'google', 'deepseek'],
  google: ['anthropic', 'openai', 'deepseek'],
  deepseek: ['anthropic', 'openai', 'google'],
});

// inferFamily maps a model name string to one of the five families above, or
// null if the model name is unknown. Case-insensitive prefix match.
export function inferFamily(modelName) {
  if (!modelName || typeof modelName !== 'string') return null;
  const n = modelName.toLowerCase();
  for (const fam of Object.values(FAMILIES)) {
    for (const p of fam.prefixes) {
      if (n.includes(p)) return fam.name;
    }
  }
  return null;
}

// pickVerifierFamily returns the first family from the preference list that
// has a loadable key. Returns null if nothing is available.
export function pickVerifierFamily(primaryFamily, keyProbe = defaultKeyProbe) {
  const prefs = VERIFIER_PREFERENCE[primaryFamily] || [];
  for (const fam of prefs) {
    if (keyProbe(fam)) return fam;
  }
  return null;
}

// defaultKeyProbe: check whether the given family has an API key loadable
// from the environment or the polycode secrets file. Anthropic goes through
// the existing loader; the others check process.env directly. A missing key
// is a soft signal — we skip that family, we do not block.
export function defaultKeyProbe(family) {
  if (family === 'anthropic') return loadAnthropicKeys().length > 0;
  if (family === 'openai') return !!process.env.OPENAI_API_KEY;
  if (family === 'google') return !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
  if (family === 'deepseek') return !!process.env.DEEPSEEK_API_KEY;
  if (family === 'groq') return !!process.env.GROQ_API_KEY;
  return false;
}

// isCrossProviderNeeded is the only predicate commit/witness.mjs calls on
// the hot path. Gated on BOTH the proposal audience AND the settings flag
// so the default stays unchanged until both conditions are intentionally
// set by a caller (Phase 6 for audience, managed settings for flag).
export function isCrossProviderNeeded(proposal, ctx = {}) {
  if (!proposal || proposal.type !== 'proposal') return false;
  if (proposal.audience !== 'public') return false;
  if (!ctx || ctx.crossProviderEnabled !== true) return false;
  return true;
}

// runCrossProviderVerifier dispatches the second verification pass. This
// module does not ship with a live provider adapter — Phase 6 will wire
// real HTTP calls. For plumbing + tests, callers inject a verifier function
// via ctx.verifier; if absent and no key is loadable, we return a skipped
// envelope so the pipeline keeps moving.
//
// Contract of ctx.verifier (test + Phase 6 adapter both honor it):
//   async ({ proposal, primaryVerdict, family }) =>
//     { agree: boolean, reason: string, verifier_model: string }
export async function runCrossProviderVerifier(proposal, primaryVerdict, ctx = {}) {
  const primaryFamily = inferFamily(ctx.primaryModel) || ctx.primaryFamily || 'groq';
  const keyProbe = ctx.keyProbe || defaultKeyProbe;
  const verifierFamily = ctx.verifierFamily || pickVerifierFamily(primaryFamily, keyProbe);

  if (!verifierFamily) {
    return {
      type: 'cross_provider_result',
      skipped: true,
      reason: 'no_cross_provider_key',
      verifier_provider: null,
      verifier_model: null,
    };
  }

  // The real verifier adapter is injected by ctx.verifier. Phase 6 wires
  // an HTTP adapter; Phase 5D tests inject a deterministic mock. We do NOT
  // fall back to a silent "agree" default — that would defeat the point.
  if (typeof ctx.verifier !== 'function') {
    return {
      type: 'cross_provider_result',
      skipped: true,
      reason: 'no_verifier_adapter',
      verifier_provider: verifierFamily,
      verifier_model: null,
    };
  }

  const verdict = await ctx.verifier({
    proposal,
    primaryVerdict,
    family: verifierFamily,
  });

  return {
    type: 'cross_provider_result',
    skipped: false,
    verifier_provider: verifierFamily,
    verifier_model: verdict?.verifier_model || `${verifierFamily}-unspecified`,
    agree: verdict?.agree === true,
    reason: typeof verdict?.reason === 'string' ? verdict.reason : '',
  };
}

// classifyDisagreement encodes how loudly a cross-provider dissent fires.
// The primary verdict + the cross verdict together determine the action:
//   primary VERIFIED, cross AGREE          -> no action (no row written
//                                             by this fn; caller still
//                                             writes cross_provider_verdict).
//   primary VERIFIED, cross DISAGREE       -> refute_louder
//   primary REFUTED, cross AGREE           -> flag_only (cross confirms)
//   primary REFUTED, cross DISAGREE        -> ignore (primary already
//                                             refuted; cross dissent does
//                                             not un-refute on this path).
// severity is a short string the UI can render without a lookup table.
export function classifyDisagreement(primaryVerdict, crossResult) {
  if (!crossResult || crossResult.skipped) {
    return { action: 'ignore', severity: 'none', reason: 'cross_skipped' };
  }
  const primary = primaryVerdict?.verdict;
  const agree = crossResult.agree === true;

  if (primary === 'VERIFIED' && !agree) {
    return { action: 'refute_louder', severity: 'high', reason: 'cross_dissent_on_verified' };
  }
  if (primary === 'VERIFIED' && agree) {
    return { action: 'ignore', severity: 'none', reason: 'cross_agreed' };
  }
  if (primary === 'REFUTED' && !agree) {
    // Primary refuted, cross thinks it's fine. Surface it, don't un-refute.
    return { action: 'flag_only', severity: 'low', reason: 'cross_dissent_on_refuted' };
  }
  // primary REFUTED + cross REFUTED: both agree it's broken. Flag the
  // compounding but the redress path is already live from the primary.
  return { action: 'flag_only', severity: 'medium', reason: 'both_refuted' };
}
