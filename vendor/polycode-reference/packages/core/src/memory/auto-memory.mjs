// packages/core/src/memory/auto-memory.mjs
// Agent-authored auto-memory, separate from human-authored POLYCODE.md.
//
// Storage model. Two-tier.
//   ~/.polycode/memory/MEMORY.md       — index. One line per topic.
//                                        Loaded at session start.
//   ~/.polycode/memory/<topic>.md      — topic file. Loaded on demand when
//                                        the agent references its hook.
//
// The index is small, the topic files are large. This lets polycode
// surface a short "here's what you know" table at session start without
// dragging 50KB of historical detail into the system prompt. A topic is
// loaded only when its hook (a short string in the index line) actually
// matches something in the current turn.
//
// Human-authored POLYCODE.md and auto-memory are STRUCTURALLY DIFFERENT.
// POLYCODE.md lives in the user's project and describes the PROJECT.
// MEMORY.md lives in ~/.polycode/memory/ and describes WHAT THE AGENT
// LEARNED. The two never share files — the auto-memory distiller writes
// here, the user writes POLYCODE.md. Confusing the two is the category
// error this module exists to prevent.
//
// Pure-Node fs logic. No LLM calls.

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

const INDEX_MAX_LINES = 200;
const INDEX_MAX_BYTES = 25 * 1024;  // 25KB
const ENTRY_MAX_LINE_LENGTH = 150;

// Default paths. Override `root` in tests to redirect at a tmpdir. Every
// public function below accepts a root argument so callers don't have to
// monkey-patch homedir().
export function defaultRoot() {
  return join(homedir(), '.polycode', 'memory');
}

function indexPath(root) {
  return join(root || defaultRoot(), 'MEMORY.md');
}

function topicPath(root, file) {
  return join(root || defaultRoot(), file);
}

function ensureDir(root) {
  const r = root || defaultRoot();
  if (!existsSync(r)) mkdirSync(r, { recursive: true });
  return r;
}

// Parse a single index line into { title, file, hook }. The line format
// mirrors Claude Code's memory index: a markdown list item with a title,
// a link to the topic file, and an em-dash-free short hook describing
// what surface of work it's relevant to.
//
// Canonical form:
//   - [TITLE](file.md) — hook phrase.
//
// This parser is deliberately lenient: it accepts the canonical form, a
// bare bullet with a parenthetical file, or a frontmatter-free "Title:
// hook" shape. The point is robustness — agents write these, agents
// misremember formats, and we don't want a typo to wipe the index.
export function parseIndexLine(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  // Canonical: - [title](file) — hook
  const canonical = trimmed.match(/^[-*]\s*\[([^\]]+)\]\(([^)]+)\)\s*(?:[—-]|--)?\s*(.*)$/);
  if (canonical) {
    const [, title, file, hook] = canonical;
    return { title: title.trim(), file: file.trim(), hook: (hook || '').trim() };
  }
  // Bullet with parenthetical file: "- title (file.md)"
  const paren = trimmed.match(/^[-*]\s*(.+?)\s*\(([^)]+\.md)\)\s*(?:[—-]|--)?\s*(.*)$/);
  if (paren) {
    const [, title, file, hook] = paren;
    return { title: title.trim(), file: file.trim(), hook: (hook || '').trim() };
  }
  return null;
}

// Serialize an entry back to the canonical line form. Kept short (<= 150
// chars); anything longer gets its hook truncated with "..." so the
// index stays dense and scannable.
export function formatIndexLine({ title, file, hook }) {
  const t = String(title || '').trim();
  const f = String(file || '').trim();
  const h = String(hook || '').trim();
  if (!t || !f) return '';
  // Prefer the canonical "-" em-dash-free separator. The project voice
  // forbids em dashes globally (.claude/rules/alignment.md), so we use
  // a regular hyphen prefixed by a space. Readable, linter-safe.
  let line = h ? `- [${t}](${f}) - ${h}` : `- [${t}](${f})`;
  if (line.length > ENTRY_MAX_LINE_LENGTH) {
    // Truncate the hook, keep the link intact so the file is still loadable.
    const keep = ENTRY_MAX_LINE_LENGTH - (`- [${t}](${f}) - `).length - 3;
    const truncated = keep > 5 ? h.slice(0, keep) + '...' : '';
    line = truncated ? `- [${t}](${f}) - ${truncated}` : `- [${t}](${f})`;
  }
  return line;
}

// Read MEMORY.md and return parsed entries. Applies the 200-line / 25KB
// cap: if the file exceeds either, truncate to the first 200 lines, emit
// a warning into the returned `warnings` array, and move on. The agent
// can still append beyond the cap; load just won't ship the overflow.
export function loadMemoryIndex(options = {}) {
  const root = options.root || defaultRoot();
  const path = indexPath(root);
  const out = { entries: [], warnings: [], path, truncated: false };
  try {
    if (!existsSync(path)) return out;
    const st = statSync(path);
    let content = readFileSync(path, 'utf8');
    const byteLength = Buffer.byteLength(content, 'utf8');
    let lines = content.split('\n');
    if (byteLength > INDEX_MAX_BYTES || lines.length > INDEX_MAX_LINES) {
      const reason = byteLength > INDEX_MAX_BYTES
        ? `MEMORY.md is ${Math.round(byteLength / 1024)}KB (cap ${INDEX_MAX_BYTES / 1024}KB)`
        : `MEMORY.md has ${lines.length} lines (cap ${INDEX_MAX_LINES})`;
      out.warnings.push(`${reason}; loaded first ${INDEX_MAX_LINES} lines only. Trim or rotate the index.`);
      lines = lines.slice(0, INDEX_MAX_LINES);
      out.truncated = true;
    }
    for (const line of lines) {
      const parsed = parseIndexLine(line);
      if (parsed) out.entries.push(parsed);
    }
  } catch (err) {
    out.warnings.push(`loadMemoryIndex: ${err.message}`);
  }
  return out;
}

// Load a single topic file by its index `file` field (relative to the
// memory root). Returns null if missing. Size-capped at 20KB so a runaway
// topic file cannot blow the prompt budget.
const TOPIC_MAX_BYTES = 20 * 1024;

export function loadMemoryTopic(file, options = {}) {
  const root = options.root || defaultRoot();
  const path = topicPath(root, file);
  try {
    if (!existsSync(path)) return null;
    const st = statSync(path);
    if (!st.isFile()) return null;
    const content = readFileSync(path, 'utf8');
    const byteLength = Buffer.byteLength(content, 'utf8');
    if (byteLength > TOPIC_MAX_BYTES) {
      return content.slice(0, TOPIC_MAX_BYTES) + `\n\n<!-- topic truncated at ${TOPIC_MAX_BYTES} bytes -->`;
    }
    return content;
  } catch {
    return null;
  }
}

// Append a new entry to MEMORY.md. Idempotent: if an entry with the same
// `file` already exists, the line is updated in place instead of a new
// line being added (so repeated distills don't duplicate entries).
// Returns { added: boolean, updated: boolean, path } so callers can
// surface changes to the user.
export function appendMemoryIndex(entry, options = {}) {
  const { title, file, hook } = entry || {};
  if (!title || !file) return { added: false, updated: false, reason: 'missing title or file' };
  const root = ensureDir(options.root || defaultRoot());
  const path = indexPath(root);
  const newLine = formatIndexLine({ title, file, hook });
  if (!newLine) return { added: false, updated: false, reason: 'line format invalid' };

  let existing = '';
  try {
    if (existsSync(path)) existing = readFileSync(path, 'utf8');
  } catch { existing = ''; }

  const lines = existing.split('\n');
  let replacedAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseIndexLine(lines[i]);
    if (parsed && parsed.file === file) {
      lines[i] = newLine;
      replacedAt = i;
      break;
    }
  }

  if (replacedAt >= 0) {
    writeFileSync(path, lines.join('\n'), 'utf8');
    return { added: false, updated: true, path, lineNumber: replacedAt + 1 };
  }

  // No existing entry for this file. Append to the end.
  // Ensure there's a header on first write so the file is self-describing.
  let out;
  if (existing.trim().length === 0) {
    out = [
      '# polycode auto-memory index',
      '',
      '<!-- Agent-authored. polycode appends lines here when it distills',
      '     session knowledge into a persistent topic. To remove or edit',
      '     an entry, delete the line and (optionally) the sibling .md',
      '     file. Do not confuse this with POLYCODE.md — that file lives',
      '     in your project and describes the project itself. -->',
      '',
      newLine,
      '',
    ].join('\n');
  } else {
    // Append, keeping trailing newline hygiene.
    const trimmed = existing.replace(/\s+$/, '');
    out = `${trimmed}\n${newLine}\n`;
  }
  writeFileSync(path, out, 'utf8');
  return { added: true, updated: false, path };
}

// Write a topic file (overwrites on collision). Callers use this when the
// distiller produces a fresh topic summary. Path is derived from the
// entry's `file` field so the index line and the topic file stay in sync.
export function writeMemoryTopic(file, content, options = {}) {
  const root = ensureDir(options.root || defaultRoot());
  const path = topicPath(root, file);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, String(content || ''), 'utf8');
    return { ok: true, path };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

// Lightweight summary used by the session-start briefing. Returns the
// index entries as a ready-to-print text block. Used by bin/polycode.mjs
// to show "you remember these topics" without paying the cost of loading
// every topic file.
export function summarizeIndex(options = {}) {
  const { entries, warnings, truncated } = loadMemoryIndex(options);
  if (entries.length === 0) return { text: '', count: 0, warnings };
  const lines = [];
  for (const e of entries) {
    lines.push(e.hook ? `- ${e.title}: ${e.hook}` : `- ${e.title}`);
  }
  return { text: lines.join('\n'), count: entries.length, warnings, truncated };
}
