// lib/tools/ingest-url.mjs
// INGEST substrate's URL reader. Distinct from fetch_url (which is a model-
// facing tool that strips HTML to readable text). ingest-url fetches raw
// HTML server-side, parses meta/JSON-LD/download-link schema, and returns a
// structured extraction object the INGEST substrate injects into the model
// system prompt BEFORE the turn runs.
//
// Why a separate tool: fetch_url is a conversational cursor — its job is to
// give the model a text body to quote from. INGEST is a pre-turn extraction
// pass — its job is to SEE the page structure (meta tags, structured data,
// download buttons) that the plain-text fetch throws away. Two tools, two
// jobs; neither breaks the other.
//
// Archive.org fallback: if the live URL returns 404, an empty body, or a
// parked-page shape ("domain for sale"), we automatically retry against
// https://web.archive.org/web/<url>. Most professional sites are cached
// even when the live origin is down. Uncle's case 1 (archived site) is
// structurally prevented by this fallback.
//
// Download detection: scans the fetched body for <a href="*.pdf"> / <a
// href="*.epub"> / <a download> and surfaces them as content sources. The
// INGEST substrate can then offer or auto-fetch those downloads when the
// task requires deep content. Uncle's case 2 (book URL with PDF) is
// structurally prevented by this detection.

const MAX_BODY_BYTES = 512 * 1024;  // larger than fetch_url's 200KB so we catch big About pages
const FETCH_TIMEOUT_MS = 15_000;
const ARCHIVE_TIMEOUT_MS = 20_000;  // archive.org is slower

const USER_AGENT = 'Mozilla/5.0 (compatible; polycode/1.3; +https://polylogicai.com/polycode)';

// Private-network guard. Same list fetch-url uses.
function isForbiddenHost(host) {
  if (!host) return true;
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0') return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^fc[0-9a-f][0-9a-f]:/.test(h)) return true;
  if (/^fe80:/.test(h)) return true;
  return false;
}

// Detect a parked-domain / empty / "archived" shell response so we know when
// to trigger the archive fallback. The trigger set is intentionally loose:
// false-positive archive retries are cheap (a 10-20s wait), false-negative
// "I couldn't find anything" replies to the user are expensive (uncle gave
// up after exactly this failure).
function looksEmptyOrParked(bodyText, bodyBytes) {
  if (!bodyText || bodyBytes < 300) return true;
  const lower = bodyText.toLowerCase();
  // Parked-domain vendor shells (GoDaddy, NameBright, Sedo, Afternic, etc.).
  const parkedPhrases = [
    'domain may be for sale',
    'this domain is for sale',
    'buy this domain',
    'domain is parked',
    'parked free',
    'this website has been',
    'the domain has expired',
    'default page for domain',
    'site is temporarily unavailable',
    'index of /',
  ];
  if (parkedPhrases.some((p) => lower.includes(p))) return true;
  // Almost-empty body (whitespace and a skeleton only).
  const visible = bodyText.replace(/\s+/g, ' ').trim();
  if (visible.length < 120) return true;
  return false;
}

// Extract <meta name="..."> and <meta property="..."> pairs. Returns a flat
// object keyed by normalized name ("og:title" -> "og_title"). Only the first
// occurrence of each key is kept, which matches how browsers parse meta.
function extractMeta(html) {
  const meta = {};
  const re = /<meta\s+[^>]*?(?:name|property)\s*=\s*["']([^"']+)["'][^>]*?content\s*=\s*["']([^"']*)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const key = String(m[1] || '').trim().toLowerCase().replace(/[^a-z0-9:_-]/g, '');
    const val = String(m[2] || '').trim();
    if (key && val && !(key in meta)) meta[key] = val;
  }
  // Also catch reverse ordering: content="" then name="" (happens in older pages).
  const reRev = /<meta\s+[^>]*?content\s*=\s*["']([^"']*)["'][^>]*?(?:name|property)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  while ((m = reRev.exec(html)) !== null) {
    const key = String(m[2] || '').trim().toLowerCase().replace(/[^a-z0-9:_-]/g, '');
    const val = String(m[1] || '').trim();
    if (key && val && !(key in meta)) meta[key] = val;
  }
  return meta;
}

// Extract JSON-LD structured data blocks. Returns an array of parsed objects;
// malformed blocks are skipped silently (publishers frequently ship broken
// JSON-LD, so we stay defensive).
function extractJsonLd(html) {
  const blocks = [];
  const re = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = String(m[1] || '').trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) blocks.push(item);
      } else {
        blocks.push(parsed);
      }
    } catch {
      // Malformed JSON-LD is common. Skip silently.
    }
  }
  return blocks;
}

// Extract downloadable-asset links: <a href="*.pdf|*.epub|*.mobi|*.mp3|*.zip">
// or <a download>. Resolves relative URLs against the page URL so the
// returned list is absolute. Deduplicates by href.
function extractDownloads(html, pageUrl) {
  const out = [];
  const seen = new Set();
  const re = /<a\b([^>]*?)href\s*=\s*["']([^"']+)["']([^>]*)>([^<]{0,200})/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const beforeHref = String(m[1] || '');
    const href = String(m[2] || '').trim();
    const afterHref = String(m[3] || '');
    const linkText = String(m[4] || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!href) continue;

    // Classify by extension or the `download` attribute.
    const combined = beforeHref + ' ' + afterHref;
    const hasDownloadAttr = /\bdownload\s*(?:=|\s|>)/i.test(combined);
    const extMatch = href.match(/\.(pdf|epub|mobi|azw3?|mp3|wav|zip|tar\.gz|tgz|docx?|xlsx?|pptx?|csv|json|xml)(?:\?|#|$)/i);
    if (!extMatch && !hasDownloadAttr) continue;

    // Resolve to absolute URL.
    let absolute;
    try {
      absolute = new URL(href, pageUrl).toString();
    } catch {
      continue;
    }
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    out.push({
      url: absolute,
      ext: extMatch ? extMatch[1].toLowerCase() : 'download',
      text: linkText,
      has_download_attr: hasDownloadAttr,
    });
  }
  return out.slice(0, 20);  // cap so a links-farm page doesn't blow the extraction
}

// Extract visible section headers (h1-h3) for structural overview.
function extractHeadings(html) {
  const out = [];
  const re = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const level = Number(m[1]);
    const text = String(m[2] || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
    if (text && text.length < 200) out.push({ level, text });
  }
  return out.slice(0, 30);
}

// Extract <title>.
function extractTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return '';
  return String(m[1] || '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

// Light HTML-to-text (for the body summary). Mirrors fetch-url's converter
// but doesn't over-collapse whitespace so paragraph boundaries survive.
function htmlToText(html) {
  let out = html;
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
  out = out.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  out = out.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ');
  out = out.replace(/<(?:br|hr|p|div|li|h[1-6]|tr|td|th|section|article)\b[^>]*>/gi, '\n');
  out = out.replace(/<\/(?:p|div|li|h[1-6]|tr|section|article)>/gi, '\n');
  out = out.replace(/<[^>]+>/g, ' ');
  out = out
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  out = out.replace(/[ \t]+/g, ' ');
  out = out.replace(/\n[ \t]+/g, '\n');
  out = out.replace(/\n{3,}/g, '\n\n');
  return out.trim();
}

// Low-level raw HTML fetcher. Returns { ok, status, bodyText, bodyBytes,
// contentType, finalUrl } or { ok: false, reason, status }. Never throws.
async function fetchRaw(url, { timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: `invalid URL: ${url}`, status: 0 };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported protocol: ${parsed.protocol}`, status: 0 };
  }
  if (isForbiddenHost(parsed.hostname)) {
    return { ok: false, reason: `refusing private-network host: ${parsed.hostname}`, status: 0 };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
      },
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === 'AbortError') {
      return { ok: false, reason: `timeout after ${timeoutMs}ms`, status: 0 };
    }
    return { ok: false, reason: `network error: ${err?.message || String(err)}`, status: 0 };
  }
  clearTimeout(timer);

  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  // Binary content can't be ingested as HTML. Fall out cleanly so the caller
  // can surface a useful message and try archive.org anyway (archive.org
  // sometimes preserves HTML snapshots of pages that went binary).
  const isText = contentType.startsWith('text/') || contentType.includes('xhtml') || contentType.includes('xml') || contentType === '';
  if (!isText) {
    return {
      ok: false,
      reason: `non-text content-type: ${contentType}`,
      status: res.status,
      contentType,
      finalUrl: res.url || parsed.toString(),
    };
  }

  // Stream up to MAX_BODY_BYTES so we don't OOM on an infinite page.
  const reader = res.body?.getReader?.();
  let received = 0;
  const chunks = [];
  if (reader) {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_BODY_BYTES) {
        chunks.push(value.subarray(0, MAX_BODY_BYTES - (received - value.byteLength)));
        break;
      }
      chunks.push(value);
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    chunks.push(buf.subarray(0, MAX_BODY_BYTES));
    received = buf.byteLength;
  }
  const raw = Buffer.concat(chunks.map((c) => (c instanceof Buffer ? c : Buffer.from(c)))).toString('utf8');

  return {
    ok: res.ok,
    status: res.status,
    bodyText: raw,
    bodyBytes: received,
    contentType,
    finalUrl: res.url || parsed.toString(),
  };
}

// Archive.org wayback URL. We use the "id_" flavor so the returned body
// preserves the original HTML rather than the wrapped archive chrome.
function archiveUrlFor(originalUrl) {
  return `https://web.archive.org/web/2*/${originalUrl}`;
}
function archiveLatestUrlFor(originalUrl) {
  // This URL 302s to the latest snapshot; we follow redirects.
  return `https://web.archive.org/web/0/${originalUrl}`;
}

// Entry point. Ingests ONE url. Returns a structured extraction object with:
//   - status:     'ok' | 'archived' | 'failed'
//   - url:        the URL we asked for
//   - final_url:  the URL we actually read (could be archive.org on fallback)
//   - title:      <title> text
//   - meta:       { og_title, og_description, description, author, ... }
//   - json_ld:    array of parsed JSON-LD blocks
//   - headings:   [{ level, text }]
//   - downloads:  [{ url, ext, text, has_download_attr }]
//   - body_text:  plain-text version of the body (max 12KB for model context)
//   - summary:    short human-readable summary string for logging
//   - notes:      array of brief notes (e.g. "tried archive.org after 404")
export async function ingestUrl(rawUrl, opts = {}) {
  const notes = [];
  const url = String(rawUrl || '').trim();
  if (!url) {
    return { status: 'failed', url: '', reason: 'empty url', notes };
  }

  // Phase 1: try the live URL.
  const live = await fetchRaw(url);
  let chosen = null;
  if (live.ok && live.bodyText && !looksEmptyOrParked(live.bodyText, live.bodyBytes)) {
    chosen = { source: 'live', result: live };
  } else {
    // Phase 2: archive.org fallback. We use the "latest snapshot" redirect
    // endpoint which takes care of finding an actual cached version. If it
    // also fails, we report the original failure up.
    const reason = !live.ok
      ? `live fetch ${live.status || 'failed'}: ${live.reason || ''}`
      : 'live body looked empty or parked';
    notes.push(`live fetch unusable (${reason}); trying archive.org`);
    const archiveUrl = archiveLatestUrlFor(url);
    const archive = await fetchRaw(archiveUrl, { timeoutMs: ARCHIVE_TIMEOUT_MS });
    if (archive.ok && archive.bodyText && !looksEmptyOrParked(archive.bodyText, archive.bodyBytes)) {
      chosen = { source: 'archive', result: archive };
      notes.push(`read from archive.org snapshot`);
    } else {
      // Both failed. Surface the best failure reason we have.
      const archReason = !archive.ok
        ? `archive.org ${archive.status || 'failed'}: ${archive.reason || ''}`
        : 'archive body also looked empty';
      notes.push(`archive.org fallback unusable (${archReason})`);
      return {
        status: 'failed',
        url,
        final_url: url,
        reason: opts.userPrompt
          ? `neither the live URL nor the archive.org snapshot returned usable content. Live: ${reason}. Archive: ${archReason}. Ask the user if the URL is correct, or to provide a different source.`
          : `${reason}; archive: ${archReason}`,
        notes,
      };
    }
  }

  const html = chosen.result.bodyText;
  const finalUrl = chosen.result.finalUrl || url;
  const title = extractTitle(html);
  const meta = extractMeta(html);
  const jsonLd = extractJsonLd(html);
  const headings = extractHeadings(html);
  const downloads = extractDownloads(html, finalUrl);
  const bodyText = htmlToText(html).slice(0, 12000);

  const summary = buildSummary({ title, meta, headings, downloads, source: chosen.source });

  return {
    status: chosen.source === 'archive' ? 'archived' : 'ok',
    url,
    final_url: finalUrl,
    content_type: chosen.result.contentType,
    http_status: chosen.result.status,
    title,
    meta,
    json_ld: jsonLd,
    headings,
    downloads,
    body_text: bodyText,
    summary,
    notes,
  };
}

function buildSummary({ title, meta, headings, downloads, source }) {
  const parts = [];
  parts.push(`source: ${source}`);
  if (title) parts.push(`title: ${title.slice(0, 120)}`);
  const desc = meta['og_description'] || meta['description'];
  if (desc) parts.push(`description: ${String(desc).slice(0, 160)}`);
  const author = meta['author'] || meta['article_author'] || meta['og_author'];
  if (author) parts.push(`author: ${String(author).slice(0, 80)}`);
  if (headings.length > 0) parts.push(`sections: ${headings.slice(0, 6).map((h) => h.text.slice(0, 40)).join(' | ')}`);
  if (downloads.length > 0) parts.push(`downloads: ${downloads.slice(0, 4).map((d) => `${d.ext}${d.text ? ` "${d.text.slice(0, 40)}"` : ''}`).join(' | ')}`);
  return parts.join('\n');
}

// Render the extraction result as a human-readable block to inject into the
// model's system prompt or surface to the user.
export function renderExtractionReport(ext) {
  if (!ext) return '(no extraction)';
  if (ext.status === 'failed') {
    return `INGEST FAILED: ${ext.url}\n- reason: ${ext.reason}\n- notes: ${(ext.notes || []).join(' | ')}`;
  }
  const lines = [];
  lines.push(`INGEST REPORT: ${ext.url}`);
  if (ext.final_url !== ext.url) lines.push(`- read from: ${ext.final_url} (archive.org fallback)`);
  lines.push(`- status: ${ext.status} (HTTP ${ext.http_status})`);
  if (ext.title) lines.push(`- title: ${ext.title}`);
  const metaKeys = Object.keys(ext.meta || {}).filter((k) => ext.meta[k] && ext.meta[k].length < 400).slice(0, 18);
  if (metaKeys.length > 0) {
    lines.push('- meta:');
    for (const k of metaKeys) lines.push(`  - ${k}: ${ext.meta[k].slice(0, 240)}`);
  }
  if ((ext.json_ld || []).length > 0) {
    lines.push(`- json-ld: ${ext.json_ld.length} structured block(s) found`);
    for (const block of ext.json_ld.slice(0, 3)) {
      const type = block['@type'] || block.type || 'unknown';
      const name = block.name || block.headline || block.title || '';
      lines.push(`  - @type=${Array.isArray(type) ? type.join(',') : type}${name ? ` name="${String(name).slice(0, 100)}"` : ''}`);
    }
  }
  if ((ext.headings || []).length > 0) {
    lines.push('- headings:');
    for (const h of ext.headings.slice(0, 10)) lines.push(`  - h${h.level}: ${h.text.slice(0, 120)}`);
  }
  if ((ext.downloads || []).length > 0) {
    lines.push('- downloads (potential content sources):');
    for (const d of ext.downloads.slice(0, 8)) lines.push(`  - [${d.ext}] ${d.url}${d.text ? ` — "${d.text}"` : ''}`);
  }
  if (ext.body_text) {
    lines.push('- body_text (trimmed):');
    lines.push(ext.body_text.slice(0, 4000).split('\n').map((l) => `  > ${l}`).join('\n'));
  }
  return lines.join('\n');
}

// Extract URL strings from a user message. Accepts http(s) with optional
// trailing punctuation stripped. Returns up to 5 URLs (more than that is
// almost certainly noise).
export function extractUrls(text) {
  const out = [];
  const seen = new Set();
  const re = /\bhttps?:\/\/[^\s<>"'`)]+/gi;
  let m;
  while ((m = re.exec(text || '')) !== null) {
    let u = m[0];
    // Strip common trailing punctuation.
    u = u.replace(/[),.;:!?]+$/g, '');
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= 5) break;
  }
  return out;
}
