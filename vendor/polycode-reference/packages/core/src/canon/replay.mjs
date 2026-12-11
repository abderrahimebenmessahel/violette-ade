// lib/replay.mjs
// Canon replay — phase 1 (read-only). Walks a loaded canon chain to find a
// turn by id-or-prefix and reconstruct the state of the world as of that
// turn: which file writes had landed, what the active intent was, which
// tool calls fired in the same turn, and the user + agent messages that
// bracketed it. Pure deterministic logic over canon rows; no network, no
// disk writes, no mutation of the canon argument.
//
// Turn rows. runTurn() and runChatTurn() append a user_turn row (payload
// carries turn_id), then follow it with witnessed_commitment rows that
// carry the same turn_id in their payload, then close with an
// agent_response row. A turn_id therefore identifies an ordered slice of
// rows in the canon; the first row in that slice is the user_turn.
//
// File events. Tool calls land in witnessed_commitment rows. The three
// tool_names that mutate the VFS are write_file, edit_file, and
// delete_file; their tool_args carry { path, content | old_string/new_string | -- }.
// generate_image writes an image to disk; tool_args.path carries the
// filename (falls back to a heuristic pull from the result snippet).
//
// Hash prefix matching. findTurnById accepts a full turn_id, a prefix of a
// turn_id (>=4 chars), or a row_hash prefix (>=4 chars). Ambiguity prefers
// turn_id matches over row_hash matches so the common CLI flow ("give me
// a turn I saw printed") resolves unambiguously.

import { getActiveIntent, getPrimaryFrame } from './intent.mjs';

// Re-exported so callers that already reach into replay.mjs can still access
// the DAG-aware active/primary helpers with the spec'd signature
// (canon, rowIndex). Actual implementations live in intent.mjs so the
// barrel doesn't trip over duplicate star-exports.
export { getActiveIntent, getPrimaryFrame };

const MIN_PREFIX_LEN = 4;

// Walk the loaded canon rows looking for a turn that matches the supplied
// id-or-prefix. Returns the row_index of the user_turn row (the START of
// the turn's slice in the canon) on match, or null on miss.
export function findTurnById(canon, idOrPrefix) {
  if (!idOrPrefix || typeof idOrPrefix !== 'string') return null;
  const needle = idOrPrefix.trim();
  if (needle.length < MIN_PREFIX_LEN) return null;

  const rows = _loadAllRows(canon);

  // Pass 1: exact turn_id on a user_turn row, then exact turn_id anywhere.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.type === 'user_turn' && r.payload && r.payload.turn_id === needle) {
      return i;
    }
  }

  // Pass 2: turn_id prefix on a user_turn row.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.type === 'user_turn' && r.payload && typeof r.payload.turn_id === 'string') {
      if (r.payload.turn_id.startsWith(needle)) return i;
    }
  }

  // Pass 3: turn_id prefix on ANY row (e.g., user typed a turn_id they saw
  // on an agent_response). Resolve to the matching user_turn row.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const t = r.payload && r.payload.turn_id;
    if (typeof t === 'string' && t.startsWith(needle)) {
      // Found a row inside a turn. Walk backward to locate the user_turn.
      for (let j = i; j >= 0; j--) {
        const jr = rows[j];
        if (jr.type === 'user_turn' && jr.payload && jr.payload.turn_id === t) {
          return j;
        }
      }
      return i; // fallback: the row itself, even if no user_turn upstream
    }
  }

  // Pass 4: row_hash prefix.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (typeof r.row_hash === 'string' && r.row_hash.startsWith(needle)) {
      // Prefer returning the user_turn of whatever turn this row belongs to.
      const t = r.payload && r.payload.turn_id;
      if (typeof t === 'string') {
        for (let j = i; j >= 0; j--) {
          const jr = rows[j];
          if (jr.type === 'user_turn' && jr.payload && jr.payload.turn_id === t) {
            return j;
          }
        }
      }
      return i;
    }
  }

  return null;
}

// Replay the VFS by walking forward from row 0 to rowIndex (inclusive),
// applying every file event we see on the way. Returns a Map whose keys
// are repo-relative paths (the path string the tool call used) and whose
// values are either a string (file contents) or an { imageRef } sentinel
// for generated-image artifacts (we do not store the bytes in the canon).
export function reconstructVfsAt(canon, rowIndex) {
  const rows = _loadAllRows(canon);
  if (rowIndex == null || rowIndex < 0) return new Map();
  const upTo = Math.min(rowIndex, rows.length - 1);
  const vfs = new Map();

  for (let i = 0; i <= upTo; i++) {
    const r = rows[i];
    if (r.type !== 'witnessed_commitment') continue;
    const p = r.payload || {};
    if (_isErrorSnippet(p.tool_result_snippet)) continue;

    const name = p.tool_name;
    const args = p.tool_args || {};

    if (name === 'write_file') {
      const path = _str(args.path);
      if (!path) continue;
      vfs.set(path, _str(args.content));
    } else if (name === 'edit_file') {
      const path = _str(args.path);
      if (!path) continue;
      const existing = vfs.get(path);
      const oldStr = _str(args.old_string);
      const newStr = _str(args.new_string);
      if (typeof existing === 'string' && oldStr && existing.includes(oldStr)) {
        vfs.set(path, existing.replace(oldStr, newStr));
      } else {
        // We never saw a preceding write_file in this canon, so the file
        // lived on disk before the first logged turn. We cannot reconstruct
        // its pre-edit content from the canon alone. Record the path with
        // a sentinel so snapshot output still reflects that the file was
        // edited at this point in time.
        vfs.set(path, existing == null
          ? { unknownBaseline: true, edits: 1, lastTool: 'edit_file' }
          : existing);
      }
    } else if (name === 'delete_file') {
      const path = _str(args.path);
      if (!path) continue;
      vfs.delete(path);
    } else if (name === 'generate_image') {
      // Image tool stashes a file under cwd. The exact filename is printed
      // in the result snippet ("saved to <name>"); fall back to args.path
      // if present.
      const fromArgs = _str(args.path);
      const fromSnippet = _extractSavedPath(p.tool_result_snippet);
      const path = fromArgs || fromSnippet;
      if (!path) continue;
      vfs.set(path, { imageRef: true, prompt: _str(args.prompt) });
    }
  }

  return vfs;
}

// Compose the full snapshot for a turn. Walks the rows inside this turn's
// slice (user_turn -> next user_turn | agent_response close) to surface
// the user message, the tool calls fired during the turn, and the agent's
// final response. Calls reconstructVfsAt for VFS state.
export function snapshotAt(canon, rowIndex) {
  const rows = _loadAllRows(canon);
  if (rowIndex == null || rowIndex < 0 || rowIndex >= rows.length) {
    return null;
  }

  const head = rows[rowIndex];
  // Resolve the turn_id. If we were handed a non-user_turn row (e.g., a row
  // matched by row_hash prefix), dig it out.
  const turnId = _turnIdFor(head);

  // Find the slice. Start at the user_turn for this turn_id if we can, else
  // at rowIndex. End at the row before the next user_turn (or the last row).
  let sliceStart = rowIndex;
  if (turnId) {
    for (let j = rowIndex; j >= 0; j--) {
      const jr = rows[j];
      if (jr.type === 'user_turn' && jr.payload && jr.payload.turn_id === turnId) {
        sliceStart = j;
        break;
      }
    }
  }
  let sliceEnd = rows.length - 1;
  for (let j = sliceStart + 1; j < rows.length; j++) {
    if (rows[j].type === 'user_turn') {
      sliceEnd = j - 1;
      break;
    }
  }

  const sliceRows = rows.slice(sliceStart, sliceEnd + 1);

  // Find the user message. The user_turn row at sliceStart carries it.
  const userTurnRow = sliceRows.find((r) => r.type === 'user_turn') || head;
  const userMessage = _str(userTurnRow.payload && userTurnRow.payload.message);
  const timestamp = userTurnRow.ts || head.ts || null;
  const resolvedTurnId = turnId || (userTurnRow.payload && userTurnRow.payload.turn_id) || null;

  // Find the agent response. Prefer an explicit agent_response row. Fall
  // back to the task_done summary captured in a witnessed_commitment.
  let agentResponse = '';
  const agentRow = sliceRows.find((r) => r.type === 'agent_response');
  if (agentRow) {
    agentResponse = _str(agentRow.payload && agentRow.payload.message);
  } else {
    const taskDone = sliceRows.find((r) =>
      r.type === 'witnessed_commitment' &&
      r.payload &&
      r.payload.tool_name === 'task_done'
    );
    if (taskDone) {
      agentResponse = _str(taskDone.payload.tool_result_snippet || taskDone.payload.claim);
    }
  }

  // Gather the tool calls in this turn. Include task_done so the reader
  // sees exactly what closed the turn.
  const toolCallsInThisTurn = [];
  for (const r of sliceRows) {
    if (r.type !== 'witnessed_commitment') continue;
    const p = r.payload || {};
    if (!p.tool_name) continue;
    toolCallsInThisTurn.push({
      name: p.tool_name,
      args: p.tool_args || {},
      verdict: p.verdict || 'PENDING',
      result_snippet: _str(p.tool_result_snippet).slice(0, 400),
    });
  }

  // Active intent at this turn. Walk backward from the user_turn row for
  // the most recent user_intent with the matching intent_id; if not found,
  // fall back to the last user_intent row before this slice.
  const intentId = userTurnRow.payload && userTurnRow.payload.intent_id;
  let activeIntent = null;
  if (intentId) {
    for (let j = sliceStart; j >= 0; j--) {
      const jr = rows[j];
      if (jr.type === 'user_intent' && jr.payload && jr.payload.intent_id === intentId) {
        activeIntent = _str(jr.payload.text);
        break;
      }
    }
  }
  if (!activeIntent) {
    for (let j = sliceStart; j >= 0; j--) {
      const jr = rows[j];
      if (jr.type === 'user_intent') {
        activeIntent = _str(jr.payload && jr.payload.text);
        break;
      }
    }
  }

  // v2 DAG-aware active/primary at this row. Derived from intent_type +
  // status events up to and including sliceStart. getActiveIntent may differ
  // from the legacy activeIntent (text) above when a tangent is currently
  // active — in that case activeIntent tracks the user_turn's intent_id and
  // primaryIntent carries the paused primary.
  const dagActive = getActiveIntent(canon, sliceStart);
  const dagPrimary = getPrimaryFrame(canon, sliceStart);
  const primaryIntent = dagPrimary ? _str(dagPrimary.text) : null;

  const vfs = reconstructVfsAt(canon, sliceEnd);

  return {
    turnId: resolvedTurnId,
    rowIndex: sliceStart,
    sliceStart,
    sliceEnd,
    timestamp,
    userMessage,
    agentResponse,
    vfs,
    activeIntent,
    primaryIntent,
    activeIntentNode: dagActive,
    primaryIntentNode: dagPrimary,
    toolCallsInThisTurn,
    rowHash: userTurnRow.row_hash || head.row_hash || null,
  };
}

// List the N most recent turns in the canon with small per-turn summaries.
// Useful for /log or --list output. Walks forward once; each user_turn
// opens a turn, each subsequent user_turn closes it.
export function listRecentTurns(canon, limit = 20) {
  const rows = _loadAllRows(canon);
  const turns = [];
  let current = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.type === 'user_turn') {
      if (current) {
        _finalizeTurn(current, rows);
        turns.push(current);
      }
      current = {
        turn_id: r.payload && r.payload.turn_id,
        row_index: i,
        ts: r.ts,
        user_message: _str(r.payload && r.payload.message),
        row_hash: r.row_hash,
        tool_count: 0,
        tools: [],
        agent_snippet: '',
      };
    } else if (current) {
      if (r.type === 'witnessed_commitment' && r.payload && r.payload.tool_name) {
        current.tool_count += 1;
        if (current.tools.length < 6) current.tools.push(r.payload.tool_name);
      } else if (r.type === 'agent_response' && r.payload && r.payload.message) {
        current.agent_snippet = _str(r.payload.message).slice(0, 140);
      }
    }
  }
  if (current) {
    _finalizeTurn(current, rows);
    turns.push(current);
  }
  return turns.slice(-limit);
}

// Format a snapshot as a plain-text block. Deterministic; no colors. Both
// the /replay slash command and the polycode-replay script call this so
// their output matches byte-for-byte in the non-colored path.
export function formatSnapshot(snap) {
  if (!snap) return 'no snapshot\n';
  const lines = [];
  const turnLabel = snap.turnId || '(unknown)';
  lines.push(`-- Turn ${turnLabel} --`);
  lines.push(`timestamp: ${snap.timestamp || '(unknown)'}`);
  lines.push(`active intent: ${snap.activeIntent || '(none)'}`);
  lines.push('');
  lines.push('user:');
  for (const l of _indentLines(snap.userMessage || '(empty)', '  ')) lines.push(l);
  lines.push('');
  lines.push('polycode:');
  for (const l of _indentLines(snap.agentResponse || '(no response captured)', '  ')) lines.push(l);
  lines.push('');
  const toolCount = snap.toolCallsInThisTurn.length;
  lines.push(`tool calls in this turn (${toolCount}):`);
  if (toolCount === 0) {
    lines.push('  (none)');
  } else {
    for (const tc of snap.toolCallsInThisTurn) {
      const marker = tc.verdict === 'REFUTED' ? 'x' : 'ok';
      const arg = _toolArgHint(tc.name, tc.args);
      const suffix = arg ? ` ${arg}` : '';
      lines.push(`  ${marker} ${tc.name}${suffix}`);
    }
  }
  lines.push('');
  const vfsEntries = Array.from(snap.vfs.entries());
  lines.push(`VFS state at this turn (${vfsEntries.length} file${vfsEntries.length === 1 ? '' : 's'}):`);
  if (vfsEntries.length === 0) {
    lines.push('  (empty)');
  } else {
    const MAX_VFS_PRINTED = 25;
    const sorted = vfsEntries.slice().sort(([a], [b]) => a.localeCompare(b));
    for (const [path, content] of sorted.slice(0, MAX_VFS_PRINTED)) {
      if (content && typeof content === 'object' && content.imageRef) {
        lines.push(`  ${path} (image ref)`);
      } else if (content && typeof content === 'object' && content.unknownBaseline) {
        lines.push(`  ${path} (edited; pre-edit content not in canon)`);
      } else if (typeof content === 'string') {
        lines.push(`  ${path} (${_bytes(content)} bytes)`);
      } else {
        lines.push(`  ${path}`);
      }
    }
    if (sorted.length > MAX_VFS_PRINTED) {
      lines.push(`  ... ${sorted.length - MAX_VFS_PRINTED} more`);
    }
  }
  lines.push('');
  lines.push('(phase 1 is read-only. phases 2-5 add rewind + branch + web UI — see memory north_star_canon_time_travel.md)');
  return lines.join('\n') + '\n';
}

// Format a recent-turn listing. Used by /log-style callers and the
// --list flag on the standalone script. Deterministic plain text.
export function formatTurnList(turns) {
  if (!turns || turns.length === 0) {
    return '(no turns in canon)\n';
  }
  const lines = [];
  lines.push(`recent turns (${turns.length}):`);
  for (const t of turns) {
    const idShort = (t.turn_id || '(no-id)').slice(0, 28).padEnd(28);
    const ts = (t.ts || '').slice(0, 19);
    const msg = _firstLine(t.user_message).slice(0, 72);
    const tools = t.tool_count > 0 ? `  [${t.tool_count} tool${t.tool_count === 1 ? '' : 's'}]` : '';
    lines.push(`  ${idShort}  ${ts}  ${msg}${tools}`);
  }
  return lines.join('\n') + '\n';
}

// ---- internal helpers ----

function _indentLines(text, pad) {
  const str = String(text || '');
  const lines = str.split('\n');
  if (lines.length === 1 && lines[0] === '') return [pad + '(empty)'];
  return lines.map((l) => pad + l);
}

function _toolArgHint(name, args) {
  const a = args || {};
  if (name === 'read_file' || name === 'write_file' || name === 'edit_file' || name === 'delete_file') {
    return _str(a.path);
  }
  if (name === 'bash') return _str(a.command).slice(0, 80);
  if (name === 'generate_image') return `(prompt: ${_str(a.prompt).slice(0, 60)})`;
  if (name === 'fetch_url' || name === 'describe_image') return _str(a.url);
  if (name === 'web_search') return _str(a.query).slice(0, 60);
  if (name === 'grep') return _str(a.pattern).slice(0, 60);
  if (name === 'glob') return _str(a.pattern).slice(0, 60);
  if (name === 'preview') return _str(a.filename);
  if (name === 'task_done') return '';
  return '';
}

function _bytes(s) {
  return Buffer.byteLength(String(s), 'utf8');
}

function _firstLine(s) {
  return String(s || '').split('\n')[0];
}

function _finalizeTurn(turn /* , rows */) {
  // Right now this is a placeholder for future enrichment (e.g., duration
  // from next user_turn ts). Kept isolated so callers stay simple.
  return turn;
}

function _loadAllRows(canon) {
  // Canon exposes size() + tail(n); to get everything we call tail with a
  // huge limit so this function works against whatever canon-shaped object
  // the caller passes in. createCanon loads prior session files already,
  // so tail walks both history and the current file.
  if (!canon || typeof canon.size !== 'function' || typeof canon.tail !== 'function') {
    return [];
  }
  const n = canon.size();
  return canon.tail(n);
}

function _turnIdFor(row) {
  if (!row || !row.payload) return null;
  if (typeof row.payload.turn_id === 'string') return row.payload.turn_id;
  return null;
}

function _str(v) {
  return v == null ? '' : String(v);
}

function _isErrorSnippet(snippet) {
  if (!snippet || typeof snippet !== 'string') return false;
  const head = snippet.slice(0, 64).toLowerCase();
  return head.startsWith('error:') || head.includes('old_string not found');
}

function _extractSavedPath(snippet) {
  if (!snippet || typeof snippet !== 'string') return '';
  const m = snippet.match(/saved to ([A-Za-z0-9._\-/\\]+)/);
  return m ? m[1] : '';
}
