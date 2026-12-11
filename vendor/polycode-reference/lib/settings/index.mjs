// lib/settings/index.mjs
// Barrel + convenience accessors for the polycode settings pipeline.
//
// Usage from the CLI entry point:
//
//   import { getSettings, getPermissions } from './lib/settings/index.mjs';
//   const { settings, checkPermission, warnings } = getSettings();
//   for (const w of warnings) console.warn(`settings: ${w.scope}: ${w.message}`);
//   const decision = checkPermission({ tool: 'Bash', path: cmd });
//   if (decision.decision === 'deny') { ... }
//
// getSettings() memoizes the first load. Tests that need a fresh load call
// loadSettings() from load.mjs directly with explicit opts.

import { loadSettings } from './load.mjs';

let _cached = null;

/**
 * Load settings once per process (cached). Returns the full bundle from
 * load.mjs: `{settings, permissionScopes, effectiveSources, warnings, checkPermission, paths}`.
 */
export function getSettings(opts) {
  if (_cached && !opts) return _cached;
  const bundle = loadSettings(opts || {});
  if (!opts) _cached = bundle;
  return bundle;
}

/**
 * Convenience: just the permission predicate. Same cache as getSettings.
 */
export function getPermissions(opts) {
  return getSettings(opts).checkPermission;
}

/**
 * Reset the memoized settings. Primarily a test affordance.
 */
export function resetSettingsCache() {
  _cached = null;
}

export { loadSettings } from './load.mjs';
export { mergeScopes } from './precedence.mjs';
export { parseLine, compilePermissionPredicate } from './permission-grammar.mjs';
export {
  MANAGED_ONLY_KEYS,
  DEFAULTS,
  SCOPE_ORDER,
  PERMISSION_TOOLS,
  validateSettings,
} from './schema.mjs';
