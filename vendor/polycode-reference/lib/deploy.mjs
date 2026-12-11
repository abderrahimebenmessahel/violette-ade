// lib/deploy.mjs
// `polycode deploy` client. Snapshots a working directory into a VirtualFS
// object, enforces the server-side caps locally so we fail fast, and POSTs
// to https://polylogicai.com/api/polycode/sites/deploy.
//
// The endpoint contract is shared with the web playground Deploy button; do
// not reshape the payload without coordinating with the server. On success
// the server returns { slug, url, created|updated, file_count, total_bytes };
// on failure it returns { error: string } with a 4xx/5xx status.
//
// Pure Node. No shell-outs, no POSIX-only utilities. Same constraints as the
// rest of the CLI so Windows users get the same behavior as macOS/Linux.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const DEFAULT_ENDPOINT = 'https://polylogicai.com/api/polycode/sites/deploy';

// Server limits, mirrored client-side so we can fail before the network hop
// and give a useful error message.
export const MAX_FILES = 32;
export const MAX_TOTAL_BYTES = 512 * 1024;
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;

// Directory names skipped outright. Anything starting with "." is also
// skipped as a dotfile/dir (covers .git, .polycode, .DS_Store, .env, etc.).
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'coverage', '.turbo', '.cache']);

// File extensions we refuse to include. Sites served out of the VFS are
// static text + HTML/CSS/JS, so binaries would just waste quota.
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.avif', '.tiff',
  '.mp3', '.mp4', '.mov', '.avi', '.webm', '.ogg', '.wav', '.flac', '.m4a',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.7z', '.rar',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm',
  '.psd', '.ai', '.sketch', '.fig',
  '.db', '.sqlite', '.sqlite3',
]);

// Text-ish extensions we will ship. Everything not in this set is skipped
// even if it does not match BINARY_EXTENSIONS, because the whole point of a
// deployable site snapshot is HTML/CSS/JS/markdown.
const TEXT_EXTENSIONS = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.json', '.md', '.txt', '.svg', '.xml', '.yaml', '.yml', '.toml',
  '.csv', '.tsv',
]);

function hasExt(name, set) {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return set.has(name.slice(dot).toLowerCase());
}

function isLikelyText(name) {
  if (hasExt(name, BINARY_EXTENSIONS)) return false;
  if (hasExt(name, TEXT_EXTENSIONS)) return true;
  // No extension or unknown extension. Accept common top-level files without
  // dots (README, LICENSE, etc) but only at the root; we don't scan deep.
  return !name.includes('.');
}

// Walk the working directory and build a VFS object. Returns:
//   { vfs, file_count, total_bytes, skipped: [{ path, reason }] }
//
// The VFS is keyed on POSIX-style paths with a leading slash ("/index.html")
// to match what the web playground emits and what the server expects.
export function snapshotVfs(cwd) {
  const vfs = {};
  let total_bytes = 0;
  const skipped = [];

  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      skipped.push({ path: dir, reason: `readdir failed: ${err.message}` });
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      // Skip dotfiles/dirs and the node_modules/build families. This also
      // excludes .git, .polycode, .env, .vercel, .DS_Store, etc.
      if (name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        walk(join(dir, name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isLikelyText(name)) {
        skipped.push({ path: join(dir, name), reason: 'binary or unknown extension' });
        continue;
      }
      const abs = join(dir, name);
      let stat;
      try { stat = statSync(abs); } catch { continue; }
      // Skip any single file larger than the total cap; no point loading it.
      if (stat.size > MAX_TOTAL_BYTES) {
        skipped.push({ path: abs, reason: `file exceeds ${MAX_TOTAL_BYTES} byte cap (${stat.size})` });
        continue;
      }
      let content;
      try {
        content = readFileSync(abs, 'utf8');
      } catch (err) {
        skipped.push({ path: abs, reason: `read failed: ${err.message}` });
        continue;
      }
      // Heuristic binary sniff: UTF-8 decode will happily pass through NUL
      // bytes that a binary file contains. If we see a NUL in the first 4KB,
      // treat as binary.
      if (content.slice(0, 4096).includes('\u0000')) {
        skipped.push({ path: abs, reason: 'contains NUL byte (binary)' });
        continue;
      }
      const rel = relative(cwd, abs).split(sep).join('/');
      const vfsPath = '/' + rel;
      vfs[vfsPath] = content;
      total_bytes += Buffer.byteLength(content, 'utf8');
    }
  }

  walk(cwd);
  return { vfs, file_count: Object.keys(vfs).length, total_bytes, skipped };
}

// Guess a reasonable html_entry from the VFS. Prefers /index.html at root;
// falls back to the first *.html file; returns null if none found.
export function pickHtmlEntry(vfs) {
  if (vfs['/index.html']) return '/index.html';
  const htmls = Object.keys(vfs).filter((p) => p.toLowerCase().endsWith('.html'));
  if (htmls.length === 0) return null;
  // Prefer the shallowest path (fewest /), then alphabetical for determinism.
  htmls.sort((a, b) => {
    const da = a.split('/').length;
    const db = b.split('/').length;
    if (da !== db) return da - db;
    return a.localeCompare(b);
  });
  return htmls[0];
}

// Human-friendly byte formatter for progress output.
export function formatBytes(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(2)}MB`;
}

// Deploy a working directory as a polycode site.
//
// Required fields:
//   - cwd:         absolute path to snapshot
//   - slug:        matches SLUG_PATTERN
//   - installId:   per-install UUID for ownership under anonymous flow
//
// Optional fields:
//   - title:        site title (defaults to slug)
//   - description:  one-line description
//   - bearerToken:  Supabase access token; attaches Authorization header if set
//   - endpoint:     override the deploy URL (useful for staging)
//   - onProgress:   callback invoked with { stage, ...meta } strings for UI
//
// Returns the parsed server response on success. Throws on any failure with
// a message suitable for printing verbatim.
export async function deploySite({
  cwd,
  slug,
  title,
  description,
  installId,
  bearerToken,
  endpoint,
  onProgress,
}) {
  if (!cwd) throw new Error('deploySite: cwd is required');
  if (!installId) throw new Error('deploySite: installId is required');
  if (!slug || typeof slug !== 'string') throw new Error('deploySite: slug is required');
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(
      `invalid slug "${slug}". Must be 3-48 lowercase alphanumerics or dashes, starting and ending with alphanumeric.`
    );
  }

  const progress = (stage, meta = {}) => {
    if (typeof onProgress === 'function') {
      try { onProgress({ stage, ...meta }); } catch { /* progress failures are not fatal */ }
    }
  };

  progress('snapshotting', { cwd });
  const snap = snapshotVfs(cwd);

  if (snap.file_count === 0) {
    throw new Error(`no deployable files found under ${cwd}. polycode deploy ships HTML/CSS/JS/markdown; add an index.html and try again.`);
  }
  if (snap.file_count > MAX_FILES) {
    throw new Error(`too many files: ${snap.file_count} > ${MAX_FILES}. Trim or move assets out of the deploy root.`);
  }
  if (snap.total_bytes > MAX_TOTAL_BYTES) {
    throw new Error(`snapshot too large: ${formatBytes(snap.total_bytes)} > ${formatBytes(MAX_TOTAL_BYTES)}. Split or remove files and try again.`);
  }

  const html_entry = pickHtmlEntry(snap.vfs);
  if (!html_entry) {
    throw new Error(`no HTML entry point found. polycode deploy expects at least one .html file (ideally index.html at the project root).`);
  }

  progress('packed', {
    file_count: snap.file_count,
    total_bytes: snap.total_bytes,
    total_bytes_pretty: formatBytes(snap.total_bytes),
    html_entry,
    skipped: snap.skipped.length,
  });

  const body = {
    slug,
    title: title || slug,
    description: description || '',
    html_entry,
    vfs: snap.vfs,
  };

  const headers = {
    'Content-Type': 'application/json',
    'X-Polycode-Kernel-Install-Id': installId,
  };
  if (bearerToken) headers['Authorization'] = `Bearer ${bearerToken}`;

  const url = endpoint || process.env.POLYCODE_DEPLOY_URL || DEFAULT_ENDPOINT;

  progress('uploading', { url, slug });

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(`polycode deploy unreachable at ${url}: ${msg}`);
    wrapped.cause = err;
    throw wrapped;
  }

  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }

  if (!res.ok) {
    const serverMsg = parsed?.error || text || `HTTP ${res.status}`;
    const err = new Error(serverMsg);
    err.status = res.status;
    err.slug = slug;
    err.body = parsed;
    throw err;
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`polycode deploy returned non-JSON body: ${text.slice(0, 200)}`);
  }

  progress('deployed', parsed);
  return parsed;
}

// Derive a slug suggestion from a cwd basename. Lowercases, replaces
// non-alphanumerics with dashes, collapses repeated dashes, trims leading
// and trailing dashes, and truncates to 48 chars to match SLUG_PATTERN.
// If the result is too short, appends a 4-char random suffix.
export function suggestSlugFromCwd(cwd) {
  const base = cwd.split(sep).filter(Boolean).pop() || 'site';
  let slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  if (slug.length < 3) {
    const suffix = Math.random().toString(36).slice(2, 6);
    slug = (slug || 'site') + '-' + suffix;
  }
  // Ensure final char is alphanumeric (strip trailing dash after slice).
  slug = slug.replace(/^-|-$/g, '');
  return slug;
}
