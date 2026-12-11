// lib/skills/index.mjs
// Barrel for the skill primitive. See loader.mjs, invocation.mjs, and
// shell-injection.mjs for the details.

export {
  loadSkills,
  getSkill,
  watchSkills,
  USER_SKILLS_DIR,
  PROJECT_SKILLS_DIRNAME,
  BUNDLED_SKILLS_DIR,
} from './loader.mjs';

export { renderSkill, invokeSkill } from './invocation.mjs';

export {
  processShellInjection,
  extractShellBlocks,
  runShellCommand,
} from './shell-injection.mjs';
