// lib/settings/permission-grammar.mjs
// Gitignore-style permission grammar with 4 path prefixes.
//
// Line shape:            [!]<Tool>(<prefix><glob>)
// Tool:                  Read | Edit | Write | Bash | Net | Any
// Leading '!':           deny (bangs bind tighter than the tool)
// Prefixes (4 total):
//   //absolute-path      literal absolute path (POSIX) or device-rooted path
//   ~/home-relative      expands to os.homedir()
//   /project-relative    resolved against the project root (cwd that contains
//                        .polycode/ or package.json). If no project root can
//                        be found, falls back to cwd.
//   ./cwd-relative       resolved against the current working directory
//
// Deny wins: if any scope (any level) denies the (tool, path), the compiled
// predicate returns `{decision: 'deny', source: <scope>}`. Otherwise the
// highest-priority allow wins. If nothing matches, the predicate returns
// `{decision: 'allow', source: 'default'}` — the settings system is NOT the
// only gate (the runtime still scrubs secrets, forbidden commands, etc.).
//
// Symlink discipline: for a deny rule, we check BOTH the requested path and
// the symlink target. For an allow rule, we only check the requested path.
// That way a rule like `!Read(//etc/shadow)` denies access via a tame-looking
// symlink that actually points at the sensitive file.

import { homedir } from 'node:os';
import { resolve, isAbsolute, sep, join, relative } from 'node:path';
import { realpathSync, existsSync } from 'node:fs';
import { PERMISSION_TOOLS } from './schema.mjs';

/**
 * Compile a gitignore-style glob into a RegExp. Supports:
 *   *       any chars except '/'
 *   **      any chars including '/'
 *   ?       single char except '/'
 *   /       literal path separator
 *   .       literal
 *   anything else: literal with regex metachars escaped
 * A trailing '/' is tolerated (means "match any descendant").
 */
function globToRegex(glob) {
  // Normalize to POSIX slashes so the same pattern matches on Windows file
  // paths after the runtime also normalizes. The grammar is path-form, not
  // OS-form — authors write POSIX globs and polycode rewrites at compare
  // time.
  const g = glob.replace(/\\/g, '/');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        re += '.*';
        i++;
        // eat an optional trailing slash after ** so "foo/**" matches
        // "foo/bar" and "foo/bar/baz" both.
        if (g[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
      continue;
    }
    if (c === '?') { re += '[^/]'; continue; }
    if (c === '/') { re += '/'; continue; }
    if (/[a-zA-Z0-9_\-]/.test(c)) { re += c; continue; }
    re += '\\' + c;
  }
  // Treat a trailing '/' as "any descendant".
  if (re.endsWith('/')) re += '.*';
  return new RegExp('^' + re + '$');
}

/**
 * Parse one grammar line into a structured rule, or null if malformed.
 * Comments (starting with '#') and blank lines return null.
 *
 * @param {string} rawLine
 * @returns {null | { decision: 'allow'|'deny', tool: string, prefix: '//'|'~/'|'/'|'./', pattern: string, original: string }}
 */
export function parseLine(rawLine) {
  if (typeof rawLine !== 'string') return null;
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) return null;

  let decision = 'allow';
  let body = line;
  if (body.startsWith('!')) {
    decision = 'deny';
    body = body.slice(1).trim();
  }

  // Shape: Tool(pattern)
  const m = body.match(/^([A-Za-z]+)\(\s*(.+?)\s*\)\s*(?:#.*)?$/);
  if (!m) return null;
  const tool = m[1];
  if (!PERMISSION_TOOLS.includes(tool)) return null;

  const raw = m[2];
  // Determine prefix. Ordering matters: '//' before '/' so `//etc` is not
  // parsed as a bare-slash project-relative pattern.
  let prefix;
  let pattern;
  if (raw.startsWith('//')) {
    prefix = '//';
    pattern = raw.slice(2);
  } else if (raw.startsWith('~/') || raw === '~') {
    prefix = '~/';
    pattern = raw === '~' ? '' : raw.slice(2);
  } else if (raw.startsWith('./')) {
    prefix = './';
    pattern = raw.slice(2);
  } else if (raw.startsWith('/')) {
    prefix = '/';
    pattern = raw.slice(1);
  } else {
    // Bare pattern with no prefix — treat as project-relative. This is
    // the most user-friendly default: `Read(src/**)` means "read under
    // src/ of the project."
    prefix = '/';
    pattern = raw;
  }

  return { decision, tool, prefix, pattern, original: rawLine };
}

/**
 * Normalize an input path to the POSIX form used by the compiled regexes.
 * Expands tildes, resolves relative to cwd, collapses .. segments.
 */
function normalizePath(p, ctx) {
  let s = String(p || '');
  if (s.startsWith('~/') || s === '~') {
    s = s === '~' ? homedir() : join(homedir(), s.slice(2));
  }
  const abs = isAbsolute(s) ? s : resolve(ctx.cwd, s);
  return abs.replace(/\\/g, '/');
}

/**
 * Best-effort realpath resolution. Returns the normalized target path if the
 * file exists, otherwise the input unchanged. Safe to call on non-existent
 * paths — deny rules still fire on the author's declared path.
 */
function resolveSymlinkTarget(posixPath) {
  try {
    if (!existsSync(posixPath)) return posixPath;
    const real = realpathSync(posixPath);
    return real.replace(/\\/g, '/');
  } catch {
    return posixPath;
  }
}

/**
 * Resolve a rule pattern to the concrete base path BEFORE regex compile.
 * This is what gets realpath'd at compile time so the symlink-discipline
 * check has both the author's declared rule path AND its realpath to test
 * the requested path's realpath against. Returns the POSIX-form string.
 */
function resolveRuleBase(rule, ctx) {
  const { prefix, pattern } = rule;
  let base;
  if (prefix === '//') base = '/' + pattern;
  else if (prefix === '~/') base = join(homedir(), pattern);
  else if (prefix === './') base = join(ctx.cwd, pattern);
  else base = join(ctx.projectRoot, pattern);
  return base.replace(/\\/g, '/');
}

/**
 * Tool-op to rule-tool match. `Any` rules match every tool op. Specific rules
 * must match the op directly.
 */
function toolMatches(ruleTool, op) {
  if (ruleTool === 'Any') return true;
  return ruleTool === op;
}

/**
 * Build a permission predicate from an ordered collection of per-scope
 * permission lines. `scoped` is an array of `{scope, lines}` in precedence
 * order (highest first). Returns:
 *
 *   check({tool, path}) -> {decision, source, matchedRule?}
 *
 * Deny rules short-circuit at any scope. Allow rules win by scope priority.
 * If nothing matches, the default is `{decision: 'allow', source: 'default'}`.
 * The runtime's secret scrubber / forbidden-commands gate is the last line
 * of defense; this settings layer is additive policy.
 */
export function compilePermissionPredicate(scoped, ctx = {}) {
  const projectRoot = ctx.projectRoot || ctx.cwd || process.cwd();
  const cwd = ctx.cwd || process.cwd();
  const cctx = { projectRoot, cwd };

  // Flatten into compiled rules, preserving scope ordering. For each rule
  // we build TWO regexes: one against the author's declared base path,
  // and one against that base path's realpath (if it exists). The second
  // regex catches the "rule targets /var/..., requested path realpaths to
  // /private/var/..." case we actually hit on macOS temp-dirs.
  const compiled = [];
  for (const { scope, lines } of scoped) {
    for (const raw of lines) {
      const rule = parseLine(raw);
      if (!rule) continue;
      const base = resolveRuleBase(rule, cctx);
      const declaredRegex = globToRegex(base);
      let realRegex = null;
      // Only resolve realpath for paths that might actually exist — calling
      // existsSync on every rule is cheap enough once.
      try {
        if (existsSync(base)) {
          const realBase = realpathSync(base).replace(/\\/g, '/');
          if (realBase !== base) realRegex = globToRegex(realBase);
        }
      } catch {
        // ignore; declaredRegex alone is used.
      }
      compiled.push({ scope, rule, declaredRegex, realRegex });
    }
  }

  return function check({ tool, path }) {
    const posix = normalizePath(path, cctx);
    const target = resolveSymlinkTarget(posix);

    // Helper: any of {declaredRegex, realRegex} match any of {posix, target}.
    // deny rules use symlink-expanded matching on both sides to close the
    // tame-symlink gap. Allow rules match only the declared regex against
    // the raw input path (symlinks cannot grant permission, only lose it).
    function denyFires(c) {
      if (c.declaredRegex.test(posix) || c.declaredRegex.test(target)) return true;
      if (c.realRegex && (c.realRegex.test(posix) || c.realRegex.test(target))) return true;
      return false;
    }
    function allowFires(c) {
      return c.declaredRegex.test(posix);
    }

    // Pass 1: deny rules (any scope).
    for (const c of compiled) {
      if (c.rule.decision !== 'deny') continue;
      if (!toolMatches(c.rule.tool, tool)) continue;
      if (denyFires(c)) {
        return {
          decision: 'deny',
          source: c.scope,
          matchedRule: c.rule.original,
        };
      }
    }

    // Pass 2: allow rules in scope-priority order.
    for (const c of compiled) {
      if (c.rule.decision !== 'allow') continue;
      if (!toolMatches(c.rule.tool, tool)) continue;
      if (allowFires(c)) {
        return {
          decision: 'allow',
          source: c.scope,
          matchedRule: c.rule.original,
        };
      }
    }

    return { decision: 'allow', source: 'default' };
  };
}
