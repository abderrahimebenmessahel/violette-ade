// lib/inference-router.mjs
// Provider key loader. Reads GROQ_API_KEY and optional ANTHROPIC_API_KEY from
// environment variables or from ~/.polycode/secrets.env (chmod 600 recommended).
// Keys are never logged, echoed, or written to any session log row.
//
// polycode is an agentic coding CLI built by Polylogic AI.
// polycode is not affiliated with Anthropic. No code or system
// prompts are copied. Anthropic and Groq are consumed as paid API providers
// under their public terms of service.

import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let ANTHROPIC_KEYS_CACHE = null;

function maskKey(k) {
  if (!k || k.length < 20) return '[redacted]';
  return k.slice(0, 10) + '...' + k.slice(-4);
}

export function loadAnthropicKeys() {
  if (ANTHROPIC_KEYS_CACHE) return ANTHROPIC_KEYS_CACHE;

  const seen = new Set();
  const keys = [];

  const secretsPath = join(homedir(), '.polycode', 'secrets.env');
  if (existsSync(secretsPath)) {
    try {
      const content = readFileSync(secretsPath, 'utf8');
      const primary = content.match(/^ANTHROPIC_API_KEY=(.+)$/m);
      const backup = content.match(/^ANTHROPIC_API_KEY_BACKUP=(.+)$/m);
      if (primary) {
        const k = primary[1].trim().replace(/^['"]|['"]$/g, '');
        if (!seen.has(k)) { seen.add(k); keys.push({ role: 'primary', key: k }); }
      }
      if (backup) {
        const k = backup[1].trim().replace(/^['"]|['"]$/g, '');
        if (!seen.has(k)) { seen.add(k); keys.push({ role: 'backup', key: k }); }
      }
    } catch {
      // Ignore parse errors and fall through to environment.
    }
  }

  if (process.env.ANTHROPIC_API_KEY && !seen.has(process.env.ANTHROPIC_API_KEY)) {
    seen.add(process.env.ANTHROPIC_API_KEY);
    keys.push({ role: 'env-primary', key: process.env.ANTHROPIC_API_KEY });
  }
  if (process.env.ANTHROPIC_API_KEY_BACKUP && !seen.has(process.env.ANTHROPIC_API_KEY_BACKUP)) {
    seen.add(process.env.ANTHROPIC_API_KEY_BACKUP);
    keys.push({ role: 'env-backup', key: process.env.ANTHROPIC_API_KEY_BACKUP });
  }

  ANTHROPIC_KEYS_CACHE = keys;
  return keys;
}

export function anthropicAvailable() {
  return loadAnthropicKeys().length > 0;
}

export function reportKeyStatus() {
  const keys = loadAnthropicKeys();
  return keys.map((k) => ({ role: k.role, masked: maskKey(k.key) }));
}
