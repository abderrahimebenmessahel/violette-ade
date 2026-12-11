// lib/placeholder-swapper.mjs
// Scans a cwd for files containing polycode's bracketed placeholder tokens
// ([email pending], [phone pending], etc.) and swaps them with user-supplied
// values when available. Server-side, pre-LLM, deterministic — the model
// does not decide whether placeholders get filled.
//
// This is the paradigm shift from v1.4.7: Wix-flow fill-in is a DATA
// operation, not a model decision. When the user types "email is X, IG is
// Y, and add a menu page", polycode swaps email + IG across every file
// containing their placeholders BEFORE the LLM turn starts. The LLM then
// only has to handle the creative/new work ("add a menu page"), which
// eliminates the partial-credit failure mode from v1.4.6 live testing.

import { promises as fs } from 'node:fs';
import { join, relative } from 'node:path';
import {
  tokensFor,
  CATCHALL_CONTACT_TOKENS,
  CATCHALL_FEATURES_TOKENS,
} from '../packages/core/src/values/parser.mjs';

// File extensions we'll scan/swap. Binary formats never touched.
const SWAP_EXTS = new Set(['.html', '.htm', '.md', '.mdx', '.css', '.json', '.yaml', '.yml', '.txt']);

// Max files scanned per turn to keep startup fast.
const MAX_FILES = 200;

async function* walk(dir, depth = 0) {
  if (depth > 6) return;
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); }
  catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      yield* walk(p, depth + 1);
    } else if (e.isFile()) {
      yield p;
    }
  }
}

// Render a clean replacement string for a user value in HTML/Markdown
// context. For emails we wrap in <a href="mailto:...">; for IG/social
// handles we link to the platform; for phones we use tel:. Plain values
// (hours, features, brand) are just the text.
function renderValue(key, value, surroundingContext) {
  const isHtml = /<[a-z]/i.test(surroundingContext);
  if (!isHtml) return String(value);
  switch (key) {
    case 'email':
      return `<a href="mailto:${value}">${value}</a>`;
    case 'phone':
      return `<a href="tel:${String(value).replace(/[^+\d]/g, '')}">${value}</a>`;
    case 'instagram':
      return `<a href="https://instagram.com/${String(value).replace(/^@/, '')}" target="_blank" rel="noopener">${value}</a>`;
    case 'twitter':
      return `<a href="https://twitter.com/${String(value).replace(/^@/, '')}" target="_blank" rel="noopener">${value}</a>`;
    case 'tiktok':
      return `<a href="https://tiktok.com/@${String(value).replace(/^@/, '')}" target="_blank" rel="noopener">${value}</a>`;
    default:
      return String(value);
  }
}

// Catch-all `[contact info pending]` → multi-line block. Renders only the
// keys the user provided; skips empties. HTML vs plain switch based on
// the target file's extension.
function renderContactBlock(userValues, isHtml) {
  const lines = [];
  const pushHtml = (label, val, href) => lines.push(`<p>${label}: <a href="${href}">${val}</a></p>`);
  const pushText = (label, val) => lines.push(`${label}: ${val}`);
  if (userValues.email) {
    if (isHtml) pushHtml('Email', userValues.email, `mailto:${userValues.email}`);
    else pushText('Email', userValues.email);
  }
  if (userValues.phone) {
    const tel = String(userValues.phone).replace(/[^+\d]/g, '');
    if (isHtml) pushHtml('Phone', userValues.phone, `tel:${tel}`);
    else pushText('Phone', userValues.phone);
  }
  if (userValues.instagram) {
    const handle = String(userValues.instagram).replace(/^@/, '');
    if (isHtml) pushHtml('Instagram', userValues.instagram, `https://instagram.com/${handle}`);
    else pushText('Instagram', userValues.instagram);
  }
  if (userValues.twitter) {
    const handle = String(userValues.twitter).replace(/^@/, '');
    if (isHtml) pushHtml('Twitter', userValues.twitter, `https://twitter.com/${handle}`);
    else pushText('Twitter', userValues.twitter);
  }
  if (userValues.tiktok) {
    const handle = String(userValues.tiktok).replace(/^@/, '');
    if (isHtml) pushHtml('TikTok', userValues.tiktok, `https://tiktok.com/@${handle}`);
    else pushText('TikTok', userValues.tiktok);
  }
  if (userValues.address) {
    if (isHtml) lines.push(`<p>Address: ${userValues.address}</p>`);
    else lines.push(`Address: ${userValues.address}`);
  }
  if (userValues.hours) {
    if (isHtml) lines.push(`<p>Hours: ${userValues.hours}</p>`);
    else lines.push(`Hours: ${userValues.hours}`);
  }
  return lines.join(isHtml ? '\n' : '\n');
}

function renderFeaturesBlock(features, isHtml) {
  if (!Array.isArray(features) || features.length === 0) return '';
  if (isHtml) {
    const items = features.map((f) => `<li>${f}</li>`).join('');
    return `<ul>${items}</ul>`;
  }
  return features.map((f) => `- ${f}`).join('\n');
}

export async function swapPlaceholders(cwd, userValues) {
  const keysWithValues = Object.keys(userValues).filter((k) => {
    const v = userValues[k];
    if (v == null) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'string') return v.trim().length > 0;
    return true;
  });
  if (keysWithValues.length === 0) {
    return { filesModified: [], swaps: [] };
  }

  const swaps = [];
  const filesModified = new Set();
  let filesScanned = 0;

  for await (const file of walk(cwd)) {
    if (filesScanned++ > MAX_FILES) break;
    const dot = file.lastIndexOf('.');
    const ext = dot >= 0 ? file.slice(dot).toLowerCase() : '';
    if (!SWAP_EXTS.has(ext)) continue;

    let content;
    try { content = await fs.readFile(file, 'utf8'); }
    catch { continue; }
    if (typeof content !== 'string') continue;

    let mutated = content;
    let didChange = false;

    // Pass 1: typed single-value swaps.
    for (const key of keysWithValues) {
      const tokens = tokensFor(key);
      if (tokens.length === 0) continue;
      const val = userValues[key];
      for (const token of tokens) {
        const re = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        if (!re.test(mutated)) continue;
        re.lastIndex = 0;
        mutated = mutated.replace(re, (match, ...args) => {
          const full = args[args.length - 1];
          const idx = args[args.length - 2];
          const context = typeof full === 'string' ? full.slice(Math.max(0, idx - 40), idx + 40) : '';
          const replacement = Array.isArray(val)
            ? val.join(', ')
            : renderValue(key, val, context);
          swaps.push({ file: relative(cwd, file), token, key, value: Array.isArray(val) ? val : String(val) });
          didChange = true;
          return replacement;
        });
      }
    }

    // Pass 2: catch-all contact tokens. `[contact info pending]` expands
    // into a multi-line block using whatever contact values the user
    // supplied. Skips if the user gave no contact info at all.
    const isHtml = /\.html?$/i.test(file) || /<[a-z]/i.test(mutated);
    const hasAnyContact = Boolean(
      userValues.email || userValues.phone || userValues.instagram ||
      userValues.twitter || userValues.tiktok || userValues.address || userValues.hours
    );
    if (hasAnyContact) {
      for (const token of CATCHALL_CONTACT_TOKENS) {
        const re = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        if (!re.test(mutated)) continue;
        re.lastIndex = 0;
        const block = renderContactBlock(userValues, isHtml);
        if (!block) continue;
        mutated = mutated.replace(re, () => {
          swaps.push({ file: relative(cwd, file), token, key: 'contact_block', value: 'multi-field block' });
          didChange = true;
          return block;
        });
      }
    }

    // Pass 3: catch-all feature tokens. Single-feature tokens like
    // [feature 1 pending] map to features[0]; list tokens get the full
    // multi-item block.
    if (Array.isArray(userValues.features) && userValues.features.length > 0) {
      for (const token of CATCHALL_FEATURES_TOKENS) {
        const re = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        if (!re.test(mutated)) continue;
        re.lastIndex = 0;
        const indexMatch = token.match(/feature\s+(\d+)/i);
        if (indexMatch) {
          const idx = Number(indexMatch[1]) - 1;
          const val = userValues.features[idx];
          if (val != null) {
            mutated = mutated.replace(re, () => {
              swaps.push({ file: relative(cwd, file), token, key: 'feature_item', value: val });
              didChange = true;
              return val;
            });
          }
          continue;
        }
        const block = renderFeaturesBlock(userValues.features, isHtml);
        if (!block) continue;
        mutated = mutated.replace(re, () => {
          swaps.push({ file: relative(cwd, file), token, key: 'features_block', value: userValues.features });
          didChange = true;
          return block;
        });
      }
    }

    if (didChange && mutated !== content) {
      try {
        await fs.writeFile(file, mutated, 'utf8');
        filesModified.add(relative(cwd, file));
      } catch { /* skip write failure */ }
    }
  }

  return { filesModified: [...filesModified], swaps };
}

// Human-readable summary of swaps, fed to the LLM so it knows what
// polycode already did on its behalf and focuses on remaining creative
// work (not re-doing the swap).
export function formatSwapSummary(result) {
  if (!result || result.swaps.length === 0) return '';
  const byFile = {};
  for (const s of result.swaps) {
    byFile[s.file] = byFile[s.file] || [];
    byFile[s.file].push(s);
  }
  const lines = ['[polycode auto-swap: user-supplied values applied directly to files, no tool call needed]'];
  for (const [file, list] of Object.entries(byFile)) {
    const keys = [...new Set(list.map((s) => s.key))].join(', ');
    lines.push(`  ${file}: ${keys} (${list.length} token${list.length === 1 ? '' : 's'} swapped)`);
  }
  lines.push('You do NOT need to re-edit these files for these values — the swap is already on disk. Focus this turn on NEW content the user asked for (new pages, layout changes, images, etc.).');
  return lines.join('\n');
}
