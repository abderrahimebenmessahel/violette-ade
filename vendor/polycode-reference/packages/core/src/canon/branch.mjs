// packages/core/src/canon/branch.mjs
// Phase 2 of the v2.0 north star — branch. A branch is a parallel session
// forked off some turn in the parent canon. Filesystem layout:
//
//   ~/.polycode/canon/<cwd-hash>/
//     2026-04-18.jsonl                       ← main canon (per-day file)
//     2026-04-17.jsonl
//     branches/
//       alt-plan-<parent-sha-prefix>.jsonl   ← branch canon
//       exploration-<parent-sha-prefix>.jsonl
//
// Each branch file is an independent hash chain. Its first row is a
// `branch_from` event that references the parent canon file path and the
// parent user_turn's row_index + row_hash. Subsequent turns in the branch
// write ONLY into the branch file — the parent canon is unchanged.
//
// /switch <name> just flips the session's active canon file pointer (the
// REPL resolves the branch path from cwd-hash + branch name and calls
// createCanon on it). Tests can exercise switchBranch directly, but the
// REPL does the actual stdin/loop wiring.
//
// /merge <branch> is a STRUCTURED LOG MERGE, not a true DB merge. We walk
// the branch's canon rows and re-emit each one into the current canon as
// an `imported_turn` event carrying the original row's essential payload
// (turn_id, row_hash, type, payload, ts). The result is one-way: the
// current canon learns that a branch happened and what it contained, but
// we do not replay the branch's tool calls on the parent VFS. Operators
// can still /replay an imported_turn to see what was in that branch.

import { existsSync, mkdirSync, readdirSync, statSync, readFileSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { createCanon } from '../../../../lib/canon.mjs';
import { findTurnById } from './replay.mjs';

const BRANCH_DIR_NAME = 'branches';

// Derive the branches directory path for a given scope dir (the directory
// that holds the main canon file).
export function branchesDir(scopeDir) {
  return join(scopeDir, BRANCH_DIR_NAME);
}

// Slugify a branch name. Lowercases, collapses whitespace + non-alphanum
// (except dashes + underscores) to dashes. Trims leading/trailing dashes.
// Falls back to "branch" if the input slugifies to empty.
export function slugifyBranchName(name) {
  if (!name || typeof name !== 'string') return 'branch';
  const s = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
  return s || 'branch';
}

// Compute a short stable identifier for the parent canon. We hash the
// parent canon file's absolute path + its most recent row_hash so two
// different points on the same parent canon produce different prefixes.
// 12 hex chars is enough for collision safety in realistic operator use.
function computeParentSha(parentCanonPath, parentLastHash) {
  const input = `${parentCanonPath}\n${parentLastHash || '0'}`;
  return createHash('sha256').update(input).digest('hex').slice(0, 12);
}

// Create a branch off the given turn. `name` is slugified; if omitted we
// auto-number. Returns { branchPath, branchCanon, parentSha, branchName,
// parentTurnIdx, branchFromRow }. Throws if the parent turn does not
// resolve.
export function createBranch(parentCanon, idOrPrefix, name) {
  if (!parentCanon || typeof parentCanon.append !== 'function') {
    throw new Error('createBranch: parentCanon must expose append()');
  }
  if (!parentCanon.path) {
    throw new Error('createBranch: parentCanon.path is required');
  }
  if (!parentCanon.dir) {
    throw new Error('createBranch: parentCanon.dir is required');
  }

  const parentTurnIdx = findTurnById(parentCanon, idOrPrefix);
  if (parentTurnIdx == null) {
    throw new Error(`createBranch: no turn matches "${idOrPrefix}"`);
  }
  const parentRows = _loadAllRows(parentCanon);
  const parentTurnRow = parentRows[parentTurnIdx];
  const parentTurnId =
    (parentTurnRow && parentTurnRow.payload && parentTurnRow.payload.turn_id) || null;
  const parentRowHash = (parentTurnRow && parentTurnRow.row_hash) || '';

  const scopeDir = parentCanon.dir;
  const brDir = branchesDir(scopeDir);
  if (!existsSync(brDir)) mkdirSync(brDir, { recursive: true });

  const parentSha = computeParentSha(parentCanon.path, parentCanon.lastHash());

  // Resolve final branch name. If caller provided one, slugify + disambiguate.
  // Otherwise auto-number starting at branch-01.
  const baseName = name ? slugifyBranchName(name) : null;
  let finalName;
  if (baseName) {
    finalName = baseName;
    // Disambiguate if a file with the exact <name>-<parentSha>.jsonl already
    // exists (e.g., same-turn double /branch with the same name). Suffix -2, -3.
    let suffix = 2;
    while (existsSync(join(brDir, `${finalName}-${parentSha}.jsonl`))) {
      finalName = `${baseName}-${suffix}`;
      suffix += 1;
    }
  } else {
    const existing = readdirSync(brDir).filter((f) => f.endsWith('.jsonl'));
    let n = existing.length + 1;
    do {
      finalName = `branch-${String(n).padStart(2, '0')}`;
      n += 1;
    } while (existsSync(join(brDir, `${finalName}-${parentSha}.jsonl`)));
  }

  const branchPath = join(brDir, `${finalName}-${parentSha}.jsonl`);
  const branchCanon = createCanon(branchPath);

  // First row of the branch is branch_from. It records:
  //   parent_canon_path — absolute path to the parent .jsonl
  //   parent_turn_id    — the turn_id we forked from (may be null)
  //   parent_row_index  — the row_index of that turn in the parent
  //   parent_row_hash   — the parent user_turn row's hash (tamper link)
  //   parent_sha        — the short prefix used in the filename
  //   branch_name       — this branch's logical name (without the -sha suffix)
  const branchFromRow = branchCanon.append('branch_from', {
    parent_canon_path: parentCanon.path,
    parent_turn_id: parentTurnId,
    parent_row_index: parentTurnIdx,
    parent_row_hash: parentRowHash,
    parent_sha: parentSha,
    branch_name: finalName,
    ts: new Date().toISOString(),
  });

  return {
    branchPath,
    branchCanon,
    parentSha,
    branchName: finalName,
    parentTurnIdx,
    parentTurnId,
    branchFromRow,
  };
}

// Walk the branches dir for the given scope and return one entry per
// branch file: { name, parent_sha, file, turn_count, last_activity,
// parent_turn_id, parent_row_index }. Does NOT load the full canon chain
// for each — we read the raw rows once and scan.
export function listBranches(scopeDir) {
  const brDir = branchesDir(scopeDir);
  if (!existsSync(brDir)) return [];
  const files = readdirSync(brDir).filter((f) => f.endsWith('.jsonl')).sort();
  const out = [];
  for (const file of files) {
    const fullPath = join(brDir, file);
    let rows;
    try {
      rows = _readRawJsonl(fullPath);
    } catch {
      continue;
    }
    let branchFrom = null;
    let turnCount = 0;
    let lastActivity = null;
    for (const r of rows) {
      if (r.type === 'branch_from' && !branchFrom) branchFrom = r;
      if (r.type === 'user_turn') turnCount += 1;
      if (r.ts) lastActivity = r.ts;
    }
    // Derive name + parentSha from filename: "<name>-<12-hex>.jsonl". Fall
    // back to the branch_from payload if the filename is unusual.
    let name = branchFrom && branchFrom.payload && branchFrom.payload.branch_name;
    let parentSha = branchFrom && branchFrom.payload && branchFrom.payload.parent_sha;
    const match = file.match(/^(.*)-([0-9a-f]{12})\.jsonl$/);
    if (match) {
      if (!name) name = match[1];
      if (!parentSha) parentSha = match[2];
    }
    out.push({
      name: name || file.replace(/\.jsonl$/, ''),
      parent_sha: parentSha || '',
      file,
      path: fullPath,
      turn_count: turnCount,
      last_activity: lastActivity,
      parent_turn_id: branchFrom ? branchFrom.payload && branchFrom.payload.parent_turn_id : null,
      parent_row_index: branchFrom ? branchFrom.payload && branchFrom.payload.parent_row_index : null,
    });
  }
  return out;
}

// Resolve a branch name to its file path within a scope. Returns null when
// no branch matches. Accepts either an exact full filename, the bare name
// (we pick the single match or the most recent when ambiguous), or the
// name + parent-sha separator.
export function resolveBranchPath(scopeDir, name) {
  if (!name) return null;
  const list = listBranches(scopeDir);
  // Exact filename match.
  for (const b of list) {
    if (b.file === name || b.file === `${name}.jsonl`) return b.path;
  }
  // Name matches (bare name, e.g., "alt-plan"). If multiple, pick the one
  // with the most recent last_activity.
  const matchingName = list.filter((b) => b.name === name || b.name === slugifyBranchName(name));
  if (matchingName.length === 1) return matchingName[0].path;
  if (matchingName.length > 1) {
    matchingName.sort((a, b) => (b.last_activity || '').localeCompare(a.last_activity || ''));
    return matchingName[0].path;
  }
  return null;
}

// Switch the session's active canon to a branch. Returns the new canon
// object. The caller is responsible for updating any session-level pointer
// (e.g., REPL state.activeCanonPath) so subsequent turns write into this
// canon. The caller should NOT discard the parent canon reference — tests
// and /merge reach back into it.
export function switchBranch(scopeDir, name) {
  const path = resolveBranchPath(scopeDir, name);
  if (!path) {
    throw new Error(`switchBranch: no branch named "${name}" in ${scopeDir}`);
  }
  return createCanon(path);
}

// Merge a branch into the current canon as imported_turn rows. We reach
// into the branch file, load its rows once (raw, not through createCanon
// so we don't accidentally cross-pollinate), and append one imported_turn
// per user_turn (plus a summary merge_from row at the start). The branch
// file itself is left untouched.
export function mergeBranch(currentCanon, scopeDir, branchName) {
  const path = resolveBranchPath(scopeDir, branchName);
  if (!path) {
    throw new Error(`mergeBranch: no branch named "${branchName}" in ${scopeDir}`);
  }
  const rows = _readRawJsonl(path);

  const branchFrom = rows.find((r) => r.type === 'branch_from');
  const userTurns = rows.filter((r) => r.type === 'user_turn');

  currentCanon.append('merge_from', {
    branch_name: branchName,
    branch_path: path,
    parent_turn_id: branchFrom ? branchFrom.payload && branchFrom.payload.parent_turn_id : null,
    parent_row_index: branchFrom ? branchFrom.payload && branchFrom.payload.parent_row_index : null,
    imported_turn_count: userTurns.length,
    ts: new Date().toISOString(),
  });

  let imported = 0;
  for (const r of rows) {
    if (r.type !== 'user_turn') continue;
    currentCanon.append('imported_turn', {
      source_branch: branchName,
      source_row_index: r.row_index,
      source_row_hash: r.row_hash,
      turn_id: r.payload && r.payload.turn_id,
      message: r.payload && r.payload.message,
      intent_id: r.payload && r.payload.intent_id,
      ts: r.ts,
    });
    imported += 1;
  }

  return { imported, branchPath: path };
}

// Verify the chain integrity of a branch canon file. Independent of the
// parent. Delegates to createCanon().verify(). Returns the same shape.
export function verifyBranch(scopeDir, branchName) {
  const path = resolveBranchPath(scopeDir, branchName);
  if (!path) throw new Error(`verifyBranch: no branch named "${branchName}"`);
  const canon = createCanon(path);
  return canon.verify();
}

// Format listBranches output into a compact text block.
export function formatBranchList(branches) {
  if (!branches || branches.length === 0) return '(no branches in this scope)\n';
  const lines = [];
  lines.push(`branches (${branches.length}):`);
  for (const b of branches) {
    const nameShort = (b.name || '(unnamed)').padEnd(24);
    const ts = (b.last_activity || '').slice(0, 19);
    const parent = (b.parent_turn_id || '(no-parent)').slice(0, 16);
    lines.push(`  ${nameShort}  parent:${parent}  turns:${b.turn_count}  last:${ts}`);
  }
  return lines.join('\n') + '\n';
}

// ---- internal helpers ----

function _readRawJsonl(path) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip malformed */ }
  }
  return out;
}

function _loadAllRows(canon) {
  if (!canon || typeof canon.size !== 'function' || typeof canon.tail !== 'function') {
    return [];
  }
  const n = canon.size();
  return canon.tail(n);
}
