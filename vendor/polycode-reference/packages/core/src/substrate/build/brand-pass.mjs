// packages/core/src/substrate/build/brand-pass.mjs
// Deterministic brand pass for BUILD.website scaffolds.
//
// Runs exactly once, after site.mjs writes the locked-stack scaffold and
// BEFORE the first preview. Picks typeface / palette / layout / radius /
// motion from the curated banks and records the choices in DESIGN.md at
// the project root.
//
// WHY deterministic (not random, not model-chosen):
//   - Random picks mean the same user brief produces a different site
//     every time. We can't reproduce bugs; we can't regression-test the
//     visual output; the user can't re-run a scaffold and get what they
//     had before.
//   - Model-chosen picks mean the pretrained distribution dominates: the
//     model picks Inter + purple-blue + centered-hero. Every time.
//     That is literally the monoculture we are trying to escape. The
//     "always-the-same default" is what looks like AI slop.
//   - Hash-seeded picks mean same brief → same choices (reproducibility),
//     different briefs → different choices (no monoculture). The
//     determinism is a FEATURE, not a limitation.
//
// The hash used is a fast non-cryptographic digest of the user's first
// prompt (lowercased, whitespace-normalized). Different palettes and
// typefaces are independently seeded via different salt bytes so two
// prompts don't accidentally always pick the "amber-navy + Fraunces +
// hero-split" triple together. The axes are as close to independent as
// we can make them without needing a true RNG.
//
// Bateson-level read: DESIGN.md is the substrate. Every subsequent agent
// turn reads it before touching CSS. That is how this stays learned
// across turns, not just at scaffold time.

import { TYPE_PAIRS, pickTypePair } from './type-pairs.mjs';
import { PALETTES, pickPalette } from './palettes.mjs';
import { LAYOUTS, pickLayout } from './layouts.mjs';

// 2^32 modulus so the hash always fits in a uint32 and stays deterministic
// across architectures (Node 64-bit, Windows 32-bit, etc.).
const UINT32 = 0x100000000;

/**
 * Fast non-cryptographic hash. FNV-1a 32-bit variant, seeded by a salt byte
 * so callers can derive independent axes from the same input string.
 * Pure, deterministic, no dependencies.
 *
 * @param {string} input
 * @param {number} [salt=0]
 * @returns {number} uint32
 */
export function fnv1a(input, salt = 0) {
  let h = 2166136261 >>> 0;
  h ^= (salt & 0xff);
  h = (h * 16777619) >>> 0;
  const s = String(input || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i) & 0xff;
    h = (h * 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Normalize a user prompt so "Build Me A Portfolio!" and "build me a
 * portfolio" hash to the same site. Lowercase, trim, collapse whitespace,
 * strip trailing punctuation. Do NOT strip content words — different briefs
 * MUST produce different hashes.
 *
 * @param {string} prompt
 * @returns {string}
 */
export function normalizePrompt(prompt) {
  return String(prompt || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!?;,]+$/, '');
}

/**
 * Pick all brand-pass choices deterministically from the user's first
 * prompt. Each axis uses a different salt so the axes are effectively
 * independent within the bank size.
 *
 * @param {string} userPrompt — the user's first BUILD.website prompt
 * @returns {{
 *   typePair: typeof TYPE_PAIRS[number],
 *   palette: typeof PALETTES[number],
 *   layout: typeof LAYOUTS[number],
 *   radius: { button: number, card: number },
 *   motion: { curve: string, duration: number },
 *   seed: string,
 * }}
 */
export function pickBrand(userPrompt) {
  const seed = normalizePrompt(userPrompt);

  const typeIdx = fnv1a(seed, 0x01) % TYPE_PAIRS.length;
  const paletteIdx = fnv1a(seed, 0x02) % PALETTES.length;
  const layoutIdx = fnv1a(seed, 0x03) % LAYOUTS.length;

  const typePair = pickTypePair(typeIdx);
  const palette = pickPalette(paletteIdx);
  const layout = pickLayout(layoutIdx);

  // Radius: 8px or 12px. Button radius is always smaller than card radius
  // (standard design-system convention). One bit of entropy decides which
  // radius family; cards always step up one notch.
  const radiusBit = fnv1a(seed, 0x04) & 1;
  const radius = radiusBit === 0 ? { button: 8, card: 16 } : { button: 12, card: 20 };

  // Motion curve is constant (the "natural easeOutQuint" that feels premium
  // across hover, enter, and dismiss). Duration picks one of three tiers
  // so different sites feel distinct without any looking sluggish. 200ms =
  // snappy; 280ms = balanced default; 400ms = deliberate.
  const motionTiers = [200, 280, 400];
  const motionIdx = fnv1a(seed, 0x05) % motionTiers.length;
  const motion = {
    curve: 'cubic-bezier(0.16, 1, 0.3, 1)',
    duration: motionTiers[motionIdx],
  };

  return { typePair, palette, layout, radius, motion, seed };
}

/**
 * Render a DESIGN.md file string from a brand-pass pick. The file is the
 * canonical source of truth for every subsequent site-editing turn — the
 * agent re-reads it before making any CSS / Tailwind change.
 *
 * Format is markdown so humans can edit it. The structured block at the top
 * is grep-parseable so the system-prompt loader can extract it in O(1).
 *
 * @param {ReturnType<typeof pickBrand>} brand
 * @param {{ userPrompt?: string, projectName?: string }} [opts]
 * @returns {string}
 */
export function renderDesignMd(brand, opts = {}) {
  const { typePair, palette, layout, radius, motion } = brand;
  const projectName = opts.projectName ? String(opts.projectName) : 'this project';
  const userPrompt = opts.userPrompt ? String(opts.userPrompt).trim() : '';

  const lines = [];
  lines.push(`# Design decisions for ${projectName}`);
  lines.push('');
  lines.push('<!--');
  lines.push('This file is the canonical source of truth for this project\'s brand.');
  lines.push('Any agent editing this project reads this file BEFORE changing CSS,');
  lines.push('Tailwind classes, component structure, or typography. Do not regenerate');
  lines.push('design tokens on each turn — re-read from here. If the brand needs to');
  lines.push('change, re-run the brand pass; do not piecewise-edit this file.');
  lines.push('-->');
  lines.push('');
  lines.push('## Tokens');
  lines.push('');
  lines.push(`- Typography: ${typePair.headingFont} (headings) + ${typePair.bodyFont} (body)`);
  lines.push(`- Heading stack: \`${typePair.headingStack}\``);
  lines.push(`- Body stack: \`${typePair.bodyStack}\``);
  lines.push(`- Google Fonts: ${typePair.googleFontsUrl}`);
  lines.push(`- Palette: ${palette.name} (${palette.mode})`);
  lines.push(`  - primary: ${palette.primary}`);
  lines.push(`  - secondary: ${palette.secondary}`);
  lines.push(`  - accent: ${palette.accent}`);
  lines.push(`  - bg: ${palette.bg}`);
  lines.push(`  - fg: ${palette.fg}`);
  lines.push(`  - muted: ${palette.muted}`);
  lines.push(`  - border: ${palette.border}`);
  lines.push(`  - destructive: ${palette.destructive}`);
  lines.push(`- Layout anchor: ${layout.name} — ${layout.headline}`);
  lines.push(`- Radius: ${radius.button}px (buttons, inputs) / ${radius.card}px (cards, surfaces)`);
  lines.push(`- Motion: ${motion.curve}, ${motion.duration}ms`);
  lines.push(`- Voice: [empty — fill from user brief on first iteration]`);
  lines.push('');
  if (userPrompt) {
    lines.push('## Source prompt');
    lines.push('');
    lines.push('```');
    lines.push(userPrompt);
    lines.push('```');
    lines.push('');
  }
  lines.push('## Layout composition');
  lines.push('');
  lines.push(`${layout.description}`);
  lines.push('');
  lines.push('Components (top to bottom):');
  for (const c of layout.components) {
    lines.push(`- ${c}`);
  }
  lines.push('');
  lines.push(`Hero notes: ${layout.heroNotes}`);
  lines.push('');
  lines.push('## Palette rationale');
  lines.push('');
  lines.push(`${palette.description}`);
  lines.push('');
  lines.push('## Typography rationale');
  lines.push('');
  lines.push(`${typePair.description}`);
  lines.push('');
  lines.push('## Change protocol');
  lines.push('');
  lines.push('1. Read this file before every edit that touches CSS, Tailwind, or fonts.');
  lines.push('2. To change brand: rerun the brand pass (do not piecewise-edit tokens here).');
  lines.push('3. To extend brand: add tokens under a "## Extensions" section below.');
  lines.push('');
  return lines.join('\n');
}

/**
 * Parse a DESIGN.md string back into a structured object. Used by the
 * substrate router on subsequent turns to load the brand into the system
 * prompt as load-bearing context. Best-effort parser — missing fields
 * return undefined, not errors.
 *
 * @param {string} content
 * @returns {{
 *   headingFont?: string,
 *   bodyFont?: string,
 *   paletteName?: string,
 *   paletteMode?: string,
 *   primary?: string,
 *   secondary?: string,
 *   accent?: string,
 *   bg?: string,
 *   fg?: string,
 *   muted?: string,
 *   border?: string,
 *   destructive?: string,
 *   layoutName?: string,
 *   buttonRadius?: number,
 *   cardRadius?: number,
 *   motionCurve?: string,
 *   motionDuration?: number,
 * }}
 */
export function parseDesignMd(content) {
  const s = String(content || '');
  const out = {};

  const typography = s.match(/^-\s*Typography:\s*([^(]+?)\s*\(headings\)\s*\+\s*([^(]+?)\s*\(body\)/im);
  if (typography) {
    out.headingFont = typography[1].trim();
    out.bodyFont = typography[2].trim();
  }

  const palette = s.match(/^-\s*Palette:\s*([a-z0-9-]+)\s*\(([a-z]+)\)/im);
  if (palette) {
    out.paletteName = palette[1].trim();
    out.paletteMode = palette[2].trim();
  }

  const tokenMatch = (label) => {
    const re = new RegExp(`^\\s*-\\s*${label}:\\s*(#[0-9a-fA-F]{6}|rgba?\\([^)]*\\))`, 'im');
    const m = s.match(re);
    return m ? m[1].trim() : undefined;
  };
  out.primary = tokenMatch('primary');
  out.secondary = tokenMatch('secondary');
  out.accent = tokenMatch('accent');
  out.bg = tokenMatch('bg');
  out.fg = tokenMatch('fg');
  out.muted = tokenMatch('muted');
  out.border = tokenMatch('border');
  out.destructive = tokenMatch('destructive');

  const layout = s.match(/^-\s*Layout anchor:\s*([a-z0-9-]+)/im);
  if (layout) out.layoutName = layout[1].trim();

  const radius = s.match(/^-\s*Radius:\s*(\d+)px\s*\([^)]*\)\s*\/\s*(\d+)px/im);
  if (radius) {
    out.buttonRadius = Number(radius[1]);
    out.cardRadius = Number(radius[2]);
  }

  // Motion line shape: "- Motion: cubic-bezier(0.16, 1, 0.3, 1), 280ms"
  // The curve itself contains commas, so we can't split on the first one.
  // Match the curve (balanced parens) then the duration after the last
  // comma that precedes an NN-ms token.
  const motion = s.match(/^-\s*Motion:\s*(.+?),\s*(\d+)ms\s*$/im);
  if (motion) {
    out.motionCurve = motion[1].trim();
    out.motionDuration = Number(motion[2]);
  }

  return out;
}

/**
 * Static consistency check — given a DESIGN.md (parsed) and a proposed
 * CSS / Tailwind edit (free-form string), detect obvious mismatches
 * BEFORE the model's output is written to disk. Returns an array of
 * issue messages; empty array means "no obvious violation detected".
 *
 * This is a pre-write gate. It is NOT a full parser — it just looks for
 * hex colors and radius values that are present in the edit but absent
 * from the palette / radius tokens in DESIGN.md. No LLM needed.
 *
 * @param {string} proposedCss
 * @param {ReturnType<typeof parseDesignMd>} designTokens
 * @returns {string[]}
 */
export function checkProposalAgainstDesign(proposedCss, designTokens) {
  const issues = [];
  if (!proposedCss || !designTokens) return issues;

  const allowedHexes = new Set(
    [
      designTokens.primary,
      designTokens.secondary,
      designTokens.accent,
      designTokens.bg,
      designTokens.fg,
      designTokens.muted,
      designTokens.destructive,
    ]
      .filter(Boolean)
      .map((c) => c.toLowerCase()),
  );

  const hexRe = /#([0-9a-fA-F]{6})\b/g;
  const seen = new Set();
  let m;
  while ((m = hexRe.exec(proposedCss))) {
    const hex = `#${m[1].toLowerCase()}`;
    if (seen.has(hex)) continue;
    seen.add(hex);
    // Common neutrals (pure white, pure black) are acceptable for borders,
    // overlays, and shadows — they rarely redefine the brand.
    if (hex === '#ffffff' || hex === '#000000') continue;
    if (!allowedHexes.has(hex)) {
      issues.push(`hex color ${hex} is not part of the DESIGN.md palette`);
    }
  }

  // Radius: border-radius values that don't match either the button or card
  // radius are suspicious. Only flags integer px values; percentage and
  // calc() fall through.
  const radiusRe = /border-radius:\s*(\d+)px/gi;
  const allowedRadii = new Set();
  if (typeof designTokens.buttonRadius === 'number') allowedRadii.add(designTokens.buttonRadius);
  if (typeof designTokens.cardRadius === 'number') allowedRadii.add(designTokens.cardRadius);
  // 9999 (pill) and 0 (square) are always allowed — they're category markers,
  // not brand tokens.
  allowedRadii.add(9999);
  allowedRadii.add(0);
  let rm;
  const seenRadii = new Set();
  while ((rm = radiusRe.exec(proposedCss))) {
    const px = Number(rm[1]);
    if (seenRadii.has(px)) continue;
    seenRadii.add(px);
    if (!allowedRadii.has(px)) {
      issues.push(`border-radius ${px}px is not one of the DESIGN.md radii (${Array.from(allowedRadii).sort((a,b)=>a-b).join(', ')})`);
    }
  }

  return issues;
}
