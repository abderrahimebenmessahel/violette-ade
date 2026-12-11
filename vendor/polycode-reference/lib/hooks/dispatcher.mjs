// lib/hooks/dispatcher.mjs
// Typed hook dispatcher. Loads hook config from merged settings.json files,
// compiles matcher predicates, and fires registered hooks in order on event
// emission. Aggregates handler results: any block decision short-circuits
// and blocks; otherwise allow.
//
// Settings schema (merged user + project + project-local):
//   {
//     hooks: {
//       PreToolUse: [
//         { matcher: 'bash', handler: 'command', command: './check.sh' },
//         { matcher: 'write_file', handler: 'http', url: 'https://...' },
//         { matcher: '*', handler: 'prompt', prompt: 'Is this safe? ...' },
//       ],
//       PostToolUse: [ ... ],
//       ...
//     }
//   }
//
// Load order (last wins for duplicate keys, but hooks arrays are concatenated):
//   1. ~/.polycode/settings.json
//   2. .polycode/settings.json           (project)
//   3. .polycode/settings.local.json     (project, gitignored)
// Plus built-in witness hooks always registered.
//
// All handler kinds live behind the same dispatch contract:
//   runHandler(spec, payload, eventName) → Promise<HookDecision>
// so the dispatcher is agnostic to the kind beyond routing.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import { EVENTS, isKnownEvent } from './events.mjs';
import { compileMatcher } from './matcher.mjs';
import { runCommandHandler } from './handlers/command.mjs';
import { runHttpHandler } from './handlers/http.mjs';
import { runPromptHandler } from './handlers/prompt.mjs';
import { runAgentHandler } from './handlers/agent.mjs';
import {
  BUILTIN_HOOK_REGISTRATIONS,
  runBuiltinWitnessHandler,
} from './builtin-witnesses.mjs';

const HANDLER_KINDS = new Set(['command', 'http', 'prompt', 'agent', 'builtin-witness']);

function safeReadJson(path) {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Load merged hook config from the three settings files. Returns an object
 * keyed by event name with arrays of registrations. Unknown event keys are
 * silently dropped.
 */
export function loadHookConfig({ home = homedir(), cwd = process.cwd() } = {}) {
  const sources = [
    join(home, '.polycode', 'settings.json'),
    join(cwd, '.polycode', 'settings.json'),
    join(cwd, '.polycode', 'settings.local.json'),
  ];

  const merged = {};
  for (const path of sources) {
    const cfg = safeReadJson(path);
    const hooks = cfg?.hooks;
    if (!hooks || typeof hooks !== 'object') continue;
    for (const [eventName, regs] of Object.entries(hooks)) {
      if (!isKnownEvent(eventName)) continue;
      if (!Array.isArray(regs)) continue;
      if (!merged[eventName]) merged[eventName] = [];
      for (const reg of regs) {
        if (!reg || typeof reg !== 'object') continue;
        if (!HANDLER_KINDS.has(reg.handler)) continue;
        merged[eventName].push(reg);
      }
    }
  }
  return merged;
}

export class HookDispatcher {
  /**
   * @param {{config?: object, includeBuiltins?: boolean, home?: string, cwd?: string}} opts
   */
  constructor(opts = {}) {
    this.includeBuiltins = opts.includeBuiltins !== false;
    const userConfig = opts.config ?? loadHookConfig({ home: opts.home, cwd: opts.cwd });
    this.registrations = this._buildRegistrations(userConfig);
  }

  _buildRegistrations(userConfig) {
    const byEvent = {};
    // Built-ins first so witnesses are always present.
    if (this.includeBuiltins) {
      for (const reg of BUILTIN_HOOK_REGISTRATIONS) {
        if (!byEvent[reg.event]) byEvent[reg.event] = [];
        byEvent[reg.event].push({
          ...reg,
          predicate: compileMatcher(reg.matcher, reg.event),
        });
      }
    }
    for (const [eventName, regs] of Object.entries(userConfig || {})) {
      if (!isKnownEvent(eventName)) continue;
      for (const reg of regs) {
        if (!byEvent[eventName]) byEvent[eventName] = [];
        byEvent[eventName].push({
          event: eventName,
          matcher: reg.matcher,
          kind: reg.handler,
          spec: reg,
          predicate: compileMatcher(reg.matcher, eventName),
        });
      }
    }
    return byEvent;
  }

  /**
   * Dispatch a single handler registration. Routes by kind.
   */
  async _runRegistration(reg, payload, eventName) {
    try {
      if (reg.kind === 'builtin-witness') {
        return await runBuiltinWitnessHandler(payload);
      }
      if (reg.kind === 'command') return await runCommandHandler(reg.spec, payload);
      if (reg.kind === 'http')    return await runHttpHandler(reg.spec, payload);
      if (reg.kind === 'prompt')  return await runPromptHandler(reg.spec, payload, eventName);
      if (reg.kind === 'agent')   return await runAgentHandler(reg.spec, payload, eventName);
      return { decision: 'allow', reason: `unknown handler kind: ${reg.kind}` };
    } catch (err) {
      // Any thrown error inside a handler is a non-blocking error.
      return { decision: 'allow', reason: `handler error: ${err.message}` };
    }
  }

  /**
   * Fire all matching registrations for an event. Returns an aggregate
   * decision: any block short-circuits later handlers for that event (per
   * convention — blocking is terminal). Order follows registration order
   * (built-ins first, then user config load order).
   *
   * Always returns shape:
   *   { decision, reasons:[], results:[{name,decision,reason,primitives?}] }
   *
   * @param {string} eventName
   * @param {object} payload
   */
  async fire(eventName, payload) {
    if (!isKnownEvent(eventName)) {
      return { decision: 'allow', reasons: ['unknown event'], results: [] };
    }
    const regs = this.registrations[eventName] || [];
    const results = [];
    const reasons = [];
    let finalDecision = 'allow';

    // Enrich payload with routing metadata so handlers can log meaningfully.
    const enriched = {
      ...payload,
      event: eventName,
      hook_event_name: eventName,
      ts: new Date().toISOString(),
    };

    for (const reg of regs) {
      let matches;
      try {
        matches = reg.predicate(enriched);
      } catch {
        matches = false;
      }
      if (!matches) continue;

      const result = await this._runRegistration(reg, enriched, eventName);
      results.push({
        name: reg.name || reg.kind,
        kind: reg.kind,
        decision: result.decision,
        reason: result.reason,
        primitives: result.primitives,
        verdict: result.verdict,
        contextInjection: result.contextInjection,
      });
      if (result.reason) reasons.push(result.reason);

      if (result.decision === 'block' || result.decision === 'deny') {
        finalDecision = 'block';
        break; // blocking is terminal; downstream hooks don't run.
      }
    }

    return { decision: finalDecision, reasons, results };
  }

  /**
   * Utility for tests: count matching registrations for an event+payload.
   */
  countMatching(eventName, payload) {
    if (!isKnownEvent(eventName)) return 0;
    const regs = this.registrations[eventName] || [];
    let n = 0;
    for (const reg of regs) {
      try { if (reg.predicate({ ...payload, event: eventName })) n += 1; }
      catch { /* noop */ }
    }
    return n;
  }
}

/**
 * Module-level singleton for common use. Most callers should use this.
 * Tests construct their own instance with an explicit config.
 */
let defaultDispatcher = null;
export function getDefaultDispatcher() {
  if (!defaultDispatcher) defaultDispatcher = new HookDispatcher();
  return defaultDispatcher;
}

/**
 * Reset the default dispatcher. Tests use this after mutating env.
 */
export function resetDefaultDispatcher() {
  defaultDispatcher = null;
}

export { EVENTS };
