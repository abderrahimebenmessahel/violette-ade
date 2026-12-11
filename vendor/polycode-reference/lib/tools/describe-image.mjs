// lib/tools/describe-image.mjs
// Vision tool. Reads an image from disk, base64-encodes it, sends to a
// vision-capable model, returns the text description. In hosted mode the
// request goes through the Polylogic inference proxy so the user does not
// need any vision-specific key. In BYOK mode we use the user's Groq key
// against the same endpoint.

import { promises as fs } from 'node:fs';
import { extname } from 'node:path';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct';
const FALLBACK_VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct';

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function mimeFor(path) {
  const ext = extname(path).toLowerCase();
  return MIME_BY_EXT[ext] || null;
}

export async function describeImage({ path, question }) {
  const stat = await fs.stat(path);
  if (!stat.isFile()) throw new Error(`not a file: ${path}`);
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`image too large: ${stat.size} bytes (limit ${MAX_IMAGE_BYTES})`);
  }
  const mime = mimeFor(path);
  if (!mime) {
    throw new Error(`unsupported image type: ${extname(path) || '(no extension)'}. Supported: png, jpg, jpeg, webp, gif.`);
  }

  const bytes = await fs.readFile(path);
  const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;

  const body = {
    model: DEFAULT_VISION_MODEL,
    max_tokens: 700,
    temperature: 0.2,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: question || 'Describe this image in detail.' },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
  };

  // Routing: BYOK uses Groq directly, hosted mode uses the Polylogic proxy.
  const groqKey = process.env.GROQ_API_KEY || '';
  let res;
  let endpoint;
  let headers;
  if (groqKey) {
    endpoint = 'https://api.groq.com/openai/v1/chat/completions';
    headers = {
      Authorization: `Bearer ${groqKey}`,
      'Content-Type': 'application/json',
    };
  } else {
    const { getOrCreateInstallId } = await import('../polycode-hosted-client.mjs');
    endpoint = process.env.POLYCODE_PROXY_URL || 'https://polylogicai.com/api/polycode/inference';
    headers = {
      'Content-Type': 'application/json',
      'X-Polycode-Install-ID': getOrCreateInstallId(),
      'X-Polycode-Version': 'vision',
    };
  }

  async function callOnce(modelOverride) {
    const payload = modelOverride ? { ...body, model: modelOverride } : body;
    const r = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) });
    const text = await r.text();
    if (!r.ok) {
      const err = new Error(`vision upstream ${r.status}: ${text.slice(0, 300)}`);
      err.status = r.status;
      err.body = text;
      throw err;
    }
    try { return JSON.parse(text); } catch { throw new Error(`vision upstream returned non-JSON: ${text.slice(0, 200)}`); }
  }

  let completion;
  try {
    completion = await callOnce();
  } catch (err) {
    // Fall back to the older preview model if the maverick model is unavailable
    // on the backend (e.g. proxy allowlist or decommissioned).
    if (err.status === 400 || err.status === 404) {
      completion = await callOnce(FALLBACK_VISION_MODEL);
    } else {
      throw err;
    }
  }

  const content = completion?.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.length > 0) return content;
  if (Array.isArray(content)) {
    // Some models return content as an array of blocks.
    return content.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('\n').trim();
  }
  throw new Error('vision response had no content');
}
