// lib/subagent/isolation.mjs
// Worktree helper for subagent isolation. A subagent that runs in
// `isolation: 'worktree'` gets a temp git worktree at
// `.polycode/worktrees/<name>` with a fresh branch `subagent/<name>` based
// on `origin/HEAD` (or `HEAD` when the remote ref is not configured — a
// common local-only state).
//
// Safety rules:
//   - Only create worktrees under `.polycode/worktrees/`. Never elsewhere.
//   - Never force-delete a worktree with uncommitted changes unless
//     `allowForceOnChanges: true`.
//   - Worktree name is sanitized (alphanumeric + dashes + underscores).
//   - Cleanup on success with NO changes = auto-remove. On failure OR
//     changes = keep the worktree and warn so the user can inspect.

import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve, sep, relative, isAbsolute } from 'node:path';

const execAsync = promisify(exec);
const WORKTREE_ROOT = '.polycode/worktrees';
const BRANCH_PREFIX = 'subagent/';
const NAME_MAX_LEN = 64;

/**
 * Sanitize a subagent name for safe filesystem and git-branch use.
 * Allows alphanumerics, dashes, and underscores. Strips everything else.
 * Collapses consecutive dashes, trims leading/trailing dashes, and caps at 64.
 *
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeName(raw) {
  let s = String(raw || '').trim().toLowerCase();
  s = s.replace(/[^a-z0-9_-]/g, '-');
  s = s.replace(/-+/g, '-');
  s = s.replace(/^-+|-+$/g, '');
  s = s.slice(0, NAME_MAX_LEN);
  if (!s) {
    throw new Error('subagent name sanitized to empty string');
  }
  return s;
}

/**
 * Ensure a path is inside `.polycode/worktrees/` relative to `repoRoot`.
 * Throws on path escape (symlink / traversal shenanigans), which is the
 * single safety invariant for the remove helper.
 *
 * @param {string} repoRoot
 * @param {string} targetPath
 */
function ensureInsideWorktreeRoot(repoRoot, targetPath) {
  const abs = isAbsolute(targetPath) ? targetPath : resolve(repoRoot, targetPath);
  const rootAbs = resolve(repoRoot, WORKTREE_ROOT);
  const rel = relative(rootAbs, abs);
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `worktree path ${abs} is outside ${rootAbs}. Refusing to touch it.`
    );
  }
  return abs;
}

/**
 * Resolve the base ref that worktree should branch from.
 * Prefers `origin/HEAD` when set, falls back to `HEAD` for local-only repos.
 *
 * @param {string} repoRoot
 * @returns {Promise<string>}
 */
async function resolveBaseRef(repoRoot) {
  try {
    await execAsync('git symbolic-ref refs/remotes/origin/HEAD', { cwd: repoRoot });
    return 'origin/HEAD';
  } catch {
    return 'HEAD';
  }
}

/**
 * Check if there's already a branch named `subagent/<name>`. Git won't let
 * us create a worktree on an existing branch that is checked out somewhere
 * else, and a clean create will fail if the ref already exists.
 *
 * @param {string} repoRoot
 * @param {string} branch
 * @returns {Promise<boolean>}
 */
async function branchExists(repoRoot, branch) {
  try {
    await execAsync(`git rev-parse --verify ${JSON.stringify(branch)}`, { cwd: repoRoot });
    return true;
  } catch {
    return false;
  }
}

/**
 * Create a git worktree at `.polycode/worktrees/<name>` on a new branch
 * `subagent/<name>`. If the worktree path already exists, throws (the
 * caller must clean up or pick a fresh name).
 *
 * @param {string} name - sanitized subagent name (caller should pre-sanitize)
 * @param {object} [opts]
 * @param {string} [opts.repoRoot=process.cwd()]
 * @returns {Promise<{path: string, branch: string, baseRef: string, created: boolean}>}
 */
export async function createWorktree(name, { repoRoot = process.cwd() } = {}) {
  const safeName = sanitizeName(name);
  const branch = `${BRANCH_PREFIX}${safeName}`;
  const worktreeRel = join(WORKTREE_ROOT, safeName);
  const worktreeAbs = ensureInsideWorktreeRoot(repoRoot, worktreeRel);

  // Ensure .polycode/worktrees/ exists. We don't `mkdir -p` the leaf
  // because git worktree add creates that directory atomically; we only
  // need the parent.
  await fs.mkdir(resolve(repoRoot, WORKTREE_ROOT), { recursive: true });

  if (existsSync(worktreeAbs)) {
    throw new Error(
      `worktree path ${worktreeAbs} already exists. Remove it first or choose a different subagent name.`
    );
  }

  const baseRef = await resolveBaseRef(repoRoot);

  // If branch already exists, check out without -b. Otherwise create a new
  // branch off the base ref.
  const useExistingBranch = await branchExists(repoRoot, branch);
  const cmd = useExistingBranch
    ? `git worktree add ${JSON.stringify(worktreeAbs)} ${JSON.stringify(branch)}`
    : `git worktree add ${JSON.stringify(worktreeAbs)} -b ${JSON.stringify(branch)} ${JSON.stringify(baseRef)}`;

  try {
    await execAsync(cmd, { cwd: repoRoot });
  } catch (err) {
    throw new Error(`git worktree add failed: ${err.stderr || err.message}`);
  }

  return { path: worktreeAbs, branch, baseRef, created: true };
}

/**
 * Check whether a worktree has uncommitted changes. Uses `git status
 * --porcelain` inside the worktree path.
 *
 * @param {string} worktreePath - absolute path to a worktree
 * @returns {Promise<boolean>}
 */
export async function hasUncommittedChanges(worktreePath) {
  try {
    const { stdout } = await execAsync('git status --porcelain', { cwd: worktreePath });
    return stdout.trim().length > 0;
  } catch {
    // If git status fails (not a git worktree, etc.), conservatively treat
    // as "has changes" so cleanup defaults to keeping the directory.
    return true;
  }
}

/**
 * Remove a worktree. Refuses to proceed if the worktree has uncommitted
 * changes unless `allowForceOnChanges: true` is explicitly passed. Always
 * path-guards to `.polycode/worktrees/` before touching anything.
 *
 * @param {string} name - sanitized subagent name (or raw; will be re-sanitized)
 * @param {object} [opts]
 * @param {string} [opts.repoRoot=process.cwd()]
 * @param {boolean} [opts.allowForceOnChanges=false]
 * @returns {Promise<{removed: boolean, reason?: string, path: string}>}
 */
export async function removeWorktree(name, {
  repoRoot = process.cwd(),
  allowForceOnChanges = false,
} = {}) {
  const safeName = sanitizeName(name);
  const worktreeRel = join(WORKTREE_ROOT, safeName);
  const worktreeAbs = ensureInsideWorktreeRoot(repoRoot, worktreeRel);

  if (!existsSync(worktreeAbs)) {
    return { removed: false, reason: 'worktree does not exist', path: worktreeAbs };
  }

  const dirty = await hasUncommittedChanges(worktreeAbs);
  if (dirty && !allowForceOnChanges) {
    return {
      removed: false,
      reason: 'worktree has uncommitted changes — pass allowForceOnChanges to delete anyway',
      path: worktreeAbs,
    };
  }

  try {
    // --force is needed when the worktree has modifications we've opted to
    // discard, or when the working tree is not clean by git's criteria.
    await execAsync(`git worktree remove --force ${JSON.stringify(worktreeAbs)}`, { cwd: repoRoot });
    return { removed: true, path: worktreeAbs };
  } catch (err) {
    return {
      removed: false,
      reason: `git worktree remove failed: ${err.stderr || err.message}`,
      path: worktreeAbs,
    };
  }
}

/**
 * List current polycode-managed worktrees. Parses `git worktree list
 * --porcelain` and filters to paths inside `.polycode/worktrees/`.
 *
 * @param {string} [repoRoot=process.cwd()]
 * @returns {Promise<Array<{path: string, branch: string, head: string}>>}
 */
export async function listWorktrees(repoRoot = process.cwd()) {
  let stdout;
  try {
    ({ stdout } = await execAsync('git worktree list --porcelain', { cwd: repoRoot }));
  } catch {
    return [];
  }
  const rootAbs = resolve(repoRoot, WORKTREE_ROOT);
  const out = [];
  const blocks = stdout.split(/\n\n+/);
  for (const block of blocks) {
    const lines = block.split('\n').filter(Boolean);
    const entry = {};
    for (const l of lines) {
      if (l.startsWith('worktree ')) entry.path = l.slice('worktree '.length).trim();
      else if (l.startsWith('HEAD ')) entry.head = l.slice('HEAD '.length).trim();
      else if (l.startsWith('branch ')) entry.branch = l.slice('branch '.length).trim();
    }
    if (entry.path) {
      const abs = resolve(entry.path);
      if (abs.startsWith(rootAbs + sep) || abs === rootAbs) {
        out.push({ path: abs, branch: entry.branch || '', head: entry.head || '' });
      }
    }
  }
  return out;
}

export { WORKTREE_ROOT, BRANCH_PREFIX };
