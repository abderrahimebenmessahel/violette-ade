// packages/core/src/memory/distill.mjs
// Port of lib/memory.mjs into the packaged core. Same signature, same
// semantics — the old lib/memory.mjs remains as a back-compat shim that
// re-exports from here.
//
// Session-end L2 -> L3 memory distillation. Reads verified learning rows
// from the canon, groups them by file or general topic, and produces
// compact memory objects that persist across sessions.
//
// Pure-Node. Zero LLM calls.

const MAX_MEMORIES = 20;
const MAX_SUMMARY_LEN = 280;

// Global dedup across all summaries before any grouping. Previous code
// deduped WITHIN each (file) group but not ACROSS groups -- so a chat
// greeting like "Hi I'm polycode, built by Polylogic AI. The project
// contains many directories" got re-stamped under every file the agent
// later touched, producing 10+ near-identical entries. Normalize trims
// whitespace and lowercases before comparing so near-duplicate phrasings
// collapse.
function normalizeSummary(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.;,!?]+$/g, '');
}

// Chat-reflex phrases that occasionally leak into the learning log even
// after the shouldRecordLearning gate. They are identity / greeting /
// boilerplate -- not anything worth persisting across sessions.
const CHAT_REFLEX_PATTERNS = [
  /^hi\b/i,
  /^hello\b/i,
  /^i'?m polycode/i,
  /polycode,? built by polylogic/i,
  /what can i help you with/i,
  /^no,? i'?m polycode/i,
];

function isChatReflex(summary) {
  const s = String(summary || '').trim();
  return CHAT_REFLEX_PATTERNS.some((re) => re.test(s));
}

export function distillMemory(canon) {
  const learnings = canon.queryByType('learning', 10000);

  // Filter to verified-only learnings that aren't chat reflexes.
  const verified = learnings.filter((r) => {
    if (!r.payload || typeof r.payload.verified_count !== 'number' || r.payload.verified_count <= 0) return false;
    if (isChatReflex(r.payload.summary)) return false;
    return true;
  });

  if (verified.length === 0) return [];

  // Group by first file touched (file_knowledge) or 'general' (project_knowledge).
  // During grouping, dedupe summaries GLOBALLY so the same phrase doesn't show
  // up under five different files.
  const groups = new Map();
  const seenNormalized = new Set();

  for (const row of verified) {
    const p = row.payload;
    const summary = typeof p.summary === 'string' ? p.summary : '';
    const norm = normalizeSummary(summary);
    if (!norm) continue;
    if (seenNormalized.has(norm)) continue;
    seenNormalized.add(norm);

    const files = Array.isArray(p.files_touched) ? p.files_touched : [];
    const key = files.length > 0 ? files[0] : '_general';

    if (!groups.has(key)) {
      groups.set(key, { summaries: [], turnCount: 0, totalVerified: 0 });
    }

    const g = groups.get(key);
    g.summaries.push(summary);
    g.turnCount++;
    g.totalVerified += p.verified_count;
  }

  const memories = [];

  for (const [key, g] of groups) {
    const isFile = key !== '_general';
    const topic = isFile ? key : 'project';
    const kind = isFile ? 'file_knowledge' : 'project_knowledge';

    let summary = g.summaries.join('; ');
    if (summary.length > MAX_SUMMARY_LEN) {
      summary = summary.slice(0, MAX_SUMMARY_LEN - 3) + '...';
    }
    if (summary.length === 0) continue;

    memories.push({
      topic,
      kind,
      summary,
      grounded_in_turns: g.turnCount,
      total_verified: g.totalVerified,
    });
  }

  memories.sort((a, b) => b.total_verified - a.total_verified);
  return memories.slice(0, MAX_MEMORIES);
}

export function loadMemories(canon) {
  return canon.queryByType('memory', 20);
}

export function loadLearnings(canon) {
  const sessionStarts = canon.queryByType('session_start', 10000);
  const lastStart = sessionStarts.length > 0 ? sessionStarts[sessionStarts.length - 1] : null;
  const startIndex = lastStart ? lastStart.row_index : -1;

  const allLearnings = canon.queryByType('learning', 10000);
  return allLearnings.filter((r) => r.row_index > startIndex);
}
