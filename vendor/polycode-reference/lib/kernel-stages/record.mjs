// lib/kernel-stages/record.mjs
// Record stage. Writes turn-shaped events to the hash-chained canon so the
// session log reflects what happened at the kernel level (separate from the
// fine-grained tool commitments that AgenticLoop already writes via
// mintCommitment inside Dispatch).
//
// Four shapes:
//   recordSkip          — CHAT / ASK / REFUSE. The pure-chat reflex already
//                         appends user_turn + agent_response inside
//                         runChatTurn. No kernel-level write avoids double-
//                         logging the same turn.
//   recordFileKnowledge — BUILD.* / DATA. Appends a file_knowledge row
//                         summarizing what the turn produced on disk.
//                         Phase C will use this for Stream 8 project
//                         abstraction (typed artifacts).
//   recordIngestSource  — INGEST. Appends an ingested_source row pointing at
//                         the extracted URL + fetched bytes snapshot.
//                         AgenticLoop also writes an ingest_turn row; this
//                         kernel-level row is the Stream-8 shaped alias.
//   recordImageKnowledge— IMAGE. Appends an image_knowledge row with the
//                         saved path + bytes so downstream tools can
//                         reference the artifact by name.

function canonOf(ctx) {
  return ctx?.canon || null;
}

export async function recordSkip(verified, ctx) {
  // Explicitly record nothing. Upstream dispatch handles canon writes.
  return { recorded: null, reason: 'skipped (inner dispatch owns canon writes)' };
}

export async function recordFileKnowledge(verified, ctx) {
  const canon = canonOf(ctx);
  if (!canon) return { recorded: null, reason: 'no canon in ctx' };
  const dispatched = ctx._dispatched || {};
  const row = canon.append('file_knowledge', {
    substrate: ctx.substrate || 'build',
    verdict: verified?.verdict || 'PENDING',
    tool_calls: dispatched?.toolCalls || [],
    summary: String(dispatched?.completion || '').slice(0, 500),
    ts: new Date().toISOString(),
  });
  return { recorded: row, reason: 'file_knowledge appended' };
}

export async function recordIngestSource(verified, ctx) {
  const canon = canonOf(ctx);
  if (!canon) return { recorded: null, reason: 'no canon in ctx' };
  const dispatched = ctx._dispatched || {};
  const row = canon.append('ingested_source', {
    substrate: 'ingest',
    verdict: verified?.verdict || 'PENDING',
    summary: String(dispatched?.completion || '').slice(0, 500),
    ts: new Date().toISOString(),
  });
  return { recorded: row, reason: 'ingested_source appended' };
}

export async function recordImageKnowledge(verified, ctx) {
  const canon = canonOf(ctx);
  if (!canon) return { recorded: null, reason: 'no canon in ctx' };
  const dispatched = ctx._dispatched || {};
  const img = dispatched?.image || {};
  const row = canon.append('image_knowledge', {
    substrate: 'image',
    verdict: verified?.verdict || 'PENDING',
    path: img.path || null,
    bytes: img.bytes || 0,
    content_type: img.contentType || null,
    source_url: img.sourceUrl || null,
    ts: new Date().toISOString(),
  });
  return { recorded: row, reason: 'image_knowledge appended' };
}
