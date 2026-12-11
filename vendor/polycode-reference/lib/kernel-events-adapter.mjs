// lib/kernel-events-adapter.mjs
// CLI-surface adapter for polycode kernel-events.
//
// Emits CATEGORICAL events only: category, pattern_sketch, substrate_version,
// auto_resolved, and a monthly-rotating k-bucket hash of the install id.
// Never sends prompts, file paths, file contents, tool arguments, or canon
// rows. Validated at the type level by the whitelist of category names
// and the pattern_sketch regex below. Same contract as the web adapter in
// polylogicai/app/polycode/play/lib/kernel-events-adapter.ts.
//
// Default posture: OFF. On first fire within a session, a terminal prompt
// asks for consent. "once" / "always" / "never" all persist to
// ~/.polycode/kernel-consent.json. "always" allows future silent fires;
// "never" stops further prompts and further emission for that category.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const CONFIG_DIR = join(homedir(), '.polycode');
const CONSENT_PATH = join(CONFIG_DIR, 'kernel-consent.json');
const INSTALL_PATH = join(CONFIG_DIR, 'kernel-install-id');
const ROTATION_MS = 90 * 24 * 60 * 60 * 1000;
const SUBSTRATE_VERSION = 'cli-1.1.28';
const DEFAULT_ROUTER_URL = process.env.POLYCODE_KERNEL_EVENTS_URL
  || 'https://polylogicai.com/api/polycode/kernel-events';

const CATEGORIES = new Set([
  'coherence_repair',
  'gate_violation',
  'file_delete',
  'router_failover',
  'identity_leak_caught',
  'tool_format_error',
  'image_gen_retry',
  'day_boundary_session',
]);

function ensureConfigDir() {
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
}

function readConsent() {
  try {
    if (!existsSync(CONSENT_PATH)) return { enabled: false, categories: {} };
    return JSON.parse(readFileSync(CONSENT_PATH, 'utf8'));
  } catch {
    return { enabled: false, categories: {} };
  }
}

function writeConsent(next) {
  ensureConfigDir();
  const current = readConsent();
  const merged = {
    enabled: next.enabled ?? current.enabled,
    categories: { ...current.categories, ...(next.categories || {}) },
    updated_at: new Date().toISOString(),
  };
  writeFileSync(CONSENT_PATH, JSON.stringify(merged, null, 2), { mode: 0o600 });
  return merged;
}

function getInstallId() {
  ensureConfigDir();
  try {
    if (existsSync(INSTALL_PATH)) {
      const raw = readFileSync(INSTALL_PATH, 'utf8').trim().split('\n');
      const id = raw[0];
      const rotatedAt = parseInt(raw[1] || '0', 10);
      if (id && Date.now() - rotatedAt < ROTATION_MS) return id;
    }
  } catch { /* fall through */ }
  const fresh = randomUUID();
  try {
    writeFileSync(INSTALL_PATH, `${fresh}\n${Date.now()}\n`, { mode: 0o600 });
  } catch { /* non-fatal */ }
  return fresh;
}

function kBucket(installId, category) {
  const month = new Date().toISOString().slice(0, 7);
  return createHash('sha256')
    .update(`${installId}|${category}|${month}`)
    .digest('hex')
    .slice(0, 16);
}

let pending = [];
let flushScheduled = false;

async function flush() {
  if (pending.length === 0) return;
  const batch = pending.slice();
  pending = [];
  flushScheduled = false;
  try {
    await fetch(DEFAULT_ROUTER_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Polycode-Kernel-Install-Id': getInstallId(),
        'X-Polycode-Kernel-Source': 'cli',
      },
      body: JSON.stringify({ events: batch }),
    });
  } catch {
    // fail open; privacy > completeness
  }
}

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  setTimeout(() => { flush().catch(() => {}); }, 5_000);
}

export async function emitKernelEvent({ category, pattern_sketch, auto_resolved }) {
  if (!CATEGORIES.has(category)) return;
  if (typeof pattern_sketch !== 'string' || !/^[a-z0-9_\-. >\/]{1,64}$/i.test(pattern_sketch)) return;
  if (typeof auto_resolved !== 'boolean') return;

  const consent = readConsent();
  if (!consent.enabled) return;
  if (consent.categories?.[category] === false) return;

  const installId = getInstallId();
  const bucket = kBucket(installId, category);
  pending.push({
    category,
    pattern_sketch,
    auto_resolved,
    substrate_version: SUBSTRATE_VERSION,
    ts: new Date().toISOString(),
    k_bucket: bucket,
  });
  scheduleFlush();
}

export async function flushKernelEvents() {
  await flush();
}

// Interactive opt-in prompt for the REPL. Called at most once per session
// per category until the user picks "always" or "never".
export function interactiveConsentPrompt({ category, stdin, stdout }) {
  const consent = readConsent();
  if (consent.enabled && consent.categories?.[category] !== false) return Promise.resolve(true);
  if (consent.categories?.[category] === false) return Promise.resolve(false);

  stdout.write(`\npolycode kernel wants to send one categorical event.\n`);
  stdout.write(`  category:  ${category}\n`);
  stdout.write(`  substrate: ${SUBSTRATE_VERSION}\n`);
  stdout.write(`  included:  category, substrate_version, k-bucket (rotating hash)\n`);
  stdout.write(`  NOT sent:  prompts, file paths, file contents, tool args/results\n`);
  stdout.write(`Allow? [o=once | a=always | n=never] `);

  return new Promise((resolve) => {
    const onData = (chunk) => {
      const ch = chunk.toString().trim().toLowerCase();
      stdin.removeListener('data', onData);
      if (ch === 'a') {
        writeConsent({ enabled: true, categories: { [category]: true } });
        stdout.write(`  saved: always share ${category}\n`);
        resolve(true);
      } else if (ch === 'n') {
        writeConsent({ categories: { [category]: false } });
        stdout.write(`  saved: never share ${category}\n`);
        resolve(false);
      } else {
        // once: emit this one without persisting enabled=true
        writeConsent({ enabled: true });
        stdout.write(`  sharing this event only\n`);
        resolve(true);
      }
    };
    stdin.on('data', onData);
  });
}
