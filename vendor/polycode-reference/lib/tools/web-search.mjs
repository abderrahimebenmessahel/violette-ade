// lib/tools/web-search.mjs
// Web search tool. In hosted mode the request goes to the Polylogic search
// proxy at polylogicai.com/api/polycode/search, which runs the query against
// a real search backend (Tavily / Brave) with a server-side key so the user
// does not need to provision anything. In BYOK mode a user-supplied
// TAVILY_API_KEY is used directly if present; otherwise we still fall
// through to the Polylogic proxy.
//
// Returns a formatted text block with up to 8 (title, url, snippet) rows so
// the model can read it as plain context. Never dumps raw HTML.

const DEFAULT_PROXY_URL = 'https://polylogicai.com/api/polycode/search';
const MAX_RESULTS = 8;
const SEARCH_TIMEOUT_MS = 15_000;

function formatResults(results, query) {
  if (!Array.isArray(results) || results.length === 0) {
    return `web_search("${query}")\n(no results)`;
  }
  const lines = [`web_search("${query}")`, ''];
  let i = 1;
  for (const r of results.slice(0, MAX_RESULTS)) {
    const title = String(r.title || r.name || '').slice(0, 200);
    const url = String(r.url || r.link || '').slice(0, 400);
    const snippet = String(r.content || r.snippet || r.description || '').replace(/\s+/g, ' ').slice(0, 300);
    lines.push(`${i}. ${title}`);
    if (url) lines.push(`   ${url}`);
    if (snippet) lines.push(`   ${snippet}`);
    lines.push('');
    i++;
  }
  return lines.join('\n');
}

async function searchViaTavilyDirect(query, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        query,
        max_results: MAX_RESULTS,
        search_depth: 'basic',
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`tavily ${res.status}: ${text.slice(0, 200)}`);
    const data = JSON.parse(text);
    return formatResults(data.results || [], query);
  } finally {
    clearTimeout(timer);
  }
}

async function searchViaPolylogicProxy(query) {
  const { getOrCreateInstallId } = await import('../polycode-hosted-client.mjs');
  const endpoint = process.env.POLYCODE_SEARCH_URL || DEFAULT_PROXY_URL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Polycode-Install-ID': getOrCreateInstallId(),
        'X-Polycode-Version': 'search',
      },
      body: JSON.stringify({ query, max_results: MAX_RESULTS }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      let msg;
      try { msg = JSON.parse(text).error; } catch { msg = text; }
      throw new Error(`polycode search proxy ${res.status}: ${String(msg).slice(0, 300)}`);
    }
    const data = JSON.parse(text);
    if (Array.isArray(data.results)) return formatResults(data.results, query);
    if (typeof data === 'string') return data;
    return formatResults(data, query);
  } finally {
    clearTimeout(timer);
  }
}

export async function webSearch(query) {
  const q = String(query || '').trim();
  if (!q) throw new Error('empty query');

  const byokKey = process.env.TAVILY_API_KEY || '';
  if (byokKey) {
    try {
      return await searchViaTavilyDirect(q, byokKey);
    } catch (err) {
      // Fall through to the hosted proxy on direct-provider failure.
      const hosted = await searchViaPolylogicProxy(q);
      return `${hosted}\n\n(note: direct tavily call failed: ${err.message})`;
    }
  }
  return searchViaPolylogicProxy(q);
}
