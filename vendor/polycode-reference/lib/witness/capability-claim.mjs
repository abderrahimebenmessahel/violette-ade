// lib/witness/capability-claim.mjs
// Refutes task_done summaries that assert external state (server running,
// deployed to URL, ran command, installed package, pushed to git, etc.)
// without a corresponding bash / fetch_url / web_search / deploy tool
// call this turn.
//
// Live-witnessed 2026-04-17: polycode said "A Next.js development server
// is already running locally on port 3456" without ever firing bash. The
// user believed it and was confused when localhost was dead. Pure
// hallucination of external-world state.
//
// Structural check, pure regex, no LLM. filesTouched + bashMutated are
// passed through from the agent loop (same threading as v1.4.2 task_done
// mutation-claim check).

// Patterns that assert external state changed or exists. These are SHAPES
// the model uses to claim it did something in the real world beyond the
// workspace. Each requires an action-tool (bash, fetch_url, web_search,
// deploy) to be VALID.
// Patterns that assert external state changed or exists. Tolerates
// adverbs between subject and verb ("server is already running").
const EXTERNAL_CLAIM_RE = new RegExp(
  [
    '\\b(?:(?:dev\\s+)?server|localhost|app)\\s+(?:is\\s+)?(?:\\w+\\s+)?(?:running|started|up|live|listening|spawned|launched)\\b',
    '\\brunning\\s+(?:on|at)\\s+(?:port|localhost|http)',
    'deployed\\s+to\\b',
    'published\\s+to\\b',
    'live\\s+at\\s+https?:',
    'pushed\\s+to\\s+(?:github|gitlab|main|remote|origin)',
    'committed\\s+to\\s+(?:main|master)',
    'installed\\s+(?:the\\s+)?(?:package|dependency|npm)',
    'i\\s+ran\\s+(?:the\\s+)?(?:command|script|test)',
    'i\\s+(?:started|spawned|launched|booted)\\s+(?:the\\s+)?(?:server|process|app|dev)',
  ].join('|'),
  'i',
);

// Hedge words — if the claim is advice / future / conditional, skip. "You
// should deploy to Vercel" should not refute. "I deployed to Vercel"
// should.
const HEDGE_RE =
  /\b(?:might|may|could|should|would|will|want(?:\s+to)?|consider(?:ing)?|recommend(?:ing|ed)?|suggest(?:ing|ed)?|you\s+can|you\s+could|try(?:ing)?|if\s+you|when\s+you|to\s+run|to\s+deploy|to\s+start|let's|let\s+me\s+know|plan\s+to)\b/i;

export function capabilityClaim({ toolName, toolArgs, toolResult, filesTouched, bashMutated }) {
  if (toolName !== 'task_done') {
    return { verdict: 'PASS', detail: 'n/a — only checked at task_done' };
  }
  const summary = String(toolArgs?.summary ?? toolResult ?? '');
  if (!summary) return { verdict: 'PASS', detail: 'empty summary' };

  // Skip if the claim is hedged / future-tense / advice.
  if (HEDGE_RE.test(summary)) {
    return { verdict: 'PASS', detail: 'summary is advisory/future, not a claim' };
  }

  if (!EXTERNAL_CLAIM_RE.test(summary)) {
    return { verdict: 'PASS', detail: 'no external-state claim' };
  }

  // Claim is made; did a backing action fire?
  // We accept bash (any bash that ran this turn) OR filesTouched (if the
  // claim is about a file artifact that got written). We're conservative:
  // server/deploy claims specifically REQUIRE bash since no file write
  // can spawn a server.
  const serverClaim = /\b(?:(?:dev\s+)?server|localhost|app)\s+(?:is\s+)?(?:\w+\s+)?(?:running|started|up|live|listening|spawned|launched)\b/i.test(summary);
  const deployClaim = /\bdeployed\s+to\b|\bpublished\s+to\b|\blive\s+at\s+https?:/i.test(summary);
  const installClaim = /\binstalled\s+(?:the\s+)?(?:package|dependency|npm)\b/i.test(summary);
  const commitClaim = /\bpushed\s+to\b|\bcommitted\s+to\s+main\b/i.test(summary);

  if ((serverClaim || deployClaim || installClaim || commitClaim) && !bashMutated) {
    return {
      verdict: 'FAIL',
      detail:
        'task_done claims external state changed ("' +
        summary.slice(0, 120).replace(/\s+/g, ' ').trim() +
        '") but no bash / action tool was fired this turn — hallucinated external state',
    };
  }

  // Generic external claim with some action backing — allow.
  return { verdict: 'PASS', detail: 'external claim backed by action tool' };
}
