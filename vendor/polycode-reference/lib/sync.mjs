// lib/sync.mjs
// Sync polycode's canon memory rows to Supabase agent_memory table.
// Syncs polycode canon memories to Supabase for semantic recall.
// (orchestrator/scripts/memory/sync.mjs), so the recall hook surfaces
// Polycode memories are stored alongside other agent memories.
//
// Fails open: any error is logged and does not crash the caller.

import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = homedir();
const EMBED_MODEL = 'text-embedding-3-small';

// ── Load env from the same sources as orchestrator sync.mjs ──

function loadEnv() {
  const env = {};
  for (const src of [
    join(HOME, 'orchestrator', '.env'),
    join(HOME, 'studio', 'polylogicai', '.env.local'),
    join(HOME, '.polycode', 'secrets.env'),
  ]) {
    try {
      if (!existsSync(src)) continue;
      for (const line of readFileSync(src, 'utf-8').split('\n')) {
        const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.+)$/);
        if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
      }
    } catch {
      // ignore unreadable files
    }
  }
  return env;
}

// ── Content hash for dedup ──

function contentHash(text) {
  return createHash('md5').update(text).digest('hex');
}

// ── OpenAI batch embed (raw fetch, no SDK) ──

async function embedBatch(texts, apiKey) {
  const res = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model: EMBED_MODEL, input: texts }),
  });
  const data = await res.json();
  if (data.error) throw new Error(`OpenAI embed: ${data.error.message}`);
  return data.data.map((d) => d.embedding);
}

// ── Supabase helpers (raw fetch, same pattern as orchestrator) ──

function supabase(url, key) {
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation',
  };

  return {
    async select(table, columns = '*', filter = '') {
      const res = await fetch(`${url}/rest/v1/${table}?select=${columns}${filter}`, { headers });
      if (!res.ok) throw new Error(`SELECT ${table}: ${res.status} ${await res.text()}`);
      return res.json();
    },
    async upsert(table, rows) {
      const res = await fetch(`${url}/rest/v1/${table}?on_conflict=file_path`, {
        method: 'POST',
        headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify(rows),
      });
      if (!res.ok) throw new Error(`UPSERT ${table}: ${res.status} ${await res.text()}`);
      return res.json();
    },
  };
}

// ── Importance scoring (mirrors orchestrator scoring for polycode context) ──

function scoreImportance(kind, summary) {
  let score = 0.5;
  if (kind === 'file_knowledge') score += 0.2;
  if (kind === 'project_knowledge') score += 0.1;
  if (/never|always|must|critical|bug|break/i.test(summary)) score += 0.2;
  return Math.min(Math.max(score, 0.1), 1.0);
}

// ── Main sync function ──

/**
 * Sync canon memory rows to Supabase agent_memory.
 *
 * @param {object} canon - Canon instance with queryByType method.
 * @param {object} [options]
 * @param {function} [options.log] - Logger (defaults to console.log).
 * @param {boolean} [options.dryRun] - If true, don't write to Supabase.
 * @returns {Promise<{synced: number, skipped: number, errors: number}>}
 */
export async function syncMemories(canon, options = {}) {
  const log = options.log || console.log;
  const dryRun = options.dryRun || false;
  const result = { synced: 0, skipped: 0, errors: 0 };

  try {
    // 1. Load env
    const env = loadEnv();
    if (!env.OPENAI_API_KEY) {
      log('sync: skipped (no OPENAI_API_KEY)');
      return result;
    }
    if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
      log('sync: skipped (no Supabase credentials)');
      return result;
    }

    const db = supabase(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

    // 2. Read all memory rows from the canon
    const memoryRows = canon.queryByType('memory', 10000);
    if (memoryRows.length === 0) {
      log('sync: no memories to sync');
      return result;
    }

    // 3. Build file_path keys from topic+summary hash for dedup.
    //    The orchestrator sync uses file_path as the unique key (on_conflict=file_path).
    //    For polycode memories we use a synthetic path: polycode/<hash>.
    const candidates = memoryRows.map((row) => {
      const p = row.payload || {};
      const topic = String(p.topic || 'general');
      const summary = String(p.summary || '');
      const kind = String(p.kind || 'project_knowledge');
      const hash = contentHash(`${topic}::${summary}`);
      const filePath = `polycode/${hash}`;
      const fullText = `${topic}\n${summary}`;
      return { row, topic, summary, kind, hash, filePath, fullText };
    });

    // 4. Check which already exist in Supabase (by file_path prefix)
    let existing = [];
    try {
      existing = await db.select(
        'agent_memory',
        'file_path,content_hash',
        '&file_path=like.polycode/*'
      );
    } catch {
      // table might be empty or filter syntax issue; proceed
    }
    const existingHashes = new Map(existing.map((r) => [r.file_path, r.content_hash]));

    // 5. Filter to new or changed rows
    const toSync = [];
    for (const c of candidates) {
      const existingHash = existingHashes.get(c.filePath);
      if (existingHash === c.hash) {
        result.skipped++;
        continue;
      }
      toSync.push(c);
    }

    if (toSync.length === 0) {
      log(`sync: ${candidates.length} memories already synced`);
      return result;
    }

    if (dryRun) {
      log(`sync: would sync ${toSync.length} memories (dry run)`);
      result.synced = toSync.length;
      return result;
    }

    // 6. Batch embed
    const texts = toSync.map((c) => c.fullText.slice(0, 8000));
    const BATCH = 100;
    const allEmbeddings = [];

    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH);
      try {
        const embeddings = await embedBatch(batch, env.OPENAI_API_KEY);
        allEmbeddings.push(...embeddings);
      } catch (err) {
        log(`sync: embed error (batch ${Math.floor(i / BATCH) + 1}): ${err.message}`);
        result.errors++;
        // Fill with nulls so indices stay aligned; skip those rows in upsert
        for (let j = 0; j < batch.length; j++) allEmbeddings.push(null);
      }
    }

    // 7. Build Supabase rows and upsert
    const rows = [];
    for (let i = 0; i < toSync.length; i++) {
      if (!allEmbeddings[i]) continue; // skip failed embeds
      const c = toSync[i];
      rows.push({
        file_path: c.filePath,
        name: `polycode: ${c.topic}`,
        description: c.summary.slice(0, 500),
        memory_type: 'polycode',
        content: c.summary,
        content_hash: c.hash,
        embedding: JSON.stringify(allEmbeddings[i]),
        importance: scoreImportance(c.kind, c.summary),
        decay_rate: 0.01,
        scale: c.kind === 'file_knowledge' ? 'tactical' : 'project',
        domains: ['polycode'],
        strength: 1.0,
        updated_at: new Date().toISOString(),
      });
    }

    // Upsert in chunks of 20 (Supabase payload limits with embeddings)
    for (let i = 0; i < rows.length; i += 20) {
      const chunk = rows.slice(i, i + 20);
      try {
        await db.upsert('agent_memory', chunk);
        result.synced += chunk.length;
      } catch (err) {
        log(`sync: upsert error (chunk ${Math.floor(i / 20) + 1}): ${err.message}`);
        result.errors++;
      }
    }

    log(`sync: ${result.synced} synced, ${result.skipped} unchanged, ${result.errors} errors`);
  } catch (err) {
    // Fail open: log and continue
    log(`sync: unexpected error: ${err.message}`);
    result.errors++;
  }

  return result;
}
