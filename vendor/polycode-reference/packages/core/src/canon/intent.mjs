// packages/core/src/canon/intent.mjs
// The Intent plane (v2). Intent is now a DAG, not a flat latest-intent stack.
// Every turn operates within an ACTIVE INTENT, but intents can nest: a user
// can crack open a clarification or a tangent mid-task, and the agent needs
// to know which intent is the *primary frame* even while a tangent is what
// the user is talking about right now. When a tangent closes, the primary
// reactivates; /replay uses this to restore the primary frame after any
// tangent branch.
//
// Row shape (type: 'user_intent'):
//   {
//     intent_id: string,
//     text: string,
//     parent_intent_id: string | null,
//     intent_type: 'primary' | 'clarification' | 'tangent' | 'deferred',
//     status: 'active' | 'paused' | 'closed' | 'refused',
//     created_at: ISO string,
//   }
//
// Row shape (type: 'intent_status_event'):
//   {
//     intent_id: string,
//     new_status: 'active' | 'paused' | 'closed' | 'refused',
//     reason?: string,
//     at: ISO string,
//   }
//
// Determinism. Tangent vs clarification is decided by non-stopword token
// overlap with the currently-active intent; no LLM. Threshold is 40% — below
// is a tangent, at-or-above is a clarification. When a tangent is active
// and a new user turn shows >60% overlap with the paused primary, the
// tangent is auto-closed and the primary reactivates.
//
// Back-compat. ensureActiveIntent(canon, text) and rotateIntent(canon, text)
// keep their existing 2-arg signatures. Phase 3A/3C/3D/3E agents (which
// only use those two entry points) are unaffected. Internals under the hood
// now write DAG-shaped rows plus status events.
//
// Time-travel. getIntentTree / getActiveIntent / getPrimaryFrame all accept
// an optional rowIndex argument — when supplied, the DAG is folded only
// from rows 0..rowIndex (inclusive). This is what /replay uses to restore
// the primary frame at an arbitrary past turn. rowIndex = null means "now".

const STOPWORDS = new Set([
  'the','a','an','of','in','on','at','to','for','with','by','is','are','was','were','be','been','being',
  'and','or','but','if','then','this','that','these','those','it','as','from','into','over','under','than',
  'so','such','not','no','yes','also','can','will','would','could','should','may','might','do','does','did',
  'has','have','had','i','you','he','she','we','they','them','his','her','their','our','my','your',
  'about','here','there','now','any','all','some','one','two','three','four','five',
  'me','us','who','what','when','where','why','how','make','makes','made','want','need','needs',
  'please','thanks','thank','ok','okay','yeah','yep','nope',
]);

const TANGENT_THRESHOLD = 0.4;   // below -> tangent
const RETURN_THRESHOLD = 0.6;    // above -> close tangent, reactivate primary

const TYPE_PRIORITY = {
  primary: 4,
  clarification: 3,
  tangent: 2,
  deferred: 1,
};

// -------- public API --------

export function createIntent({ text, parentId = null, type = 'primary' } = {}) {
  return {
    type: 'user_intent',
    payload: {
      intent_id: `intent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      text: String(text || ''),
      parent_intent_id: parentId || null,
      intent_type: type,
      status: 'active',
      created_at: new Date().toISOString(),
    },
  };
}

// Appends a user_intent row built by createIntent(). The returned row is
// whatever canon.append produced (carries row_index / row_hash / prev_hash).
export function appendIntent(canon, intent) {
  if (!intent || intent.type !== 'user_intent' || !intent.payload) {
    throw new Error('appendIntent: expected { type: "user_intent", payload: {...} }');
  }
  return canon.append('user_intent', intent.payload);
}

// Writes a status transition event. Does NOT mutate the original user_intent
// row (canon is append-only) — the DAG builder folds status events forward
// to compute each intent's current status.
export function setIntentStatus(canon, intentId, status, reason) {
  if (!intentId) throw new Error('setIntentStatus: intentId required');
  const payload = {
    intent_id: intentId,
    new_status: status,
    at: new Date().toISOString(),
  };
  if (reason) payload.reason = String(reason);
  return canon.append('intent_status_event', payload);
}

// Builds the intent DAG, optionally restricted to rows [0..rowIndex]. Each
// node carries .current_status (folded from intent_status_event rows, or
// the birth status if none fired) and .children[]. Returns { roots, byId }.
// When rowIndex is null/undefined, the DAG reflects "now".
export function getIntentTree(canon, rowIndex = null) {
  const { byId, order } = _buildIntentDag(canon, rowIndex);

  // Wire parent/child edges.
  for (const node of byId.values()) node.children = [];
  const roots = [];
  for (const id of order) {
    const node = byId.get(id);
    const parent = node.parent_intent_id ? byId.get(node.parent_intent_id) : null;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  return { roots, byId };
}

// Returns the intent whose current_status === 'active' at rowIndex (or
// "now" when omitted), choosing the one most-recently activated — where
// "activated" means the last row (intent creation or intent_status_event)
// that moved it into 'active' status. Ties on activation row break by
// priority (primary > clarification > tangent > deferred). Returns the
// node object or null.
//
// Why most-recent-activation: when a tangent closes and the primary
// reactivates via a status event, the primary's activation_row_index is
// now greater than any still-active clarification's. Without that, a
// long-lived active clarification would masquerade as the working intent
// after the user returned to the primary.
export function getActiveIntent(canon, rowIndex = null) {
  const { byId } = _buildIntentDag(canon, rowIndex);
  let best = null;
  for (const node of byId.values()) {
    if (node.current_status !== 'active') continue;
    if (!best) { best = node; continue; }
    if (node.activation_row_index > best.activation_row_index) {
      best = node;
      continue;
    }
    if (node.activation_row_index === best.activation_row_index) {
      const pa = TYPE_PRIORITY[best.intent_type] || 0;
      const pb = TYPE_PRIORITY[node.intent_type] || 0;
      if (pb > pa) best = node;
    }
  }
  return best;
}

// Returns the "primary frame" — the nearest primary ancestor of whichever
// intent is active at rowIndex. When a tangent is active, this still
// returns the paused primary so /replay can re-anchor. Falls back to the
// most recent primary in the tree regardless of status.
export function getPrimaryFrame(canon, rowIndex = null) {
  const { byId } = _buildIntentDag(canon, rowIndex);
  const active = getActiveIntent(canon, rowIndex);

  if (active) {
    const primary = _walkToPrimary(active, byId);
    if (primary) return primary;
  }

  let best = null;
  for (const node of byId.values()) {
    if (node.intent_type !== 'primary') continue;
    if (!best || node.row_index > best.row_index) best = node;
  }
  return best;
}

// -------- back-compat surface --------

// ensureActiveIntent preserves the v1 2-arg signature. Semantics:
//   - No active intent: create a primary.
//   - Active intent has the same text: reuse it.
//   - New text overlaps the active intent at >=40%: treat as a clarification
//     (child of the active intent).
//   - New text overlaps at <40%: treat as a tangent. If a primary was
//     active, pause it and open the tangent under it. If a tangent was
//     already active and the new text *returns to* the paused primary
//     (>=60% overlap with the primary's text), close the tangent and
//     reactivate the primary instead of opening a new one.
//
// Returns the canon row of the intent the current turn should operate under.
export function ensureActiveIntent(canon, userMessage) {
  const text = String(userMessage || '');
  const active = getActiveIntent(canon);

  if (!active) {
    const row = appendIntent(canon, createIntent({ text, parentId: null, type: 'primary' }));
    return row;
  }

  // Exact-text reuse.
  if (active.text.trim() === text.trim() && text.trim().length > 0) {
    return _canonRowFor(canon, active.intent_id);
  }

  const activeOverlap = _tokenOverlap(text, active.text);

  // If active is a tangent and the new turn returns to the paused primary,
  // close the tangent and reactivate the primary instead of creating a
  // redundant intent.
  if (active.intent_type === 'tangent') {
    const primary = getPrimaryFrame(canon);
    if (primary && primary.intent_id !== active.intent_id) {
      const primaryOverlap = _tokenOverlap(text, primary.text);
      if (primaryOverlap >= RETURN_THRESHOLD) {
        setIntentStatus(canon, active.intent_id, 'closed', 'returned to primary');
        setIntentStatus(canon, primary.intent_id, 'active', 'tangent closed');
        return _canonRowFor(canon, primary.intent_id);
      }
    }
  }

  if (activeOverlap >= TANGENT_THRESHOLD) {
    const row = appendIntent(canon, createIntent({
      text,
      parentId: active.intent_id,
      type: 'clarification',
    }));
    return row;
  }

  const primaryForParent = getPrimaryFrame(canon) || active;
  if (primaryForParent && primaryForParent.current_status === 'active') {
    setIntentStatus(canon, primaryForParent.intent_id, 'paused', 'tangent opened');
  }
  const row = appendIntent(canon, createIntent({
    text,
    parentId: primaryForParent ? primaryForParent.intent_id : null,
    type: 'tangent',
  }));
  return row;
}

// rotateIntent preserves the v1 2-arg signature. Closes whatever is active
// and opens a brand-new primary with no parent.
export function rotateIntent(canon, newIntentText) {
  const active = getActiveIntent(canon);
  if (active) {
    setIntentStatus(canon, active.intent_id, 'closed', 'rotated');
    const { byId } = getIntentTree(canon);
    for (const node of byId.values()) {
      if (node.intent_id === active.intent_id) continue;
      if (node.current_status === 'paused' && node.intent_type === 'primary') {
        setIntentStatus(canon, node.intent_id, 'closed', 'rotated');
      }
    }
  }
  const row = appendIntent(canon, createIntent({
    text: newIntentText,
    parentId: null,
    type: 'primary',
  }));
  return row;
}

// Legacy helper — kept for slash-command callers that just want the id of
// whatever is active right now.
export function currentIntentId(canon) {
  const active = getActiveIntent(canon);
  return active ? active.intent_id : null;
}

// -------- internal helpers --------

// Folds user_intent + intent_status_event rows into a DAG. When rowIndex is
// supplied, only rows at or before that index are folded (replay-friendly).
// Returns { byId: Map<intent_id, node>, order: string[] } where order is the
// append-order of intent_ids. No parent/child wiring is done here —
// getIntentTree wires it so consumers that only need active/primary don't
// pay for tree construction.
//
// Each node carries .activation_row_index — the row_index of the event
// that most recently moved it into its current status. This is what
// getActiveIntent uses to pick among multiple active intents: the one
// activated *latest*, not the one created earliest. That matters after a
// tangent closes and the primary reactivates — the primary's activation
// row (the status event) is now newer than any still-active clarification,
// so getActiveIntent correctly surfaces the primary again.
function _buildIntentDag(canon, rowIndex) {
  const rows = _loadAllRows(canon);
  const upTo = rowIndex == null ? rows.length - 1 : Math.min(rowIndex, rows.length - 1);
  const byId = new Map();
  const order = [];

  for (let i = 0; i <= upTo; i++) {
    const r = rows[i];
    if (r.type !== 'user_intent' || !r.payload || !r.payload.intent_id) continue;
    const p = r.payload;
    const creationRow = r.row_index != null ? r.row_index : i;
    const node = {
      intent_id: p.intent_id,
      text: p.text || '',
      parent_intent_id: p.parent_intent_id || null,
      intent_type: p.intent_type || 'primary',
      birth_status: p.status || 'active',
      current_status: p.status || 'active',
      created_at: p.created_at || r.ts || null,
      row_index: creationRow,
      activation_row_index: creationRow,
    };
    byId.set(p.intent_id, node);
    order.push(p.intent_id);
  }

  for (let i = 0; i <= upTo; i++) {
    const r = rows[i];
    if (r.type !== 'intent_status_event' || !r.payload) continue;
    const { intent_id, new_status } = r.payload;
    const node = byId.get(intent_id);
    if (!node || !new_status) continue;
    node.current_status = new_status;
    node.activation_row_index = r.row_index != null ? r.row_index : i;
  }

  return { byId, order };
}

function _walkToPrimary(node, byId) {
  if (node.intent_type === 'primary') return node;
  let cursor = node;
  const seen = new Set();
  while (cursor && !seen.has(cursor.intent_id)) {
    seen.add(cursor.intent_id);
    if (cursor.intent_type === 'primary') return cursor;
    if (!cursor.parent_intent_id) return null;
    cursor = byId.get(cursor.parent_intent_id) || null;
  }
  return null;
}

function _tokenize(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\- ]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t && t.length > 1 && !STOPWORDS.has(t));
}

// Symmetric overlap: |A ∩ B| / min(|A|, |B|). Using min() instead of max()
// makes short clarifications ("add dark mode") register cleanly against a
// longer active intent ("build a bakery website with dark mode toggle").
// Empty-on-either-side returns 0.
function _tokenOverlap(a, b) {
  const A = new Set(_tokenize(a));
  const B = new Set(_tokenize(b));
  if (A.size === 0 || B.size === 0) return 0;
  let common = 0;
  for (const t of A) if (B.has(t)) common += 1;
  return common / Math.min(A.size, B.size);
}

// Find the raw canon row for a given intent_id by walking the canon tail.
// Used by back-compat entry points that need to hand back an append-style
// row reference (v1 callers expect { row_index, row_hash, payload, ... }).
function _canonRowFor(canon, intentId) {
  const rows = _loadAllRows(canon);
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.type === 'user_intent' && r.payload && r.payload.intent_id === intentId) {
      return r;
    }
  }
  return null;
}

function _loadAllRows(canon) {
  if (!canon || typeof canon.size !== 'function' || typeof canon.tail !== 'function') {
    return [];
  }
  const n = canon.size();
  return canon.tail(n);
}
