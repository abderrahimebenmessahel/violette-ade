// packages/core/src/substrate/build/layouts.mjs
// Four layout anchors for the BUILD.website locked-stack brand pass.
//
// A "layout anchor" is the first-fold composition — what shape the above-
// the-fold of the home page takes. Everything else (feature strips, CTA
// bands, footer) is downstream of this choice. Getting the anchor right is
// 70% of whether the site reads as premium on first impression.
//
// Four anchors, hash-seeded so the same prompt picks the same anchor:
//
//   1. hero-split        — two-column hero: copy on the left, visual frame
//                          on the right. Classic SaaS / B2B pattern.
//   2. hero-feature-grid — centered hero + a three-card feature grid
//                          visible above the fold on desktop. Marketing,
//                          service businesses.
//   3. hero-bento        — centered hero + an asymmetric bento grid below
//                          (3-4 tiles, varied sizes). Modern AI/tech
//                          product sites.
//   4. one-panel-landing — single centered panel, short copy, one CTA, no
//                          secondary content above the fold. Pre-launch /
//                          simple portfolio / product-story landing.
//
// The anchor is recorded in DESIGN.md and kept LOAD-BEARING for subsequent
// turns — if the user asks "add a testimonials section", the agent reads
// the anchor before deciding where it lands. An agent that rebuilds the
// layout on every turn is the regression we're preventing.

export const LAYOUTS = [
  {
    name: 'hero-split',
    headline: 'Two-column hero',
    description: 'Copy + CTA on the left, visual / mock / illustration on the right. Strongest for B2B / SaaS.',
    components: [
      'sticky-nav',
      'hero-split',    // h1 + subhead + primary/secondary CTA (left) | visual frame (right)
      'feature-strip', // 3-up centered feature row under the hero
      'cta-band',
      'footer-3col',
    ],
    wrapperClass: 'layout-hero-split',
    heroAlign: 'left',
    heroNotes:
      'On desktop: 60/40 grid, copy left (60%), visual right (40%). Below 960px: stack with visual on top.',
  },
  {
    name: 'hero-feature-grid',
    headline: 'Centered hero + feature grid',
    description: 'Centered H1 + subhead, followed by a 3-card feature grid visible above the fold on desktop.',
    components: [
      'sticky-nav',
      'hero-centered',
      'feature-grid-3up', // 3 cards side-by-side on desktop, stacked on mobile
      'social-proof-row',
      'cta-band',
      'footer-3col',
    ],
    wrapperClass: 'layout-hero-feature-grid',
    heroAlign: 'center',
    heroNotes:
      'Centered hero + 3 feature cards of equal size directly below. Cards carry icon + h3 + 1-2 sentence copy.',
  },
  {
    name: 'hero-bento',
    headline: 'Hero + bento grid',
    description: 'Centered hero followed by an asymmetric bento grid (3-4 tiles of varied sizes).',
    components: [
      'sticky-nav',
      'hero-centered',
      'bento-grid', // 1 large tile + 2-3 smaller tiles arranged asymmetrically
      'cta-band',
      'footer-3col',
    ],
    wrapperClass: 'layout-hero-bento',
    heroAlign: 'center',
    heroNotes:
      'Bento below the hero: grid-template-areas with a 2x2 or 3x2 structure — one tile spans two cells (the anchor tile) and the others fit around it.',
  },
  {
    name: 'one-panel-landing',
    headline: 'One-panel landing',
    description: 'Single centered panel. Short copy, one primary CTA, no feature grid above the fold.',
    components: [
      'minimal-nav',
      'hero-single-panel', // one short H1, one subhead line, one CTA — all centered in a 100vh panel
      'footer-minimal',
    ],
    wrapperClass: 'layout-one-panel',
    heroAlign: 'center',
    heroNotes:
      'Full-viewport hero only. Secondary sections appear on scroll-anchor clicks (#about, #contact) but not above the fold.',
  },
];

/**
 * Pick a layout by integer index, wrapped modulo the layout list length.
 *
 * @param {number} index
 * @returns {typeof LAYOUTS[number]}
 */
export function pickLayout(index) {
  const n = LAYOUTS.length;
  const i = ((Number(index) || 0) % n + n) % n;
  return LAYOUTS[i];
}
