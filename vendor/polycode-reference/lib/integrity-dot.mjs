// lib/integrity-dot.mjs
// Integrity-dot glyph. One colored dot per turn, printed after the assistant
// response and before the next prompt. The dot compresses up to 10 witness
// primitive verdicts (or equivalently, the per-commitment verdicts for the
// turn) into one of three user-visible states:
//
//   green  — every witness that ran returned VERIFIED (or PASS). Work held up.
//   yellow — at least one witness is PENDING and none are REFUTED. Partial.
//   red    — at least one witness returned REFUTED (or FAIL). Something
//            was caught.
//
// No dot at all when no witnesses ran (conversational-only turn with zero
// tool calls). The user does not learn witness vocabulary; the dot just says
// "the work verified" / "partial" / "something was caught".
//
// Pure, synchronous. No side effects. No imports. Tolerates both commit-level
// verdicts (VERIFIED / REFUTED / PENDING / SURVIVED / CHALLENGED) and the
// primitive-level shape (PASS / FAIL / PENDING) so the classifier can be fed
// from either witness layer without transformation.

// NO_COLOR convention (https://no-color.org/): when set to any non-empty
// value, terminal output must not emit ANSI color escape codes. Plain labels
// replace the glyph so the signal survives pipes, log captures, and screen
// readers.
function isNoColor() {
  const v = process.env.NO_COLOR;
  return typeof v === 'string' && v.length > 0;
}

// Normalize a verdict string into one of: 'good', 'bad', 'pending', or
// 'unknown'. Accepts both the commitment-level vocabulary (VERIFIED, REFUTED,
// ...) and the primitive-level vocabulary (PASS, FAIL, PENDING). Anything
// unrecognized is 'unknown' and ignored by the classifier.
function normalizeVerdict(v) {
  const s = String(v || '').toUpperCase();
  if (s === 'VERIFIED' || s === 'PASS' || s === 'SURVIVED') return 'good';
  if (s === 'REFUTED' || s === 'FAIL' || s === 'CHALLENGED') return 'bad';
  if (s === 'PENDING') return 'pending';
  return 'unknown';
}

// Given a list of {primitive, verdict} records (or anything shaped similarly
// with a .verdict field), return the dot state: 'green' | 'yellow' | 'red' |
// null. Empty / all-unknown lists return null (no dot).
export function classifyDotState(verdicts) {
  if (!Array.isArray(verdicts) || verdicts.length === 0) return null;
  let hasBad = false;
  let hasPending = false;
  let hasGood = false;
  for (const v of verdicts) {
    const kind = normalizeVerdict(v && v.verdict);
    if (kind === 'bad') hasBad = true;
    else if (kind === 'pending') hasPending = true;
    else if (kind === 'good') hasGood = true;
  }
  if (hasBad) return 'red';
  if (hasPending) return 'yellow';
  if (hasGood) return 'green';
  return null;
}

// Render the dot glyph for a given state. Returns '' for null (caller skips
// printing entirely). When NO_COLOR is set, returns a plain-text label
// instead of the ANSI-colored glyph so pipes and log captures still carry
// the signal.
export function renderDot(state) {
  if (state === null || state === undefined) return '';
  const plain = isNoColor();
  if (state === 'green') return plain ? '[ok]' : '\x1b[32m\u25CF\x1b[0m';
  if (state === 'yellow') return plain ? '[partial]' : '\x1b[33m\u25CF\x1b[0m';
  if (state === 'red') return plain ? '[caught]' : '\x1b[31m\u25CF\x1b[0m';
  return '';
}
