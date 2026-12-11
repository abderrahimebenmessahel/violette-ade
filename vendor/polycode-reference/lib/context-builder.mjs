// lib/context-builder.mjs
// The key invention: build a MINIMAL prompt from structural canon queries.
// The model never sees the full history. It sees only:
//   - Active intent (one row)
//   - Last N user turns within active intent
//   - Last N witnessed commitments within active intent
//   - Current user message
// The size of the resulting prompt is O(1) in the size of the canon, not O(N).
// That is the architectural proof that agents do not need context windows that
// grow with their history. State lives in the canon. The window stays bounded.
//
// This is what lets polycode operate indefinitely on a free 128k model while
// remaining coherent across thousands of prior commitments.

const DEFAULT_N_TURNS = 4;
const DEFAULT_N_COMMITMENTS = 5;
const MAX_TURN_SNIPPET_BYTES = 600;
const MAX_COMMITMENT_SNIPPET_BYTES = 300;

function truncate(str, n) {
  const s = String(str || '');
  if (s.length <= n) return s;
  return s.slice(0, n) + '...';
}

export function buildContext(canon, userMessage, cwd) {
  const intent = canon.activeIntent();
  const intentId = intent?.payload?.intent_id || null;

  const recentIntentRows = intentId ? canon.queryByIntent(intentId, 40) : [];
  const recentTurns = recentIntentRows.filter((r) => r.type === 'user_turn').slice(-DEFAULT_N_TURNS);
  const recentCommits = recentIntentRows.filter((r) => r.type === 'witnessed_commitment').slice(-DEFAULT_N_COMMITMENTS);

  const lines = [];
  lines.push(`[polycode structural canon query, not full history]`);
  lines.push(`working_directory: ${cwd || process.cwd()}`);
  lines.push(`canon_size: ${canon.size()} rows`);
  lines.push(`canon_last_hash: ${canon.lastHash().slice(0, 16)}...`);

  if (intent) {
    lines.push('');
    lines.push(`ACTIVE INTENT (${intent.payload.intent_id}):`);
    lines.push(`  ${truncate(intent.payload.text, 400)}`);
  }

  if (recentTurns.length > 0) {
    lines.push('');
    lines.push(`RECENT USER TURNS within active intent (last ${recentTurns.length}):`);
    for (const r of recentTurns) {
      lines.push(`  - ${truncate(r.payload?.message, MAX_TURN_SNIPPET_BYTES)}`);
    }
  }

  if (recentCommits.length > 0) {
    lines.push('');
    lines.push(`RECENT WITNESSED COMMITMENTS within active intent (last ${recentCommits.length}):`);
    for (const r of recentCommits) {
      const p = r.payload || {};
      const claim = truncate(p.claim, MAX_COMMITMENT_SNIPPET_BYTES);
      const verdict = p.verdict || 'PENDING';
      lines.push(`  [${verdict}] ${claim}`);
    }
  }

  lines.push('');
  lines.push('CURRENT USER MESSAGE:');
  lines.push(userMessage);

  const prompt = lines.join('\n');
  const estimatedTokens = Math.ceil(prompt.length / 4);

  return {
    prompt,
    estimatedTokens,
    intentId,
    nTurns: recentTurns.length,
    nCommits: recentCommits.length,
  };
}
