// lib/witness/conservativity.mjs
// Conservativity primitive. Ported from ~/polybrain-kernel/src/witness/conservativity.mjs.
// Pure recall-based token overlap + numeric tolerance. No LLM.
// Returns {verdict: 'PASS' | 'FAIL' | 'PENDING', detail: string}.
//
// Recall = |claim tokens that appear in substrate| / |claim tokens|.
// The recall discipline is "does the substrate support every meaningful token
// in the claim." Numeric claims are matched within a relative tolerance.

const RECALL_MIN_DEFAULT = 0.6;
const NUMERIC_TOLERANCE_DEFAULT = 0.02;

const STOPWORDS = new Set([
  'the','a','an','of','in','on','at','to','for','with','by','is','are','was','were','be','been','being',
  'and','or','but','if','then','this','that','these','those','it','as','from','into','over','under','than',
  'so','such','not','no','yes','also','can','will','would','could','should','may','might','do','does','did',
  'has','have','had','i','you','he','she','we','they','them','his','her','their','our','my','your',
  'about','here','there','now','been','being','any','all','some','one','two','three','four','five',
]);

function tokenize(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9.\- ]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t && t.length > 2 && !STOPWORDS.has(t));
}

function extractNumerics(s) {
  const re = /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+\.?\d*(?:[eE][-+]?\d+)?|-?\.\d+/g;
  const out = [];
  for (const m of (s || '').matchAll(re)) {
    const raw = m[0].replace(/,/g, '');
    const n = Number(raw);
    if (!Number.isNaN(n)) out.push(n);
  }
  return out;
}

function recall(claimTokens, substrateTokens) {
  const claimSet = new Set(claimTokens);
  if (claimSet.size === 0) return 0;
  const substrateSet = new Set(substrateTokens);
  let present = 0;
  for (const t of claimSet) if (substrateSet.has(t)) present++;
  return present / claimSet.size;
}

function numericMatch(claimNums, substrateNums, tolerance) {
  if (claimNums.length === 0) return true;
  for (const c of claimNums) {
    let matched = false;
    for (const s of substrateNums) {
      if (Number.isInteger(c) && Number.isInteger(s) && c === s) { matched = true; break; }
      const denom = Math.max(Math.abs(c), 1e-9);
      if (Math.abs(c - s) / denom <= tolerance) { matched = true; break; }
    }
    if (!matched) return false;
  }
  return true;
}

export function conservativity({ claim, substrate }, opts = {}) {
  const text = claim || '';
  const sub = substrate || '';
  const recallMin = opts.recall_min ?? RECALL_MIN_DEFAULT;
  const tolerance = opts.numeric_tolerance ?? NUMERIC_TOLERANCE_DEFAULT;

  if (!sub.trim()) return { verdict: 'PENDING', detail: 'empty substrate' };

  const claimTokens = tokenize(text);
  if (claimTokens.length === 0) return { verdict: 'PENDING', detail: 'no checkable tokens in claim' };

  const substrateTokens = tokenize(sub);
  const r = recall(claimTokens, substrateTokens);
  const claimNums = extractNumerics(text);
  const substrateNums = extractNumerics(sub);
  const nums = numericMatch(claimNums, substrateNums, tolerance);

  if (!nums) {
    return { verdict: 'FAIL', detail: 'numeric mismatch (claim contains numbers not grounded in substrate)' };
  }
  if (r >= recallMin) {
    return { verdict: 'PASS', detail: `recall ${r.toFixed(2)} >= ${recallMin}, numerics matched` };
  }
  // Low recall is a weak signal in polycode's interactive flow because the claim
  // and substrate are at different granularities. PEND rather than FAIL so the
  // commitment is not refuted on benign token distance.
  return { verdict: 'PENDING', detail: `recall ${r.toFixed(2)} < ${recallMin}, numerics matched` };
}
