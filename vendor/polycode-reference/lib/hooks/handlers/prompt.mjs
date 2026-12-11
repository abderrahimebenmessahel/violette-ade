// lib/hooks/handlers/prompt.mjs
// Single-turn LLM prompt handler. Sends a short prompt + the serialized
// payload to a configured inference endpoint; parses the first word of the
// response for block/allow.
//
// By default this looks up a provider from GROQ_API_KEY in env (cheap,
// unlimited dev tier). When no key is configured, the handler fails open
// (allow) rather than block.
//
// Expected response shape: first word is one of
//   'block' | 'deny' | 'yes-block'  → block
//   'allow' | 'ok' | 'no'           → allow
// Anything else → allow with the full response as contextInjection.
//
// Spec shape: { prompt: string, model?: string, timeoutMs? }
// The user's prompt template may reference {{event}} and {{payloadJson}}
// tokens; we substitute before sending.

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MODEL = 'llama-3.3-70b-versatile';

function substitute(template, event, payload) {
  return template
    .replaceAll('{{event}}', event)
    .replaceAll('{{payloadJson}}', JSON.stringify(payload));
}

/**
 * @param {object} spec
 * @param {object} payload
 * @param {string} eventName
 * @returns {Promise<import('../events.mjs').HookDecision>}
 */
export async function runPromptHandler(spec, payload, eventName) {
  if (!spec || typeof spec.prompt !== 'string' || !spec.prompt.trim()) {
    return { decision: 'allow', reason: 'prompt handler: no prompt template' };
  }

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return { decision: 'allow', reason: 'prompt handler: GROQ_API_KEY not set' };
  }

  const model = spec.model || DEFAULT_MODEL;
  const timeoutMs = Number.isFinite(spec.timeoutMs) ? spec.timeoutMs : DEFAULT_TIMEOUT_MS;
  const userContent = substitute(spec.prompt, eventName, payload);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: 64,
        temperature: 0,
        messages: [
          { role: 'system', content: 'You are a hook decision oracle. Respond with exactly one word: "allow" or "block". No punctuation, no explanation.' },
          { role: 'user', content: userContent },
        ],
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      return { decision: 'allow', reason: `prompt hook ${res.status}` };
    }

    const body = await res.json();
    const content = body?.choices?.[0]?.message?.content?.trim() || '';
    const firstWord = content.split(/\s+/)[0]?.toLowerCase() || '';

    if (firstWord === 'block' || firstWord === 'deny' || firstWord === 'yes-block') {
      return { decision: 'block', reason: content.slice(0, 200) };
    }
    if (firstWord === 'allow' || firstWord === 'ok' || firstWord === 'no') {
      return { decision: 'allow' };
    }
    // Ambiguous response: fail open, surface as context.
    return { decision: 'allow', contextInjection: content };
  } catch (err) {
    clearTimeout(timer);
    return {
      decision: 'allow',
      reason: `prompt hook error: ${err.name === 'AbortError' ? 'timeout' : err.message}`,
    };
  }
}
