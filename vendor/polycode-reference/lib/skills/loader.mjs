// lib/skills/loader.mjs
// Skill loader. Scans ~/.polycode/skills/, ./.polycode/skills/, and the
// bundled lib/skills/bundled/ directory. Parses YAML frontmatter into a
// structured record, caches modtime for change detection, and exposes a
// name-indexed map.
//
// A "skill" is a markdown file whose body is loaded lazily on invocation
// (see invocation.mjs). Frontmatter is tolerantly parsed — any missing
// field falls back to a sensible default. Skills override in priority:
//   1. User skills          (~/.polycode/skills/*.md)
//   2. Project skills        (./.polycode/skills/*.md)
//   3. Bundled skills        (lib/skills/bundled/*.md)
// The first match wins when the same skill name is defined in multiple
// locations.
//
// Parsing notes.
// - YAML frontmatter is a minimal subset: `key: value` and `key: [a, b]`
//   (flow list). No block lists, no nested objects. If we need richer
//   YAML later, we can depend on a real parser — for now this keeps the
//   module dep-free and portable.
// - The body is everything after the closing `---` line. It is NOT
//   pre-processed here; invocation.mjs handles shell-injection blocks
//   and variable substitution.

import { existsSync, readdirSync, readFileSync, statSync, watch as fsWatch } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const USER_SKILLS_DIR = join(homedir(), '.polycode', 'skills');
export const PROJECT_SKILLS_DIRNAME = join('.polycode', 'skills');
export const BUNDLED_SKILLS_DIR = join(__dirname, 'bundled');

const FRONTMATTER_DELIM = '---';

// ── Frontmatter parsing ─────────────────────────────────────────────

function parseFrontmatter(raw) {
  // Returns { meta, body }. If no frontmatter, meta is {} and body is raw.
  if (!raw.startsWith(FRONTMATTER_DELIM)) {
    return { meta: {}, body: raw };
  }
  const lines = raw.split(/\r?\n/);
  if (lines[0].trim() !== FRONTMATTER_DELIM) {
    return { meta: {}, body: raw };
  }
  // Find the closing --- line.
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === FRONTMATTER_DELIM) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return { meta: {}, body: raw };
  }
  const metaLines = lines.slice(1, closeIdx);
  const bodyLines = lines.slice(closeIdx + 1);
  // Trim a single leading blank line in the body for cleanliness.
  if (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift();
  const meta = {};
  for (const line of metaLines) {
    const m = line.match(/^\s*([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let rawVal = m[2].trim();
    // Strip inline comments (unquoted `# ...`).
    if (!rawVal.startsWith('"') && !rawVal.startsWith("'")) {
      const hashIdx = rawVal.indexOf('#');
      if (hashIdx >= 0) rawVal = rawVal.slice(0, hashIdx).trim();
    }
    meta[key] = coerceValue(rawVal);
  }
  return { meta, body: bodyLines.join('\n') };
}

function coerceValue(raw) {
  if (raw === '') return '';
  // Flow list: [a, b, c]
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim();
    if (inner === '') return [];
    return inner
      .split(',')
      .map((s) => s.trim())
      .map((s) => stripQuotes(s))
      .filter((s) => s.length > 0);
  }
  // Booleans.
  if (/^(true|false)$/i.test(raw)) return /^true$/i.test(raw);
  // Numbers.
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (/^-?\d+\.\d+$/.test(raw)) return Number(raw);
  return stripQuotes(raw);
}

function stripQuotes(s) {
  if (s.length < 2) return s;
  const first = s[0];
  const last = s[s.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return s.slice(1, -1);
  }
  return s;
}

// ── Skill record ───────────────────────────────────────────────────

function buildSkill({ name, path, meta, body, mtimeMs, source }) {
  // Sensible defaults for every frontmatter field.
  return {
    name: meta.name || name,
    description: meta.description || '',
    when_to_use: meta.when_to_use || meta['when-to-use'] || '',
    allowed_tools: normalizeList(meta['allowed-tools'] || meta.allowed_tools),
    model: meta.model || 'default',
    effort: meta.effort || 'default',
    context: meta.context || 'fork',
    agent: meta.agent || 'default',
    hooks: normalizeList(meta.hooks),
    paths: normalizeList(meta.paths),
    disable_model_invocation:
      meta['disable-model-invocation'] === true || meta.disable_model_invocation === true,
    user_invocable:
      meta['user-invocable'] === undefined && meta.user_invocable === undefined
        ? true
        : Boolean(meta['user-invocable'] ?? meta.user_invocable),
    body,
    meta,
    path,
    source,
    mtimeMs,
  };
}

function normalizeList(v) {
  if (Array.isArray(v)) return v.map((s) => String(s));
  if (v === undefined || v === null || v === '') return [];
  return [String(v)];
}

// ── Scanning ───────────────────────────────────────────────────────

function safeReaddir(dir) {
  try {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return [];
  }
}

function loadFromDir(dir, source) {
  const results = [];
  for (const f of safeReaddir(dir)) {
    const full = join(dir, f);
    try {
      const raw = readFileSync(full, 'utf8');
      const { meta, body } = parseFrontmatter(raw);
      const name = meta.name || f.replace(/\.md$/, '');
      const st = statSync(full);
      results.push(
        buildSkill({
          name,
          path: full,
          meta,
          body,
          mtimeMs: st.mtimeMs,
          source,
        })
      );
    } catch (err) {
      // Individual skill parse failure: skip silently, don't fail the loader.
      continue;
    }
  }
  return results;
}

/**
 * Scan all three skill roots and build a name-indexed map. User > project > bundled.
 *
 * @param {string} [cwd] project root (for ./.polycode/skills lookup)
 * @returns {{ byName: Map<string, object>, sources: object, roots: string[] }}
 */
export function loadSkills(cwd = process.cwd()) {
  const userDir = USER_SKILLS_DIR;
  const projectDir = join(cwd, PROJECT_SKILLS_DIRNAME);
  const bundledDir = BUNDLED_SKILLS_DIR;

  const user = loadFromDir(userDir, 'user');
  const project = loadFromDir(projectDir, 'project');
  const bundled = loadFromDir(bundledDir, 'bundled');

  const byName = new Map();
  // Insert lowest priority first so higher priority overwrites.
  for (const s of bundled) byName.set(s.name, s);
  for (const s of project) byName.set(s.name, s);
  for (const s of user) byName.set(s.name, s);

  return {
    byName,
    sources: {
      user,
      project,
      bundled,
    },
    roots: [userDir, projectDir, bundledDir],
  };
}

/**
 * Quick lookup: return a skill record by name, or null.
 * @param {object} registry result of loadSkills()
 * @param {string} name
 */
export function getSkill(registry, name) {
  if (!registry || !registry.byName) return null;
  return registry.byName.get(name) || null;
}

// ── Live reload ────────────────────────────────────────────────────

/**
 * Watch all three skill roots. When anything changes, rebuild the
 * registry and call onChange(registry). Returns a close() function.
 * Best-effort: any watcher error is swallowed (fs.watch semantics vary
 * by OS), so the caller should also fall back to on-demand reload.
 */
export function watchSkills(cwd, onChange) {
  const roots = [USER_SKILLS_DIR, join(cwd, PROJECT_SKILLS_DIRNAME), BUNDLED_SKILLS_DIR];
  const watchers = [];
  let pendingTimer = null;
  const trigger = () => {
    if (pendingTimer) clearTimeout(pendingTimer);
    // Coalesce rapid events into one reload cycle.
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      try {
        onChange(loadSkills(cwd));
      } catch {
        /* swallow */
      }
    }, 200);
  };
  for (const dir of roots) {
    try {
      if (!existsSync(dir)) continue;
      const w = fsWatch(dir, { persistent: false }, () => trigger());
      watchers.push(w);
    } catch {
      /* fs.watch unsupported on this platform for this path */
    }
  }
  return () => {
    for (const w of watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    if (pendingTimer) clearTimeout(pendingTimer);
  };
}

// Exported for testing.
export const _internal = { parseFrontmatter, coerceValue };
