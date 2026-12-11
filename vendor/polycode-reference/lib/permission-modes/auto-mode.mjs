// lib/permission-modes/auto-mode.mjs
// Auto-mode is classifier-gated autonomy. Each tool call the agent tries
// to issue is checked against two natural-language pattern lists loaded
// from settings:
//
//   autoMode.allow[]       — patterns that auto-approve.
//   autoMode.soft_deny[]   — patterns that explicitly require prompting
//                            even if an `allow` rule would have matched.
//
// The pattern format mirrors Claude Code's documented shape:
//
//   Read(~/.polycode/**)         → toolName=Read, argMatch=`~/.polycode/**`
//   Write(~/safe-workspace/**)   → toolName=Write, argMatch=`~/safe-workspace/**`
//   Bash(rg *)                   → toolName=Bash, argMatch=`rg *` (shell-glob)
//
// The `toolName` is case-insensitive and maps loosely onto polycode's
// tool vocabulary:
//   Read → read_file, glob, grep, list_memory, fetch_url, web_search, describe_image
//   Write → write_file, edit_file, delete_file, preview, generate_image
//   Bash → bash
// A bare tool name (no parens) means "any call to that tool".
//
// The matcher is deterministic and regex-based — no LLM classifier is
// invoked from inside this module. The brief says "call the existing
// prompt classifier" but the existing classifier (packages/core/src/
// classifier/index.mjs) classifies USER PROMPTS into BUILD/EXPLAIN/META;
// it does NOT match tool-call patterns. The right reading of the brief
// is: reuse the classifier's regex + deterministic style (pure, <1ms,
// no fs/network) rather than reuse its functions. Here we follow that
// style — pattern matching is sync, side-effect-free, safe to call on
// every tool dispatch.
//
// Shell-glob syntax for `argMatch`:
//   *     — match any characters except path separator
//   **    — match any characters including separators (recursive)
//   ~     — expand to homedir at match time
//   `rg *`— bash-style: first token must match, remaining args free
//
// Negative match (`!pattern`) is supported inside allow[] to express
// "allow everything except X" without needing soft_deny.

import { homedir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import { WRITE_TOOLS, READ_TOOLS, BASH_TOOL, PROTOCOL_TOOLS } from './modes.mjs';

// Map a Claude-Code-style tool name to polycode's tool names. This is
// how `Write(~/**)` ends up gating write_file, edit_file, delete_file,
// preview, and generate_image — all of which are "writes" in intent.
const TOOL_ALIASES = {
  read: new Set([...READ_TOOLS]),
  write: new Set([...WRITE_TOOLS]),
  bash: new Set([BASH_TOOL]),
  edit: new Set(['write_file', 'edit_file']),
  // Explicit aliases so a user can pattern-match a single tool directly.
  read_file: new Set(['read_file']),
  write_file: new Set(['write_file']),
  edit_file: new Set(['edit_file']),
  delete_file: new Set(['delete_file']),
  preview: new Set(['preview']),
  generate_image: new Set(['generate_image']),
  grep: new Set(['grep']),
  glob: new Set(['glob']),
  web_search: new Set(['web_search']),
  fetch_url: new Set(['fetch_url']),
  describe_image: new Set(['describe_image']),
  list_memory: new Set(['list_memory']),
  task_done: new Set(['task_done']),
};

/**
 * Expand `~` to the user's home directory. Leaves everything else alone.
 * @param {string} p
 * @returns {string}
 */
function expandTilde(p) {
  if (typeof p !== 'string' || !p.startsWith('~')) return p;
  return p.replace(/^~/, homedir());
}

/**
 * Translate a shell-style glob ("~/.polycode/**", "rg *") into an anchored
 * regex. Supports * and ** with sep-awareness. Anchored at both ends so
 * a glob matches exactly the portion of path or command it names.
 *
 * @param {string} glob
 * @returns {RegExp}
 */
function globToRegex(glob) {
  const expanded = expandTilde(glob);
  let out = '^';
  let i = 0;
  while (i < expanded.length) {
    const c = expanded[i];
    if (c === '*') {
      // Lookahead for **
      if (expanded[i + 1] === '*') {
        // ** matches any chars including separators
        out += '.*';
        i += 2;
        // Eat an optional trailing slash so `**/` behaves like `**`.
        if (expanded[i] === '/' || expanded[i] === '\\') i++;
        continue;
      }
      // Single * matches any char except sep
      out += '[^/\\\\]*';
      i += 1;
      continue;
    }
    if (c === '?') {
      out += '[^/\\\\]';
      i += 1;
      continue;
    }
    // Normalize both / and \ to match either separator so the pattern
    // works on POSIX and Windows without the user re-authoring.
    if (c === '/' || c === '\\') {
      out += '[/\\\\]';
      i += 1;
      continue;
    }
    // Regex metacharacters that need escape.
    if (/[.+^$(){}|[\]]/.test(c)) {
      out += '\\' + c;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  out += '$';
  return new RegExp(out);
}

/**
 * Parse a single pattern string like "Read(~/.polycode/**)", "Write",
 * "!Bash(rm *)" into structured form.
 *
 * @param {string} pat
 * @returns {{ negate: boolean, toolKey: string, argGlob: string | null } | null}
 */
function parsePattern(pat) {
  if (typeof pat !== 'string') return null;
  let s = pat.trim();
  if (!s) return null;
  const negate = s.startsWith('!');
  if (negate) s = s.slice(1).trim();

  // Split off the optional argument glob: `Name(arg)`.
  const mParen = s.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)\s*$/);
  let toolKey = '';
  let argGlob = null;
  if (mParen) {
    toolKey = mParen[1].toLowerCase();
    argGlob = mParen[2];
  } else {
    toolKey = s.toLowerCase();
  }
  if (!toolKey) return null;
  return { negate, toolKey, argGlob };
}

/**
 * Pull the path or command string out of a tool's args, for matching
 * against a pattern's argGlob.
 *
 * @param {string} toolName
 * @param {object} args
 * @returns {string | null}
 */
function extractArgString(toolName, args) {
  const a = args || {};
  switch (toolName) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'delete_file':
    case 'describe_image':
    case 'generate_image':
      return String(a.path || '');
    case 'preview':
      return String(a.filename || '');
    case 'glob':
      return String(a.pattern || '');
    case 'grep':
      return String(a.pattern || '');
    case 'web_search':
      return String(a.query || '');
    case 'fetch_url':
      return String(a.url || '');
    case 'bash':
      return String(a.command || '');
    default:
      return null;
  }
}

/**
 * Resolve a path argument against a cwd so matching works whether the
 * agent supplied a relative or absolute path. Returns the string if the
 * input isn't a path (bash command, search query).
 *
 * @param {string} toolName
 * @param {string} rawArg
 * @param {string} cwd
 * @returns {string}
 */
function normalizeArgForMatch(toolName, rawArg, cwd) {
  if (!rawArg) return '';
  // Only path-shaped tools get resolved. bash/search/web are matched verbatim.
  const isPathTool =
    toolName === 'read_file' ||
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName === 'delete_file' ||
    toolName === 'describe_image' ||
    toolName === 'generate_image' ||
    toolName === 'preview';
  if (!isPathTool) return String(rawArg);
  const expanded = expandTilde(rawArg);
  if (isAbsolute(expanded)) return expanded;
  return resolve(cwd || process.cwd(), expanded);
}

/**
 * Check whether a single parsed pattern matches a tool call.
 * @param {object} parsed — from parsePattern
 * @param {string} toolName
 * @param {string} argStr — the extracted, normalized argument
 * @returns {boolean}
 */
function patternMatches(parsed, toolName, argStr) {
  if (!parsed) return false;
  const alias = TOOL_ALIASES[parsed.toolKey];
  if (!alias) return false;
  if (!alias.has(toolName)) return false;
  if (parsed.argGlob == null) return true; // bare tool name matches any args
  // For bash, match command verbatim against glob (bash commands are
  // matched on the whole command string). For path tools, match the
  // normalized absolute path.
  const re = globToRegex(parsed.argGlob);
  return re.test(argStr);
}

/**
 * Run the allow/soft_deny check and return a decision.
 *
 * Algorithm:
 *   1. If any soft_deny pattern matches → prompt (reason: soft_deny).
 *   2. If any allow pattern matches (respecting negations) → run.
 *   3. Otherwise → prompt (no match; conservative default).
 *
 * Protocol tools (task_done) always run.
 *
 * @param {string} toolName
 * @param {object} args
 * @param {object} settings — { autoMode: { allow?, soft_deny? } }
 * @param {string} cwd
 * @returns {{ decision: 'run' | 'prompt', reason?: string, matchedPattern?: string }}
 */
export function decideInAutoMode(toolName, args, settings, cwd) {
  if (PROTOCOL_TOOLS.has(toolName)) {
    return { decision: 'run', reason: 'protocol tool (always runs)' };
  }

  const auto = (settings && settings.autoMode) || {};
  const allowPatterns = Array.isArray(auto.allow) ? auto.allow : [];
  const softDenyPatterns = Array.isArray(auto.soft_deny) ? auto.soft_deny : [];

  const rawArg = extractArgString(toolName, args);
  const normalized = rawArg == null ? '' : normalizeArgForMatch(toolName, rawArg, cwd);

  // 1. Soft-deny check. Any soft-deny hit wins — user intent is explicit
  //    that this shape needs confirmation.
  for (const pat of softDenyPatterns) {
    const parsed = parsePattern(pat);
    if (patternMatches(parsed, toolName, normalized)) {
      return {
        decision: 'prompt',
        reason: `matched soft_deny pattern "${pat}"`,
        matchedPattern: pat,
      };
    }
  }

  // 2. Allow check. Walk in order; first positive match approves unless a
  //    later negation excludes it. We flip an internal `allowed` flag as
  //    we go so `allow = ["Read", "!Read(/etc/**)"]` works.
  let allowed = false;
  let matchedPattern = null;
  for (const pat of allowPatterns) {
    const parsed = parsePattern(pat);
    if (!patternMatches(parsed, toolName, normalized)) continue;
    if (parsed.negate) {
      allowed = false;
      matchedPattern = pat;
    } else {
      allowed = true;
      matchedPattern = pat;
    }
  }
  if (allowed) {
    return { decision: 'run', reason: `matched allow pattern "${matchedPattern}"`, matchedPattern };
  }

  // 3. No rule matched. Conservative default is to prompt.
  return {
    decision: 'prompt',
    reason:
      `no auto-mode rule matches ${toolName}(${(rawArg || '').slice(0, 60)}). ` +
      `Add an allow pattern in settings.autoMode.allow to approve this shape.`,
  };
}

// Exported helpers for tests.
export { parsePattern, globToRegex, patternMatches, TOOL_ALIASES };
