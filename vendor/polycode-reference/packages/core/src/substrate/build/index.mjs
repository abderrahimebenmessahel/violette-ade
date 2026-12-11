// packages/core/src/substrate/build/index.mjs
// Barrel re-exports for the BUILD.website locked-stack substrate.
//
// External consumers (the substrate router, the REPL scaffold path, tests)
// import from `./build/index.mjs` to keep the surface a single file. If we
// split or move modules inside build/, callers don't have to update.

export {
  SCAFFOLD_FILES,
  SCAFFOLD_EXTRA_FILES,
  isScaffoldableCwd,
  hasDesignMd,
  readDesignTokens,
  slugFromPrompt,
  renderScaffoldFiles,
  writeScaffoldFiles,
  scaffoldNewSite,
  toHsl,
} from './site.mjs';

export {
  pickBrand,
  fnv1a,
  normalizePrompt,
  renderDesignMd,
  parseDesignMd,
  checkProposalAgainstDesign,
} from './brand-pass.mjs';

export { TYPE_PAIRS, pickTypePair, isNonInterOnly } from './type-pairs.mjs';
export { PALETTES, pickPalette, isNonPurpleBlue } from './palettes.mjs';
export { LAYOUTS, pickLayout } from './layouts.mjs';
