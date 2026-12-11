// lib/tools/fetch-url.mjs
// Fetches a URL from the user's machine and returns its body as text.
// Supports HTTP(S), follows redirects, converts HTML to readable plain text,
// returns JSON and text verbatim. Refuses binary content, private network
// addresses, and non-http protocols.

const MAX_BODY_BYTES = 200 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

const USER_AGENT = 'polycode/1.1 (+https://polylogicai.com/polycode)';

// Block private network ranges so the tool cannot be used as a server-side
// request forgery vector against the user's own localhost or LAN. This is a
// defense-in-depth since polycode is a user-agent, but the LLM might be
// told to ping an internal endpoint.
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

// Strip HTML tags and normalize whitespace for a body that the model can
// actually read. We drop script/style blocks first, then replace tags with
// newlines, then collapse whitespace runs. This is a best-effort reader, not
// a full DOM parser.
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

export async function fetchUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported protocol: ${url.protocol}`);
  }
  if (isForbiddenHost(url.hostname)) {
    throw new Error(`refusing to fetch private-network or loopback host: ${url.hostname}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,text/plain,application/json,application/xhtml+xml,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') throw new Error(`timeout after ${FETCH_TIMEOUT_MS}ms: ${url.hostname}`);
    throw new Error(`network error: ${err.message}`);
  }
  clearTimeout(timer);

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const isText =
    contentType.startsWith('text/') ||
    contentType.includes('json') ||
    contentType.includes('xml') ||
    contentType === '';
  if (!isText) {
    return `[${res.status} ${res.statusText}] ${url.toString()}\ncontent-type: ${contentType}\n(binary content refused; use describe_image for images)`;
  }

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

  let body;
  if (contentType.includes('json')) {
    body = raw;
  } else if (contentType.includes('html') || /<html[^>]*>/i.test(raw)) {
    body = htmlToText(raw);
  } else {
    body = raw;
  }

  const header = `[${res.status} ${res.statusText}] ${url.toString()}\ncontent-type: ${contentType || 'unknown'}\nbytes: ${received}${received > MAX_BODY_BYTES ? ' (truncated)' : ''}\n---\n`;
  return header + body;
}
