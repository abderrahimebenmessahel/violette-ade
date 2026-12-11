// lib/settings/precedence.mjs
// Four-tier precedence merger for the polycode settings pipeline.
// Consumes one raw object per scope, returns a merged settings object and
// the per-scope permission-line map the permission-grammar compiler needs.
//
// Rules (in spec order):
//   1. Managed scope wins for any MANAGED_ONLY_KEY. Lower scopes that try to
//      set a managed-only key are ignored (with a warning in warnings[]).
//   2. For non-managed-only scalar keys, the highest-priority scope that
//      supplied a value wins.
//   3. Permissions are NOT merged into one flat list. They stay per-scope so
//      the permission-grammar compiler can preserve "deny wins" across
//      scopes and "allow wins by priority." This mirrors Claude Code's
//      design.
//   4. `env` maps and `hooks` arrays are accumulated (higher priority first)
//      so managed hooks always run and managed env vars cannot be shadowed.

import { MANAGED_ONLY_KEYS, DEFAULTS, SCOPE_ORDER, validateSettings } from './schema.mjs';

/**
 * @typedef {import('./schema.mjs').ScopeLabel} ScopeLabel
 */

/**
 * @typedef RawScopedSettings
 * @property {ScopeLabel} scope
 * @property {Object | null} data       Parsed JSON object (or null if file missing)
 * @property {string} [sourcePath]      Where the file was read from (for diagnostics)
 */

/**
 * @typedef MergedSettings
 * @property {Object} settings                                   Merged, defaults-filled
 * @property {Array<{scope: ScopeLabel, lines: string[]}>} permissionScopes   Per-scope permission lines in precedence order
 * @property {Array<{scope: ScopeLabel, message: string}>} warnings           Soft errors (managed-only violations, parse fallbacks)
 * @property {Record<string, ScopeLabel>} effectiveSources                    Which scope supplied each key
 */

/**
 * Merge a list of per-scope raw settings objects into one canonical settings
 * object. The caller provides the objects in their discovered form
 * (highest precedence first). Missing scopes are represented by
 * `{scope, data: null}`.
 *
 * @param {RawScopedSettings[]} scopedRaw
 * @returns {MergedSettings}
 */
export function mergeScopes(scopedRaw) {
  const warnings = [];
  const effectiveSources = {};

  // Normalize + validate. Invalid objects become empty + warn.
  const scoped = [];
  for (const label of SCOPE_ORDER) {
    const raw = scopedRaw.find((s) => s.scope === label) || { scope: label, data: null };
    if (raw.data == null) {
      scoped.push({ scope: label, data: {} });
      continue;
    }
    const v = validateSettings(raw.data);
    if (!v.ok) {
      warnings.push({ scope: label, message: `invalid settings at ${raw.sourcePath || label}: ${v.reason}` });
      scoped.push({ scope: label, data: {} });
      continue;
    }
    scoped.push({ scope: label, data: raw.data });
  }

  // Start from defaults; remember that anything filled from defaults is
  // labeled 'default' in effectiveSources.
  const merged = deepClone(DEFAULTS);
  for (const k of Object.keys(merged)) effectiveSources[k] = 'default';

  // Pass 1: managed-only keys. Only managed may set them. Anything else
  // gets warned-and-ignored.
  const managed = scoped.find((s) => s.scope === 'managed').data;
  for (const key of MANAGED_ONLY_KEYS) {
    if (managed[key] !== undefined) {
      merged[key] = managed[key];
      effectiveSources[key] = 'managed';
    }
    for (const s of scoped) {
      if (s.scope === 'managed') continue;
      if (s.data[key] !== undefined) {
        warnings.push({
          scope: s.scope,
          message: `managed-only key '${key}' cannot be set at '${s.scope}' scope; ignoring`,
        });
      }
    }
  }

  // Pass 2: regular scalar + object keys. Walk scopes from highest priority
  // to lowest; first scope that supplies a key wins.
  const regularKeys = ['modelFallback', 'autoMode', 'sandbox'];
  for (const key of regularKeys) {
    for (const s of scoped) {
      if (s.data[key] !== undefined) {
        merged[key] = mergeStructured(merged[key], s.data[key]);
        effectiveSources[key] = s.scope;
        break;
      }
    }
  }

  // Pass 3: env. Accumulate highest-priority first — managed env vars
  // cannot be shadowed by user env vars with the same name.
  const envMerged = {};
  for (const s of scoped) {
    if (s.data.env && typeof s.data.env === 'object') {
      for (const [k, v] of Object.entries(s.data.env)) {
        if (envMerged[k] === undefined) envMerged[k] = v;
      }
    }
  }
  merged.env = envMerged;
  effectiveSources.env = 'merged';

  // Pass 4: hooks. Accumulate from highest priority first. Managed hooks
  // always run. If allowManagedHooksOnly is true, lower-scope hooks are
  // dropped.
  const hooksMerged = [];
  for (const s of scoped) {
    if (!Array.isArray(s.data.hooks)) continue;
    if (merged.allowManagedHooksOnly && s.scope !== 'managed') continue;
    for (const h of s.data.hooks) {
      if (!h || typeof h !== 'object') continue;
      hooksMerged.push({ ...h, _scope: s.scope });
    }
  }
  merged.hooks = hooksMerged;
  effectiveSources.hooks = merged.allowManagedHooksOnly ? 'managed' : 'merged';

  // Pass 5: permissions. Stay per-scope for the grammar compiler.
  const permissionScopes = scoped.map((s) => ({
    scope: s.scope,
    lines: Array.isArray(s.data.permissions) ? s.data.permissions.slice() : [],
  }));

  return {
    settings: merged,
    permissionScopes,
    warnings,
    effectiveSources,
  };
}

/**
 * Structured merge: for nested objects (modelFallback, autoMode), the higher
 * scope's partial object is layered on top of the existing merged object.
 * Scalars replace outright.
 */
function mergeStructured(current, next) {
  if (next === null || typeof next !== 'object' || Array.isArray(next)) return next;
  if (current === null || typeof current !== 'object' || Array.isArray(current)) {
    return { ...next };
  }
  return { ...current, ...next };
}

function deepClone(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(deepClone);
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = deepClone(v);
  return out;
}
