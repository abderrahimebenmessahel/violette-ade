// lib/permission-modes/modes.mjs
// Named permission modes for polycode. Each mode is a shift in the agent's
// default permission posture — the scaffolding shared by every substrate
// (chat / build / research / ingest) so behavior is consistent regardless
// of which substrate the router dispatched. This file owns the enum +
// the default-behavior table; the individual mode implementations live in
// sibling files (plan-mode.mjs, auto-mode.mjs, bypass-floor.mjs).
//
// Mode semantics (canonical):
//   default            — prompt-on-write. Reads always free.
//   acceptEdits        — auto-accept Edit/Write inside project cwd; prompt on system paths.
//   plan               — READ-ONLY analysis. No Write/Edit/mutating bash.
//                        Agent emits a numbered plan + plan_waiting canon
//                        row; /go flips back to the prior mode and executes.
//   auto               — classifier-gated autonomy. autoMode.allow[] matches
//                        run silently; soft_deny and unmatched prompt.
//   dontAsk            — deny everything not pre-approved in settings.
//                        No prompts. Silent denies logged.
//   bypassPermissions  — skip all prompts. bypass-floor.mjs still structurally
//                        blocks writes to .git / .vscode / .idea / .husky.
//
// Glyph is the one-char prompt indicator the REPL renders. `>` for default
// reads like a shell prompt; `〉` for plan reads as "next step"; `⚡` for
// auto reads as "fast"; `!` for bypass reads as "danger". The other three
// modes share `>` because they're common/safe enough that a distinct glyph
// would be noise. See bin/polycode.mjs:runRepl for the render path.

export const MODES = Object.freeze({
  DEFAULT: 'default',
  ACCEPT_EDITS: 'acceptEdits',
  PLAN: 'plan',
  AUTO: 'auto',
  DONT_ASK: 'dontAsk',
  BYPASS_PERMISSIONS: 'bypassPermissions',
});

// Display order for Shift+Tab cycling. Default sits at the top so
// Shift+Tab from any "surprising" mode eventually lands back on default
// without memorizing the full list.
export const MODE_ORDER = [
  MODES.DEFAULT,
  MODES.ACCEPT_EDITS,
  MODES.PLAN,
  MODES.AUTO,
  MODES.DONT_ASK,
  MODES.BYPASS_PERMISSIONS,
];

// Human-readable names. Keep terse — surfaced in /mode status and in the
// mode-switch confirmation line.
export const MODE_LABELS = Object.freeze({
  [MODES.DEFAULT]: 'default',
  [MODES.ACCEPT_EDITS]: 'accept edits',
  [MODES.PLAN]: 'plan (read-only)',
  [MODES.AUTO]: 'auto (classifier-gated)',
  [MODES.DONT_ASK]: "don't ask (allowlist-only)",
  [MODES.BYPASS_PERMISSIONS]: 'bypass permissions',
});

// One-char glyphs for the REPL prompt. Only three visible variations so
// users don't have to memorize a legend: default/acceptEdits/dontAsk all
// render as `>` (the normal case), plan as `〉`, auto as `⚡`, bypass as
// `!`. The glyph changes on mode switch so the indicator is live.
export const MODE_GLYPHS = Object.freeze({
  [MODES.DEFAULT]: '>',
  [MODES.ACCEPT_EDITS]: '>',
  [MODES.PLAN]: '\u3009',     // 〉
  [MODES.AUTO]: '\u26A1',     // ⚡
  [MODES.DONT_ASK]: '>',
  [MODES.BYPASS_PERMISSIONS]: '!',
});

// Tools that mutate state. Used by plan-mode (blocks all of these) and
// acceptEdits (auto-accepts the Edit/Write flavors inside cwd).
export const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'delete_file',
  'preview',
  'generate_image',
]);

// Tools that are pure read/query. Plan mode lets these through; default
// mode never prompts on them; auto mode treats them as always-allowed.
export const READ_TOOLS = new Set([
  'read_file',
  'grep',
  'glob',
  'web_search',
  'fetch_url',
  'describe_image',
  'list_memory',
]);

// Bash is its own category because it can be either read (ls, cat) or
// write (rm, mv). plan-mode.mjs ships a mutating-command sniffer for this.
export const BASH_TOOL = 'bash';

// Tools that can never be blocked by a mode — they're protocol, not work.
// task_done terminates the turn; without it the agent loop would hang.
export const PROTOCOL_TOOLS = new Set(['task_done']);

/**
 * Return true when `name` is a known permission mode.
 * @param {string} name
 * @returns {boolean}
 */
export function isValidMode(name) {
  return typeof name === 'string' && Object.values(MODES).includes(name);
}

/**
 * Return the next mode in MODE_ORDER after `current`. Wraps around.
 * Used by the Shift+Tab cycle handler in the REPL.
 * @param {string} current
 * @returns {string}
 */
export function nextMode(current) {
  const idx = MODE_ORDER.indexOf(current);
  if (idx < 0) return MODES.DEFAULT;
  return MODE_ORDER[(idx + 1) % MODE_ORDER.length];
}

/**
 * Friendly label for a mode. Falls back to the raw name if unknown.
 * @param {string} mode
 * @returns {string}
 */
export function modeLabel(mode) {
  return MODE_LABELS[mode] || mode;
}

/**
 * Prompt glyph for a mode. Always returns a one-char string.
 * @param {string} mode
 * @returns {string}
 */
export function modeGlyph(mode) {
  return MODE_GLYPHS[mode] || '>';
}
