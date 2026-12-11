// lib/subagent/index.mjs
// Barrel export for the polycode subagent primitive. Parent code (agentic
// loop tool dispatch, REPL slash commands, external orchestration) imports
// from here rather than reaching into submodules.

export { dispatchSubagent } from './spawn.mjs';
export {
  createWorktree,
  removeWorktree,
  hasUncommittedChanges,
  listWorktrees,
  sanitizeName,
  WORKTREE_ROOT,
  BRANCH_PREFIX,
} from './isolation.mjs';
export {
  appendSubagentTurn,
  hashCanonFile,
  verifySubagentTurn,
} from './canon-chain.mjs';
