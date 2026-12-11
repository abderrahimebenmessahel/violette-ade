// lib/witness/prose-function-leak.mjs
// Structurally non-LLM reject of function-call syntax leaking into prose.
// Returns { verdict: 'FAIL' | 'PASS', detail }.
//
// Factory round 3 / P6 surfaced a lethal pathology: after a tool-registry
// mismatch (edit_file not in request.tools) the model entered a sticky state
// where it emitted tool calls as PROSE — `<function>edit_file{...}</function>`
// — instead of using the tool_calls channel. Polycode's recovery regex missed
// the no-equals variant, so the prose leaked through. The commitment was
// minted with toolName=null, ground_truth returned PENDING (not FAIL), and
// g_fidelity / rule_compliance had nothing to reject, so verdict came out
// VERIFIED. Canon row 102 is the smoking gun.
//
// This primitive is the structurally-different witness: a pure regex that
// pattern-matches the leak signature and FAILS the commitment, flipping the
// verdict to REFUTED. No LLM involved. The generator cannot hallucinate this
// check.
//
// Matches:
//   <function=NAME>{...}</function>         — legacy variant
//   <function>NAME{...}</function>          — P6 no-equals variant
//
// When a real tool actually fired (toolName != null), this primitive passes.
// The assumption is: if toolName is non-null, the model used the proper
// tool_calls channel; any stray prose in the claim is either commentary
// (acceptable) or was already recovered upstream.

// Matches all three prose-function-call variants (see agentic.mjs for
// canonical names). Args-form OR no-args form. Either pattern is a leak.
const LEAK_RE_ARGS =
  /<function(?:=[\w_-]+>|>[\w_-]+)\s*\{[\s\S]*?\}\s*<\/function>/;
const LEAK_RE_NOARGS =
  /<function(?:=[\w_-]+>|>[\w_-]+)\s*<\/function>/;

function hasLeak(s) {
  return LEAK_RE_ARGS.test(s) || LEAK_RE_NOARGS.test(s);
}

export function proseFunctionLeak({ claim, toolName }) {
  if (toolName) {
    return { verdict: 'PASS', detail: `tool ${toolName} fired; leak check n/a` };
  }
  if (typeof claim !== 'string' || !claim) {
    return { verdict: 'PASS', detail: 'empty claim' };
  }
  if (hasLeak(claim)) {
    return {
      verdict: 'FAIL',
      detail: 'prose-function-call leaked; no tool fired — treat as hallucinated success',
    };
  }
  return { verdict: 'PASS', detail: 'no function-call prose leak' };
}
