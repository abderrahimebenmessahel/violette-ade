// lib/witness/template-inheritance.mjs
// At task_done time, verifies that every sibling HTML page carries the
// same core template scaffolding as the canonical index.html: a
// stylesheet link, a nav element, and a footer element. Catches the
// "166-byte bare stub" failure mode — agent adds /menu.html as just
// <h1>Menu</h1><ul>... and the user lands on an unstyled orphan page
// with no way back to the rest of the site.
//
// Live-witnessed 2026-04-17: 2 of 3 Wix-flow fill-in sessions wrote a
// menu.html or about.html that lacked both nav and stylesheet link,
// despite the canonical site having both. Prompt-level "match the full
// page template" doesn't bind; this witness does.

import { readdir, readFile } from 'node:fs/promises';
import { join, dirname, relative } from 'node:path';

async function collectHtml(cwd, depth = 0, out = []) {
  if (depth > 4) return out;
  let entries;
  try { entries = await readdir(cwd, { withFileTypes: true }); }
  catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(cwd, e.name);
    if (e.isDirectory()) await collectHtml(p, depth + 1, out);
    else if (e.isFile() && /\.html?$/i.test(e.name)) out.push(p);
  }
  return out;
}

function hasStylesheet(s) { return /<link\s+[^>]*rel=["']stylesheet["']/i.test(s); }
function hasNav(s) { return /<nav[\s>]/i.test(s); }
function hasFooter(s) { return /<footer[\s>]/i.test(s); }

export async function templateInheritance({ toolName, cwd }) {
  if (toolName !== 'task_done') {
    return { verdict: 'PASS', detail: 'n/a — only checked at task_done' };
  }
  const workdir = cwd || process.cwd();
  const files = await collectHtml(workdir);
  if (files.length <= 1) {
    return { verdict: 'PASS', detail: 'single-page site — no sibling check' };
  }

  // Group by folder. Within each folder, pick the folder's index.html
  // (or the largest HTML if no index) as the canonical template.
  const byFolder = {};
  for (const f of files) {
    const folder = dirname(f);
    (byFolder[folder] = byFolder[folder] || []).push(f);
  }

  const complaints = [];
  for (const [folder, folderFiles] of Object.entries(byFolder)) {
    if (folderFiles.length <= 1) continue;
    let canonical = folderFiles.find((f) => /index\.html?$/i.test(f));
    if (!canonical) {
      // Pick largest by file size as fallback canonical.
      let maxLen = -1;
      for (const f of folderFiles) {
        try {
          const stat = await (await import('node:fs/promises')).stat(f);
          if (stat.size > maxLen) { maxLen = stat.size; canonical = f; }
        } catch { /* skip */ }
      }
    }
    if (!canonical) continue;
    let canonContent;
    try { canonContent = await readFile(canonical, 'utf8'); }
    catch { continue; }
    const wantStylesheet = hasStylesheet(canonContent);
    const wantNav = hasNav(canonContent);
    const wantFooter = hasFooter(canonContent);
    if (!wantStylesheet && !wantNav && !wantFooter) continue; // canonical is itself bare

    for (const sibling of folderFiles) {
      if (sibling === canonical) continue;
      let content;
      try { content = await readFile(sibling, 'utf8'); }
      catch { continue; }
      const missing = [];
      if (wantStylesheet && !hasStylesheet(content)) missing.push('stylesheet link');
      if (wantNav && !hasNav(content)) missing.push('nav');
      if (wantFooter && !hasFooter(content)) missing.push('footer');
      if (missing.length > 0) {
        complaints.push(
          `${relative(workdir, sibling)} missing: ${missing.join(', ')} (canonical ${relative(workdir, canonical)} has them)`
        );
      }
    }
  }

  if (complaints.length === 0) {
    return { verdict: 'PASS', detail: 'all sibling pages inherit the canonical template' };
  }
  return {
    verdict: 'FAIL',
    detail:
      `sibling page(s) missing template structure: ` +
      complaints.slice(0, 3).join('; ') +
      (complaints.length > 3 ? ` (+${complaints.length - 3} more)` : '') +
      `. Rewrite each to include the same stylesheet link, nav, and footer as the canonical page.`,
  };
}
