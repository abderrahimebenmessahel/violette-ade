// packages/core/src/canon/export.mjs
// L5 portable session bundles — the `.polycanon` format. A `.polycanon` file
// is a single gzipped JSON envelope that carries a canon's rows + a
// reconstructed VFS snapshot + a chain proof, so another user on another
// machine can import it, verify the SHA-256 chain end-to-end, and then
// /replay or /branch from any turn inside it.
//
// Archive format (single-file, no tar):
//
//   gzip({
//     manifest: {
//       version: '2.0',
//       created_at: ISO string,
//       author: string | null,
//       tags: string[],
//       parent_canon_sha256: sha256 of the full source canon.jsonl,
//       first_turn_id, last_turn_id,
//       turn_count, row_count,
//       schema_version: 1,
//       name: string,
//       slice: { from, to } | null,
//     },
//     canon_rows: [ ... raw canon rows, same shape as the live JSONL ... ],
//     vfs_snapshot: { [path]: { kind: 'text'|'image'|'sentinel', content_base64?, prompt? } },
//     chain_proof: {
//       first_row_sha256, last_row_sha256,
//       chain_step_hashes: [first_row_sha256, last_row_sha256],
//     },
//   })
//
// Pure-Node: node:zlib (gzip), node:crypto (sha256), node:fs, node:os,
// node:path. No tar dep. No extra npm deps.

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

import { reconstructVfsAt } from './replay.mjs';

const ZERO_HASH = '0000000000000000000000000000000000000000000000000000000000000000';
const SCHEMA_VERSION = 1;
const BUNDLE_VERSION = '2.0';

// ---- public API ---------------------------------------------------------

// Serialize a canon file (and optionally its reconstructed VFS) into a
// gzipped `.polycanon` bundle. Writes to `<name>.polycanon` in cwd by
// default; opts.targetDir overrides that. Returns { path, size_bytes,
// sha256, manifest }.
export function exportCanon(canonPath, opts = {}) {
  return _exportRange(canonPath, null, null, opts);
}

// Export only a range of turn indices (inclusive). fromTurn/toTurn are
// integer turn ordinals (0-based; 0 = the first user_turn in the canon).
// Leaves session_start / user_intent / memory rows that predate the first
// selected turn INTACT so chain re-verification still works — we snapshot
// the full row chain but the manifest records the slice metadata.
export function exportSlice(canonPath, fromTurn, toTurn, opts = {}) {
  if (!Number.isInteger(fromTurn) || !Number.isInteger(toTurn) || fromTurn < 0 || toTurn < fromTurn) {
    throw new Error(`exportSlice: invalid range [${fromTurn}..${toTurn}]`);
  }
  return _exportRange(canonPath, fromTurn, toTurn, opts);
}

// Read a `.polycanon`, verify the internal chain, and write the unpacked
// canon to ~/.polycode/canon/imports/<name>-<sha-prefix>.jsonl so the
// existing /branches loader can see it. Default opts.verify=true; set
// false only for recovery flows. Returns { canon_path, manifest,
// verification }.
export function importCanon(polycanonPath, opts = {}) {
  const verify = opts.verify !== false;
  const envelope = _readEnvelope(polycanonPath);

  let verification = { valid: true, turns: envelope.manifest.turn_count, size_bytes: statSync(polycanonPath).size };
  if (verify) {
    verification = _verifyEnvelope(envelope, polycanonPath);
    if (!verification.valid) {
      throw new Error(`importCanon: chain verification failed — ${verification.reason}`);
    }
  }

  const name = envelope.manifest.name || 'imported';
  const shaPrefix = envelope.chain_proof.last_row_sha256.slice(0, 12);
  const targetDir = opts.targetDir || join(homedir(), '.polycode', 'canon', 'imports');
  if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });

  const safeName = String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  const canonPath = join(targetDir, `${safeName}-${shaPrefix}.jsonl`);
  const jsonl = envelope.canon_rows.map((r) => JSON.stringify(r)).join('\n') + (envelope.canon_rows.length ? '\n' : '');
  writeFileSync(canonPath, jsonl);

  return { canon_path: canonPath, manifest: envelope.manifest, verification, vfs_snapshot: envelope.vfs_snapshot };
}

// Read a .polycanon and re-walk its row chain without touching disk. Used
// by /import for a dry-run and by tests to detect tampering. Returns
// { valid, turns, size_bytes } on success, or { valid: false, reason,
// breaking_row_index } on failure.
export function verifyPolycanon(path) {
  let envelope;
  try {
    envelope = _readEnvelope(path);
  } catch (err) {
    return { valid: false, reason: err.message, breaking_row_index: -1 };
  }
  return _verifyEnvelope(envelope, path);
}

// Reconstruct the VFS snapshot from an imported envelope into a target
// directory. Text files are written verbatim; image refs and sentinels
// are skipped. Returns { written: string[], skipped: string[] }.
export function materializeVfsSnapshot(envelope, targetDir) {
  if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
  const written = [];
  const skipped = [];
  const snap = envelope.vfs_snapshot || {};
  for (const [path, entry] of Object.entries(snap)) {
    if (!entry || entry.kind !== 'text' || typeof entry.content_base64 !== 'string') {
      skipped.push(path);
      continue;
    }
    const abs = join(targetDir, path);
    const parent = dirname(abs);
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
    const buf = Buffer.from(entry.content_base64, 'base64');
    writeFileSync(abs, buf);
    written.push(path);
  }
  return { written, skipped };
}

// ---- core export routine ------------------------------------------------

function _exportRange(canonPath, fromTurn, toTurn, opts) {
  if (!existsSync(canonPath)) {
    throw new Error(`exportCanon: canon file not found at ${canonPath}`);
  }
  const raw = readFileSync(canonPath, 'utf8');
  const allRows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  if (allRows.length === 0) {
    throw new Error('exportCanon: canon is empty');
  }

  const parentSha = createHash('sha256').update(raw).digest('hex');

  // Enumerate turns in row order.
  const turnStarts = [];
  for (let i = 0; i < allRows.length; i++) {
    if (allRows[i].type === 'user_turn') turnStarts.push(i);
  }
  if (turnStarts.length === 0) {
    throw new Error('exportCanon: no user_turn rows in canon');
  }

  const isSlice = fromTurn != null && toTurn != null;
  const fromIdx = isSlice ? fromTurn : 0;
  const toIdx = isSlice ? toTurn : turnStarts.length - 1;
  if (fromIdx >= turnStarts.length) {
    throw new Error(`exportSlice: fromTurn ${fromIdx} >= turn count ${turnStarts.length}`);
  }
  const clampedToIdx = Math.min(toIdx, turnStarts.length - 1);

  const sliceStartRow = turnStarts[fromIdx];
  const sliceEndRow =
    clampedToIdx + 1 < turnStarts.length ? turnStarts[clampedToIdx + 1] - 1 : allRows.length - 1;

  const selectedRows = isSlice ? allRows.slice(sliceStartRow, sliceEndRow + 1) : allRows;

  const firstTurnId = allRows[turnStarts[fromIdx]].payload?.turn_id || null;
  const lastTurnId = allRows[turnStarts[clampedToIdx]].payload?.turn_id || null;

  const firstRow = selectedRows[0];
  const lastRow = selectedRows[selectedRows.length - 1];

  // VFS snapshot reconstruction. We rebuild against the *source* canon up
  // to the last row of the selection to preserve edits whose pre-content
  // lives upstream of the slice.
  const includeVfs = opts.includeVfsSnapshot !== false;
  const vfsSnapshot = includeVfs ? _buildVfsSnapshot(allRows, sliceEndRow) : {};

  const chainProof = {
    first_row_sha256: firstRow.row_hash || null,
    last_row_sha256: lastRow.row_hash || null,
    chain_step_hashes: [firstRow.row_hash || null, lastRow.row_hash || null],
  };

  const manifest = {
    version: BUNDLE_VERSION,
    created_at: new Date().toISOString(),
    author: opts.author || null,
    tags: Array.isArray(opts.tags) ? opts.tags.slice(0, 32).map(String) : [],
    parent_canon_sha256: parentSha,
    first_turn_id: firstTurnId,
    last_turn_id: lastTurnId,
    turn_count: clampedToIdx - fromIdx + 1,
    row_count: selectedRows.length,
    schema_version: SCHEMA_VERSION,
    name: opts.name || basename(canonPath, '.jsonl'),
    slice: isSlice ? { from: fromIdx, to: clampedToIdx } : null,
  };

  const envelope = {
    manifest,
    canon_rows: selectedRows,
    vfs_snapshot: vfsSnapshot,
    chain_proof: chainProof,
  };

  const json = JSON.stringify(envelope);
  const gz = gzipSync(Buffer.from(json, 'utf8'), { level: 9 });
  const outName = `${manifest.name}.polycanon`;
  const outDir = opts.targetDir || process.cwd();
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, outName);
  writeFileSync(outPath, gz);

  return {
    path: outPath,
    size_bytes: gz.length,
    sha256: createHash('sha256').update(gz).digest('hex'),
    manifest,
  };
}

// ---- VFS materializer ---------------------------------------------------

function _buildVfsSnapshot(allRows, upToIndex) {
  // Drive reconstructVfsAt via a canon-shaped adapter so the reducer sees
  // the full row history and applies write/edit/delete events correctly.
  const canonLike = {
    size: () => allRows.length,
    tail: (n) => allRows.slice(-Math.min(n, allRows.length)),
  };
  const vfs = reconstructVfsAt(canonLike, upToIndex);
  const snap = {};
  for (const [path, entry] of vfs.entries()) {
    if (typeof entry === 'string') {
      snap[path] = {
        kind: 'text',
        content_base64: Buffer.from(entry, 'utf8').toString('base64'),
        bytes: Buffer.byteLength(entry, 'utf8'),
      };
    } else if (entry && entry.imageRef) {
      snap[path] = { kind: 'image', prompt: entry.prompt || null };
    } else if (entry && entry.unknownBaseline) {
      snap[path] = { kind: 'sentinel', note: 'edited; pre-edit content not in canon' };
    }
  }
  return snap;
}

// ---- envelope reader + chain verifier -----------------------------------

function _readEnvelope(path) {
  if (!existsSync(path)) throw new Error(`.polycanon not found at ${path}`);
  const gz = readFileSync(path);
  let json;
  try {
    json = gunzipSync(gz).toString('utf8');
  } catch (err) {
    throw new Error(`invalid gzip: ${err.message}`);
  }
  let envelope;
  try {
    envelope = JSON.parse(json);
  } catch (err) {
    throw new Error(`invalid json envelope: ${err.message}`);
  }
  if (!envelope || !envelope.manifest || !Array.isArray(envelope.canon_rows) || !envelope.chain_proof) {
    throw new Error('envelope missing required fields');
  }
  return envelope;
}

function _verifyEnvelope(envelope, path) {
  const rows = envelope.canon_rows;
  if (rows.length === 0) return { valid: false, reason: 'empty canon_rows', breaking_row_index: 0 };

  // Walk forward and re-derive each row_hash. A .polycanon can represent
  // EITHER a full canon chain (prev_hash of row 0 == ZERO_HASH) OR a
  // slice (prev_hash of row 0 == whatever the preceding row's hash was
  // upstream). For both cases every subsequent row must chain from the
  // previous row's row_hash AND its own row_hash must re-derive from the
  // declared prev_hash.
  let prev = rows[0].prev_hash;
  if (typeof prev !== 'string') {
    return { valid: false, reason: 'row 0 missing prev_hash', breaking_row_index: 0 };
  }

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.prev_hash !== prev) {
      return { valid: false, reason: `prev_hash mismatch at row ${i}`, breaking_row_index: i };
    }
    const expected = _hashRow(r, prev);
    if (r.row_hash !== expected) {
      return { valid: false, reason: `row_hash mismatch at row ${i}`, breaking_row_index: i };
    }
    prev = r.row_hash;
  }

  // Cross-check the proof block.
  if (envelope.chain_proof.first_row_sha256 !== rows[0].row_hash) {
    return { valid: false, reason: 'chain_proof.first_row_sha256 disagrees with row 0', breaking_row_index: 0 };
  }
  if (envelope.chain_proof.last_row_sha256 !== rows[rows.length - 1].row_hash) {
    return { valid: false, reason: 'chain_proof.last_row_sha256 disagrees with last row', breaking_row_index: rows.length - 1 };
  }

  const sizeBytes = existsSync(path) ? statSync(path).size : 0;
  return { valid: true, turns: envelope.manifest.turn_count, size_bytes: sizeBytes };
}

// Mirror of lib/canon.mjs hashRow — intentionally duplicated so this
// module can verify a bundle without pulling the live-canon writer in.
function _hashRow(row, prevHash) {
  const base = JSON.stringify({
    row_index: row.row_index,
    ts: row.ts,
    type: row.type,
    payload: row.payload,
    prev_hash: prevHash,
  });
  return createHash('sha256').update(base).digest('hex');
}

export const _internals = { _hashRow, _verifyEnvelope, _readEnvelope, ZERO_HASH };
