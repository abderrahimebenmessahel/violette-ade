// lib/polycode-hosted-client.mjs
// Hosted inference client for users who have not provided a GROQ_API_KEY.
// Posts chat-completions requests to the Polylogic proxy at
// polylogicai.com/api/polycode/inference, which forwards them to Groq using
// a server-side key. Rate limited to 60 turns per install per hour. Power
// users can skip the proxy by setting GROQ_API_KEY, in which case the agent
// talks to Groq directly.
//
// The returned object mimics the subset of the groq-sdk surface that the
// agentic loop uses (chat.completions.create), so the call sites do not need
// to know which backend is in play.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_PROXY_URL = 'https://polylogicai.com/api/polycode/inference';
const CONFIG_DIR = join(homedir(), '.polycode');
const INSTALL_ID_PATH = join(CONFIG_DIR, 'install_id');

// Produce a stable per-install identifier. Created on first run, persisted
// to ~/.polycode/install_id so subsequent runs reuse the same ID for rate
// limiting. The file contains a bare UUID with no PII.
export function getOrCreateInstallId() {
  try {
    if (existsSync(INSTALL_ID_PATH)) {
      const existing = readFileSync(INSTALL_ID_PATH, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
    }
  } catch {
    // fall through and regenerate
  }
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true });
  }
  const fresh = randomUUID();
  try {
    writeFileSync(INSTALL_ID_PATH, fresh + '\n', { mode: 0o600 });
  } catch {
    // non-fatal; rate limiting will fall back to per-IP
  }
  return fresh;
}

// Minimal Groq-SDK-shaped client that posts every request to the Polylogic
// proxy. The shape matches what lib/agentic.mjs calls: an object with a
// `chat.completions.create(payload)` method returning an OpenAI-compatible
// chat completion object.
export function createHostedClient({ version, proxyUrl } = {}) {
  const url = proxyUrl || process.env.POLYCODE_PROXY_URL || DEFAULT_PROXY_URL;
  const installId = getOrCreateInstallId();
  const headers = {
    'Content-Type': 'application/json',
    'X-Polycode-Install-ID': installId,
    'X-Polycode-Version': version || 'unknown',
  };

  async function createCompletion(payload) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const wrapped = new Error(
        `polycode hosted inference unreachable at ${url}: ${msg}. Set GROQ_API_KEY to a free key from console.groq.com to bypass the proxy.`
      );
      wrapped.cause = err;
      throw wrapped;
    }

    const text = await res.text();
    if (!res.ok) {
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      const serverMsg = parsed?.error || text || `HTTP ${res.status}`;
      throw new Error(`polycode hosted inference error (${res.status}): ${serverMsg}`);
    }

    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(`polycode hosted inference returned non-JSON body: ${text.slice(0, 200)}`);
    }
  }

  return {
    chat: {
      completions: {
        create: createCompletion,
      },
    },
    _proxyUrl: url,
    _installId: installId,
  };
}
