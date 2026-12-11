// lib/permission-modes/bypass-floor.mjs
// The structural minimum permission floor. Even in bypassPermissions mode
// — where the user has explicitly opted in to "don't prompt me on anything"
// — certain paths are NEVER writable without an explicit prompt. These are
// directories that, if clobbered, destroy work the user cannot easily
// recover:
//
//   .git     — the whole repo history. One `rm .git/HEAD` nukes the branch.
//   .vscode  — editor settings, launch configs, workspace config.
//   .idea    — JetBrains project files.
//   .husky   — git hooks. Overwriting these can rewrite commit behavior
//              silently across every future session.
//
// Reads against these paths are allowed. Bash commands that run against
// them are NOT categorically blocked (the agent may need `git log` which
// reads `.git`) — the floor only gates tool-dispatch writes that name a
// path INSIDE one of these directories. Bash mutation through a raw shell
// command stays a policy decision for higher modes; the floor addresses
// the shape of the problem Claude-Code-style permission modes carve out.
//
// The sentinel returned on a block — `{ decision: 'prompt', ... }` — is
// consumed by lib/permission-modes/index.mjs's shouldFireTool() and by
// lib/agentic.mjs at dispatch time. The floor NEVER auto-blocks outright
// because the user might legitimately need to modify a .git hook (rare,
// but real). Prompting-on-write surfaces the decision to a human.
//
// Cross-platform: path separators and literal directory names are matched
// case-sensitively on POSIX and case-insensitively on Windows. The regex
// walks the whole resolved path so nested directories still match (e.g.
// `packages/core/.git/config` is still protected).

import { isAbsolute, resolve, sep } from 'node:path';

// Directory names at risk of catastrophic silent damage. Kept as a literal
// list rather than a glob so there's zero ambiguity about what's guarded.
// If the ecosystem adds a new editor/tool that deserves the same treatment,
// update this list and add a test case alongside it.
const PROTECTED_DIR_NAMES = ['.git', '.vscode', '.idea', '.husky'];

// Case-insensitivity flag for Windows. Node's path module already normalizes
// separators on win32, but directory-name matching stays case-aware in the
// default regex. process.platform === 'win32' is checked once at module
// load to avoid per-call overhead.
const IS_WIN = process.platform === 'win32';

/**
 * Return true when the resolved absolute path is under one of the
 * structurally-protected directories.
 *
 * @param {string} absPath — resolved absolute path
 * @returns {{ protectedDir: string | null }}
 */
function findProtectedSegment(absPath) {
  if (typeof absPath !== 'string' || absPath.length === 0) {
    return { protectedDir: null };
  }
  // Split on the current platform separator so matching is correct on
  // both POSIX and Windows.
  const parts = absPath.split(sep).filter(Boolean);
  for (const part of parts) {
    const candidate = IS_WIN ? part.toLowerCase() : part;
    for (const name of PROTECTED_DIR_NAMES) {
      const target = IS_WIN ? name.toLowerCase() : name;
      if (candidate === target) return { protectedDir: name };
    }
  }
  return { protectedDir: null };
}

/**
 * Resolve a path argument against a cwd. Leaves already-absolute paths
 * alone. Mirrors the shape of agentic.mjs's ensureInsideCwd so the same
 * user-supplied path string is interpreted the same way across the codebase.
 *
 * @param {string} cwd
 * @param {string} targetPath
 * @returns {string}
 */
function resolvePath(cwd, targetPath) {
  if (!targetPath) return '';
  return isAbsolute(targetPath) ? targetPath : resolve(cwd || process.cwd(), targetPath);
}

/**
 * Check whether a tool call would write to a structurally-protected path.
 *
 * @param {string} toolName
 * @param {object} args
 * @param {string} cwd
 * @returns {{ blocked: boolean, protectedDir: string | null, reason: string }}
 */
export function checkBypassFloor(toolName, args, cwd) {
  const a = args || {};
  let targetPath = '';

  // Map each mutating tool to the arg that carries its target path.
  // Bash is handled separately — the floor looks for protected paths
  // literally inside the command string.
  switch (toolName) {
    case 'write_file':
    case 'edit_file':
    case 'delete_file':
      targetPath = String(a.path || '');
      break;
    case 'preview':
      targetPath = String(a.filename || '');
      break;
    case 'generate_image':
      targetPath = String(a.path || '');
      break;
    case 'bash': {
      // Scan the command for writes into the protected paths. This is a
      // conservative sketch: a command like `rm .git/HEAD` is an obvious
      // hit; `sh -c 'git log > .git/log.txt'` also trips it. Read-only
      // reads of .git (git log, git diff) don't name the directory in a
      // write context so they pass through — the shape we look for is
      // a literal mention of `.git/`, `.vscode/`, `.idea/`, `.husky/`
      // followed by a mutation shape (echo/rm/mv/cp/>/>>/tee/chmod).
      const cmd = String(a.command || '');
      const MUTATION_RE = /\b(rm|mv|cp|dd|truncate|tee|chmod|chown)\b|[>]{1,2}\s*[^|&;]*\S/;
      if (!MUTATION_RE.test(cmd)) return { blocked: false, protectedDir: null, reason: '' };
      for (const name of PROTECTED_DIR_NAMES) {
        // Look for `.git/`, `.git\\`, or `.git ` (trailing sep / whitespace)
        // so we don't trip on unrelated substrings like `.gitignore`.
        const re = new RegExp(`(^|\\s|['"\`])${name.replace('.', '\\.')}(/|\\\\|\\s|$)`, IS_WIN ? 'i' : '');
        if (re.test(cmd)) {
          return {
            blocked: true,
            protectedDir: name,
            reason:
              `bash command appears to mutate ${name}/ — ` +
              `bypass-floor blocks writes to .git, .vscode, .idea, .husky even in bypassPermissions mode. ` +
              `Confirm the intent by running the command outside polycode, or switch modes.`,
          };
        }
      }
      return { blocked: false, protectedDir: null, reason: '' };
    }
    default:
      return { blocked: false, protectedDir: null, reason: '' };
  }

  if (!targetPath) return { blocked: false, protectedDir: null, reason: '' };
  const abs = resolvePath(cwd, targetPath);
  const { protectedDir } = findProtectedSegment(abs);
  if (!protectedDir) return { blocked: false, protectedDir: null, reason: '' };

  return {
    blocked: true,
    protectedDir,
    reason:
      `target path (${targetPath}) resolves inside ${protectedDir}/. ` +
      `Even in bypassPermissions mode, writes to .git, .vscode, .idea, and .husky ` +
      `require explicit confirmation — these directories hold work the user ` +
      `cannot easily recover if clobbered.`,
  };
}

// Exported for tests and introspection.
export { PROTECTED_DIR_NAMES };
