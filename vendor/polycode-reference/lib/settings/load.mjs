// lib/settings/load.mjs
// Scope discovery + file reader for the polycode settings pipeline. Reads
// each scope's settings.json if it exists, parses CLI flags, and returns a
// list of RawScopedSettings suitable for mergeScopes().
//
// Scope paths (platform-aware):
//   Managed:         /Library/Application Support/Polycode/managed-settings.json (macOS)
//                    /etc/polycode/managed-settings.json                          (Linux)
//                    %ProgramData%\Polycode\managed-settings.json                 (Windows)
//   CLI args:        process.argv flags --allow="<pattern>", --deny="<pattern>"
//   Project-local:   ./.polycode/settings.local.json (gitignored)
//   Project-shared:  ./.polycode/settings.json       (committed)
//   User:            ~/.polycode/settings.json
//
// Philosophy: missing files are not errors; every scope can be absent. An
// invalid JSON file is a SOFT error (warning emitted, scope treated as
// empty) so a typo in one file cannot brick the CLI.

import { existsSync, readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { mergeScopes } from './precedence.mjs';
import { compilePermissionPredicate } from './permission-grammar.mjs';

/**
 * @typedef {import('./schema.mjs').ScopeLabel} ScopeLabel
 */

/**
 * Resolve the managed settings path for the current OS. Returns a string
 * even if the file does not exist — existence is checked at read time.
 */
export function resolveManagedPath() {
  const p = platform();
  if (p === 'darwin') {
    return '/Library/Application Support/Polycode/managed-settings.json';
  }
  if (p === 'win32') {
    const programData = process.env.ProgramData || 'C:\\ProgramData';
    return join(programData, 'Polycode', 'managed-settings.json');
  }
  // linux + everything else
  return '/etc/polycode/managed-settings.json';
}

/**
 * Walk up from `startDir` looking for a directory that contains a
 * `.polycode/` folder or a `package.json`. Returns the first match, or
 * `startDir` unchanged if nothing is found inside 20 levels. This is the
 * same heuristic bin/polycode.mjs uses for POLYCODE.md discovery.
 */
export function findProjectRoot(startDir) {
  let dir = resolve(startDir);
  for (let depth = 0; depth < 20; depth++) {
    if (existsSync(join(dir, '.polycode'))) return dir;
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return startDir;
}

/**
 * Read + JSON.parse a settings file. Returns `{data, warning?}` where:
 *  - missing file:       `{data: null}`
 *  - parse error:        `{data: null, warning: '...'}`
 *  - success:            `{data: <parsed>}`
 */
function readJson(path) {
  if (!existsSync(path)) return { data: null };
  try {
    const content = readFileSync(path, 'utf8');
    const data = JSON.parse(content);
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return {
        data: null,
        warning: `expected a JSON object at ${path}, ignoring`,
      };
    }
    return { data };
  } catch (err) {
    return {
      data: null,
      warning: `failed to parse ${path}: ${err.message}`,
    };
  }
}

/**
 * Parse CLI-scope flags from an argv array. Supports:
 *   --allow="Read(~/foo)"       (one allow line)
 *   --deny="!Bash(curl*)"       (one deny line; the ! is redundant on --deny)
 *   --setting="key=json"        (future: raw key-value override)
 *
 * Returns a partial settings object: `{permissions: [...lines]}` suitable
 * for merging at the 'cli-args' scope.
 */
export function parseCliArgs(argv) {
  const permissions = [];
  for (const raw of argv || []) {
    if (typeof raw !== 'string') continue;
    const allow = raw.match(/^--allow=(.*)$/);
    if (allow) {
      const body = stripQuotes(allow[1]);
      // --allow always implies allow semantics; if the user wrote `--allow=!Read(...)`
      // we preserve the leading ! (deny) to avoid silent surprises.
      permissions.push(body);
      continue;
    }
    const deny = raw.match(/^--deny=(.*)$/);
    if (deny) {
      const body = stripQuotes(deny[1]);
      // --deny ALWAYS denies. If the body does not already start with '!',
      // prepend it so the grammar parser sees a deny rule.
      permissions.push(body.startsWith('!') ? body : `!${body}`);
      continue;
    }
  }
  return { permissions };
}

function stripQuotes(s) {
  if (typeof s !== 'string') return s;
  if (s.length >= 2 && (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  )) return s.slice(1, -1);
  return s;
}

/**
 * Collect raw settings from all five scopes, merge per precedence, compile a
 * permission predicate, and return the whole bundle for the caller.
 *
 * @param {Object} [opts]
 * @param {string} [opts.cwd]           Override process.cwd() (for tests)
 * @param {string} [opts.homeDir]       Override os.homedir() (for tests)
 * @param {string} [opts.managedPath]   Override the managed-scope file path (for tests)
 * @param {string[]} [opts.argv]        CLI argv to parse (default: process.argv.slice(2))
 * @param {string} [opts.projectRoot]   Override project-root discovery
 */
export function loadSettings(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const home = opts.homeDir || homedir();
  const argv = opts.argv || process.argv.slice(2);
  const managedPath = opts.managedPath !== undefined ? opts.managedPath : resolveManagedPath();
  const projectRoot = opts.projectRoot || findProjectRoot(cwd);

  const readWarnings = [];

  const managed = readJson(managedPath);
  if (managed.warning) readWarnings.push({ scope: 'managed', message: managed.warning });

  const projectLocalPath = join(projectRoot, '.polycode', 'settings.local.json');
  const projectLocal = readJson(projectLocalPath);
  if (projectLocal.warning) readWarnings.push({ scope: 'project-local', message: projectLocal.warning });

  const projectSharedPath = join(projectRoot, '.polycode', 'settings.json');
  const projectShared = readJson(projectSharedPath);
  if (projectShared.warning) readWarnings.push({ scope: 'project-shared', message: projectShared.warning });

  const userPath = join(home, '.polycode', 'settings.json');
  const user = readJson(userPath);
  if (user.warning) readWarnings.push({ scope: 'user', message: user.warning });

  const cliData = parseCliArgs(argv);

  const scopedRaw = [
    { scope: 'managed',         data: managed.data,       sourcePath: managedPath },
    { scope: 'cli-args',        data: cliData,            sourcePath: '(argv)' },
    { scope: 'project-local',   data: projectLocal.data,  sourcePath: projectLocalPath },
    { scope: 'project-shared',  data: projectShared.data, sourcePath: projectSharedPath },
    { scope: 'user',            data: user.data,          sourcePath: userPath },
  ];

  const merged = mergeScopes(scopedRaw);
  const warnings = [...readWarnings, ...merged.warnings];

  const checkPermission = compilePermissionPredicate(merged.permissionScopes, {
    cwd,
    projectRoot,
  });

  return {
    settings: merged.settings,
    permissionScopes: merged.permissionScopes,
    effectiveSources: merged.effectiveSources,
    warnings,
    checkPermission,
    paths: {
      managed: managedPath,
      projectLocal: projectLocalPath,
      projectShared: projectSharedPath,
      user: userPath,
      projectRoot,
      cwd,
    },
  };
}
