// lib/tools/generate-image.mjs
// Image generation tool for the polycode CLI. Posts a prompt to the
// Polylogic modality router at polylogicai.com/api/polycode/image, which
// picks a free-tier provider (Pollinations today) and returns a stable
// CDN URL. We download the image to the working directory so the user
// ends up with a real file next to their code, not just a link.
//
// This mirrors the web playground's generate_image tool. Both call the
// same route so the provider choice stays in one place. Zero keys.

import { promises as fs } from 'node:fs';
import { dirname, resolve, isAbsolute } from 'node:path';

const DEFAULT_ROUTER_URL = 'https://polylogicai.com/api/polycode/image';
const IMAGE_TIMEOUT_MS = 45_000;
const MAX_BYTES = 5 * 1024 * 1024;

function clampDim(n, fallback, max) {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.max(64, Math.min(max, v));
}

async function requestRouter(prompt, width, height, intent) {
  const { getOrCreateInstallId } = await import('../polycode-hosted-client.mjs');
  const endpoint = process.env.POLYCODE_IMAGE_URL || DEFAULT_ROUTER_URL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Polycode-Install-ID': getOrCreateInstallId(),
        'X-Polycode-Version': 'image',
      },
      body: JSON.stringify({ prompt, width, height, intent: intent || 'auto' }),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg;
      try { msg = JSON.parse(text).error; } catch { msg = text; }
      throw new Error(`image router ${res.status}: ${String(msg).slice(0, 300)}`);
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

// Magic-byte signatures for the 4 image formats polycode accepts. Factory
// round 3 / P2 finding: Pollinations returned HTTP 200 with a 0-byte JPEG
// body and polycode wrote the empty file then stamped the claim as "image
// saved" in success color. Structurally-different witness: check the bytes
// themselves, not the Content-Type header (which lies).
const MAGIC = {
  png:  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpeg: [0xff, 0xd8, 0xff],
  gif:  [0x47, 0x49, 0x46, 0x38],
  webp: { at0: [0x52, 0x49, 0x46, 0x46], at8: [0x57, 0x45, 0x42, 0x50] },
};

function hasMagicBytes(buf) {
  if (!buf || buf.length < 8) return null;
  const has = (offset, sig) => sig.every((b, i) => buf[offset + i] === b);
  if (has(0, MAGIC.png))  return 'png';
  if (has(0, MAGIC.jpeg)) return 'jpeg';
  if (has(0, MAGIC.gif))  return 'gif';
  if (has(0, MAGIC.webp.at0) && has(8, MAGIC.webp.at8)) return 'webp';
  return null;
}

async function downloadImage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`image download ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    // P2 guard: reject 0-byte responses and bodies smaller than the smallest
    // JPEG header. A valid image MUST have magic bytes in its first bytes.
    if (buf.length === 0) {
      throw new Error('image provider returned 0 bytes — refusing to write empty file');
    }
    if (buf.length < 8) {
      throw new Error(`image body too small (${buf.length} bytes, no format could fit)`);
    }
    const detectedFormat = hasMagicBytes(buf);
    if (!detectedFormat) {
      // P2 guard: Content-Type said image/jpeg but body isn't one. Do NOT
      // write the file — returning anything here stamps polycode's canon with
      // a lie.
      throw new Error(
        `image body has no valid magic bytes (first 16 bytes: ${Array.from(buf.slice(0, 16)).map((b) => b.toString(16).padStart(2, '0')).join(' ')}). Provider likely returned an error page.`
      );
    }
    if (buf.length > MAX_BYTES) {
      throw new Error(`image too large (${buf.length} bytes, cap ${MAX_BYTES})`);
    }
    // Trust the detected format over the Content-Type header.
    const contentType =
      detectedFormat === 'png'  ? 'image/png'  :
      detectedFormat === 'gif'  ? 'image/gif'  :
      detectedFormat === 'webp' ? 'image/webp' : 'image/jpeg';
    return { bytes: buf, contentType, detectedFormat };
  } finally {
    clearTimeout(timer);
  }
}

function extensionFor(contentType) {
  if (contentType.includes('png')) return '.png';
  if (contentType.includes('webp')) return '.webp';
  if (contentType.includes('gif')) return '.gif';
  return '.jpg';
}

export async function generateImage({ prompt, path, cwd, width, height, intent }) {
  const p = String(prompt || '').trim();
  if (!p) throw new Error('prompt required');
  if (p.length > 1000) throw new Error('prompt too long (max 1000 chars)');

  const w = clampDim(width, 768, 1536);
  const h = clampDim(height, 768, 1536);

  // Factory round 4 / P03 + P11: Pollinations returned 0-byte / non-image
  // bodies on ~30% of requests in the stress test. The v1.4.1 guards
  // correctly threw instead of writing garbage, but the whole intent
  // aborted. Retry loop: 2 extra attempts with different seeds / router
  // dispatches. Only retries on guard-triggered failures ("0 bytes",
  // "magic bytes", "too small"), NOT on network / router errors.
  let router, img;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      router = await requestRouter(p, w, h, intent);
      if (!router?.url) throw new Error('router returned no url');
      img = await downloadImage(router.url);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err);
      const transient = /0 bytes|no valid magic bytes|too small|body too small/i.test(msg);
      if (!transient || attempt === 3) throw err;
      // Small backoff before retry; the router picks a provider per call
      // so simply re-calling is enough to land a different upstream.
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  if (!img) throw lastErr || new Error('image generation failed');
  const url = router.url;
  // If the caller gave us a path, write the bytes there. If the extension
  // does not match what the provider returned, normalize so the file is
  // openable by any image viewer.
  let outPath = String(path || '').trim();
  if (!outPath) {
    outPath = `polycode-image-${Date.now()}${extensionFor(img.contentType)}`;
  }
  const ext = extensionFor(img.contentType);
  if (!/\.(png|jpe?g|webp|gif)$/i.test(outPath)) outPath = outPath + ext;
  const abs = isAbsolute(outPath) ? outPath : resolve(cwd || process.cwd(), outPath);
  await fs.mkdir(dirname(abs), { recursive: true });
  await fs.writeFile(abs, img.bytes);

  return {
    path: outPath,
    abs,
    bytes: img.bytes.length,
    contentType: img.contentType,
    sourceUrl: url,
    provider: router.provider || 'unknown',
    width: w,
    height: h,
  };
}
