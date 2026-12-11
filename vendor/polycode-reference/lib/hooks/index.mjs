// lib/hooks/index.mjs
// Barrel for the typed hook registry. Re-exports the dispatcher, event
// catalog, and matcher utilities. Also provides a legacy `fireHook(event,
// payload, hookDir?)` back-compat shim so existing callers in bin/polycode.mjs
// keep working without a rewrite.
//
// Legacy callers passed `hookDir` (a filesystem directory of event-named
// scripts). The new world loads hooks from settings.json instead. The shim
// still accepts hookDir for signature compat; if set, it ALSO scans that
// directory for event-named scripts and wraps them as `command` hooks on the
// fly. This keeps ~/.polycode/hooks/*.sh scripts working in parallel with
// settings.json-registered hooks.

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { EVENTS, EVENT_NAMES, isKnownEvent } from './events.mjs';
import { compileMatcher } from './matcher.mjs';
import {
  HookDispatcher,
  loadHookConfig,
  getDefaultDispatcher,
  resetDefaultDispatcher,
} from './dispatcher.mjs';
import { runCommandHandler } from './handlers/command.mjs';
import { runHttpHandler } from './handlers/http.mjs';
import { runPromptHandler } from './handlers/prompt.mjs';
import { runAgentHandler } from './handlers/agent.mjs';
import {
  BUILTIN_HOOK_REGISTRATIONS,
  runBuiltinWitnessHandler,
} from './builtin-witnesses.mjs';

export {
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
};

// Legacy HOOK_EVENTS set kept for callers that imported it from lib/hooks.mjs.
export const HOOK_EVENTS = new Set(EVENT_NAMES);

/**
 * Legacy fireHook(event, payload, hookDir?) → { action: 'allow'|'block', reason?, contextInjection? }
 *
 * Semantics preserved from lib/hooks.mjs:
 *   - unknown event → { action: 'allow', reason: 'unknown event' }
 *   - no hook dir + no settings-registered hooks → { action: 'allow', reason: 'no hook' }
 *   - blocking result mapped to action:'block'
 *
 * New world: also dispatches through the typed dispatcher (settings.json
 * registrations), then folds in directory-based legacy scripts as one-shot
 * command handlers.
 *
 * @param {string} eventName
 * @param {object} payload
 * @param {string} [hookDir]
 */
export async function fireHook(eventName, payload, hookDir) {
  if (!isKnownEvent(eventName)) {
    return { action: 'allow', reason: 'unknown event' };
  }

  // First, dispatch through the typed registry.
  const dispatcher = getDefaultDispatcher();
  const typedResult = await dispatcher.fire(eventName, payload || {});

  // Fold in legacy filesystem hooks (single file per event name).
  let legacyResult = null;
  if (hookDir && typeof hookDir === 'string' && existsSync(hookDir)) {
    legacyResult = await runLegacyFsHook(eventName, payload, hookDir);
  }

  // Aggregate: any block wins.
  const blocked =
    typedResult.decision === 'block' ||
    legacyResult?.decision === 'block';

  if (blocked) {
    const reasons = [
      ...typedResult.reasons.filter(Boolean),
      legacyResult?.reason,
    ].filter(Boolean);
    return {
      action: 'block',
      reason: reasons.join('; ').slice(0, 400) || 'blocked',
      primitives: firstPrimitivesFrom(typedResult.results),
      verdict: firstVerdictFrom(typedResult.results),
    };
  }

  const contextInjection =
    legacyResult?.contextInjection ||
    typedResult.results.map((r) => r.contextInjection).filter(Boolean).join('\n') ||
    undefined;

  return {
    action: 'allow',
    reason: typedResult.reasons.join('; ') || legacyResult?.reason,
    contextInjection,
    primitives: firstPrimitivesFrom(typedResult.results),
    verdict: firstVerdictFrom(typedResult.results),
  };
}

function firstPrimitivesFrom(results) {
  for (const r of results) {
    if (r.primitives) return r.primitives;
  }
  return undefined;
}

function firstVerdictFrom(results) {
  for (const r of results) {
    if (r.verdict) return r.verdict;
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────
// Legacy filesystem hook discovery (was lib/hooks.mjs). Kept intact so
// ~/.polycode/hooks/PreToolUse.sh keeps working.
// ─────────────────────────────────────────────────────────────────────
async function runLegacyFsHook(eventName, payload, hookDir) {
  const candidates = [
    join(hookDir, eventName),
    join(hookDir, `${eventName}.sh`),
    join(hookDir, `${eventName}.mjs`),
    join(hookDir, `${eventName}.js`),
  ];
  const hookPath = candidates.find((p) => {
    try { return existsSync(p) && statSync(p).isFile(); } catch { return false; }
  });
  if (!hookPath) return null;

  const isShell = hookPath.endsWith('.sh') || !hookPath.includes('.');
  const isNode = hookPath.endsWith('.mjs') || hookPath.endsWith('.js');

  if (isShell && process.platform === 'win32') {
    return { decision: 'allow', reason: 'shell hooks not supported on Windows; use .mjs' };
  }

  // Use the command handler with an appropriate invocation. Node scripts run
  // via process.execPath; shell scripts via sh.
  const command = isNode
    ? `${JSON.stringify(process.execPath)} ${JSON.stringify(hookPath)}`
    : `sh ${JSON.stringify(hookPath)}`;
  const res = await runCommandHandler({ command }, payload || {});
  return res;
}
