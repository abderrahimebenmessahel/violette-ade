// packages/core/src/substrate/build/type-pairs.mjs
// Curated typeface pairings for the BUILD.website locked-stack brand pass.
//
// Why curated (not freeform): a model picking its own typeface pair every
// turn produces "Inter + Inter" nine times out of ten, because Inter is the
// safest-looking default in its training set. That safe default is why every
// Vercel/Next.js tutorial site looks identical. The brand pass breaks the
// tie by picking one of EIGHT pairings, hash-seeded from the user's first
// prompt so the SAME brief yields the SAME pair (determinism), but different
// briefs yield visibly different typography (anti-monoculture).
//
// Rules for entries:
//   - No entry may use Inter for both heading AND body. The "Inter stack"
//     is what we're breaking out of; Inter-for-body (paired with a serif or
//     mono heading) is still allowed because it renders everywhere.
//   - Each entry must include a Google Fonts URL that loads both families
//     in one request (saves a round-trip).
//   - Each entry declares a `shape` tag: 'serif-sans', 'mono-sans',
//     'humanist-sans', 'editorial', 'tech', 'display', 'geometric',
//     'transitional'. The shape tag is ALSO hash-seeded at a higher level
//     so two prompts in the same shape bucket don't accidentally cluster.
//   - CSS font-family strings include the fallback stack so if the font
//     file fails, the page still renders with something sane.
//
// All 8 pairings are hand-selected from production-proven editorial design
// systems. The mental reference is: "what does Stripe / Linear / Vercel /
// Apple / Airbnb / The Verge / Bloomberg / Nike actually ship" — not
// "what's popular in a design blog this week".

export const TYPE_PAIRS = [
  {
    name: 'fraunces-inter',
    shape: 'serif-sans',
    headingFont: 'Fraunces',
    bodyFont: 'Inter',
    headingStack: `'Fraunces', 'Iowan Old Style', 'Palatino Linotype', Georgia, serif`,
    bodyStack: `'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`,
    googleFontsUrl:
      'https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600&display=swap',
    description: 'Editorial serif headings (Fraunces) + neutral sans body (Inter). Stripe-adjacent.',
  },
  {
    name: 'jetbrains-mono-dm-sans',
    shape: 'mono-sans',
    headingFont: 'JetBrains Mono',
    bodyFont: 'DM Sans',
    headingStack: `'JetBrains Mono', 'SF Mono', Menlo, Consolas, monospace`,
    bodyStack: `'DM Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`,
    googleFontsUrl:
      'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500;600&family=DM+Sans:wght@400;500;600&display=swap',
    description: 'Monospace display headings (JetBrains Mono) + humanist body (DM Sans). Linear-adjacent.',
  },
  {
    name: 'instrument-serif-public-sans',
    shape: 'editorial',
    headingFont: 'Instrument Serif',
    bodyFont: 'Public Sans',
    headingStack: `'Instrument Serif', 'Times New Roman', Georgia, serif`,
    bodyStack: `'Public Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`,
    googleFontsUrl:
      'https://fonts.googleapis.com/css2?family=Instrument+Serif:ital,wght@0,400;1,400&family=Public+Sans:wght@400;500;600&display=swap',
    description: 'High-contrast display serif (Instrument Serif) + government-grade sans (Public Sans). Editorial premium.',
  },
  {
    name: 'space-grotesk-ibm-plex-sans',
    shape: 'tech',
    headingFont: 'Space Grotesk',
    bodyFont: 'IBM Plex Sans',
    headingStack: `'Space Grotesk', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif`,
    bodyStack: `'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`,
    googleFontsUrl:
      'https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=IBM+Plex+Sans:wght@400;500;600&display=swap',
    description: 'Geometric display (Space Grotesk) + transitional body (IBM Plex Sans). Technical, confident.',
  },
  {
    name: 'playfair-work-sans',
    shape: 'display',
    headingFont: 'Playfair Display',
    bodyFont: 'Work Sans',
    headingStack: `'Playfair Display', Georgia, 'Times New Roman', serif`,
    bodyStack: `'Work Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`,
    googleFontsUrl:
      'https://fonts.googleapis.com/css2?family=Playfair+Display:wght@500;600;700&family=Work+Sans:wght@400;500;600&display=swap',
    description: 'Classical didone display (Playfair Display) + utilitarian body (Work Sans). Editorial mag feel.',
  },
  {
    name: 'manrope-source-serif',
    shape: 'humanist-sans',
    headingFont: 'Manrope',
    bodyFont: 'Source Serif 4',
    headingStack: `'Manrope', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`,
    bodyStack: `'Source Serif 4', 'Iowan Old Style', Georgia, serif`,
    googleFontsUrl:
      'https://fonts.googleapis.com/css2?family=Manrope:wght@500;600;700&family=Source+Serif+4:opsz,wght@8..60,400;8..60,500&display=swap',
    description: 'Humanist sans headings (Manrope) + readable serif body (Source Serif). Long-form friendly.',
  },
  {
    name: 'bricolage-grotesque-figtree',
    shape: 'geometric',
    headingFont: 'Bricolage Grotesque',
    bodyFont: 'Figtree',
    headingStack: `'Bricolage Grotesque', 'Helvetica Neue', Helvetica, Arial, sans-serif`,
    bodyStack: `'Figtree', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`,
    googleFontsUrl:
      'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,600;12..96,700&family=Figtree:wght@400;500;600&display=swap',
    description: 'Variable geometric display (Bricolage Grotesque) + rounded body (Figtree). Modern, warm.',
  },
  {
    name: 'crimson-pro-albert-sans',
    shape: 'transitional',
    headingFont: 'Crimson Pro',
    bodyFont: 'Albert Sans',
    headingStack: `'Crimson Pro', 'Iowan Old Style', Georgia, serif`,
    bodyStack: `'Albert Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`,
    googleFontsUrl:
      'https://fonts.googleapis.com/css2?family=Crimson+Pro:wght@500;600;700&family=Albert+Sans:wght@400;500;600&display=swap',
    description: 'Transitional serif headings (Crimson Pro) + contemporary body (Albert Sans). Academic-adjacent.',
  },
];

/**
 * Pick a type pair by integer index, wrapped modulo the pair list length.
 * The index is typically derived from a hash of the user's first prompt so
 * the same prompt always yields the same pair.
 *
 * @param {number} index
 * @returns {{
 *   name: string,
 *   shape: string,
 *   headingFont: string,
 *   bodyFont: string,
 *   headingStack: string,
 *   bodyStack: string,
 *   googleFontsUrl: string,
 *   description: string,
 * }}
 */
export function pickTypePair(index) {
  const n = TYPE_PAIRS.length;
  const i = ((Number(index) || 0) % n + n) % n;
  return TYPE_PAIRS[i];
}

/**
 * Return true if neither font in the pair is Inter-alone (Inter+Inter).
 * Guard used by the brand pass + tests to keep the monoculture door shut.
 *
 * @param {{ headingFont: string, bodyFont: string }} pair
 * @returns {boolean}
 */
export function isNonInterOnly(pair) {
  if (!pair) return false;
  const h = String(pair.headingFont || '').toLowerCase();
  const b = String(pair.bodyFont || '').toLowerCase();
  return !(h === 'inter' && b === 'inter');
}
