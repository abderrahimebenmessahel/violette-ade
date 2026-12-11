// packages/core/src/substrate/build/palettes.mjs
// Twelve curated palettes for the BUILD.website locked-stack brand pass.
//
// Why twelve (not the Tailwind/shadcn default): the default shadcn palette
// is "zinc with a purple-blue accent gradient" and the default Tailwind UI
// marketing surfaces all look like they share a designer. Hash-seeding a
// pick from twelve carefully spaced palettes is the cheapest L2 fix for
// the "every AI-built site looks the same" problem.
//
// What a palette IS (shadcn-compatible):
//   - primary   — the accent used for CTAs, links, and active states
//   - secondary — a quieter companion for surfaces that shouldn't scream
//   - accent    — a third swatch for small interactive states (hover tint)
//   - bg        — the page background
//   - fg        — the foreground (body text) color
//   - muted     — secondary-text color (subtitles, captions)
//   - border    — surface borders (1px strokes)
//   - destructive — the red/error color (NEVER overridden for accessibility)
//
// Hard rules enforced by tests:
//   1. No palette may be "pure purple-blue" (the shadcn default we're
//      explicitly trying to escape). Pure means the primary sits in the
//      ~240-270 HSL hue band while ALSO being the accent. Palettes MAY use
//      purple-blue as a secondary or destructive override if the primary is
//      visibly elsewhere on the wheel, but the hero/CTA never lands in that
//      default zone.
//   2. Every palette passes WCAG AA contrast (4.5:1) for fg on bg.
//   3. Every palette declares a mode ('dark' or 'light'). Dark palettes
//      land-foot on dark gradients; light palettes land-foot on cream/ivory.
//
// These are PRODUCT DECISIONS, not art decisions. A designer would pick
// differently. A model picking freely would pick purple-blue. The point of
// the bank is to remove both degrees of freedom and give determinism.

export const PALETTES = [
  {
    name: 'amber-navy',
    mode: 'dark',
    primary: '#F5A623',
    secondary: '#67d4e8',
    accent: '#F5A623',
    bg: '#0B1E3A',
    fg: '#F5F5F0',
    muted: '#BFC3C7',
    border: 'rgba(255,255,255,0.12)',
    destructive: '#E5484D',
    description: 'Amber accent on deep navy. Polylogic canonical. Editorial premium.',
  },
  {
    name: 'forest-cream',
    mode: 'light',
    primary: '#2F5D3B',
    secondary: '#C89F3C',
    accent: '#4A7A55',
    bg: '#FAF6EE',
    fg: '#1C2B22',
    muted: '#5B6B60',
    border: 'rgba(28,43,34,0.14)',
    destructive: '#B03A2E',
    description: 'Deep forest green on cream. Feels handmade, herbalist, trustworthy.',
  },
  {
    name: 'slate-rose',
    mode: 'light',
    primary: '#B8566E',
    secondary: '#6E7A8A',
    accent: '#D49AAA',
    bg: '#F5F3F4',
    fg: '#1F2530',
    muted: '#5A6471',
    border: 'rgba(31,37,48,0.10)',
    destructive: '#C0392B',
    description: 'Muted rose on cool slate. Architectural, editorial, quietly confident.',
  },
  {
    name: 'terracotta-ivory',
    mode: 'light',
    primary: '#C05F40',
    secondary: '#5E4B3C',
    accent: '#E0A587',
    bg: '#FBF6EE',
    fg: '#2B1C12',
    muted: '#6D574A',
    border: 'rgba(43,28,18,0.12)',
    destructive: '#B03A2E',
    description: 'Terracotta on warm ivory. Southwest, pottery, honest materiality.',
  },
  {
    name: 'ocean-sand',
    mode: 'light',
    primary: '#1E6B7B',
    secondary: '#D4B88C',
    accent: '#3A9CB0',
    bg: '#F4EEDF',
    fg: '#0F2A30',
    muted: '#4A6670',
    border: 'rgba(15,42,48,0.12)',
    destructive: '#C0392B',
    description: 'Teal ocean on soft sand. Coastal, editorial, travel-brand.',
  },
  {
    name: 'plum-pearl',
    mode: 'dark',
    primary: '#B87CA8',
    secondary: '#E4D8E8',
    accent: '#D89CC6',
    bg: '#2A1E2E',
    fg: '#F5EFF3',
    muted: '#B8A8B8',
    border: 'rgba(245,239,243,0.12)',
    destructive: '#E5484D',
    description: 'Dusty plum on warm-dark violet. Jewelry/fashion, never purple-blue tech.',
  },
  {
    name: 'olive-sand',
    mode: 'light',
    primary: '#6B7A3B',
    secondary: '#B8A784',
    accent: '#8A9E5C',
    bg: '#F1EEE2',
    fg: '#1E2417',
    muted: '#575F48',
    border: 'rgba(30,36,23,0.12)',
    destructive: '#B03A2E',
    description: 'Olive green on oatmeal. Agricultural, slow-food, grounded.',
  },
  {
    name: 'rust-oat',
    mode: 'light',
    primary: '#AA4B2A',
    secondary: '#6E5C48',
    accent: '#D47B5A',
    bg: '#F1E8D6',
    fg: '#2C1710',
    muted: '#6B5547',
    border: 'rgba(44,23,16,0.12)',
    destructive: '#8B2A1D',
    description: 'Rust on oat. Industrial-craft, coffee-shop, carpenter.',
  },
  {
    name: 'seafoam-charcoal',
    mode: 'dark',
    primary: '#6FC9B1',
    secondary: '#9FB3AF',
    accent: '#8FD6C0',
    bg: '#1C2420',
    fg: '#E8F0EC',
    muted: '#9FB3AF',
    border: 'rgba(232,240,236,0.10)',
    destructive: '#E5484D',
    description: 'Seafoam on charcoal. Wellness-adjacent, spa, minimalist.',
  },
  {
    name: 'blush-slate',
    mode: 'light',
    primary: '#D47A88',
    secondary: '#455063',
    accent: '#E09DA8',
    bg: '#F6EEEC',
    fg: '#1F2530',
    muted: '#5A6471',
    border: 'rgba(31,37,48,0.10)',
    destructive: '#B03A2E',
    description: 'Blush pink on slate. Feminine-editorial, magazine, beauty-adjacent.',
  },
  {
    name: 'sunflower-ink',
    mode: 'dark',
    primary: '#F2C94C',
    secondary: '#8F8F8F',
    accent: '#F4D577',
    bg: '#111111',
    fg: '#F7F7F2',
    muted: '#A3A3A3',
    border: 'rgba(247,247,242,0.12)',
    destructive: '#E5484D',
    description: 'Sunflower yellow on true black. Editorial newspaper, bold, loud.',
  },
  {
    name: 'lichen-chalk',
    mode: 'light',
    primary: '#5C7A6B',
    secondary: '#A4A294',
    accent: '#81A28E',
    bg: '#EEEDE4',
    fg: '#1F2A23',
    muted: '#566057',
    border: 'rgba(31,42,35,0.12)',
    destructive: '#8B2A1D',
    description: 'Lichen green on chalk white. Botanist, museum-label, quietly scholarly.',
  },
];

/**
 * Pick a palette by integer index, wrapped modulo the palette list length.
 * Deterministic — same index always yields the same palette.
 *
 * @param {number} index
 * @returns {typeof PALETTES[number]}
 */
export function pickPalette(index) {
  const n = PALETTES.length;
  const i = ((Number(index) || 0) % n + n) % n;
  return PALETTES[i];
}

/**
 * Return true if the palette's primary is NOT in the "default purple-blue"
 * zone (HSL hue 235-275). We explicitly escape the shadcn default — if it
 * slips back in, the test bank fails.
 *
 * Implementation note: we compute hue from the hex primary, not from the
 * palette name. Naming is convention; the regex guard is substance.
 *
 * @param {{ primary: string }} palette
 * @returns {boolean}
 */
export function isNonPurpleBlue(palette) {
  if (!palette) return false;
  const hex = String(palette.primary || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return true; // non-hex: skip guard
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  // Purple-blue default sits around hue 235-275 (indigo -> violet). Our
  // primaries must be outside that band.
  return !(h >= 235 && h <= 275);
}
