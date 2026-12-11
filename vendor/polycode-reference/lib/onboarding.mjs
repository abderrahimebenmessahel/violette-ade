// lib/onboarding.mjs
// Frictionless onboarding for polycode. Zero friction to start typing,
// smart enough to teach as you go. The equilibrium between ChatGPT
// (just a text box) and full onboarding wizards.

import { C } from './repl-ui.mjs';

const EXAMPLE_PROMPTS = {
  code: [
    'what does this project do?',
    'find and fix any failing tests',
    'explain the architecture',
  ],
  web: [
    'build me a landing page',
    'what pages does this site have?',
    'create a dashboard with charts',
  ],
  empty: [
    'help me write a python script',
    'build me a simple website',
    'help me start a new project',
  ],
  // Non-code directory: has files but nothing that looks like a project.
  // Never suggest reading files that may not exist (README, codebase).
  // Prompt creation, not exploration. Bateson L2 fix: the 'general' prompts
  // assumed every user is a developer with a project. Students aren't.
  general: [
    'what files are in this directory?',
    'help me write some code',
    'what can you do?',
  ],
};

export function detectProjectType(files) {
  if (files.length === 0) return 'empty';
  const hasPackageJson = files.some(f => f === 'package.json');
  const hasHtml = files.some(f => f.endsWith('.html') || f.endsWith('.css'));
  const hasTests = files.some(f => /test|spec/i.test(f));
  const hasCodeFiles = files.some(f =>
    /\.(js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|cpp|h|sh|swift|kt)$/i.test(f)
  );
  if (hasTests || hasPackageJson) return 'code';
  if (hasHtml) return 'web';
  // Only suggest code-exploration prompts if there are actual code files.
  // A directory with random files (homework, downloads, etc.) should get
  // creation prompts, not "read the README" when no README exists.
  if (hasCodeFiles) return 'code';
  return 'general';
}

export function getContextualExamples(files = []) {
  const type = detectProjectType(files);
  return EXAMPLE_PROMPTS[type] || EXAMPLE_PROMPTS.general;
}

export function createWelcomeBanner(version, files = [], hostedMode = false) {
  const examples = getContextualExamples(files);

  let banner = `${C.bold}${C.amber}polycode v${version}${C.reset}\n`;
  banner += `${C.dim}An agentic coding CLI. Your keys, your machine, your session log.${C.reset}\n`;
  banner += `${C.dim}https://polylogicai.com/polycode${C.reset}\n\n`;

  banner += `${C.bold}Try:${C.reset}  `;
  banner += examples.map((ex, i) => `${C.amber}${i + 1}${C.reset} ${C.dim}${ex}${C.reset}`).join('   ');
  banner += '\n';

  if (hostedMode) {
    banner += `${C.dim}Free tier: 60 turns/hour. Type /key for unlimited.${C.reset}\n`;
  }

  return banner;
}

export function handleExampleSelection(input, examples) {
  const trimmed = input.trim();
  const num = parseInt(trimmed);
  if (trimmed.length <= 2 && num >= 1 && num <= examples.length) {
    return examples[num - 1];
  }
  return input;
}

export function createInlineTutorial(turnCount) {
  if (turnCount === 3) {
    return `${C.dim}Tip: type /help for commands, /memory for what I remember, /key for API keys${C.reset}`;
  }
  if (turnCount === 7) {
    return `${C.dim}Tip: I remember what I learn. Type /memory to see.${C.reset}`;
  }
  return null;
}
