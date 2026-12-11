// lib/hooks/events.mjs
// Typed hook event catalog. 20 discrete lifecycle events, each with a string
// name (the enum key IS the name), a matcher grammar, and a payload shape.
//
// Every hook handler receives a payload with these fields guaranteed:
//   { event, session_id, cwd, hook_event_name, ts }
// Plus the event-specific fields documented in EVENTS below.
//
// The dispatcher compiles matcher specs into predicates (see matcher.mjs).
// Handlers signal block via exit code 2 (command/http/prompt handlers).
// Exit code 0 = pass. Exit 1 or other non-zero = non-blocking error, logged.
//
// NB: This is NOT a generic string-bag. Events outside this set are no-ops
// (the dispatcher silently ignores them). This matters for forward compat:
// older polycode versions firing a new event on newer settings won't crash.

/**
 * @typedef {'SessionStart'|'UserPromptSubmit'|'PreToolUse'|'PostToolUse'|
 *   'PreToolUseFailure'|'PostToolUseFailure'|'PermissionRequest'|'PermissionDenied'|
 *   'SubagentStart'|'SubagentStop'|'WorktreeCreate'|'WorktreeRemove'|
 *   'PreCompact'|'PostCompact'|'Elicitation'|'ElicitationResult'|
 *   'SessionEnd'|'CwdChanged'|'TaskCreated'|'Stop'} EventName
 */

/**
 * Central catalog. Each key is the exact event name. Each value describes
 * the matcher grammar and documents the payload shape so tooling (and future
 * docs) can introspect without reading handler code.
 */
export const EVENTS = Object.freeze({
  // ─── session lifecycle ───
  SessionStart: {
    matcher: 'startup|resume|clear|compact',      // matches payload.source
    payload: 'source, session_id, cwd',
  },
  SessionEnd: {
    matcher: 'none',
    payload: 'session_id, cwd, reason',
  },
  Stop: {
    matcher: 'none',
    payload: 'session_id, cwd',                    // turn completed
  },

  // ─── user & prompt ───
  UserPromptSubmit: {
    matcher: 'prompt-glob',                        // matches payload.prompt substring
    payload: 'prompt, session_id, cwd',
  },

  // ─── tool-use ───
  PreToolUse: {
    matcher: 'toolName',                           // glob of toolName
    payload: 'toolName, toolArgs, session_id, cwd',
  },
  PostToolUse: {
    matcher: 'toolName',
    payload: 'toolName, toolArgs, toolResult, session_id, cwd',
  },
  PreToolUseFailure: {
    matcher: 'toolName',
    payload: 'toolName, toolArgs, error, session_id, cwd',
  },
  PostToolUseFailure: {
    matcher: 'toolName',
    payload: 'toolName, toolArgs, toolResult, error, session_id, cwd',
  },

  // ─── permissions ───
  PermissionRequest: {
    matcher: 'permissionKind',                     // e.g. 'bash', 'write_file'
    payload: 'kind, detail, session_id, cwd',
  },
  PermissionDenied: {
    matcher: 'permissionKind',
    payload: 'kind, detail, reason, session_id, cwd',
  },

  // ─── subagents ───
  SubagentStart: {
    matcher: 'agentName',
    payload: 'agentName, input, session_id, cwd',
  },
  SubagentStop: {
    matcher: 'agentName',
    payload: 'agentName, output, session_id, cwd',
  },

  // ─── worktrees ───
  WorktreeCreate: {
    matcher: 'path-glob',
    payload: 'path, branch, session_id, cwd',
  },
  WorktreeRemove: {
    matcher: 'path-glob',
    payload: 'path, session_id, cwd',
  },

  // ─── compaction ───
  PreCompact: {
    matcher: 'none',
    payload: 'session_id, cwd, tokens',
  },
  PostCompact: {
    matcher: 'none',
    payload: 'session_id, cwd, tokens_before, tokens_after',
  },

  // ─── elicitation (asking the user) ───
  Elicitation: {
    matcher: 'none',
    payload: 'prompt, session_id, cwd',
  },
  ElicitationResult: {
    matcher: 'none',
    payload: 'prompt, answer, session_id, cwd',
  },

  // ─── misc ───
  CwdChanged: {
    matcher: 'path-glob',
    payload: 'oldCwd, newCwd, session_id',
  },
  TaskCreated: {
    matcher: 'none',
    payload: 'taskId, description, session_id, cwd',
  },
});

export const EVENT_NAMES = Object.freeze(Object.keys(EVENTS));

/**
 * Whether a given string is a valid event name in this catalog.
 * Used by the dispatcher to silently drop unknown events (forward-compat).
 * @param {string} name
 * @returns {boolean}
 */
export function isKnownEvent(name) {
  return Object.prototype.hasOwnProperty.call(EVENTS, name);
}

/**
 * Decision shape returned by handlers and aggregated by the dispatcher.
 * Exit code 2 (or {decision:'block'}) → block. Exit 0 (or 'allow') → allow.
 * Other exit codes → non-blocking error.
 * @typedef {{decision:'allow'|'block'|'deny', reason?:string, contextInjection?:string}} HookDecision
 */
