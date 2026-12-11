// lib/settings/schema.mjs
// Polycode v2 settings schema. Declares the full settings object as a plain
// JS object + JSDoc types, the set of managed-only keys that cannot be
// overridden below managed scope, and the default value map. Consumed by
// load.mjs (merger + scope discovery) and permission-grammar.mjs (the per-
// scope permission line compiler).
//
// Four-tier precedence (high -> low):
//   1. Managed          (/Library/Application Support/Polycode/managed-settings.json,
//                        /etc/polycode/managed-settings.json,
//                        %ProgramData%\Polycode\managed-settings.json)
//   2. CLI args         (--allow="...", --deny="..."; process.argv)
//   3. Project-local    (./.polycode/settings.local.json, gitignored)
//   4. Project-shared   (./.polycode/settings.json, committed)
//   5. User             (~/.polycode/settings.json)
//
// Deny wins at any level. For allow-rules, higher-priority scope overrides
// lower. Managed allows may be overridden at lower levels ONLY IF the key is
// NOT in MANAGED_ONLY_KEYS.

/**
 * @typedef {'managed'|'cli-args'|'project-local'|'project-shared'|'user'} ScopeLabel
 */

/**
 * @typedef PermissionLine
 * @property {'allow'|'deny'} decision
 * @property {string} tool            One of 'Read'|'Edit'|'Write'|'Bash'|'Net'|'Any'
 * @property {string} pattern         Gitignore-style glob with a 4-prefix path
 * @property {ScopeLabel} source      Which scope supplied the line
 */

/**
 * @typedef ModelFallback
 * @property {string} primary
 * @property {string} [fallback]
 * @property {string} [secondaryFallback]
 */

/**
 * @typedef AutoMode
 * @property {boolean} [enabled]                 Default false.
 * @property {number}  [maxIterationsPerTurn]    Default 12.
 * @property {number}  [maxParallelTools]        Default 4.
 */

/**
 * @typedef HookPathSpec
 * @property {string} event    One of SessionStart | UserPromptSubmit | PreToolUse | ...
 * @property {string} path     Absolute or tilde-expanded path to the hook script
 */

/**
 * @typedef SandboxConfig
 * @property {boolean} [enabled]            Default true. When false, legacy exec.
 * @property {string[]} [networkAllowlist]  Domain allowlist. Empty = block all.
 * @property {string[]} [writeAllowExtra]   Extra write roots beyond cwd.
 */

/**
 * @typedef CrossProviderConfig
 * @property {boolean} [enabled]   Default false. When true AND a proposal has
 *                                 audience:'public', witness runs a second
 *                                 verification pass through a structurally
 *                                 different provider family. Phase 5D
 *                                 plumbing; Phase 6 flips the default.
 */

/**
 * @typedef Settings
 * @property {Object<string,string>} [env]                       Environment overrides
 * @property {string[]} [permissions]                            Gitignore-style permission lines
 * @property {ModelFallback} [modelFallback]
 * @property {AutoMode} [autoMode]
 * @property {HookPathSpec[]} [hooks]                            User-defined hook paths
 * @property {SandboxConfig} [sandbox]                           OS-level sandbox config
 * @property {CrossProviderConfig} [crossProvider]               Dormant cross-provider witness.
 *
 * @property {boolean} [allowUnsandboxedCommands]                Managed-only. Default true.
 * @property {boolean} [allowManagedHooksOnly]                   Managed-only. Default false.
 * @property {boolean} [disableBypassPermissionsMode]            Managed-only. Default false.
 * @property {string[]} [managedHookPaths]                       Managed-only. Paths that always run.
 * @property {boolean} [disableSkillShellExecution]              Managed-only. Default false.
 */

/**
 * Managed-only keys: can only be SET at the managed scope. Lower scopes that
 * attempt to supply these keys have their values ignored by the merger (with
 * a warning). The policy intent: an enterprise admin publishes a managed
 * config that is structurally unoverridable.
 */
export const MANAGED_ONLY_KEYS = Object.freeze([
  'allowUnsandboxedCommands',
  'allowManagedHooksOnly',
  'disableBypassPermissionsMode',
  'managedHookPaths',
  'disableSkillShellExecution',
]);

/**
 * Default values applied when no scope supplies a value. Defaults are the
 * "most permissive sane" choice: unsandboxed commands are allowed, bypass
 * mode is available, no hooks are forced. An admin who wants to lock this
 * down publishes a managed-settings.json that flips the switches.
 */
export const DEFAULTS = Object.freeze({
  env: {},
  permissions: [],
  modelFallback: {
    primary: 'llama-3.3-70b-versatile',
    fallback: 'moonshotai/kimi-k2-instruct-0905',
    secondaryFallback: 'openai/gpt-oss-120b',
  },
  autoMode: {
    enabled: false,
    maxIterationsPerTurn: 12,
    maxParallelTools: 4,
  },
  hooks: [],

  // OS-level sandbox. When enabled, bash commands run inside a Seatbelt
  // (macOS) / bubblewrap (Linux) jail with writes locked to cwd and
  // network restricted to the allowlist. Managed settings can force this
  // invariant via allowUnsandboxedCommands:false.
  sandbox: {
    enabled: true,
    networkAllowlist: ['api.anthropic.com', 'api.groq.com', 'registry.npmjs.org', 'github.com'],
    writeAllowExtra: [],
  },

  // Phase 5D: cross-provider witness. DORMANT BY DEFAULT. When enabled AND
  // a proposal carries audience:'public' (Phase 6 wires audience on the
  // deploy/publish tools; Phase 5D ships plumbing only), the witness
  // pipeline runs a second verification pass through a structurally
  // different provider family. Disagreement downgrades a VERIFIED verdict
  // to REFUTED with disagreement_source:'cross_provider'.
  crossProvider: {
    enabled: false,
  },

  // Managed-only keys — defaults documented here for the loader to fill in
  // when no managed config is present on the machine.
  allowUnsandboxedCommands: true,
  allowManagedHooksOnly: false,
  disableBypassPermissionsMode: false,
  managedHookPaths: [],
  disableSkillShellExecution: false,
});

/**
 * Tool names recognized by the permission grammar. Everything else must
 * funnel through `Any(...)` for maximum strictness.
 */
export const PERMISSION_TOOLS = Object.freeze([
  'Read',
  'Edit',
  'Write',
  'Bash',
  'Net',
  'Any',
]);

/**
 * The canonical ordered list of scope labels, highest priority first.
 * Deny rules from any scope take precedence over all allow rules.
 * Allow rules from a higher scope override allow rules from a lower scope.
 */
export const SCOPE_ORDER = Object.freeze([
  'managed',
  'cli-args',
  'project-local',
  'project-shared',
  'user',
]);

/**
 * Shallow validator: returns {ok, reason} for a parsed settings object.
 * Intentionally cheap — the merger tolerates partial objects by shape.
 */
export function validateSettings(s) {
  if (s === null || typeof s !== 'object') {
    return { ok: false, reason: 'settings must be an object' };
  }
  if (s.permissions !== undefined && !Array.isArray(s.permissions)) {
    return { ok: false, reason: 'permissions must be an array of strings' };
  }
  if (s.permissions && s.permissions.some((p) => typeof p !== 'string')) {
    return { ok: false, reason: 'permissions entries must be strings' };
  }
  if (s.env !== undefined && (typeof s.env !== 'object' || Array.isArray(s.env))) {
    return { ok: false, reason: 'env must be an object' };
  }
  if (s.hooks !== undefined && !Array.isArray(s.hooks)) {
    return { ok: false, reason: 'hooks must be an array' };
  }
  if (s.managedHookPaths !== undefined && !Array.isArray(s.managedHookPaths)) {
    return { ok: false, reason: 'managedHookPaths must be an array of strings' };
  }
  return { ok: true };
}
