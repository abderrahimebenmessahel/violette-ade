// lib/memory.mjs
// Back-compat shim. The real implementation now lives at
// packages/core/src/memory/distill.mjs. This file re-exports the same
// names so existing callers (bin/polycode.mjs, test/test-memory-distillation.mjs)
// keep working without any import changes.
//
// Do not add logic here. If you need to change distillation behavior,
// edit packages/core/src/memory/distill.mjs.

export { distillMemory, loadMemories, loadLearnings } from '../packages/core/src/memory/distill.mjs';
