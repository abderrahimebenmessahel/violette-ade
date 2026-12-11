// packages/core/src/substrate/index.mjs
// Barrel re-exports for the substrate category. Consumers import from
// `@polycode/core/substrate` (or the relative path) and get both the router
// and the substrate prompt blocks in one namespace.

export * from './router.mjs';
export * from './prompts.mjs';
