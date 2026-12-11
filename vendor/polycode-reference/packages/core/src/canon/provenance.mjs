// packages/core/src/canon/provenance.mjs
// Provenance plane. Every artifact-writing tool call (write_file, edit_file,
// generate_image, etc.) pairs with a provenance_link canon row that explicitly
// ties the written file back to the user requirement that produced it.
//
// The witnessed_commitment row already records what was written and whether
// the write verified; the provenance_link row adds the missing intent-to-
// artifact edge so downstream surfaces (CLI --provenance, web UI, /replay)
// can answer "which user request created this file?" without the reader
// reverse-engineering it from turn ordering.
//
// A provenance row is advisory: it does not itself execute a write, it does
// not re-verify anything, and it carries no trust_delta. It exists purely as
// a join table between user_intent / user_turn rows and the artifacts their
// tool calls produced. See POLYCODE_V2_SPEC.md §L2 3.5.
//
// Row shape:
//   type: 'provenance_link'
//   payload: {
//     requirement_id:    intent_id (preferred) or turn_id
//     requirement_text:  truncated to MAX_REQUIREMENT_CHARS
//     artifact_path:     repo-relative path string (as the tool call used)
//     evidence_turn_id:  the turn_id in which the tool call fired
//     tool_name:         'write_file' | 'edit_file' | 'generate_image' | ...
//     created_at:        ISO timestamp
//   }

const MAX_REQUIREMENT_CHARS = 240;

// Shape a provenance_link payload. Pure function; no side effects. Callers
// pass the already-resolved requirement text (from the active intent or the
// user's turn message); this helper just normalizes the shape and truncates.
export function createProvenanceLink({
  requirement_id,
  requirement_text,
  artifact_path,
  evidence_turn_id,
  tool_name,
}) {
  return {
    type: 'provenance_link',
    requirement_id: _str(requirement_id),
    requirement_text: _truncate(_str(requirement_text), MAX_REQUIREMENT_CHARS),
    artifact_path: _str(artifact_path),
    evidence_turn_id: _str(evidence_turn_id),
    tool_name: _str(tool_name),
    created_at: new Date().toISOString(),
  };
}

// Append a provenance_link row to the canon. The canon's append(type, payload)
// contract handles the chain hash + row_index bookkeeping; this function just
// forwards the payload under the canonical type. Returns the appended row.
export function appendProvenanceLink(canon, link) {
  if (!canon || typeof canon.append !== 'function') return null;
  if (!link || !link.artifact_path) return null;
  const payload = {
    requirement_id: _str(link.requirement_id),
    requirement_text: _truncate(_str(link.requirement_text), MAX_REQUIREMENT_CHARS),
    artifact_path: _str(link.artifact_path),
    evidence_turn_id: _str(link.evidence_turn_id),
    tool_name: _str(link.tool_name),
    created_at: _str(link.created_at) || new Date().toISOString(),
  };
  return canon.append('provenance_link', payload);
}

// Return every provenance_link row whose artifact_path matches the given
// file path. Exact-match on the string the tool call used (callers should
// pass the same relative path they used when writing). Rows are returned in
// canon-append order so the most recent row is last.
export function getProvenanceForArtifact(canon, artifactPath) {
  if (!artifactPath) return [];
  const rows = _loadAllRows(canon);
  const needle = _str(artifactPath);
  const out = [];
  for (const r of rows) {
    if (r.type !== 'provenance_link') continue;
    if (!r.payload) continue;
    if (_str(r.payload.artifact_path) === needle) out.push(r);
  }
  return out;
}

// Return every artifact_path written in response to a given requirement.
// Match is a case-insensitive substring on the provenance row's
// requirement_text (truncated form). Returns an array of unique paths in
// first-seen order, which matches user expectations for "files created for
// this request".
export function getArtifactsForRequirement(canon, requirementText) {
  if (!requirementText) return [];
  const rows = _loadAllRows(canon);
  const needle = _str(requirementText).toLowerCase();
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (r.type !== 'provenance_link') continue;
    if (!r.payload) continue;
    const text = _str(r.payload.requirement_text).toLowerCase();
    if (!text.includes(needle)) continue;
    const path = _str(r.payload.artifact_path);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

// One-line display string for a provenance row. Used by the CLI renderer
// and the web UI to show "which requirement produced this file" at a glance.
// Format: "-> <artifact_path>  (<requirement snippet>)"
export function formatProvenance(link) {
  if (!link) return '';
  const payload = link.payload || link;
  const path = _str(payload.artifact_path) || '(no path)';
  const text = _str(payload.requirement_text);
  const snippet = _truncate(text.replace(/\s+/g, ' ').trim(), 80);
  const req = snippet ? snippet : '(no requirement recorded)';
  return `-> ${path}  (${req})`;
}

// Resolve the requirement text + id to attach to a tool call. Prefer the
// active user_intent's text; fall back to the current turn's user message
// (first 120 chars) so we always record something the user can recognize.
// Returns { requirement_id, requirement_text } — never throws.
export function resolveRequirementForTurn(canon, turnId, userMessage) {
  const turnIdStr = _str(turnId);
  const userMsgFallback = _truncate(_str(userMessage), 120);

  // Try the active intent first.
  const active = canon && typeof canon.activeIntent === 'function' ? canon.activeIntent() : null;
  if (active && active.payload) {
    const text = _str(active.payload.text);
    if (text) {
      return {
        requirement_id: _str(active.payload.intent_id) || turnIdStr,
        requirement_text: text,
      };
    }
  }

  // Fall back to the user's turn message.
  return {
    requirement_id: turnIdStr,
    requirement_text: userMsgFallback,
  };
}

// Tools whose successful execution produces a written artifact. The agentic
// loop calls appendProvenanceLinkForTool after each of these; the helper
// short-circuits for everything else so callers can invoke it uniformly.
const ARTIFACT_WRITING_TOOLS = new Set([
  'write_file',
  'edit_file',
  'generate_image',
]);

// Extract the artifact path from a tool call's arguments. Different tools
// name their path argument differently (write_file/edit_file use `path`;
// generate_image may use `path` or fall back to the result snippet). This
// helper centralizes that knowledge so call sites stay terse.
export function extractArtifactPath(toolName, toolArgs, toolResult) {
  const args = toolArgs || {};
  if (toolName === 'write_file' || toolName === 'edit_file') {
    return _str(args.path);
  }
  if (toolName === 'generate_image') {
    const fromArgs = _str(args.path);
    if (fromArgs) return fromArgs;
    const snippet = typeof toolResult === 'string' ? toolResult : _str(toolResult);
    const m = snippet.match(/saved to ([A-Za-z0-9._\-/\\]+)/);
    return m ? m[1] : '';
  }
  return '';
}

// High-level: append a provenance_link for a completed tool call. No-op for
// tools that don't produce artifacts, for error results, or when we can't
// resolve a path. Intended to be called alongside firePostToolUseHook from
// lib/agentic.mjs after mintCommitment returns. Safe to call unconditionally.
export function appendProvenanceLinkForTool(canon, {
  toolName,
  toolArgs,
  toolResult,
  turnId,
  userMessage,
}) {
  if (!canon || !ARTIFACT_WRITING_TOOLS.has(toolName)) return null;

  // Skip error results. A failed write did not produce an artifact; linking
  // a non-existent file to a requirement would pollute the provenance index.
  const resultStr = typeof toolResult === 'string' ? toolResult : _str(toolResult);
  if (_looksLikeError(resultStr)) return null;

  const artifactPath = extractArtifactPath(toolName, toolArgs, toolResult);
  if (!artifactPath) return null;

  const { requirement_id, requirement_text } = resolveRequirementForTurn(
    canon,
    turnId,
    userMessage,
  );

  const link = createProvenanceLink({
    requirement_id,
    requirement_text,
    artifact_path: artifactPath,
    evidence_turn_id: turnId,
    tool_name: toolName,
  });
  return appendProvenanceLink(canon, link);
}

// ---- internal helpers ----

function _str(v) {
  return v == null ? '' : String(v);
}

function _truncate(s, max) {
  const str = _str(s);
  if (str.length <= max) return str;
  return str.slice(0, max);
}

function _loadAllRows(canon) {
  if (!canon || typeof canon.size !== 'function' || typeof canon.tail !== 'function') {
    return [];
  }
  const n = canon.size();
  return canon.tail(n);
}

function _looksLikeError(snippet) {
  if (!snippet || typeof snippet !== 'string') return false;
  const head = snippet.slice(0, 128).toLowerCase();
  if (head.startsWith('error:')) return true;
  if (head.startsWith('[honesty reminder')) return true;
  if (head.includes('"error":')) return true;
  if (head.includes('old_string not found')) return true;
  return false;
}
