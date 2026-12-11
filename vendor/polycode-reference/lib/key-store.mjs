// lib/key-store.mjs
// Credential management for polycode. Reads a masked API key from the user's
// terminal, auto-detects the provider from the key prefix, and persists to
// ~/.polycode/secrets.env with chmod 600. Keys NEVER travel through the chat
// channel: the secret scrubber blocks any user message that matches a key
// pattern, and the /key slash command plus `polycode login` subcommand are
// the only supported paths for giving polycode your keys.

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CONFIG_DIR = join(homedir(), '.polycode');
const SECRETS_FILE = join(CONFIG_DIR, 'secrets.env');

// Terminal bracketed-paste control sequences. The REPL main loop enables
// bracketed paste mode so multi-line pastes collapse to a marker display.
// Any code path that reads masked stdin while bracketed paste is on must
// disable it first, or the terminal will wrap pasted content in ESC[200~
// ... ESC[201~ and the masked reader will buffer the markers along with
// the key. A real Groq key wrapped in those markers fails provider
// detection because the string starts with an escape sequence, not gsk_.
const BRACKETED_PASTE_ON = '\u001b[?2004h';
const BRACKETED_PASTE_OFF = '\u001b[?2004l';
const PASTE_START_RE = /\u001b\[200~/g;
const PASTE_END_RE = /\u001b\[201~/g;

// Strip bracketed-paste markers from a string. Defense in depth for any
// path that might receive wrapped content despite our best-effort
// disable/restore dance around masked input.
export function stripPasteMarkers(s) {
  return String(s || '').replace(PASTE_START_RE, '').replace(PASTE_END_RE, '');
}

// Provider registry. Each entry describes one LLM provider polycode can
// consume. Adding a new provider is one row: the env var name, a display
// name, a key-prefix regex, a minimum length, and the signup URL.
export const PROVIDERS = [
  {
    id: 'groq',
    name: 'Groq',
    envVar: 'GROQ_API_KEY',
    prefix: /^gsk_[A-Za-z0-9]+$/,
    minLength: 40,
    signupUrl: 'console.groq.com',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    prefix: /^sk-ant-api\d{2}-[A-Za-z0-9_\-]+$/,
    minLength: 50,
    signupUrl: 'console.anthropic.com',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    envVar: 'OPENAI_API_KEY',
    prefix: /^sk-(proj-)?[A-Za-z0-9_\-]{20,}$/,
    minLength: 40,
    signupUrl: 'platform.openai.com',
  },
];

// Auto-detect the provider from a bare key string. Returns the matching
// provider row or null if the key does not match any known shape. Strips
// bracketed-paste markers and leading/trailing whitespace before matching
// because real-world input often arrives wrapped by the terminal.
export function detectProvider(key) {
  const cleaned = stripPasteMarkers(String(key || '')).trim();
  if (cleaned.length === 0) return null;
  for (const p of PROVIDERS) {
    if (cleaned.length >= p.minLength && p.prefix.test(cleaned)) return p;
  }
  return null;
}

export function getProviderById(id) {
  return PROVIDERS.find((p) => p.id === id) || null;
}

// Read ~/.polycode/secrets.env into a plain object. Parses a dotenv subset:
// KEY=value lines, hash comments, quoted values. Missing file returns {}.
export function readSecretsFile() {
  if (!existsSync(SECRETS_FILE)) return {};
  try {
    const content = readFileSync(SECRETS_FILE, 'utf8');
    const out = {};
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const match = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (!match) continue;
      const k = match[1];
      let v = match[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

// Write a single provider's key back to secrets.env. Preserves any other
// keys already in the file. Ensures the file is created with 0600 mode so
// other users on the same machine cannot read it.
export function saveProviderKey(providerId, rawKey) {
  const provider = getProviderById(providerId);
  if (!provider) throw new Error(`unknown provider: ${providerId}`);
  const key = String(rawKey || '').trim();
  if (!key) throw new Error('empty key');
  if (!provider.prefix.test(key) || key.length < provider.minLength) {
    throw new Error(`that does not look like a ${provider.name} key. Expected prefix and length do not match.`);
  }
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
  const existing = readSecretsFile();
  existing[provider.envVar] = key;
  const lines = [
    '# polycode secrets. chmod 600. Never commit this file.',
    ...Object.entries(existing).map(([k, v]) => `${k}=${v}`),
  ];
  writeFileSync(SECRETS_FILE, lines.join('\n') + '\n');
  try { chmodSync(SECRETS_FILE, 0o600); } catch { /* best effort */ }
  // Hot-load into process.env so the current run picks it up.
  process.env[provider.envVar] = key;
  return { provider, path: SECRETS_FILE };
}

// Prompt the user for a key with the terminal input masked (dots instead of
// echoed characters). Uses raw mode on process.stdin so the OS does not
// echo the key. Falls back to a plain line read if raw mode is unavailable
// (non-TTY, piped input, tests).
//
// Terminal state ownership: on entry we disable bracketed paste mode so a
// pasted key arrives as a raw chunk, not wrapped in ESC[200~ ... ESC[201~.
// On exit we restore bracketed paste so the REPL main prompt keeps its
// nice multi-line paste collapse behavior. Any output is also run through
// stripPasteMarkers as defense in depth in case the terminal sent wrappers
// between disable and first read.
export async function readMaskedInput(prompt) {
  const { stdin, stdout } = process;
  const isTTY = !!stdin.isTTY && typeof stdin.setRawMode === 'function';

  if (isTTY) stdout.write(BRACKETED_PASTE_OFF);
  stdout.write(prompt);

  // Non-interactive fallback: read a single line from stdin without masking.
  if (!isTTY) {
    return new Promise((resolve) => {
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString();
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          stdin.removeListener('data', onData);
          resolve(stripPasteMarkers(buf.slice(0, nl).replace(/\r$/, '')));
        }
      };
      stdin.on('data', onData);
    });
  }

  return new Promise((resolve) => {
    let buf = '';
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const cleanup = () => {
      stdin.removeListener('data', onData);
      try { stdin.setRawMode(wasRaw); } catch { /* ignore */ }
      stdin.pause();
      // Restore bracketed paste for the main REPL loop.
      stdout.write(BRACKETED_PASTE_ON);
    };

    const finish = (value) => {
      cleanup();
      resolve(stripPasteMarkers(value));
    };

    const onData = (ch) => {
      // Strip any bracketed-paste markers inside the incoming chunk as a
      // defense-in-depth measure. The terminal should not send them because
      // we disabled bracketed paste on entry, but an unlucky race between
      // the disable escape and the first paste byte could let one slip
      // through, and we do not want the user to ever see or buffer them.
      const sanitized = ch.replace(PASTE_START_RE, '').replace(PASTE_END_RE, '');
      if (!sanitized) return;

      // Handle paste: terminals send pasted content as one chunk.
      if (sanitized.length > 1 && !sanitized.includes('\r') && !sanitized.includes('\n') && !sanitized.includes('\u0003')) {
        buf += sanitized;
        for (let i = 0; i < sanitized.length; i++) stdout.write('•');
        return;
      }
      for (const c of sanitized) {
        if (c === '\r' || c === '\n') {
          stdout.write('\n');
          finish(buf);
          return;
        }
        if (c === '\u0003') {
          // Ctrl-C
          stdout.write('\n');
          finish('');
          return;
        }
        if (c === '\u007f' || c === '\b') {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        if (c < ' ') continue; // ignore other control chars
        buf += c;
        stdout.write('•');
      }
    };

    stdin.on('data', onData);
  });
}

// Top-level interactive flow: read a key, detect the provider, save, report.
// Returns { ok: true, provider, path } on success, { ok: false, reason } on
// failure. The caller renders the result to the user.
//
// readMaskedInput handles both the TTY case (raw-mode masked echo) and the
// non-TTY case (plain line read from piped stdin). The polycode REPL owns
// stdin via readPasteAwareLine in the main loop; each slash-command call
// acquires stdin via this helper, finishes its work, and cleans up so the
// main loop can re-acquire.
export async function runInteractiveKeyFlow({ providerHint, stdout } = {}) {
  const out = stdout || process.stdout;
  const rawKey = (await readMaskedInput('Paste your API key (or press Enter to cancel): ')).trim();
  if (!rawKey) {
    return { ok: false, reason: 'cancelled' };
  }

  let provider = null;
  if (providerHint) {
    provider = getProviderById(providerHint);
    if (provider && !provider.prefix.test(rawKey)) {
      return { ok: false, reason: `that does not look like a ${provider.name} key` };
    }
  }
  if (!provider) provider = detectProvider(rawKey);
  if (!provider) {
    return {
      ok: false,
      reason: `could not detect provider from key prefix. Expected one of: ${PROVIDERS.map((p) => `${p.name} (${p.envVar})`).join(', ')}`,
    };
  }

  try {
    const result = saveProviderKey(provider.id, rawKey);
    return { ok: true, provider: result.provider, path: result.path };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
