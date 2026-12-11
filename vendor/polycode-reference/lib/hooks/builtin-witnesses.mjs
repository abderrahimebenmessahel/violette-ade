// lib/hooks/builtin-witnesses.mjs
// Built-in witness primitives re-registered as PostToolUse hooks.
//
// The 10 existing witness primitives (conservativity, g-fidelity,
// rule-compliance, capability-claim, prose-function-leak, sibling-link-integrity,
// template-inheritance, ground-truth, edit-intent-compliance, identity-gate)
// are re-exposed here as data-defined dispatcher registrations. They run on
// PostToolUse for `task_done | write_file | edit_file` and their REFUTE
// verdict maps to decision:'block' so the dispatcher aggregates uniformly
// with user-registered hooks.
//
// Structurally this is a thin shim: the existing witness() composer is still
// the source of truth (one entry point, one place to add primitives). This
// file just wires it into the event/matcher/handler pipeline so witnesses
// are first-class hooks. User hooks and built-in hooks both feed the same
// dispatcher; exit-code-2-blocks is the uniform convention.

import { witness } from '../witness/index.mjs';

/**
 * Internal handler kind 'builtin-witness'. The dispatcher recognizes this
 * kind and calls the handler directly (no subprocess, no network). The
 * registration is data-shaped to match user hooks: {event, matcher, handler, kind}.
 */
const WITNESS_MATCHER = 'task_done|write_file|edit_file';

export const BUILTIN_HOOK_REGISTRATIONS = Object.freeze([
  {
    event: 'PostToolUse',
    matcher: WITNESS_MATCHER,
    kind: 'builtin-witness',
    name: 'witness.composer',
  },
]);

/**
 * Invoke the witness composer against a PostToolUse payload and return a
 * hook decision. REFUTED → block. VERIFIED / PENDING → allow.
 *
 * Payload shape expected (populated in agentic.mjs when firing PostToolUse):
 *   toolName, toolArgs, toolResult, cwd, packet, canon, intentId, rules,
 *   mtimeBefore, filesTouched, bashMutated, userMessage, claim, substrate
 *
 * Return also carries the primitives map in contextInjection metadata (as
 * JSON) so agentic.mjs can continue to record primitives into the canon row
 * exactly as today.
 *
 * @param {object} payload
 * @returns {Promise<import('./events.mjs').HookDecision & {primitives?: object, verdict?: string}>}
 */
export async function runBuiltinWitnessHandler(payload) {
  const {
    claim, substrate, toolName, toolArgs, toolResult,
    cwd, packet, canon, intentId, rules,
    mtimeBefore, filesTouched, bashMutated, userMessage,
  } = payload || {};

  const verdictResult = await witness({
    claim: claim || '',
    substrate: substrate || (typeof toolResult === 'string' ? toolResult : ''),
    toolName,
    toolArgs,
    toolResult,
    cwd,
    packet,
    canon,
    intentId,
    rules,
    mtimeBefore,
    filesTouched,
    bashMutated,
    userMessage,
  });

  const decision = verdictResult.verdict === 'REFUTED' ? 'block' : 'allow';
  return {
    decision,
    reason: decision === 'block' ? `witness REFUTED: ${firstFailKey(verdictResult.primitives)}` : undefined,
    primitives: verdictResult.primitives,
    verdict: verdictResult.verdict,
  };
}

function firstFailKey(primitives) {
  if (!primitives) return 'unknown';
  for (const [k, v] of Object.entries(primitives)) {
    if (v?.verdict === 'FAIL') return k;
  }
  return 'unknown';
}
