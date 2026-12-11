// packages/core/src/memory/index.mjs
// Barrel for the memory category. Three submodules:
//   - hierarchy: walks POLYCODE.md + POLYCODE.local.md up the filesystem
//   - auto-memory: agent-authored ~/.polycode/memory/MEMORY.md index
//   - distill: ported from lib/memory.mjs (session-end learning distiller)

export * as hierarchy from './hierarchy.mjs';
export * as autoMemory from './auto-memory.mjs';
export * from './hierarchy.mjs';
export * from './auto-memory.mjs';
export * from './distill.mjs';
