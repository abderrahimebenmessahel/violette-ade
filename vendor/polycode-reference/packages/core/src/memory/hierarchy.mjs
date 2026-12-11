// packages/core/src/memory/hierarchy.mjs
// Hierarchical POLYCODE.md walker. Walks cwd upward to filesystem root,
// collecting POLYCODE.md + POLYCODE.local.md at every level. Concatenates
// top-down (project root first, cwd last) so deeper directories override
// shallower ones when the agent reads both.
//
// Pure-Node filesystem logic. Zero LLM calls. No network I/O.
//
// The walker also supports two secondary features:
//   - HTML comment stripping: <!-- ... --> blocks are removed before the
//     concatenated string is returned. Authors use HTML comments for
//     internal notes ("This was auto-generated...") that the agent does
//     not need in its system prompt.
//   - @import <path> directives: a POLYCODE.md line of the form
//     `@import relative/path.md` is replaced inline with the target file's
//     contents (also stripped of HTML comments, also recursed for nested
//     @imports). Depth is capped at MAX_IMPORT_DEPTH = 5 to prevent cycles,
//     same cap Claude Code uses for its equivalent directive.
//
// Subdirectory files load lazily via loadSubdirContext(dir). polycode's
// agentic loop calls this after any read_file / glob / grep operation whose
// resolved path lives below the agent's current cwd; the walker returns the
// additional hierarchy content for that subtree (cached per-turn so the
// same subdir is not walked twice).

import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';

const POLYCODE_FILE = 'POLYCODE.md';
const POLYCODE_LOCAL_FILE = 'POLYCODE.local.md';
const MAX_IMPORT_DEPTH = 5;
const MAX_WALK_DEPTH = 50;  // safety cap on parent traversal

// Strip <!-- ... --> HTML comments. Multiline-aware. Does NOT touch markdown
// code fences — if the user wrote ```html<!-- x --></```, the inner comment
// stays. Fenced blocks are rare in POLYCODE.md and the simple sweep is
// sufficient for the normal authoring pattern.
export function stripHtmlComments(text) {
  if (typeof text !== 'string' || !text) return '';
  // Preserve fenced code blocks. Split on triple-backtick, keep odd indices
  // verbatim, strip comments in even indices (prose blocks).
  const parts = text.split(/(```[\s\S]*?```)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(/<!--[\s\S]*?-->/g, '');
  }
  return parts.join('');
}

// Resolve an @import <path> directive. `basePath` is the directory of the
// POLYCODE.md that contains the directive — relative paths resolve from
// there. Absolute paths are accepted verbatim (matches Claude Code).
// Returns the resolved content (with its own @imports expanded and HTML
// comments stripped) or null if the target is missing / unreadable.
function resolveImport(importPath, basePath, depth, visited) {
  if (depth >= MAX_IMPORT_DEPTH) return null;
  const target = isAbsolute(importPath) ? importPath : resolve(basePath, importPath);
  // Cycle guard — don't re-expand a file already in the import chain.
  if (visited.has(target)) return null;
  try {
    if (!existsSync(target)) return null;
    const st = statSync(target);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  let content;
  try {
    content = readFileSync(target, 'utf8');
  } catch {
    return null;
  }
  // Recurse: the imported file may contain its own @imports.
  const nextVisited = new Set(visited);
  nextVisited.add(target);
  return expandImports(stripHtmlComments(content), dirname(target), depth + 1, nextVisited);
}

// Walk the string line-by-line; replace `@import <path>` occurrences with
// the imported content. Non-matching lines pass through untouched. Depth
// increments on every recursion; the cap is 5.
export function expandImports(text, basePath, depth = 0, visited = null) {
  if (typeof text !== 'string' || !text) return '';
  const seen = visited || new Set();
  const lines = text.split('\n');
  const out = [];
  for (const line of lines) {
    const m = line.match(/^\s*@import\s+(.+?)\s*$/);
    if (m) {
      const imported = resolveImport(m[1], basePath, depth, seen);
      if (imported !== null) {
        out.push(imported);
        continue;
      }
      // Unresolved @import: keep the line as a plain comment marker so the
      // user can see what we tried. Don't fail the walk.
      out.push(`<!-- @import unresolved: ${m[1]} -->`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

// Read POLYCODE.md + POLYCODE.local.md at a single directory. POLYCODE.md
// first (the shared project file), then POLYCODE.local.md (the per-user
// override, typically gitignored). Both are optional; a directory with
// neither contributes nothing. HTML comments are stripped, @imports are
// resolved, results are concatenated in that order.
function readDirContext(dir) {
  const pieces = [];
  for (const name of [POLYCODE_FILE, POLYCODE_LOCAL_FILE]) {
    const p = join(dir, name);
    try {
      if (!existsSync(p)) continue;
      const st = statSync(p);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }
    try {
      const raw = readFileSync(p, 'utf8');
      const expanded = expandImports(stripHtmlComments(raw), dir, 0, new Set([p]));
      if (expanded.trim()) {
        pieces.push({ file: p, content: expanded });
      }
    } catch {
      // unreadable — skip silently
    }
  }
  return pieces;
}

// Walk from `startDir` upward to filesystem root. Collect POLYCODE.md +
// POLYCODE.local.md at each level. Return an ordered list of pieces where
// the project-root piece is at index 0 and the cwd piece is last. Within
// a single directory, POLYCODE.md appears before POLYCODE.local.md (last-
// wins ordering: the local override is concatenated AFTER the shared file
// at the same depth).
function walkUpward(startDir) {
  const dirs = [];  // array of { dir, pieces: [{ dir, file, content }...] }, deepest-first
  let dir;
  try {
    dir = resolve(startDir);
  } catch {
    return [];
  }
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth++) {
    const pieces = readDirContext(dir);
    if (pieces.length > 0) {
      dirs.push(pieces.map((p) => ({ dir, ...p })));
    }
    const parent = dirname(dir);
    if (parent === dir) break;  // at filesystem root
    dir = parent;
  }
  // dirs is deepest-first, with each dir's pieces in POLYCODE.md -> local order.
  // Reverse the OUTER list so root-dir is first, cwd-dir is last, but keep
  // each inner list intact so POLYCODE.md stays before POLYCODE.local.md at
  // the same depth.
  dirs.reverse();
  const out = [];
  for (const dirPieces of dirs) {
    for (const piece of dirPieces) out.push(piece);
  }
  return out;
}

// Main entry point. Walk from cwd upward and return the concatenated
// context string ready for injection into the system prompt. `options.cap`
// (default 16000 chars) caps the final string so a deeply-nested project
// with verbose POLYCODE.md files cannot blow the prompt budget.
export function walk(cwd, options = {}) {
  const cap = typeof options.cap === 'number' ? options.cap : 16000;
  const pieces = walkUpward(cwd || process.cwd());
  if (pieces.length === 0) return '';
  const parts = [];
  for (const p of pieces) {
    const header = `<!-- source: ${p.file} -->`;
    parts.push(`${header}\n${p.content.trim()}`);
  }
  const joined = parts.join('\n\n');
  if (joined.length <= cap) return joined;
  // Keep the deepest (cwd) content intact; truncate from the top.
  return joined.slice(joined.length - cap);
}

// Return the ordered list of POLYCODE.md paths the walker discovered from
// `startDir` upward. Useful for /memory-style UI ("context loaded from
// these files"). Pure read-only; no side effects.
export function listSources(startDir) {
  const pieces = walkUpward(startDir || process.cwd());
  return pieces.map((p) => p.file);
}

// Lazy subdirectory loader. polycode's agentic loop calls this after a
// tool read (read_file / grep / glob) resolves a path below the agent's
// cwd. Behavior:
//   - If `dir` is above or equal to `cwd`, return '' — the root walk
//     already covered it.
//   - Otherwise walk from `dir` upward, stopping AT `cwd` (non-inclusive)
//     so we only add pieces the root walk did not already include. Return
//     the concatenated subdir content.
//   - A `cache` (Map-like) may be passed to memoize per-turn. Keys are
//     absolute directories; values are the computed string. Two read_file
//     calls into the same subdir in one turn only walk once.
export function loadSubdirContext(dir, cwd, cache = null) {
  if (!dir) return '';
  const absDir = resolve(dir);
  const absCwd = resolve(cwd || process.cwd());
  // If dir is not strictly below cwd, nothing extra is needed.
  const rel = relative(absCwd, absDir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return '';
  if (cache && cache.has(absDir)) return cache.get(absDir);
  // Walk from absDir up to (but not past) absCwd. Collect per-directory so
  // POLYCODE.md stays before POLYCODE.local.md at each depth when reversed.
  const dirs = [];  // deepest-first
  let cursor = absDir;
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth++) {
    // Stop BEFORE the root-walk boundary — cwd was already included in walk().
    if (cursor === absCwd) break;
    const dirPieces = readDirContext(cursor);
    if (dirPieces.length > 0) {
      dirs.push(dirPieces.map((p) => ({ dir: cursor, ...p })));
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (dirs.length === 0) {
    if (cache) cache.set(absDir, '');
    return '';
  }
  // Reverse outer list so shallowest (closer to cwd) is first, deepest
  // subdir last. Keep inner ordering intact (POLYCODE.md then .local.md).
  dirs.reverse();
  const parts = [];
  for (const dirPieces of dirs) {
    for (const p of dirPieces) parts.push(`<!-- source: ${p.file} -->\n${p.content.trim()}`);
  }
  const joined = parts.join('\n\n');
  if (cache) cache.set(absDir, joined);
  return joined;
}

// Build a fresh per-turn cache for loadSubdirContext. The agentic loop
// creates one of these at the start of every turn and passes it to every
// loadSubdirContext call. Per-turn lifetime means the agent picks up new
// POLYCODE.md files created mid-session, but doesn't re-walk the same
// subdir twice in the same turn.
export function createSubdirCache() {
  return new Map();
}
