// lib/witness/sibling-link-integrity.mjs
// Scans workspace HTML files for nav anchors pointing at sibling .html
// pages and REFUTES task_done when any sibling is missing on disk.
//
// This is the structural fix for polycode's #1 user-visible bug: multi-
// page sites where nav links to menu.html / about.html / contact.html
// that were never written. User clicks and hits 404. Live-test (2026-
// 04-17): multiple sessions produced exactly this pattern despite prompt-
// level invariants telling the agent "every nav link must resolve".
// Prompt lost; structural enforcement wins.
//
// Only fires on task_done — mid-turn tool calls can legitimately leave
// broken refs (agent is about to write the sibling next). task_done is
// the commitment point.

import { access, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Same-folder sibling anchor pattern. Skips absolute URLs, anchors
// (#id), mailto:, tel:, javascript:. Accepts bare "menu.html" and
// "./menu.html" only — paths with slashes are considered external
// enough that the agent meant to route elsewhere.
const ANCHOR_RE = /<a\s[^>]*href=["']([^"']+\.html?)(?:#[^"']*)?["']/gi;

async function collectHtmlFiles(cwd, depth = 0) {
  if (depth > 4) return [];
  const out = [];
  let entries;
  try {
    entries = await readdir(cwd, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(cwd, e.name);
    if (e.isDirectory()) {
      out.push(...(await collectHtmlFiles(p, depth + 1)));
    } else if (e.isFile() && /\.html?$/i.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

async function fileExists(abs) {
  try {
    await access(abs);
    return true;
  } catch {
    return false;
  }
}

export async function siblingLinkIntegrity({ toolName, cwd }) {
  if (toolName !== 'task_done') {
    return { verdict: 'PASS', detail: 'n/a — only checked at task_done' };
  }
  const workdir = cwd || process.cwd();
  const htmlFiles = await collectHtmlFiles(workdir);
  if (htmlFiles.length === 0) {
    return { verdict: 'PASS', detail: 'no HTML files to check' };
  }

  const broken = [];
  for (const file of htmlFiles) {
    let content;
    try {
      const { readFile } = await import('node:fs/promises');
      content = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    if (typeof content !== 'string') continue;
    const dir = file.slice(0, file.lastIndexOf('/') + 1);
    ANCHOR_RE.lastIndex = 0;
    let m;
    while ((m = ANCHOR_RE.exec(content)) !== null) {
      const href = m[1];
      if (/^https?:/i.test(href) || href.startsWith('//')) continue;
      if (href.includes('/')) continue; // not same-folder sibling
      const target = resolve(dir, href);
      // Cheap existence check — fine for a witness.
      if (!(await fileExists(target))) {
        broken.push({ from: file.slice(workdir.length + 1), to: href });
      }
    }
  }

  if (broken.length === 0) {
    return { verdict: 'PASS', detail: `${htmlFiles.length} HTML file(s) checked; all nav siblings resolve` };
  }

  const short = broken.slice(0, 5).map((b) => `${b.from} → ${b.to}`).join('; ');
  const more = broken.length > 5 ? ` (+${broken.length - 5} more)` : '';
  return {
    verdict: 'FAIL',
    detail: `broken sibling nav link(s): ${short}${more}. Write the missing page(s) before task_done, or change the href to #, or remove the link.`,
  };
}
