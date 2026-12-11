// lib/hooks.mjs
// Back-compat shim. The real implementation moved to lib/hooks/ (typed
// registry with 20 events, 4 handler kinds, exit-code-2-blocks convention).
// This file preserves the original import surface so existing callers
// (bin/polycode.mjs) keep working without edits. See lib/hooks/index.mjs for
// the current implementation.
//
// Legacy spec: hooks live under POLYCODE_HOOK_DIR (default ~/.polycode/hooks/)
// keyed by event name. Those scripts still work; they are dispatched as
// command-kind hooks by the new dispatcher when a hookDir is passed.
//
// NEW path (recommended): declare hooks in
//   ~/.polycode/settings.json
//   .polycode/settings.json
//   .polycode/settings.local.json
// under the "hooks" key. See lib/hooks/dispatcher.mjs for the schema.

export {
  fireHook,
  HOOK_EVENTS,
  EVENTS,
  EVENT_NAMES,
  isKnownEvent,
  compileMatcher,
  HookDispatcher,
  loadHookConfig,
  getDefaultDispatcher,
  resetDefaultDispatcher,
  runCommandHandler,
  runHttpHandler,
  runPromptHandler,
  runAgentHandler,
  BUILTIN_HOOK_REGISTRATIONS,
  runBuiltinWitnessHandler,
} from './hooks/index.mjs';
