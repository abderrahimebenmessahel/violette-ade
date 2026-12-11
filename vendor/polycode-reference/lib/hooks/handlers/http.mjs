// lib/hooks/handlers/http.mjs
// HTTP hook handler. POSTs the event payload to a URL as JSON and parses the
// response body for a decision. Max 10s default timeout. The response MUST be
// JSON of shape { decision: 'allow' | 'block' | 'deny', reason?, contextInjection? }
//
// Network failures are non-blocking (allow with a reason). This keeps
// remote hooks from bringing down the CLI when the remote is unreachable.

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * @param {object} spec         { url, timeoutMs?, headers? }
 * @param {object} payload
 * @returns {Promise<import('../events.mjs').HookDecision>}
 */
export async function runHttpHandler(spec, payload) {
  if (!spec || typeof spec.url !== 'string' || !spec.url.trim()) {
    return { decision: 'allow', reason: 'http handler: no url' };
  }
  const timeoutMs = Number.isFinite(spec.timeoutMs) ? spec.timeoutMs : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(spec.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(spec.headers || {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      return {
        decision: 'allow',
        reason: `http hook ${res.status} ${res.statusText}`,
      };
    }

    const text = await res.text();
    if (!text.trim()) {
      return { decision: 'allow' };
    }

    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && parsed.decision) {
        return {
          decision: parsed.decision,
          reason: parsed.reason,
          contextInjection: parsed.contextInjection,
        };
      }
      return { decision: 'allow', contextInjection: text };
    } catch {
      // Non-JSON response → treat as context injection.
      return { decision: 'allow', contextInjection: text };
    }
  } catch (err) {
    clearTimeout(timer);
    return {
      decision: 'allow',
      reason: `http hook error: ${err.name === 'AbortError' ? 'timeout' : err.message}`,
    };
  }
}
