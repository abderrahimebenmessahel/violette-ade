// lib/hooks/matcher.mjs
// Compile a matcher spec into a fast predicate function.
//
// Supported matcher forms:
//   '*'                → always match
//   undefined / null   → always match (missing spec = wildcard)
//   'toolName'         → exact-match string against chosen payload field
//   'a|b|c'            → any of the pipe-separated alternatives
//   '/regex/flags'     → regex match
//   glob with '*'/'?' / → translated to regex
//
// Each event type chooses which payload field the matcher targets. The
// dispatcher calls compileMatcher(spec, event) → predicate(payload).

const FIELD_FOR_EVENT = {
  SessionStart: 'source',
  UserPromptSubmit: 'prompt',
  PreToolUse: 'toolName',
  PostToolUse: 'toolName',
  PreToolUseFailure: 'toolName',
  PostToolUseFailure: 'toolName',
  PermissionRequest: 'kind',
  PermissionDenied: 'kind',
  SubagentStart: 'agentName',
  SubagentStop: 'agentName',
  WorktreeCreate: 'path',
  WorktreeRemove: 'path',
  CwdChanged: 'newCwd',
  // events with no matcher-meaningful field match everything regardless of spec
  SessionEnd: null,
  Stop: null,
  PreCompact: null,
  PostCompact: null,
  Elicitation: null,
  ElicitationResult: null,
  TaskCreated: null,
};

function globToRegex(glob) {
  // Minimal glob: '*' → '.*', '?' → '.', escape other regex metas.
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$');
}

/**
 * Compile a matcher specification for a given event. Returns a predicate
 * (payload) → boolean. Unknown event names compile to a never-match predicate.
 *
 * @param {string|undefined|null} spec
 * @param {string} eventName
 * @returns {(payload:object)=>boolean}
 */
export function compileMatcher(spec, eventName) {
  const field = FIELD_FOR_EVENT[eventName];

  // Events with no matcher-meaningful field: spec is ignored, always match.
  if (field === null) {
    return () => true;
  }
  // Unknown event: never match (defensive; dispatcher should already filter).
  if (field === undefined) {
    return () => false;
  }

  // Empty / wildcard spec.
  if (spec === undefined || spec === null || spec === '' || spec === '*') {
    return () => true;
  }

  const s = String(spec);

  // /regex/flags form.
  if (s.length >= 2 && s.startsWith('/')) {
    const lastSlash = s.lastIndexOf('/');
    if (lastSlash > 0) {
      const body = s.slice(1, lastSlash);
      const flags = s.slice(lastSlash + 1);
      try {
        const re = new RegExp(body, flags);
        return (payload) => {
          const v = payload?.[field];
          return v != null && re.test(String(v));
        };
      } catch {
        // fall through to literal handling
      }
    }
  }

  // Pipe-alternation: 'a|b|c'.
  if (s.includes('|')) {
    const parts = s.split('|').map((p) => p.trim()).filter(Boolean);
    const regexes = parts.map((p) => globToRegex(p));
    return (payload) => {
      const v = payload?.[field];
      if (v == null) return false;
      const sv = String(v);
      return regexes.some((re) => re.test(sv));
    };
  }

  // Glob or literal.
  if (s.includes('*') || s.includes('?')) {
    const re = globToRegex(s);
    return (payload) => {
      const v = payload?.[field];
      return v != null && re.test(String(v));
    };
  }

  // Substring-contains for prompt / path-glob (more forgiving than exact).
  const isSubstringField = field === 'prompt';
  if (isSubstringField) {
    return (payload) => {
      const v = payload?.[field];
      return v != null && String(v).includes(s);
    };
  }

  // Literal equality for everything else (toolName, agentName, etc.).
  return (payload) => String(payload?.[field]) === s;
}

export { FIELD_FOR_EVENT };
