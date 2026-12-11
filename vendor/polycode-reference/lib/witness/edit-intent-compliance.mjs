// lib/witness/edit-intent-compliance.mjs
// Refutes task_done when the user asked for a change to existing
// workspace files but the agent shipped no file mutations this turn.
//
// Live user-evidence (2026-04-17): user said "can you change the colors"
// after polycode built a basketball + football site. The agent replied
// with a CSS-theme tutorial — "drop this into the <head>" — and called
// task_done with zero edit_file/write_file calls. User saw a markdown
// tutorial instead of the color change they asked for.
//
// L4 paradigm shift: when workspace has user-built files AND user uses
// edit-intent verbs (change/update/swap/replace/make it/tweak/recolor),
// the only acceptable task_done outcome is an actual file mutation. A
// tutorial telling the user how to do it themselves is the wrong
// substrate — they came to polycode to GET it done.
//
// Pure regex + counts. No LLM. Same pattern as the other witnesses.

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

const EDIT_VERB_RE =
  /\b(?:change|update|swap|replace|edit|modify|tweak|recolor|restyle|adjust|fix|set|switch|make\s+(?:it|the|this)|use\s+(?:a|the|different)|turn\s+(?:it|the))\b/i;

// Negation - if the user EXPLICITLY says "don't change" or "leave alone",
// or asks a question ("how do I change..."), don't refute.
const HEDGE_RE =
  /\b(?:don'?t|do\s+not|how\s+(?:do|can|would)|how\s+to|what'?s\s+the|tell\s+me\s+about|explain|teach\s+me|show\s+me\s+how)\b/i;

const BUILD_FILE_RE = /\.(html?|css|tsx?|jsx?|md|json)$/i;

const POLYCODE_SYSTEM_FILES = new Set([
  'POLYCODE.md',
  'notebook.md',
  'rules.yaml',
  'security.yaml',
  'AGENTS.md',
  'package.json',
  'package-lock.json',
]);

async function listBuildFiles(cwd, depth = 0) {
  if (depth > 4) return [];
  const out = [];
  let entries;
  try {
    entries = await readdir(cwd, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(cwd, e.name);
    if (e.isDirectory()) {
      out.push(...(await listBuildFiles(p, depth + 1)));
    } else if (e.isFile() && BUILD_FILE_RE.test(e.name) && !POLYCODE_SYSTEM_FILES.has(e.name)) {
      out.push(p);
    }
  }
  return out;
}

export async function editIntentCompliance({
  toolName,
  toolArgs,
  toolResult,
  filesTouched,
  bashMutated,
  userMessage,
  cwd,
}) {
  if (toolName !== 'task_done') {
    return { verdict: 'PASS', detail: 'n/a — only checked at task_done' };
  }
  const userMsg = String(userMessage || '');
  if (!userMsg) return { verdict: 'PASS', detail: 'no user message' };

  if (HEDGE_RE.test(userMsg)) {
    return { verdict: 'PASS', detail: 'user asked how-to / explanation — tutorial response acceptable' };
  }
  if (!EDIT_VERB_RE.test(userMsg)) {
    return { verdict: 'PASS', detail: 'no edit-intent verb in user message' };
  }

  const userFiles = await listBuildFiles(cwd || process.cwd());
  if (userFiles.length === 0) {
    return { verdict: 'PASS', detail: 'no existing user files to edit — fresh build, not edit-on-existing' };
  }

  const touched = Array.isArray(filesTouched) ? filesTouched.length : 0;
  const anyMutation = touched > 0 || Boolean(bashMutated);
  if (anyMutation) {
    return { verdict: 'PASS', detail: `${touched} file(s) touched — edit happened` };
  }

  return {
    verdict: 'FAIL',
    detail:
      `user asked an edit-intent change ("${userMsg.slice(0, 80).replace(/\s+/g, ' ').trim()}") ` +
      `with ${userFiles.length} existing user file(s) in workspace, but task_done fired with 0 file mutations. ` +
      `Tutorial-style responses are not acceptable here — the user came to polycode to GET the change made. ` +
      `Edit the file(s) directly.`,
  };
}
