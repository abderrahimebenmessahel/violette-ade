// lib/hooks/handlers/agent.mjs
// Scoped subagent hook handler — STUB for Phase 2E.
//
// The subagent primitive (spawning a bounded, scoped inner polycode instance
// with its own toolset and token budget) lands in Phase 2E. Until then, an
// `agent`-kind hook registration is accepted at config time but returns
// `allow` at runtime with a TODO marker in the reason. This keeps user
// settings.json forward-compatible: hooks can reference agent names today
// and become live when Phase 2E ships, with no config migration.
//
// Spec shape (final): { agentName: string, input?: object, timeoutMs? }
//
// TODO(phase-2e): Replace this stub with a real subagent dispatcher that
// spawns a scoped polycode instance, routes `spec.input` as its prompt,
// collects its task_done result, and maps { block: ... } to block. The
// subagent's canon should chain under a namespaced intent so replay
// stays deterministic.

/**
 * @param {object} spec
 * @param {object} _payload
 * @param {string} _eventName
 * @returns {Promise<import('../events.mjs').HookDecision>}
 */
export async function runAgentHandler(spec, _payload, _eventName) {
  const name = spec?.agentName || '(unnamed)';
  return {
    decision: 'allow',
    reason: `agent handler stub: Phase 2E will dispatch '${name}'`,
  };
}
