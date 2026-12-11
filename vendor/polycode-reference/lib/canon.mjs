// lib/canon.mjs
// SHA-256 chained append-only JSONL session log. Every turn and every
// verified tool call is a row. Rows chain by prev_hash to row_hash so a
// single edit anywhere in the file breaks chain verification at that row.
// The session is replayable by walking the chain forward from the first row.

import { appendFileSync, existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';

const ZERO_HASH = '0000000000000000000000000000000000000000000000000000000000000000';

function hashRow(row, prevHash) {
  const base = JSON.stringify({
    row_index: row.row_index,
    ts: row.ts,
    type: row.type,
    payload: row.payload,
    prev_hash: prevHash,
  });
  return createHash('sha256').update(base).digest('hex');
}

export function createCanon(canonFile) {
  const dir = dirname(canonFile);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (!existsSync(canonFile)) writeFileSync(canonFile, '');

  let { rows, currentFileStart } = loadRows();
  // Chain hash for new appends comes from the current file only (each file has its own chain)
  const currentFileRows = rows.slice(currentFileStart);
  let lastHash = currentFileRows.length > 0 ? currentFileRows[currentFileRows.length - 1].row_hash : ZERO_HASH;
  let nextIndex = rows.length;

  function loadRows() {
    const out = [];
    const currentName = basename(canonFile);

    // Load sibling .jsonl files from the same directory (prior sessions)
    const siblings = readdirSync(dir)
      .filter(f => f.endsWith('.jsonl') && f !== currentName)
      .sort();
    for (const sib of siblings) {
      const raw = readFileSync(dir + '/' + sib, 'utf8');
      for (const l of raw.split('\n').filter(Boolean)) {
        try { out.push(JSON.parse(l)); } catch { /* skip malformed */ }
      }
    }

    const currentFileStart = out.length;

    // Load the current file last
    if (existsSync(canonFile)) {
      const raw = readFileSync(canonFile, 'utf8');
      for (const l of raw.split('\n').filter(Boolean)) {
        try { out.push(JSON.parse(l)); } catch { /* skip malformed */ }
      }
    }

    return { rows: out, currentFileStart };
  }

  function verify() {
    // Only verify the current file's chain; prior files have their own chains
    let prev = ZERO_HASH;
    for (let i = currentFileStart; i < rows.length; i++) {
      const r = rows[i];
      if (r.prev_hash !== prev) {
        return { valid: false, broken_at: i, reason: `prev_hash mismatch at row ${i}` };
      }
      const expected = hashRow(r, prev);
      if (r.row_hash !== expected) {
        return { valid: false, broken_at: i, reason: `row_hash mismatch at row ${i}` };
      }
      prev = r.row_hash;
    }
    return { valid: true, rows: rows.length, last_hash: prev };
  }

  function append(type, payload) {
    const row = {
      row_index: nextIndex,
      ts: new Date().toISOString(),
      type,
      payload,
      prev_hash: lastHash,
    };
    row.row_hash = hashRow(row, lastHash);
    appendFileSync(canonFile, JSON.stringify(row) + '\n');
    rows.push(row);
    lastHash = row.row_hash;
    nextIndex++;
    return row;
  }

  function queryByIntent(intentId, limit = 20) {
    const matched = [];
    for (let i = rows.length - 1; i >= 0 && matched.length < limit; i--) {
      const r = rows[i];
      if (r.payload && r.payload.intent_id === intentId) matched.push(r);
    }
    return matched.reverse();
  }

  function queryByType(type, limit = 10000) {
    const matched = [];
    for (let i = rows.length - 1; i >= 0 && matched.length < limit; i--) {
      if (rows[i].type === type) matched.push(rows[i]);
    }
    return matched.reverse();
  }

  function activeIntent() {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].type === 'user_intent') return rows[i];
    }
    return null;
  }

  function size() {
    return rows.length;
  }

  function tail(n = 5) {
    return rows.slice(-n);
  }

  return {
    append,
    queryByIntent,
    queryByType,
    activeIntent,
    size,
    tail,
    verify,
    path: canonFile,
    dir,
    lastHash: () => lastHash,
  };
}
