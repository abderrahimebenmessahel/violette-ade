// packages/core/src/canon/unresolved.mjs
// Unresolved ledger — L2 substrate shift from POLYCODE_V2_SPEC §3.1.
//
// First-class canon state for open decisions, artifacts, and checkpoints.
// An unresolved_object row opens an item; a resolution_event row closes it.
// The Verify stage consults hasOpenBlockers() before letting task_done pass;
// any checkpoint or blocking: true decision that remains status === 'open'
// refutes task_done with a block_reason envelope so the agent has to address
// the open item in the next turn instead of invisibly proceeding.
//
// Object keys are stable ids the caller mints (e.g., 'deploy_target',
// 'color_palette_choice', 'user_confirmed_menu_items'). Categories:
//   decision   — a choice between options, default non-blocking
//   artifact   — a file or asset that must exist, blocking if flagged
//   checkpoint — a required user confirmation, always blocking
//
// Status machine:
//   open        → awaiting action
//   hypothesized → agent inferred without user confirmation
//   confirmed   → user said yes / evidence received
//   denied      → user said no
//   deferred    → punted to later
//
// Certainty layer (see commitment.mjs) is carried on the object itself so
// replay at any row_index reflects what the agent actually knew about the
// source of the claim at that point in time.
//
// No side effects beyond canon.append; pure replay through reconstructUnresolvedAt.

const VALID_CATEGORIES = new Set(['decision', 'artifact', 'checkpoint']);
const VALID_STATUSES = new Set(['open', 'hypothesized', 'confirmed', 'denied', 'deferred']);
const VALID_CERTAINTY = new Set(['USER_SAID', 'HYPOTHESIZED', 'ASSUMED', 'UNKNOWN']);

// Build a typed unresolved-object shape. Caller passes the stable key,
// category, the available options (empty array is fine for checkpoints),
// and the certainty_layer for the claim that spawned this item.
export function createUnresolvedObject({
  key,
  category,
  options,
  certainty_layer,
  blocking,
} = {}) {
  if (!key || typeof key !== 'string') {
    throw new Error('createUnresolvedObject: key (string) is required');
  }
  if (!VALID_CATEGORIES.has(category)) {
    throw new Error(`createUnresolvedObject: category must be one of ${[...VALID_CATEGORIES].join(', ')}`);
  }
  const layer = certainty_layer || 'UNKNOWN';
  if (!VALID_CERTAINTY.has(layer)) {
    throw new Error(`createUnresolvedObject: certainty_layer must be one of ${[...VALID_CERTAINTY].join(', ')}`);
  }
  // Checkpoints always block. Decisions and artifacts take the caller's flag
  // (default false for decision, true for artifact — an artifact not on disk
  // is a ground-truth hole that should prevent task_done).
  const isBlocking =
    category === 'checkpoint' ? true :
    typeof blocking === 'boolean' ? blocking :
    category === 'artifact' ? true : false;
  return {
    key,
    category,
    options: Array.isArray(options) ? options.slice() : [],
    status: 'open',
    certainty_layer: layer,
    blocking: isBlocking,
    created_at_row: null,
    resolved_at_row: null,
  };
}

// Append the initial unresolved_object row to canon. Returns the row.
// created_at_row is stamped with the row_index canon assigns to this write.
export function appendUnresolved(canon, obj) {
  if (!canon || typeof canon.append !== 'function') {
    throw new Error('appendUnresolved: canon must expose append()');
  }
  if (!obj || !obj.key) {
    throw new Error('appendUnresolved: obj.key is required');
  }
  if (!VALID_CATEGORIES.has(obj.category)) {
    throw new Error(`appendUnresolved: invalid category ${obj.category}`);
  }
  if (!VALID_STATUSES.has(obj.status)) {
    throw new Error(`appendUnresolved: invalid status ${obj.status}`);
  }
  if (!VALID_CERTAINTY.has(obj.certainty_layer)) {
    throw new Error(`appendUnresolved: invalid certainty_layer ${obj.certainty_layer}`);
  }
  const nextIndex = canon.size ? canon.size() : 0;
  const row = canon.append('unresolved_object', {
    key: obj.key,
    category: obj.category,
    options: obj.options || [],
    status: obj.status,
    certainty_layer: obj.certainty_layer,
    blocking: !!obj.blocking,
    created_at_row: nextIndex,
  });
  return row;
}

// Append a resolution_event. status must be confirmed|denied|deferred.
// The event references the key; reconstruct replays both rows in order to
// arrive at the latest state. If the caller wants to write a choice out of
// the options list (confirmed with a selection), pass `choice` — it rides
// along on the payload and is surfaced by reconstructUnresolvedAt on the
// resolved object.
export function appendResolution(canon, key, resolution) {
  if (!canon || typeof canon.append !== 'function') {
    throw new Error('appendResolution: canon must expose append()');
  }
  if (!key || typeof key !== 'string') {
    throw new Error('appendResolution: key (string) is required');
  }
  const status = typeof resolution === 'string' ? resolution : resolution && resolution.status;
  const choice = typeof resolution === 'object' && resolution ? resolution.choice : undefined;
  if (!['confirmed', 'denied', 'deferred'].includes(status)) {
    throw new Error('appendResolution: status must be confirmed | denied | deferred');
  }
  const nextIndex = canon.size ? canon.size() : 0;
  const payload = {
    key,
    status,
    resolved_at_row: nextIndex,
  };
  if (choice !== undefined) payload.choice = choice;
  const row = canon.append('resolution_event', payload);
  return row;
}

// Replay rows 0..rowIndex (inclusive) and return a Map<key, object>
// representing the state of every tracked unresolved item at that point.
// Objects carry created_at_row, resolved_at_row, status, certainty_layer.
// Missing rowIndex or a negative value returns an empty map.
export function reconstructUnresolvedAt(canon, rowIndex) {
  const rows = _loadAllRows(canon);
  const state = new Map();
  if (rowIndex == null || rowIndex < 0 || rows.length === 0) return state;
  const upTo = Math.min(rowIndex, rows.length - 1);
  for (let i = 0; i <= upTo; i++) {
    const r = rows[i];
    if (!r || !r.payload) continue;
    if (r.type === 'unresolved_object') {
      const p = r.payload;
      if (!p.key) continue;
      state.set(p.key, {
        key: p.key,
        category: p.category,
        options: Array.isArray(p.options) ? p.options.slice() : [],
        status: p.status || 'open',
        certainty_layer: p.certainty_layer || 'UNKNOWN',
        blocking: !!p.blocking,
        created_at_row: typeof p.created_at_row === 'number' ? p.created_at_row : i,
        resolved_at_row: null,
        choice: undefined,
      });
    } else if (r.type === 'resolution_event') {
      const p = r.payload;
      if (!p.key) continue;
      const existing = state.get(p.key);
      if (!existing) continue; // orphaned resolution, ignore
      existing.status = p.status || existing.status;
      existing.resolved_at_row = typeof p.resolved_at_row === 'number' ? p.resolved_at_row : i;
      if (p.choice !== undefined) existing.choice = p.choice;
    }
  }
  return state;
}

// Return the list of currently-open blockers. An item blocks task_done when
// status === 'open' (or 'hypothesized') AND (category === 'checkpoint' OR
// blocking: true). Decisions without the blocking flag are allowed to sit
// open — they surface in the receipt but do not refute task_done.
export function listOpenBlockers(canon) {
  const rows = _loadAllRows(canon);
  if (rows.length === 0) return [];
  const state = reconstructUnresolvedAt(canon, rows.length - 1);
  const out = [];
  for (const obj of state.values()) {
    const isOpen = obj.status === 'open' || obj.status === 'hypothesized';
    const isBlocker = obj.category === 'checkpoint' || obj.blocking === true;
    if (isOpen && isBlocker) out.push(obj);
  }
  return out;
}

// Boolean shortcut for the Verify stage.
export function hasOpenBlockers(canon) {
  if (!canon) return false;
  return listOpenBlockers(canon).length > 0;
}

// ---- internal helpers ----

function _loadAllRows(canon) {
  if (!canon || typeof canon.size !== 'function' || typeof canon.tail !== 'function') {
    return [];
  }
  const n = canon.size();
  if (n === 0) return [];
  return canon.tail(n);
}
