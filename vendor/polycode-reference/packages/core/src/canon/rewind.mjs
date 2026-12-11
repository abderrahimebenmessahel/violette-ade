// packages/core/src/canon/rewind.mjs
// Phase 2 of the v2.0 north star — rewind with continuation. /replay <turn>
// in Phase 1 was read-only; here we let a caller anchor the canonical HEAD
// back to an earlier turn so the next agent turn picks up from THAT state
// instead of the latest row.
//
// Design. We do NOT truncate the canon file. Chain integrity + auditability
// are load-bearing invariants; deleting rows would break verify(). Instead,
// we append a `head_marker` row that carries the row_index we want new turns
// to build on, and we mark every row AFTER that index as `orphaned: true`
// (by emitting one `orphaned_turn` row per subsequent turn). Reconstructors
// (reconstructVfsAt / reconstructUnresolvedAt) are NOT retroactively taught
// to skip orphaned rows — they're asked to replay up to an explicit rowIndex,
// so callers pass the head_marker's target instead. This keeps the pure-
// reducer contract: state at row N only depends on rows 0..N.
//
// listHistorical returns every user_turn row including orphaned ones so the
// REPL can show the user what exists off the main line and potentially jump
// back. (Restoration is just another /replay.)

import { findTurnById } from './replay.mjs';

// Walk the loaded canon and find the row_index of the user_turn matching
// the given prefix. If none match, return null. If the prefix matches a
// non-user_turn row that belongs to a turn, return the turn's user_turn
// row. This mirrors findTurnById's preference order.
function resolveTurnRowIndex(canon, idOrPrefix) {
  const idx = findTurnById(canon, idOrPrefix);
  if (idx == null) return null;
  const rows = _loadAllRows(canon);
  const r = rows[idx];
  if (r && r.type === 'user_turn') return idx;
  // findTurnById already walks back to the user_turn when possible; if it
  // handed us a different row, coerce. This is defense-in-depth.
  const turnId = r && r.payload && r.payload.turn_id;
  if (!turnId) return idx;
  for (let j = idx; j >= 0; j--) {
    const jr = rows[j];
    if (jr.type === 'user_turn' && jr.payload && jr.payload.turn_id === turnId) return j;
  }
  return idx;
}

// Rewind the canon's logical HEAD to the user_turn at or containing
// idOrPrefix. Writes:
//   - one `orphaned_turn` row per user_turn strictly after the target;
//     payload carries the orphaned turn_id, its original row_index, and
//     a pointer to the new head.
//   - a `head_marker` row that declares the new head_row_index.
// Returns { new_head_row_index, orphaned_count, target_turn_id, head_marker_row }.
// Throws if idOrPrefix does not resolve to a turn.
export function rewindToTurn(canon, idOrPrefix) {
  if (!canon || typeof canon.append !== 'function' || typeof canon.size !== 'function') {
    throw new Error('rewindToTurn: canon must expose append() and size()');
  }
  const targetIdx = resolveTurnRowIndex(canon, idOrPrefix);
  if (targetIdx == null) {
    throw new Error(`rewindToTurn: no turn matches "${idOrPrefix}"`);
  }
  const rows = _loadAllRows(canon);
  const targetRow = rows[targetIdx];
  const targetTurnId = (targetRow && targetRow.payload && targetRow.payload.turn_id) || null;

  // Find every subsequent user_turn, skipping ones already flagged orphaned
  // by a prior rewind. Collect them so we can emit orphaned_turn markers.
  const alreadyOrphaned = new Set();
  for (const r of rows) {
    if (r.type === 'orphaned_turn' && r.payload && r.payload.turn_id) {
      alreadyOrphaned.add(r.payload.turn_id);
    }
  }

  const toOrphan = [];
  for (let i = targetIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.type !== 'user_turn') continue;
    const tid = r.payload && r.payload.turn_id;
    if (!tid) continue;
    if (alreadyOrphaned.has(tid)) continue;
    toOrphan.push({ row_index: i, turn_id: tid });
  }

  for (const t of toOrphan) {
    canon.append('orphaned_turn', {
      turn_id: t.turn_id,
      original_row_index: t.row_index,
      new_head_row_index: targetIdx,
      reason: 'rewind',
      ts: new Date().toISOString(),
    });
  }

  const headMarker = canon.append('head_marker', {
    new_head_row_index: targetIdx,
    target_turn_id: targetTurnId,
    orphaned_count: toOrphan.length,
    ts: new Date().toISOString(),
  });

  return {
    new_head_row_index: targetIdx,
    orphaned_count: toOrphan.length,
    target_turn_id: targetTurnId,
    head_marker_row: headMarker,
  };
}

// Return the most recent head_marker row, or null when the canon has never
// been rewound. Used by the REPL to tell the agent loop "build on row N,
// not the canon tail".
export function getHeadMarker(canon) {
  const rows = _loadAllRows(canon);
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].type === 'head_marker') return rows[i];
  }
  return null;
}

// Is the given turn currently orphaned? Checks the most recent
// head_marker: a turn is orphaned if there's an orphaned_turn row for
// its turn_id that has not been superseded. Because a later rewind can
// re-orphan previously-live turns, we walk forward and track the live
// set explicitly.
export function isOrphaned(canon, turnId) {
  const rows = _loadAllRows(canon);
  let currentHead = null;
  const orphanedSet = new Set();
  for (const r of rows) {
    if (r.type === 'orphaned_turn' && r.payload && r.payload.turn_id) {
      orphanedSet.add(r.payload.turn_id);
    } else if (r.type === 'head_marker') {
      currentHead = r.payload && r.payload.new_head_row_index;
    }
  }
  if (currentHead == null) return false;
  return orphanedSet.has(turnId);
}

// List every user_turn in the canon, flagging which ones are orphaned.
// Includes a short summary: user message head, row_index, tool count,
// orphaned flag, and ts. Stable order (chronological).
export function listHistorical(canon) {
  const rows = _loadAllRows(canon);
  const orphanedIds = new Set();
  for (const r of rows) {
    if (r.type === 'orphaned_turn' && r.payload && r.payload.turn_id) {
      orphanedIds.add(r.payload.turn_id);
    }
  }
  const out = [];
  let current = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.type === 'user_turn') {
      if (current) out.push(current);
      current = {
        turn_id: r.payload && r.payload.turn_id,
        row_index: i,
        ts: r.ts,
        user_message: _str(r.payload && r.payload.message),
        orphaned: false,
        tool_count: 0,
        row_hash: r.row_hash,
      };
      if (current.turn_id && orphanedIds.has(current.turn_id)) {
        current.orphaned = true;
      }
    } else if (current && r.type === 'witnessed_commitment' && r.payload && r.payload.tool_name) {
      current.tool_count += 1;
    }
  }
  if (current) out.push(current);
  return out;
}

// Format a listHistorical array into a compact text block. Matches the
// feel of formatTurnList in replay.mjs but adds an orphaned marker.
export function formatHistorical(turns) {
  if (!turns || turns.length === 0) return '(no turns in canon)\n';
  const lines = [];
  lines.push(`historical turns (${turns.length}):`);
  for (const t of turns) {
    const idShort = (t.turn_id || '(no-id)').slice(0, 28).padEnd(28);
    const ts = (t.ts || '').slice(0, 19);
    const msg = _firstLine(t.user_message).slice(0, 64);
    const tools = t.tool_count > 0 ? ` [${t.tool_count}t]` : '';
    const mark = t.orphaned ? ' (orphaned)' : '';
    lines.push(`  ${idShort}  ${ts}  ${msg}${tools}${mark}`);
  }
  return lines.join('\n') + '\n';
}

// ---- internal helpers ----

function _loadAllRows(canon) {
  if (!canon || typeof canon.size !== 'function' || typeof canon.tail !== 'function') {
    return [];
  }
  const n = canon.size();
  return canon.tail(n);
}

function _str(v) { return v == null ? '' : String(v); }

function _firstLine(s) { return String(s || '').split('\n')[0]; }
