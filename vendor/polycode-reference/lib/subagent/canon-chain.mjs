// lib/subagent/canon-chain.mjs
// Subagent canon chaining. A subagent runs with its own canon file (its
// own SHA-256 chain). When the subagent finishes, the parent canon gets a
// `subagent_turn` row that references the child canon by file path and
// full-file SHA-256 hash. Parent can later audit subagent history without
// loading all child rows into its own chain.
//
// The `child_canon_sha256` is computed over the raw bytes of the child
// canon file — this is the artifact commitment, not a row-level hash. A
// single edit anywhere in the child file changes this SHA and is
// detectable on replay.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

/**
 * Compute the SHA-256 of the raw bytes of a canon file.
 * Returns a 64-char lowercase hex string, or the zero hash if the file is
 * missing (shouldn't happen in practice; the dispatcher creates the file
 * before invoking the loop).
 *
 * @param {string} canonFile - absolute path to the child canon .jsonl file
 * @returns {string} sha256 hex
 */
export function hashCanonFile(canonFile) {
  if (!existsSync(canonFile)) {
    return '0'.repeat(64);
  }
  const bytes = readFileSync(canonFile);
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Append a `subagent_turn` row to the parent canon referencing the child
 * canon's final artifact hash. Parent's chain absorbs this row like any
 * other — it's the parent canon's own hash chain that binds the reference.
 *
 * @param {object} parentCanon - parent canon instance (has .append / .lastHash)
 * @param {object} params
 * @param {string} params.name - subagent name (sanitized)
 * @param {string} params.prompt - task given to the subagent
 * @param {string} params.childCanonFile - absolute path to child canon
 * @param {'done'|'failed'|'timeout'} params.status
 * @param {string} params.summary - final user-visible summary from the child
 * @param {number} params.turnsUsed - number of loop iterations consumed
 * @param {string} [params.isolation='none'] - 'worktree' | 'none'
 * @param {string} [params.memory='local'] - 'user' | 'project' | 'local'
 * @param {string} [params.worktreePath] - absolute path to the temp worktree, if any
 * @param {string} [params.intentId] - parent's active intent_id for cross-ref
 * @param {string} [params.turnId] - parent's turn_id that dispatched this subagent
 * @returns {object} the appended row (with row_hash)
 */
export function appendSubagentTurn(parentCanon, {
  name,
  prompt,
  childCanonFile,
  status,
  summary,
  turnsUsed,
  isolation = 'none',
  memory = 'local',
  worktreePath = null,
  intentId = null,
  turnId = null,
}) {
  const childCanonSha = hashCanonFile(childCanonFile);
  return parentCanon.append('subagent_turn', {
    intent_id: intentId,
    turn_id: turnId,
    subagent_name: name,
    prompt: String(prompt || '').slice(0, 500),
    status,
    summary: String(summary || '').slice(0, 1000),
    turns_used: turnsUsed,
    isolation,
    memory,
    worktree_path: worktreePath,
    child_canon_file: childCanonFile,
    child_canon_sha256: childCanonSha,
    ts: new Date().toISOString(),
  });
}

/**
 * Verify that a parent's recorded `subagent_turn` row still matches the
 * child canon file on disk. Returns `{ ok: true }` when the hash matches,
 * otherwise `{ ok: false, reason, expected, actual }`. Callers use this
 * on replay to detect tampering with a child canon after the parent
 * absorbed its reference.
 *
 * @param {object} row - a `subagent_turn` payload (or full row)
 * @returns {{ok: boolean, reason?: string, expected?: string, actual?: string}}
 */
export function verifySubagentTurn(row) {
  const payload = row?.payload || row || {};
  const expected = payload.child_canon_sha256;
  const file = payload.child_canon_file;
  if (!expected || !file) {
    return { ok: false, reason: 'row missing child_canon_sha256 or child_canon_file' };
  }
  if (!existsSync(file)) {
    return { ok: false, reason: 'child canon file no longer exists', expected };
  }
  const actual = hashCanonFile(file);
  if (actual !== expected) {
    return { ok: false, reason: 'child canon hash mismatch', expected, actual };
  }
  return { ok: true };
}
