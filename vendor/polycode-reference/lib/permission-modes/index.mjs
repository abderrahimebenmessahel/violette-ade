// lib/permission-modes/index.mjs
// Barrel + unified decision function for the six named permission modes.
// Every entry in the tool dispatcher (lib/agentic.mjs) passes through
// shouldFireTool(mode, toolName, args, ctx) → one of four decisions:
//
//   { decision: 'run' }                — fire the tool, no prompt.
//   { decision: 'prompt', reason }     — prompt the user before firing.
//   { decision: 'block',  reason }     — refuse (dontAsk with no match,
//                                        bypass-floor hit in strict modes).
//   { decision: 'plan_hold', reason }  — plan mode: convert into a plan
//                                        entry, do not fire.
//
// The agent loop decides how each decision surfaces: `run` fires inline,
// `prompt` (in a CLI without an actual prompt UI — this launch slice
// defers the interactive confirm to adapter-cli later) emits a tool_result
// the model reads next iteration saying "user declined"; `block` emits a
// tool_result carrying the block reason; `plan_hold` emits a tool_result
// telling the model to write the numbered plan instead of executing.
//
// Module state: currentMode is a tiny module-level holder. The REPL
// mutates it via setMode; runTurn reads it via currentMode. This is
// deliberate — the mode is a single user-facing switch, not a per-call
// parameter. A higher-level design (e.g. threading mode through every
// call site) would be correct if modes could differ between parallel
// turns, but polycode runs one turn at a time, so the singleton is the
// shape that reflects the domain.

import { MODES, MODE_ORDER, MODE_GLYPHS, WRITE_TOOLS, PROTOCOL_TOOLS, isValidMode, nextMode, modeLabel, modeGlyph } from './modes.mjs';
import { checkBypassFloor } from './bypass-floor.mjs';
import { decideInPlanMode, isMutatingBash, recordPlanWaiting, findLatestPlanWaiting, resolvePlanWaiting, hasUnresolvedPlan } from './plan-mode.mjs';
import { decideInAutoMode } from './auto-mode.mjs';
import { isAbsolute, resolve, relative } from 'node:path';

// Module-level mode holder. Default is `default` — the classic polycode
// behavior where reads are free and writes fire without prompting (v1.x
// semantics). Modes that diverge from v1.x are opt-in.
let _currentMode = MODES.DEFAULT;

/**
 * Return the active permission mode.
 * @returns {string}
 */
export function currentMode() {
  return _currentMode;
}

/**
 * Set the active permission mode. Validates the input.
 * @param {string} name
 * @returns {boolean} true if the mode was accepted
 */
export function setMode(name) {
  if (!isValidMode(name)) return false;
  _currentMode = name;
  return true;
}

/**
 * Classify a tool's path argument as "inside cwd" vs "system path".
 * acceptEdits uses this to auto-accept in-project writes while still
 * prompting on system-path writes (/etc, /usr, ~/.ssh etc.).
 *
 * @param {string} toolName
 * @param {object} args
 * @param {string} cwd
 * @returns {{ isSystemPath: boolean, resolvedPath: string | null }}
 */
function classifyWritePath(toolName, args, cwd) {
  const a = args || {};
  let raw = '';
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'delete_file' || toolName === 'generate_image') {
    raw = String(a.path || '');
  } else if (toolName === 'preview') {
    raw = String(a.filename || '');
  }
  if (!raw) return { isSystemPath: false, resolvedPath: null };
  const abs = isAbsolute(raw) ? raw : resolve(cwd || process.cwd(), raw);
  const rel = relative(cwd || process.cwd(), abs);
  // Inside cwd iff the relative path does not escape with `..`.
  const insideCwd = !rel.startsWith('..') && !rel.startsWith('/') && rel !== '';
  return { isSystemPath: !insideCwd, resolvedPath: abs };
}

/**
 * Decide whether a tool call should fire under the active mode.
 * The agent loop threads the current mode in explicitly (rather than
 * reading currentMode() here) so runs can be parameterized for tests.
 *
 * @param {string} mode — permission mode (one of MODES)
 * @param {string} toolName
 * @param {object} args
 * @param {{ cwd?: string, settings?: object }} ctx
 * @returns {{ decision: 'run' | 'prompt' | 'block' | 'plan_hold', reason?: string, matchedPattern?: string }}
 */
export function shouldFireTool(mode, toolName, args, ctx = {}) {
  const cwd = ctx.cwd || process.cwd();
  const settings = ctx.settings || {};

  // Protocol tools (task_done) always fire — they terminate turns.
  if (PROTOCOL_TOOLS.has(toolName)) {
    return { decision: 'run' };
  }

  // Bypass-floor is checked FIRST only for bypassPermissions — the floor
  // is a structural minimum specifically for that mode. Other modes use
  // their own logic (plan blocks everything mutating; dontAsk requires
  // allowlist hit; etc.).
  if (mode === MODES.BYPASS_PERMISSIONS) {
    const floor = checkBypassFloor(toolName, args, cwd);
    if (floor.blocked) {
      return { decision: 'prompt', reason: floor.reason };
    }
    return { decision: 'run' };
  }

  if (mode === MODES.PLAN) {
    return decideInPlanMode(toolName, args);
  }

  if (mode === MODES.AUTO) {
    return decideInAutoMode(toolName, args, settings, cwd);
  }

  if (mode === MODES.DONT_ASK) {
    // Dont-ask: deny silently unless a settings permission rule matches.
    // Reuse auto-mode's allow/soft_deny matcher shape but interpret an
    // unmatched case as a BLOCK (not a prompt). The user explicitly said
    // "don't ask me" — so no prompt path exists.
    if (toolName === 'bash' || WRITE_TOOLS.has(toolName)) {
      const allow = decideInAutoMode(toolName, args, settings, cwd);
      if (allow.decision === 'run') return { decision: 'run', reason: allow.reason };
      // dontAsk converts prompt → block. Log intent in the reason so
      // the agent loop's record phase captures the silent denial.
      return {
        decision: 'block',
        reason:
          `dontAsk mode blocked ${toolName} silently. ` +
          `Reason: ${allow.reason || 'no matching allow rule'}. ` +
          `To permit this, add a rule to settings.autoMode.allow and retry.`,
      };
    }
    // Reads always pass in dontAsk.
    return { decision: 'run' };
  }

  if (mode === MODES.ACCEPT_EDITS) {
    // acceptEdits: auto-accept Edit/Write inside cwd; prompt on system paths.
    if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'delete_file' || toolName === 'preview' || toolName === 'generate_image') {
      const { isSystemPath } = classifyWritePath(toolName, args, cwd);
      if (isSystemPath) {
        return {
          decision: 'prompt',
          reason:
            `acceptEdits auto-approves writes inside the project cwd, ` +
            `but this path resolves outside the cwd. Confirm before continuing.`,
        };
      }
      return { decision: 'run', reason: 'acceptEdits: in-cwd write auto-approved' };
    }
    if (toolName === 'bash' && isMutatingBash(args?.command || '')) {
      return {
        decision: 'prompt',
        reason:
          `acceptEdits auto-approves file writes but bash commands that mutate ` +
          `state (git, package managers, rm/mv/chmod etc.) still prompt so the ` +
          `user can confirm scope.`,
      };
    }
    return { decision: 'run' };
  }

  // MODES.DEFAULT — v1.x behavior: reads free, writes fire without prompt.
  // The explicit default preserves backward compatibility for existing
  // sessions that never set a mode. Users who want stricter behavior opt
  // into acceptEdits/auto/dontAsk.
  return { decision: 'run' };
}

// Re-export the mode vocabulary and helpers for callers. The REPL uses
// MODES + modeGlyph + nextMode for the Shift+Tab cycle and glyph; tests
// use the lower-level primitives to construct scenarios.
export {
  MODES,
  MODE_ORDER,
  MODE_GLYPHS,
  WRITE_TOOLS,
  PROTOCOL_TOOLS,
  isValidMode,
  nextMode,
  modeLabel,
  modeGlyph,
  // plan-mode helpers
  recordPlanWaiting,
  findLatestPlanWaiting,
  resolvePlanWaiting,
  hasUnresolvedPlan,
  isMutatingBash,
  // bypass floor
  checkBypassFloor,
};
