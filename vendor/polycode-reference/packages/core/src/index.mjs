// packages/core/src/index.mjs
// Top-level barrel for @polycode/core. Re-exports every category barrel so
// adapters and downstream packages can do:
//
//   import { classifyPrompt, routeUserInput, mintCommitment } from '@polycode/core';
//
// The classifier lives at `./classifier/index.mjs` (its own module doubles
// as its barrel), the other categories each have a sibling `index.mjs`.

export * as classifier from './classifier/index.mjs';
export * as substrate from './substrate/index.mjs';
export * as canon from './canon/index.mjs';
export * as values from './values/index.mjs';
export * as learning from './learning/index.mjs';

// Flat re-exports for convenience (same names as the originals).
export * from './classifier/index.mjs';
export * from './substrate/index.mjs';
export * from './canon/index.mjs';
export * from './values/index.mjs';
export * from './learning/index.mjs';
