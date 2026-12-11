// lib/coherence-kernel.mjs
// Coherence gate for the polycode CLI. Mirror of the web-surface kernel
// at polylogicai/app/polycode/play/lib/coherence-kernel.ts. Both surfaces
// share the same gate semantics so a file written by the agent passes or
// fails the same checks regardless of where polycode is running.
//
// Runs on HTML today; extends to MD/CSS/JS references later. Checks
// outbound references (img/script/link/a) against the working directory,
// auto-repairs broken <img src> to picsum, and reports findings so the
// caller can append canon rows + emit categorical kernel-events.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

let picsumCounter = Date.now() % 10000;
function nextPicsumUrl(width = 600, height = 400) {
  picsumCounter += 1;
  return `https://picsum.photos/${width}/${height}?random=${picsumCounter}`;
}

function isAbsoluteUrl(s) {
  return /^(https?:|data:|blob:|mailto:|tel:)/i.test(s);
}

function isImagePath(p) {
  return /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i.test(p);
}

function isMarkdownPath(p) {
  return /\.md$/i.test(p);
}

function resolveRef(htmlAbsPath, cwd, refPath) {
  if (refPath.startsWith('/')) {
    // For the CLI we treat leading-slash paths as relative to the cwd root,
    // not the filesystem root. Matches how users think about "/styles.css"
    // inside a project directory.
    return resolve(cwd, '.' + refPath);
  }
  const baseDir = htmlAbsPath.substring(0, htmlAbsPath.lastIndexOf('/')) || cwd;
  return resolve(baseDir, refPath);
}

function fileExists(absPath) {
  try {
    return existsSync(absPath) && statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function extractFirstImageUrl(mdContent) {
  const m = mdContent.match(/!\[[^\]]*\]\((https?:\/\/[^)]+)\)/);
  return m ? m[1] : null;
}

export function patternSketchForFinding(f) {
  switch (f.kind) {
    case 'broken_image_ref': return 'img.src -> missing-in-fs';
    case 'markdown_as_image': return 'img.src -> .md-wrapper';
    case 'broken_script_ref': return 'script.src -> missing-in-fs';
    case 'broken_stylesheet_ref': return 'link.href -> missing-in-fs';
    case 'broken_anchor_href': return 'a.href -> missing-in-fs';
    default: return f.kind;
  }
}

export function runCoherenceGateOnHtml(htmlAbsPath, cwd, content) {
  const findings = [];
  let autoRepairs = 0;
  let violations = 0;

  content = content.replace(
    /<img\s+([^>]*?)src=["']([^"']+)["']([^>]*?)>/gi,
    (match, before, src, after) => {
      if (isAbsoluteUrl(src)) {
        findings.push({ kind: 'external_url', original: src, repaired: false });
        return match;
      }
      const resolvedAbs = resolveRef(htmlAbsPath, cwd, src);
      if (isMarkdownPath(resolvedAbs) && fileExists(resolvedAbs)) {
        try {
          const md = readFileSync(resolvedAbs, 'utf8');
          const innerUrl = extractFirstImageUrl(md);
          if (innerUrl) {
            findings.push({
              kind: 'markdown_as_image',
              original: src,
              resolved: innerUrl,
              repaired: true,
              reason: 'unwrapped markdown wrapper to inner image url',
            });
            autoRepairs++;
            return `<img ${before}src="${innerUrl}"${after}>`;
          }
        } catch { /* fall through */ }
      }
      if (fileExists(resolvedAbs) && isImagePath(resolvedAbs)) {
        findings.push({ kind: 'image_resolved', original: src, resolved: resolvedAbs, repaired: false });
        return match;
      }

      const altMatch = (before + after).match(/alt=["']([^"']*?)["']/i);
      const altText = altMatch ? altMatch[1] : '';
      const personalRe = /headshot|profile|portrait|selfie|my photo|my picture|avatar/i;
      if (personalRe.test(altText + ' ' + src)) {
        findings.push({
          kind: 'broken_image_ref',
          original: src,
          repaired: false,
          reason: 'personal image; user should upload',
        });
        violations++;
        return match;
      }
      const swap = nextPicsumUrl();
      findings.push({
        kind: 'broken_image_ref',
        original: src,
        resolved: swap,
        repaired: true,
        reason: 'auto-repaired to picsum placeholder',
      });
      autoRepairs++;
      return `<img ${before}src="${swap}"${after}>`;
    }
  );

  content = content.replace(
    /<script\s+([^>]*?)src=["']([^"']+)["']([^>]*?)>\s*<\/script>/gi,
    (match, before, src, after) => {
      if (isAbsoluteUrl(src)) {
        findings.push({ kind: 'external_url', original: src, repaired: false });
        return match;
      }
      const resolvedAbs = resolveRef(htmlAbsPath, cwd, src);
      if (fileExists(resolvedAbs)) return match;
      findings.push({
        kind: 'broken_script_ref',
        original: src,
        repaired: true,
        reason: 'inlined empty shim',
      });
      // Same sibling-write preservation as stylesheets: if the script is
      // a bare filename (script.js, not /vendor/app.js), assume it's
      // about to land this turn. 2026-04-17 coherence-race fix.
      const isSameFolderSiblingScript = !src.includes('/') || /^\.\//.test(src);
      if (isSameFolderSiblingScript) {
        findings.push({
          kind: 'script_pending_sibling_write',
          original: src,
          repaired: false,
          reason: 'kept ref; sibling expected to write this turn',
        });
        return match;
      }
      autoRepairs++;
      return `<script ${before}${after}>/* polycode-coherence: ${src} missing */</script>`;
    }
  );

  content = content.replace(
    /<link\s+([^>]*?)href=["']([^"']+)["']([^>]*?)>/gi,
    (match, before, href, after) => {
      const isStylesheet = /rel\s*=\s*["']?stylesheet/i.test(before + after);
      if (isAbsoluteUrl(href)) {
        findings.push({ kind: 'external_url', original: href, repaired: false });
        return match;
      }
      if (!isStylesheet) return match;
      const resolvedAbs = resolveRef(htmlAbsPath, cwd, href);
      if (fileExists(resolvedAbs)) return match;
      // 2026-04-17 coherence-race fix. Factory P12/P13 + live test: when
      // the agent writes index.html referencing styles.css in the SAME
      // turn, the HTML write fires FIRST (CSS is still in the tool
      // pipeline), the gate sees CSS missing, and strips the <link> to
      // an inline comment. CSS write lands 200ms later but the link is
      // gone — every polycode site ships unstyled. Simple sibling refs
      // (filename.css, no slashes) are overwhelmingly same-turn writes.
      // Keep the ref intact; flag for the agent to ensure the sibling
      // actually lands before task_done. The browser will 404 briefly
      // if never written, but a missing sibling is a better user-
      // visible signal than a silently-stripped stylesheet.
      const isSameFolderSibling = !href.includes('/') || /^\.\//.test(href);
      if (isSameFolderSibling) {
        findings.push({
          kind: 'stylesheet_pending_sibling_write',
          original: href,
          repaired: false,
          reason: 'kept ref; sibling expected to write this turn',
        });
        return match;
      }
      findings.push({
        kind: 'broken_stylesheet_ref',
        original: href,
        repaired: true,
        reason: 'swapped to inline comment',
      });
      autoRepairs++;
      return `<!-- polycode-coherence: stylesheet ${href} missing -->`;
    }
  );

  const anchorRe = /<a\s+([^>]*?)href=["']([^"']+)["']/gi;
  let m;
  while ((m = anchorRe.exec(content)) !== null) {
    const href = m[2];
    if (isAbsoluteUrl(href) || href.startsWith('#') || href === '') continue;
    const resolvedAbs = resolveRef(htmlAbsPath, cwd, href);
    if (fileExists(resolvedAbs)) continue;
    findings.push({
      kind: 'broken_anchor_href',
      original: href,
      repaired: false,
      reason: 'anchor points at a file that does not exist',
    });
    violations++;
  }

  return { content, findings, autoRepairs, violations };
}

export function runCoherenceGate(filePath, cwd, content) {
  if (filePath.endsWith('.html')) {
    const abs = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
    return runCoherenceGateOnHtml(abs, cwd, content);
  }
  return { content, findings: [], autoRepairs: 0, violations: 0 };
}
