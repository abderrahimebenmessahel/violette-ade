#!/usr/bin/env node
// bin/polycode.mjs
// polycode CLI entry point. Runs on your machine with your keys. Writes an
// append-only session log on disk.
//
// polycode is an agentic coding CLI built by Polylogic AI.
// polycode is not affiliated with Anthropic. No code or system
// prompts are copied.

import { AgenticLoop } from '../lib/agentic.mjs';
import { createCanon } from '../lib/canon.mjs';
import { createRenderer, C } from '../lib/repl-ui.mjs';
import { dispatchSlash } from '../lib/slash-commands.mjs';
import { computeAgencyReceipt, formatReceipt } from '../packages/core/src/canon/agency-receipt.mjs';
import { fireHook } from '../lib/hooks.mjs';
import { compilePacket } from '../lib/compiler.mjs';
import { loadAnthropicKeys, reportKeyStatus } from '../lib/inference-router.mjs';
import { runInteractiveKeyFlow, PROVIDERS, getProviderById } from '../lib/key-store.mjs';
import { readPasteAwareLine, enableBracketedPaste, disableBracketedPaste } from '../lib/paste-aware-prompt.mjs';
import { deploySite, suggestSlugFromCwd, SLUG_PATTERN, formatBytes } from '../lib/deploy.mjs';
import { getOrCreateInstallId } from '../lib/polycode-hosted-client.mjs';
import { createWelcomeBanner, handleExampleSelection, createInlineTutorial, getContextualExamples } from '../lib/onboarding.mjs';
import { bootstrap } from '../lib/bootstrap.mjs';
import { loadSettings } from '../lib/settings/index.mjs';
import { classifyPrompt } from '../packages/core/src/classifier/index.mjs';
import { routeUserInput, SUBSTRATE, generateImageDirect } from '../packages/core/src/substrate/router.mjs';
import {
  MODES as PERMISSION_MODES,
  currentMode as currentPermissionMode,
  setMode as setPermissionMode,
  modeLabel as permissionModeLabel,
  modeGlyph as permissionModeGlyph,
  nextMode as nextPermissionMode,
  findLatestPlanWaiting,
  resolvePlanWaiting,
  isValidMode as isValidPermissionMode,
  MODE_ORDER as PERMISSION_MODE_ORDER,
} from '../lib/permission-modes/index.mjs';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_JSON = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
// node:readline is intentionally NOT imported. The REPL owns stdin via the
// paste-aware reader in lib/paste-aware-prompt.mjs; slash commands that need
// masked input call readMaskedInput in lib/key-store.mjs. Any readline
// import here would reintroduce the v1.1.5 double-echo bug.
import { stdin, stdout, exit, argv, env, cwd as getCwd } from 'node:process';
import 'dotenv/config';

function loadAmbientEnv() {
  const candidates = [
    join(homedir(), '.polycode/secrets.env'),
    join(homedir(), 'orchestrator/.env'),
    join(homedir(), '.polycode/.env'),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const content = readFileSync(p, 'utf8');
      for (const line of content.split('\n')) {
        if (line.startsWith('#')) continue;
        const match = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
        if (match && !env[match[1]]) {
          env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
        }
      }
    } catch {
      // ignore
    }
  }
}

loadAmbientEnv();

// Minimal YAML parser for the flat subset polycode uses: top-level scalars,
// top-level lists, and one level of nested map or list under a top-level key.
function parseYaml(content) {
  const rules = {};
  let currentTopKey = null;
  let currentTopIsList = false;
  let currentNestedList = null;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').replace(/\s+$/, '');
    if (!line.trim()) continue;
    const topMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (topMatch && !line.startsWith(' ')) {
      currentTopKey = topMatch[1];
      currentNestedList = null;
      const inlineVal = topMatch[2].trim();
      if (inlineVal === '') {
        rules[currentTopKey] = undefined;
        currentTopIsList = false;
      } else if (/^\[.*\]$/.test(inlineVal)) {
        rules[currentTopKey] = inlineVal.slice(1, -1).split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, ''));
        currentTopIsList = false;
      } else if (/^-?\d+(\.\d+)?$/.test(inlineVal)) {
        rules[currentTopKey] = Number(inlineVal);
        currentTopIsList = false;
      } else if (inlineVal === 'true' || inlineVal === 'false') {
        rules[currentTopKey] = inlineVal === 'true';
        currentTopIsList = false;
      } else {
        rules[currentTopKey] = inlineVal.replace(/^['"]|['"]$/g, '');
        currentTopIsList = false;
      }
      continue;
    }
    const topListMatch = line.match(/^\s{2}-\s*(.+)$/);
    if (topListMatch && currentTopKey) {
      if (!Array.isArray(rules[currentTopKey])) {
        rules[currentTopKey] = [];
        currentTopIsList = true;
      }
      rules[currentTopKey].push(topListMatch[1].trim().replace(/^['"]|['"]$/g, ''));
      continue;
    }
    const subMatch = line.match(/^\s{2}([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (subMatch && currentTopKey && !currentTopIsList) {
      if (typeof rules[currentTopKey] !== 'object' || Array.isArray(rules[currentTopKey])) {
        rules[currentTopKey] = {};
      }
      const subKey = subMatch[1];
      const subVal = subMatch[2].trim();
      if (subVal === '') {
        rules[currentTopKey][subKey] = [];
        currentNestedList = rules[currentTopKey][subKey];
      } else if (/^-?\d+(\.\d+)?$/.test(subVal)) {
        rules[currentTopKey][subKey] = Number(subVal);
        currentNestedList = null;
      } else if (subVal === 'true' || subVal === 'false') {
        rules[currentTopKey][subKey] = subVal === 'true';
        currentNestedList = null;
      } else if (/^\[.*\]$/.test(subVal)) {
        rules[currentTopKey][subKey] = subVal.slice(1, -1).split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, ''));
        currentNestedList = null;
      } else {
        rules[currentTopKey][subKey] = subVal.replace(/^['"]|['"]$/g, '');
        currentNestedList = null;
      }
      continue;
    }
    const nestedListMatch = line.match(/^\s{4}-\s*(.+)$/);
    if (nestedListMatch && currentNestedList) {
      currentNestedList.push(nestedListMatch[1].trim().replace(/^['"]|['"]$/g, ''));
    }
  }
  return rules;
}

function loadRules() {
  // Load user preferences (rules.yaml): user-editable, never force-updated.
  const userCandidates = [
    join(homedir(), '.polycode', 'rules.yaml'),
    join(homedir(), 'polycode', 'rules', 'default.yaml'),
  ];
  let userRules = {};
  for (const p of userCandidates) {
    if (!existsSync(p)) continue;
    try {
      userRules = parseYaml(readFileSync(p, 'utf8'));
      break;
    } catch { /* next candidate */ }
  }

  // Load security rules (security.yaml): non-negotiable, always force-updated.
  // Security rules are merged on top of user rules. For list-type keys
  // (forbidden_commands, forbidden_patterns, forbidden_libraries), security
  // entries are appended. For scalar keys, security overrides user.
  const secPath = join(homedir(), '.polycode', 'security.yaml');
  if (existsSync(secPath)) {
    try {
      const secRules = parseYaml(readFileSync(secPath, 'utf8'));
      for (const [key, val] of Object.entries(secRules)) {
        if (Array.isArray(val) && Array.isArray(userRules[key])) {
          // Merge lists, dedup
          const merged = new Set([...userRules[key], ...val]);
          userRules[key] = [...merged];
        } else {
          userRules[key] = val;
        }
      }
    } catch { /* security rules parse failed, user rules still work */ }
  }

  return userRules;
}

const VERSION = PACKAGE_JSON.version;
const DOCS_URL = 'https://polylogicai.com/polycode';

const BANNER = `${C.bold}${C.amber}polycode v${VERSION}${C.reset}
${C.dim}An agentic coding CLI. Your keys, your machine, your session log.${C.reset}
${C.dim}${DOCS_URL}${C.reset}
`;

const HELP = `${BANNER}

${C.bold}Usage${C.reset}
  polycode                          Interactive session
  polycode "fix the failing test"   One-shot mode
  polycode login                    Save an API key (Groq, Anthropic, OpenAI). Input is masked.
  polycode deploy <slug>            Snapshot the current directory and publish to polylogicai.com/p/<slug>
  polycode --version                Print version
  polycode --help                   Print this message
  polycode --history                Print session history status
  polycode --verify                 Verify session history integrity
  polycode --force-build "<prompt>" Skip chat-mode classifier for one-shot prompts

${C.bold}Environment${C.reset}
  GROQ_API_KEY                Optional. If unset, polycode uses the free hosted tier (60 turns/hour) via polylogicai.com. Set a free key from console.groq.com for unlimited use.
  ANTHROPIC_API_KEY           Optional higher-quality compile tier for long sessions
  POLYCODE_MODEL              Override the default model
  POLYCODE_CWD                Override the working directory

${C.bold}Documentation${C.reset}
  ${DOCS_URL}
`;

function resolveConfigDir() {
  const dir = join(homedir(), '.polycode');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, 'canon'))) mkdirSync(join(dir, 'canon'), { recursive: true });
  if (!existsSync(join(dir, 'hooks'))) mkdirSync(join(dir, 'hooks'), { recursive: true });
  return dir;
}

// Per-working-directory session log scoping. Running polycode from different
// directories produces different session logs, so history from one project
// does not contaminate another. The cwd is hashed and the short prefix used
// as a directory name under ~/.polycode/canon. A cwd.txt file in the scope
// directory preserves the original path for debugging.
function resolveScopedCanonFile(configDir, cwd) {
  const cwdHash = createHash('sha256').update(cwd).digest('hex').slice(0, 12);
  const scopeDir = join(configDir, 'canon', cwdHash);
  if (!existsSync(scopeDir)) mkdirSync(scopeDir, { recursive: true });
  const cwdPointerPath = join(scopeDir, 'cwd.txt');
  if (!existsSync(cwdPointerPath)) {
    try { writeFileSync(cwdPointerPath, cwd + '\n'); } catch {}
  }
  return join(scopeDir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
}

// POLYCODE.md project context. On startup, walk up from cwd looking for
// every POLYCODE.md (and POLYCODE.local.md) between cwd and the filesystem
// root. The concatenated content is injected into the agent's system
// prompt as project context. Fallback: if no POLYCODE.md exists anywhere
// on the path, look for a legacy name (AGENTS.md / CLAUDE.md) at cwd or
// its parents — those are still honored as a single-file context for
// back-compat with projects that haven't converted yet.
//
// The hierarchy walker lives in packages/core/src/memory/hierarchy.mjs.
// It strips HTML comments and resolves `@import relative/path` directives
// up to 5 levels deep.
import { walk as walkContextHierarchy, listSources as listContextSources } from '../packages/core/src/memory/hierarchy.mjs';

function findLegacyContextFile(startDir) {
  const NAMES = ['polycode.md', '.polycode.md', 'AGENTS.md', 'CLAUDE.md'];
  let dir = resolve(startDir);
  for (let depth = 0; depth < 20; depth++) {
    for (const name of NAMES) {
      const candidate = join(dir, name);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // not present, try next
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function loadProjectContext(cwd) {
  // Hierarchy walk: collect every POLYCODE.md + POLYCODE.local.md between
  // cwd and the filesystem root. Concatenated root-first, cwd-last.
  const hierarchy = walkContextHierarchy(cwd, { cap: 8000 });
  if (hierarchy && hierarchy.trim()) {
    const sources = listContextSources(cwd);
    // Primary path is the deepest POLYCODE.md (last one added by the
    // walker). Stays consistent with the single-file `path` field the
    // rest of the CLI prints to the user at startup.
    const path = sources.length > 0 ? sources[sources.length - 1] : null;
    return { content: hierarchy, path };
  }
  // No POLYCODE.md anywhere on the walk. Check legacy names (AGENTS.md,
  // CLAUDE.md) for projects that haven't converted.
  const legacy = findLegacyContextFile(cwd);
  if (legacy) {
    try {
      const content = readFileSync(legacy, 'utf8').slice(0, 8000);
      return { content, path: legacy };
    } catch {
      return { content: null, path: null };
    }
  }
  // No POLYCODE.md found. Auto-detect the project from what exists.
  return { content: autoDetectProject(cwd), path: null };
}

function autoDetectProject(cwd) {
  const lines = ['[auto-detected project context]'];
  lines.push(`directory: ${cwd}`);

  // package.json
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    lines.push('');
    lines.push(`project: ${pkg.name || 'unnamed'} v${pkg.version || '0.0.0'}`);
    if (pkg.description) lines.push(`description: ${pkg.description}`);
    const deps = Object.keys(pkg.dependencies || {});
    const devDeps = Object.keys(pkg.devDependencies || {});
    if (deps.length) lines.push(`dependencies: ${deps.slice(0, 15).join(', ')}${deps.length > 15 ? ` (+${deps.length - 15} more)` : ''}`);
    if (devDeps.length) lines.push(`dev dependencies: ${devDeps.slice(0, 10).join(', ')}${devDeps.length > 10 ? ` (+${devDeps.length - 10} more)` : ''}`);
    if (pkg.scripts) lines.push(`scripts: ${Object.keys(pkg.scripts).slice(0, 10).join(', ')}`);
    if (pkg.type) lines.push(`module type: ${pkg.type}`);
    const main = pkg.main || pkg.module || pkg.bin;
    if (main) lines.push(`entry: ${typeof main === 'string' ? main : JSON.stringify(main)}`);
  } catch { /* no package.json */ }

  // pyproject.toml / setup.py / requirements.txt
  try {
    if (existsSync(join(cwd, 'pyproject.toml'))) {
      const content = readFileSync(join(cwd, 'pyproject.toml'), 'utf8').slice(0, 1000);
      const nameMatch = content.match(/name\s*=\s*"([^"]+)"/);
      lines.push('');
      lines.push(`python project: ${nameMatch ? nameMatch[1] : 'detected'}`);
    } else if (existsSync(join(cwd, 'requirements.txt'))) {
      const reqs = readFileSync(join(cwd, 'requirements.txt'), 'utf8').trim().split('\n').filter(l => l && !l.startsWith('#'));
      lines.push('');
      lines.push(`python project with ${reqs.length} requirements`);
    }
  } catch { /* not python */ }

  // Cargo.toml
  try {
    if (existsSync(join(cwd, 'Cargo.toml'))) {
      const content = readFileSync(join(cwd, 'Cargo.toml'), 'utf8').slice(0, 500);
      const nameMatch = content.match(/name\s*=\s*"([^"]+)"/);
      lines.push('');
      lines.push(`rust project: ${nameMatch ? nameMatch[1] : 'detected'}`);
    }
  } catch { /* not rust */ }

  // go.mod
  try {
    if (existsSync(join(cwd, 'go.mod'))) {
      const content = readFileSync(join(cwd, 'go.mod'), 'utf8').split('\n')[0];
      lines.push('');
      lines.push(`go project: ${content.replace('module ', '')}`);
    }
  } catch { /* not go */ }

  // README
  try {
    const readmeCandidates = ['README.md', 'readme.md', 'README', 'README.txt'];
    for (const name of readmeCandidates) {
      const readmePath = join(cwd, name);
      if (existsSync(readmePath)) {
        const readme = readFileSync(readmePath, 'utf8').slice(0, 2000);
        lines.push('');
        lines.push('README (first 2000 chars):');
        lines.push(readme);
        break;
      }
    }
  } catch { /* no readme */ }

  // git info
  try {
    if (existsSync(join(cwd, '.git'))) {
      lines.push('');
      lines.push('git: yes');
      try {
        const config = readFileSync(join(cwd, '.git', 'config'), 'utf8');
        const remoteMatch = config.match(/url\s*=\s*(.+)/);
        if (remoteMatch) lines.push(`remote: ${remoteMatch[1].trim()}`);
      } catch { /* no git config */ }
    }
  } catch { /* not git */ }

  // tsconfig
  try {
    if (existsSync(join(cwd, 'tsconfig.json'))) {
      lines.push('typescript: yes');
    }
  } catch { /* not typescript */ }

  if (lines.length <= 2) return null; // only header + directory, nothing detected
  return lines.join('\n');
}

// Chat substrate one-shot. Calls loop.runChatTurn — pure streaming-style
// response with no tools, no compile packet, no agent loop. Fast path for
// EXPLAIN intents. Bateson L4 fix 2026-04-17: the build-mode system prompt
// advertises bash/write_file even in chat mode, so every model in the
// fallback chain kept calling tools that weren't in request.tools and
// hitting 400 tool_use_failed. This path never passes tools to the model.
async function runChatOneShot(message, opts) {
  const { loop, canon, cwd, renderer, state, sessionId, hookDir } = opts;
  await fireHook('UserPromptSubmit', {
    session_id: sessionId, cwd, hook_event_name: 'UserPromptSubmit', prompt: message,
  }, hookDir);

  const result = await loop.runChatTurn({
    canon,
    userMessage: message,
    cwd,
    onEvent: (ev) => renderer.onEvent(ev),
  });

  state.lastTurnTokens = result.promptTokensUsed;
  state.lastCompiler = result.compilerProvider;

  await fireHook('Stop', { session_id: sessionId, cwd, hook_event_name: 'Stop' }, hookDir);
  return result;
}

async function runOneShot(message, opts) {
  const { loop, canon, cwd, renderer, state, sessionId, hookDir, mode, subtype, permissionSettings } = opts;
  await fireHook('UserPromptSubmit', {
    session_id: sessionId, cwd, hook_event_name: 'UserPromptSubmit', prompt: message,
  }, hookDir);

  const result = await loop.runTurn({
    canon,
    userMessage: message,
    cwd,
    onEvent: (ev) => renderer.onEvent(ev),
    mode,
    subtype,
    // Thread the active permission mode into every turn. The REPL owns
    // the state; runTurn reads it via shouldFireTool to gate each tool.
    permissionMode: state?.permissionMode || currentPermissionMode(),
    permissionSettings: permissionSettings || state?.permissionSettings || {},
  });

  state.lastTurnTokens = result.promptTokensUsed;
  state.lastCompiler = result.compilerProvider;

  if (opts.verbose) {
    const receipt = computeAgencyReceipt({
      primitivesList: result.primitivesList,
      wallClockMs: result.durationMs,
      iterations: result.iterations,
      paymentProofs: result.paymentProofs,
    });
    stdout.write(`${C.dim}${formatReceipt(receipt)} . ${canon.size()} rows in log${C.reset}\n`);
  }

  await fireHook('Stop', { session_id: sessionId, cwd, hook_event_name: 'Stop' }, hookDir);
  return result;
}

// INGEST substrate one-shot (v1.3.0). Runs a deterministic fetch + extract
// pass over any URLs in the user message, then hands off to the agent loop
// with the extraction report injected into the system prompt. Fixes uncle
// Tom's 2026-04-17 gap: polycode was asking users to re-type data that was
// already on the page, and giving up when a live URL returned an archived
// shell. INGEST reads BEFORE asking.
async function runIngestOneShot(message, opts) {
  const { loop, canon, cwd, renderer, state, sessionId, hookDir } = opts;
  await fireHook('UserPromptSubmit', {
    session_id: sessionId, cwd, hook_event_name: 'UserPromptSubmit', prompt: message,
  }, hookDir);

  const result = await loop.runIngestTurn({
    canon,
    userMessage: message,
    cwd,
    onEvent: (ev) => renderer.onEvent(ev),
  });

  state.lastTurnTokens = result.promptTokensUsed;
  state.lastCompiler = result.compilerProvider;

  if (opts.verbose) {
    const receipt = computeAgencyReceipt({
      primitivesList: result.primitivesList,
      wallClockMs: result.durationMs,
      iterations: result.iterations,
      paymentProofs: result.paymentProofs,
    });
    stdout.write(`${C.dim}${formatReceipt(receipt)} . ${canon.size()} rows in log${C.reset}\n`);
  }

  await fireHook('Stop', { session_id: sessionId, cwd, hook_event_name: 'Stop' }, hookDir);
  return result;
}

async function runRepl(opts) {
  // Single stdin owner. Do NOT create a readline interface here. The
  // paste-aware reader (lib/paste-aware-prompt.mjs) owns stdin for the
  // entire REPL lifetime, and slash commands that need line input fall
  // through to the raw-mode readMaskedInput helper in lib/key-store.mjs.
  // Running readline alongside a raw-mode consumer causes every keystroke
  // to echo twice, which is the v1.1.5 double-echo bug this release fixes.
  
  // Frictionless onboarding: detect project type and show contextual examples
  const { readdirSync } = await import('node:fs');
  let rootFiles = [];
  try { rootFiles = readdirSync(opts.cwd).filter(f => !f.startsWith('.')); } catch {}

  const welcomeBanner = createWelcomeBanner(VERSION, rootFiles, opts.hostedMode);
  stdout.write(welcomeBanner);

  // Bootstrap status: show what was created/upgraded on this startup.
  const bs = opts.bootstrapResult;
  if (bs && bs.actions.length > 0) {
    const label = bs.firstRun ? 'bootstrapped' : 'upgraded';
    stdout.write(`${C.dim}${label}: ${bs.actions.join(', ')}${C.reset}\n`);
  }

  if (opts.projectContextPath) {
    stdout.write(`${C.dim}project context: ${opts.projectContextPath}${C.reset}\n`);
  }
  if (opts.canon.size() > 0) {
    stdout.write(`${C.dim}session log: ${opts.canon.size()} rows${C.reset}\n`);
  }

  // Agent readiness indicator. Shows what's configured and what's missing.
  if (bs && bs.readiness) {
    const r = bs.readiness;
    const LEVEL_LABELS = ['minimal', 'ready', 'project-aware', 'full'];
    const indicator = `${C.amber}agent level ${r.level}/3${C.reset} ${C.dim}(${LEVEL_LABELS[r.level]})${C.reset}`;
    stdout.write(`${indicator}`);
    if (r.missing.length > 0) {
      stdout.write(`  ${C.dim}missing: ${r.missing.join(', ')}${C.reset}`);
    }
    stdout.write('\n');
  }

  // First-turn framing. Mirrors the web playground's empty-canvas copy so
  // users who move between the two surfaces hear the same language.
  stdout.write(`${C.dim}chat with polycode, or ask it to build something.${C.reset}\n`);
  stdout.write(`${C.dim}type /help for commands. ctrl+c or /exit to leave.${C.reset}\n\n`);

  let turnCount = 0;
  const examples = getContextualExamples(rootFiles);

  // Mode state. Chat-mode is the default per-session so "what is React"
  // doesn't fire file-writing tools. The L2 classifier (BUILD / EXPLAIN /
  // META / ABUSE / UNCLASSIFIED) routes each user input; UNCLASSIFIED
  // inputs fall back to the current mode (or BUILD on the first turn if
  // we have no prior signal). The `/mode chat|build` slash command
  // force-switches. Once BUILD has fired, we keep the session in build
  // mode until the user types `/mode chat`, matching the web flow where
  // the first file write pulls the canvas permanently into build.
  const state = opts.state || {};
  state.mode = state.mode || 'chat';
  // Permission mode (default / acceptEdits / plan / auto / dontAsk /
  // bypassPermissions). Orthogonal to state.mode (chat vs build) — the
  // latter shapes WHAT the agent does, the former shapes WHAT IT MAY DO.
  // See lib/permission-modes/ for the full semantics. Defaults to
  // `default` (v1.x behavior: reads free, writes fire with no prompt).
  state.permissionMode = state.permissionMode || currentPermissionMode();
  state.permissionSettings = state.permissionSettings || {};

  enableBracketedPaste();

  try {
    while (true) {
      // Mode indicator in the prompt. Two dimensions:
      //   - turn mode (chat vs build) shown by the anvil glyph after
      //     "polycode" when build is sticky.
      //   - permission mode (default / plan / auto / bypass / ...) shown
      //     as a one-char trailing glyph: `>` default/acceptEdits/dontAsk,
      //     `〉` plan, `⚡` auto, `!` bypassPermissions. Plan / auto /
      //     bypass are the three states a user really needs to SEE before
      //     they type — the rest share `>` because they're close enough
      //     to v1.x behavior that a distinct glyph would add noise.
      const permGlyph = permissionModeGlyph(state.permissionMode);
      const turnMarker = state.mode === 'build' ? 'polycode⚒' : 'polycode';
      const promptStr = `${C.bold}${C.amber}${turnMarker} ${permGlyph}${C.reset} `;
      let userInput;
      try {
        // Shift+Tab cycles permission modes and redraws the prompt. The
        // reader calls the onKey callback when it sees ESC [ Z; we mutate
        // state.permissionMode and return { reprompt: ... } so the prompt
        // line updates in place without requiring the user to hit enter.
        const onKey = (ev) => {
          if (ev.key !== 'shift-tab') return null;
          const nxt = nextPermissionMode(state.permissionMode);
          state.permissionMode = nxt;
          setPermissionMode(nxt);
          const newGlyph = permissionModeGlyph(nxt);
          const newPrompt = `${C.bold}${C.amber}${turnMarker} ${newGlyph}${C.reset} `;
          return { reprompt: newPrompt };
        };
        userInput = await readPasteAwareLine(promptStr, { onKey });
      } catch (err) {
        if (err && err.message === 'cancelled') break;
        throw err;
      }
      const content = userInput.content;
      if (!content.trim()) continue;

      // Handle example selection (1, 2, 3)
      const processedContent = handleExampleSelection(content, examples);

      if (processedContent.startsWith('/')) {
        // /mode handled locally so it can mutate the REPL state. All other
        // slash commands go through the existing dispatcher.
        const [cmd, ...rest] = processedContent.slice(1).split(/\s+/);
        if (cmd === 'mode') {
          const arg = (rest.join(' ') || '').trim();
          const argLower = arg.toLowerCase();
          if (!arg) {
            // Show current state + the full list so users know what's
            // available. We print BOTH dimensions (turn mode and permission
            // mode) in one block so /mode is the single-source-of-truth
            // status command for "what's the agent doing right now?".
            stdout.write(`${C.amber}turn mode${C.reset}: ${state.mode}\n`);
            stdout.write(`${C.amber}permission mode${C.reset}: ${permissionModeLabel(state.permissionMode)} ${C.dim}${permissionModeGlyph(state.permissionMode)}${C.reset}\n`);
            stdout.write(`${C.dim}available permission modes: ${PERMISSION_MODE_ORDER.join(', ')}${C.reset}\n`);
            stdout.write(`${C.dim}switch with: /mode <name> . Shift+Tab cycles. /mode chat|build toggles turn mode.${C.reset}\n\n`);
            continue;
          }
          // Legacy turn-mode switch still works.
          if (argLower === 'chat' || argLower === 'build') {
            state.mode = argLower;
            stdout.write(`${C.amber}turn mode${C.reset}: ${state.mode}\n\n`);
            continue;
          }
          // Permission mode switch. Accept canonical names (case-
          // insensitive) and the MODES enum values.
          const normalized = PERMISSION_MODE_ORDER.find((m) => m.toLowerCase() === argLower);
          if (normalized) {
            state.permissionMode = normalized;
            setPermissionMode(normalized);
            stdout.write(`${C.amber}permission mode${C.reset}: ${permissionModeLabel(normalized)} ${C.dim}${permissionModeGlyph(normalized)}${C.reset}\n\n`);
            continue;
          }
          stdout.write(`${C.dim}unknown mode: ${arg}. Try /mode (no args) to see options.${C.reset}\n\n`);
          continue;
        }
        if (cmd === 'go') {
          // /go executes the most recent unresolved plan_waiting row.
          // Restores the pre-plan permission mode, then feeds the plan
          // body to the next turn as the user's message. This preserves
          // the v2.0 canon-replay north star: the plan is in the canon,
          // /go consumes it, replay can see the full sequence.
          const waiting = findLatestPlanWaiting(opts.canon);
          if (!waiting) {
            stdout.write(`${C.dim}no plan waiting. /go executes the most recent plan emitted under /mode plan.${C.reset}\n\n`);
            continue;
          }
          const prior = waiting.payload?.prior_mode || PERMISSION_MODES.DEFAULT;
          state.permissionMode = prior;
          setPermissionMode(prior);
          stdout.write(`${C.amber}executing plan${C.reset}: ${C.dim}(mode restored to ${permissionModeLabel(prior)})${C.reset}\n\n`);
          // Mark the plan as resolved IMMEDIATELY so a second /go doesn't
          // re-fire. The plan text becomes the next turn's user message.
          resolvePlanWaiting(opts.canon, waiting.rowIndex, { via: 'slash_go' });
          const planText = String(waiting.payload?.plan || '').trim();
          if (!planText) {
            stdout.write(`${C.dim}plan was empty; nothing to execute.${C.reset}\n\n`);
            continue;
          }
          // Enter build mode for execution — plans are overwhelmingly
          // build-shaped. The substrate router will still intercept
          // image/ingest asks inside the plan body.
          state.mode = 'build';
          const execPrompt = `Execute this plan now:\n\n${planText}`;
          // Route through the normal agent substrate path (not the
          // substrate router's chat/ingest dispatch) so the plan body
          // lands directly on the build loop.
          await runOneShot(execPrompt, {
            ...opts,
            state,
            mode: 'build',
            permissionSettings: state.permissionSettings,
          });
          stdout.write('\n');
          continue;
        }
        const result = await dispatchSlash(processedContent, {
          canon: opts.canon,
          state,
          stdout,
          loop: opts.loop,
          rl: null,
        });
        if (result.exit) break;
        // L5 branch primitive: /switch set state.switchToCanonPath. Swap the
        // REPL's active canon pointer so subsequent turns write into the
        // branch file. The parent canon reference isn't leaked — we replace
        // opts.canon + the state pointer atomically.
        if (state.switchToCanonPath) {
          try {
            const next = createCanon(state.switchToCanonPath);
            opts.canon = next;
            state.activeCanonPath = state.switchToCanonPath;
            state.activeBranchName = state.switchToBranchName || null;
          } catch (err) {
            stdout.write(`${C.red}canon swap failed${C.reset}: ${err.message}\n`);
          }
          delete state.switchToCanonPath;
          delete state.switchToBranchName;
        }
        stdout.write('\n');
        continue;
      }

      if (userInput.pastes && userInput.pastes.length > 0) {
        for (const p of userInput.pastes) {
          opts.canon.append('paste', { ordinal: p.ordinal, lines: p.lines, bytes: p.bytes });
        }
      }

      // Substrate router (v1.2.0). Parity with the web playground's
      // ChatSubstrate / ImageSubstrate / BuildSubstrate dispatch. The
      // router classifies and returns a decision:
      //   - REFUSE: polycode-voiced refusal for ABUSE.
      //   - CHAT:   EXPLAIN question. Stream answer, keep session in chat.
      //   - IMAGE:  BUILD/image with specific subject. Call image API
      //             directly. No agent loop.
      //   - ASK:    BUILD/website or BUILD/image too vague. Print a
      //             clarifying question. Wait for next user turn. Session
      //             mode is still flipped to build so the follow-up runs
      //             in build mode.
      //   - AGENT:  Everything else. Dispatch into the agent loop with
      //             the subtype so the system prompt picks up the right
      //             output-format block (premium tokens etc.).
      //
      // If the user typed /forcebuild on the previous turn we pass it
      // through; otherwise it's off. This is for future-proofing; there
      // is no /forcebuild slash command today.
      const decision = routeUserInput(processedContent, {
        forceBuild: state.forceBuild === true,
        defaultMode: state.mode,
      });

      if (decision.substrate === SUBSTRATE.REFUSE) {
        stdout.write(`${C.red}polycode${C.reset}: ${decision.refusalMessage}\n\n`);
        continue;
      }

      if (decision.substrate === SUBSTRATE.ASK) {
        // Clarify-before-building. Print the question, do NOT enter the
        // agent loop. Session flips to build so the follow-up answer
        // inherits build mode and the subtype is picked up on the next
        // routing pass once the user's topic is specific.
        state.mode = 'build';
        stdout.write(`${C.bold}${C.amber}polycode${C.reset}: ${decision.question}\n\n`);
        continue;
      }

      if (decision.substrate === SUBSTRATE.IMAGE) {
        // Image-direct substrate. No agent loop, no tool dispatch, no
        // write_file. Call the image router, download to cwd, print the
        // path. Matches the web playground's ImageSubstrate flow.
        state.mode = 'build';
        stdout.write(`${C.dim}generating image...${C.reset}\n`);
        try {
          const result = await generateImageDirect({
            prompt: decision.prompt,
            cwd: opts.cwd,
          });
          stdout.write(
            `${C.amber}image saved${C.reset}: ${result.path} ` +
            `${C.dim}(${result.width}x${result.height}, ${result.bytes} bytes, via ${result.provider})${C.reset}\n`
          );
          stdout.write(`${C.dim}source: ${result.sourceUrl}${C.reset}\n\n`);
          // Still log a user_turn so the canon has the request on record.
          opts.canon.append('user_turn', {
            turn_id: `turn_${Date.now()}`,
            message: processedContent,
            substrate: 'image_direct',
            image_path: result.path,
          });
        } catch (err) {
          stdout.write(`${C.red}image generation failed${C.reset}: ${err.message}\n\n`);
        }
        turnCount++;
        continue;
      }

      if (decision.substrate === SUBSTRATE.CHAT) {
        // CHAT configuration of the Cognition Kernel: no tools, pure
        // streaming answer from identity + project context + memory.
        // Calls runChatTurn which bypasses the tool-aware loop entirely.
        await runChatOneShot(processedContent, { ...opts, state });
        turnCount++;
      } else if (decision.substrate === SUBSTRATE.RESEARCH) {
        // RESEARCH configuration: deep-repo understanding. Goes through
        // the agent loop in chat-mode (narrow tools: read_file, grep,
        // glob, web_search, fetch_url, describe_image, task_done) so
        // the model can actually investigate the repo before answering.
        // This is the "align yourself" / "understand this codebase"
        // path — pure chat can't answer those; it needs to READ first.
        await runOneShot(processedContent, { ...opts, state, mode: 'chat' });
        turnCount++;
      } else if (decision.substrate === SUBSTRATE.INGEST) {
        // INGEST configuration (v1.3.0): external-artifact consumption.
        // Extract URLs, fetch each (with archive.org fallback), parse
        // meta/JSON-LD/download links, inject the extraction report into
        // the agent's system prompt, then run the normal build loop.
        // Fixes uncle Tom's gap: polycode no longer asks for data that's
        // already on the page, and auto-falls-back to archive.org when
        // the live URL is unreachable.
        state.mode = 'build';
        await runIngestOneShot(processedContent, { ...opts, state });
        turnCount++;
      } else {
        // AGENT substrate (BUILD or META or UNCLASSIFIED fallback).
        if (decision.intent === 'BUILD' || decision.intent === 'META') {
          state.mode = 'build';
        }
        await runOneShot(processedContent, {
          ...opts,
          state,
          mode: decision.agentMode,
          subtype: decision.subtype,
        });
        turnCount++;
      }

      // Integrity dot. Renders a single colored glyph on its own line
      // compressing this turn's witness verdicts into green / yellow /
      // red (or nothing on conversational turns with zero commitments).
      // See lib/integrity-dot.mjs for the color logic.
      opts.renderer.renderTurnDot();

      // Inline teaching: surface tips at turn 3 and 7
      const tip = createInlineTutorial(turnCount);
      if (tip) stdout.write(tip + '\n');
      stdout.write('\n');

      // L5 mid-session self-evolution. At turns 10, 20, 40, 80 the REPL
      // audits its own canon for recurring failure patterns and promotes
      // any that fired 2+ times into notebook.md. Next turn's system
      // prompt loads the notebook, so the lesson propagates IMMEDIATELY
      // — not at session end. Timing matters: if a pattern fires in the
      // first 5 turns, the rest of the session benefits. Debounced on
      // powers of 2 past 10 so it doesn't run every turn.
      if (turnCount === 10 || turnCount === 20 || turnCount === 40 || turnCount === 80) {
        try {
          const { auditSession } = await import('../packages/core/src/learning/self-lessons.mjs');
          const result = auditSession(opts.canon);
          if (result.added > 0) {
            stdout.write(`${C.dim}learned ${result.added} lesson(s) from this session so far — applied for next turn${C.reset}\n`);
            // Hot-reload the notebook into the live loop so the NEXT turn
            // immediately picks up the new lessons without restart.
            try {
              const { readFileSync } = await import('node:fs');
              const { join } = await import('node:path');
              const fresh = readFileSync(join(homedir(), '.polycode', 'notebook.md'), 'utf8');
              if (opts.loop) {
                opts.loop.notebook = fresh;
                // Rebuild the system prompt with the refreshed notebook.
                const { buildSystemPrompt } = await import('../lib/agentic.mjs').catch(() => ({ buildSystemPrompt: null }));
                // buildSystemPrompt isn't exported — the loop caches
                // systemPrompt from constructor. Set notebook on the
                // instance for runChatTurn, which reads it freshly each
                // call. Build turns use the cached systemPrompt which
                // will pick up the next session.
                opts.loop.notebook = fresh;
              }
            } catch { /* hot reload best-effort */ }
          }
        } catch { /* mid-session audit is best-effort */ }
      }
    }
  } finally {
    disableBracketedPaste();
    // L5 Self-Evolution: on session end, audit this session's canon for
    // recurring failure patterns and distill them into one-line lessons
    // appended to ~/.polycode/notebook.md. Next session's system prompt
    // loads the notebook, so lessons propagate automatically and polycode
    // doesn't repeat the same mistake. Only patterns that fired 2+ times
    // in this session get promoted. Bateson L5 closure — canon becomes
    // a substrate for self-correction, not just a log.
    try {
      const { auditSession } = await import('../packages/core/src/learning/self-lessons.mjs');
      const result = auditSession(opts.canon);
      if (result.added > 0) {
        stdout.write(`${C.dim}learned ${result.added} lesson(s) from this session — saved to ~/.polycode/notebook.md${C.reset}\n`);
      }
    } catch {
      // self-audit is best-effort; never block exit on it
    }
  }
}

async function runLoginSubcommand(args) {
  resolveConfigDir();
  const providerHint = args.find((a) => !a.startsWith('-')) || null;
  if (providerHint && !getProviderById(providerHint)) {
    stdout.write(`${C.red}unknown provider${C.reset}: ${providerHint}. Known: ${PROVIDERS.map((p) => p.id).join(', ')}\n`);
    exit(1);
  }
  stdout.write(`${C.bold}polycode login${C.reset}\n`);
  stdout.write(`${C.dim}Your key will be saved locally to ~/.polycode/secrets.env (chmod 600) and never sent to the model.${C.reset}\n`);
  if (!providerHint) {
    stdout.write(`${C.dim}Supported providers: ${PROVIDERS.map((p) => `${p.name} (${p.envVar})`).join(', ')}. polycode will auto-detect from the key prefix.${C.reset}\n`);
  }
  const result = await runInteractiveKeyFlow({ providerHint, stdout });
  if (!result.ok) {
    if (result.reason === 'cancelled') {
      stdout.write(`${C.dim}cancelled${C.reset}\n`);
      exit(0);
    }
    stdout.write(`${C.red}error${C.reset}: ${result.reason}\n`);
    exit(1);
  }
  stdout.write(`${C.amber}saved${C.reset}: ${result.provider.name} key (${result.provider.envVar}) at ${result.path}\n`);
  exit(0);
}

// Read one unmasked line from stdin, pre-filled with a default the user can
// accept with Enter or overwrite. Lives here (not in lib/) because the CLI
// is the only caller and it shares the same raw-stdin discipline as the
// paste-aware reader: exactly one consumer, restored on exit. Falls back to
// returning the default on non-TTY stdin.
function readLineWithDefault(prompt, defaultValue) {
  return new Promise((resolve, reject) => {
    const pretty = defaultValue
      ? `${prompt}${C.dim}(${defaultValue}) ${C.reset}`
      : prompt;
    stdout.write(pretty);

    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        const nlIdx = buf.indexOf('\n');
        if (nlIdx !== -1) {
          stdin.removeListener('data', onData);
          const line = buf.slice(0, nlIdx).replace(/\r$/, '');
          resolve(line.trim() || defaultValue || '');
        }
      };
      stdin.on('data', onData);
      return;
    }

    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let buf = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      try { stdin.setRawMode(wasRaw); } catch {}
      stdin.pause();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') { // Ctrl+C
          cleanup();
          stdout.write('\n');
          reject(new Error('cancelled'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stdout.write('\n');
          resolve(buf.length === 0 ? (defaultValue || '') : buf);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          buf += ch;
          stdout.write(ch);
        }
      }
    };
    stdin.on('data', onData);
  });
}

async function runDeploySubcommand(args) {
  resolveConfigDir();
  const cwd = env.POLYCODE_CWD || getCwd();
  const installId = getOrCreateInstallId();
  const bearerToken = env.SUPABASE_ACCESS_TOKEN || '';

  // First positional arg (that isn't a flag) is the slug.
  const flags = args.filter((a) => a.startsWith('--'));
  const positional = args.filter((a) => !a.startsWith('--'));
  const getFlag = (name) => {
    const pfx = `--${name}=`;
    const hit = flags.find((f) => f.startsWith(pfx));
    return hit ? hit.slice(pfx.length) : null;
  };

  let slug = positional[0] || null;
  const title = getFlag('title') || '';
  const description = getFlag('description') || '';

  if (!slug) {
    const suggestion = suggestSlugFromCwd(cwd);
    stdout.write(`${C.bold}polycode deploy${C.reset}\n`);
    stdout.write(`${C.dim}Pick a slug. Your site will be live at polylogicai.com/p/<slug>.${C.reset}\n`);
    try {
      slug = await readLineWithDefault(`${C.amber}slug> ${C.reset}`, suggestion);
    } catch (err) {
      if (err && err.message === 'cancelled') {
        stdout.write(`${C.dim}cancelled${C.reset}\n`);
        exit(0);
      }
      throw err;
    }
    slug = (slug || '').trim();
  }

  if (!slug) {
    stdout.write(`${C.red}error${C.reset}: slug is required. Usage: polycode deploy <slug>\n`);
    exit(1);
  }
  if (!SLUG_PATTERN.test(slug)) {
    stdout.write(`${C.red}error${C.reset}: invalid slug "${slug}". Must be 3-48 lowercase alphanumerics or dashes, starting and ending with an alphanumeric.\n`);
    exit(1);
  }

  const onProgress = (ev) => {
    if (ev.stage === 'snapshotting') {
      stdout.write(`${C.dim}snapshotting ${ev.cwd}...${C.reset}\n`);
    } else if (ev.stage === 'packed') {
      stdout.write(
        `${C.dim}packed ${ev.file_count} file${ev.file_count === 1 ? '' : 's'}, ${ev.total_bytes_pretty}, entry ${ev.html_entry}${ev.skipped ? `, ${ev.skipped} skipped` : ''}${C.reset}\n`
      );
    } else if (ev.stage === 'uploading') {
      stdout.write(`${C.dim}uploading to ${ev.url}...${C.reset}\n`);
    }
  };

  let result;
  try {
    result = await deploySite({
      cwd,
      slug,
      title,
      description,
      installId,
      bearerToken: bearerToken || undefined,
      onProgress,
    });
  } catch (err) {
    if (err && err.status === 409) {
      stdout.write(`${C.red}slug taken${C.reset}: "${err.slug || slug}" is already owned by another install. Try a different slug, e.g. ${suggestSlugFromCwd(cwd)}-${Math.random().toString(36).slice(2, 5)}.\n`);
      exit(1);
    }
    if (err && err.status === 403) {
      stdout.write(`${C.red}forbidden${C.reset}: ${err.message}. If this slug belongs to your signed-in account, set SUPABASE_ACCESS_TOKEN and retry.\n`);
      exit(1);
    }
    if (err && typeof err.status === 'number') {
      stdout.write(`${C.red}deploy failed${C.reset} (${err.status}): ${err.message}\n`);
      exit(1);
    }
    stdout.write(`${C.red}deploy failed${C.reset}: ${err.message || String(err)}\n`);
    if (env.POLYCODE_DEBUG && err && err.stack) stdout.write(err.stack + '\n');
    exit(1);
  }

  const action = result.updated ? 'updated' : result.created ? 'created' : 'deployed';
  stdout.write(`${C.amber}${action}${C.reset}: ${result.url || `https://polylogicai.com/p/${result.slug || slug}`}\n`);
  if (typeof result.file_count === 'number' && typeof result.total_bytes === 'number') {
    stdout.write(`${C.dim}${result.file_count} files, ${formatBytes(result.total_bytes)}${C.reset}\n`);
  }
  exit(0);
}

async function main() {
  const args = argv.slice(2);

  if (args.includes('--help') || args.includes('-h')) { stdout.write(HELP); exit(0); }
  if (args.includes('--version') || args.includes('-v')) {
    stdout.write(`polycode ${VERSION}\n`);
    exit(0);
  }

  // `polycode login [provider]` subcommand. Mirrors the /key slash command
  // but runs from the shell so users can set up keys before ever opening
  // the REPL.
  if (args[0] === 'login' || args[0] === 'key') {
    await runLoginSubcommand(args.slice(1));
    return;
  }

  // `polycode deploy [slug]` subcommand. Snapshots the cwd and POSTs to
  // polylogicai.com/api/polycode/sites/deploy. Anonymous ownership uses the
  // install id; signed-in users get stronger ownership via
  // SUPABASE_ACCESS_TOKEN. Routed above the REPL so the REPL never consumes
  // `deploy` as a prompt.
  if (args[0] === 'deploy') {
    await runDeploySubcommand(args.slice(1));
    return;
  }

  const configDir = resolveConfigDir();
  const cwd = env.POLYCODE_CWD || getCwd();

  // Auto-bootstrap: ensures ~/.polycode/ has minimum files for a rigorous agent.
  // Runs on every startup, only writes when files are missing or version changed.
  const bootstrapResult = bootstrap(cwd);

  // Zero-config mode: if no GROQ_API_KEY is present, run through the Polylogic
  // hosted inference proxy at polylogicai.com/api/polycode/inference. Users
  // who want unlimited access or their own billing can set GROQ_API_KEY to a
  // free key from console.groq.com and the CLI will talk to Groq directly.
  const apiKey = env.GROQ_API_KEY || '';
  const hostedMode = !apiKey;

  const rules = loadRules();
  const model = env.POLYCODE_MODEL || 'llama-3.3-70b-versatile';
  const hookDir = env.POLYCODE_HOOK_DIR || join(configDir, 'hooks');
  const canonFile = env.POLYCODE_CANON_FILE || resolveScopedCanonFile(configDir, cwd);
  const verbose = args.includes('--verbose') || args.includes('-V');

  // Four-tier layered settings pipeline. Loads managed -> cli-args -> project-local
  // -> project-shared -> user and compiles a permission predicate the agent
  // loop consults before every Bash / Read / Write / Edit / Net op. Warnings
  // (managed-only violations, parse errors) surface on stderr without
  // blocking startup — settings are a policy layer, not a gate.
  const settingsBundle = loadSettings({ cwd, argv: args });
  for (const w of settingsBundle.warnings) {
    process.stderr.write(`polycode settings [${w.scope}]: ${w.message}\n`);
  }
  const checkPermission = settingsBundle.checkPermission;

  const canon = createCanon(canonFile);
  const { content: projectContext, path: projectContextPath } = loadProjectContext(cwd);

  // Load the notebook (self-knowledge tips organized by Bateson level).
  // Checked in order: project-local rules/notebook.md, then packaged default.
  let notebook = null;
  const notebookCandidates = [
    join(cwd, 'rules', 'notebook.md'),
    join(cwd, '.polycode', 'notebook.md'),
    join(configDir, 'notebook.md'),
    join(__dirname, '..', 'rules', 'notebook.md'),
  ];
  for (const p of notebookCandidates) {
    if (existsSync(p)) {
      try { notebook = readFileSync(p, 'utf8').slice(0, 4000); break; } catch {}
    }
  }

  if (args.includes('--history') || args.includes('--log')) {
    stdout.write(`session log: ${canonFile}\nrows: ${canon.size()}\nlast_hash: ${canon.lastHash()}\n`);
    exit(0);
  }

  if (args.includes('--verify')) {
    const r = canon.verify();
    if (r.valid) {
      stdout.write(`${C.amber}session log verified${C.reset}: ${r.rows} rows, last ${r.last_hash}\n`);
      exit(0);
    } else {
      stdout.write(`${C.red}session log broken${C.reset}: ${r.reason}\n`);
      exit(1);
    }
  }

  const packetFlagIndex = args.indexOf('--packet');
  if (packetFlagIndex >= 0) {
    const question = args.slice(packetFlagIndex + 1).join(' ').replace(/^["']|["']$/g, '') || 'default';
    const pkt = await compilePacket(canon, question, cwd);
    stdout.write(`--- polycode compile-packet preview ---\n`);
    stdout.write(`compiler: ${pkt.compilerProvider}\n`);
    stdout.write(`estimated_tokens: ${pkt.estimatedTokens}\n`);
    stdout.write(`selected_rows: ${JSON.stringify(pkt.selectedRows)}\n`);
    stdout.write(`fallback: ${pkt.fallback}\n`);
    stdout.write(`---\n`);
    stdout.write(pkt.prompt + '\n');
    stdout.write(`---\n`);
    exit(0);
  }

  const sessionId = randomUUID();
  canon.append('session_start', { session_id: sessionId, cwd, model });

  const sessionStartHook = await fireHook('SessionStart', {
    session_id: sessionId,
    cwd,
    hook_event_name: 'SessionStart',
    matcher: 'startup',
    canon_path: canonFile,
  }, hookDir);

  // Context injection from hooks (secretary briefing, external enrichment).
  // Hooks can emit plain text that gets injected into the model's
  // context. polycode now supports this via the contextInjection field.
  const hookContext = sessionStartHook?.contextInjection || '';

  // Build a memory block from the canon's persistent memory rows for injection
  // into the system prompt (F6 fix: system prompt authority > compile packet).
  const memoryRows = canon.queryByType('memory', 20);
  const memoryBlockParts = memoryRows.map(r => {
    const p = r.payload || {};
    return `[${p.topic || 'general'}] ${String(p.summary || '').slice(0, 200)}`;
  });

  // Auto-memory index. Agent-authored one-line entries at
  // ~/.polycode/memory/MEMORY.md. Loaded once at session start, cached for
  // the session. Topic files live alongside and load on demand; only the
  // index is shipped into the system prompt.
  try {
    const { loadMemoryIndex } = await import('../packages/core/src/memory/auto-memory.mjs');
    const index = loadMemoryIndex();
    for (const w of index.warnings) {
      process.stderr.write(`polycode auto-memory: ${w}\n`);
    }
    if (index.entries.length > 0) {
      const rendered = index.entries
        .slice(0, 40)
        .map((e) => e.hook ? `[memory:${e.file}] ${e.title}: ${e.hook}` : `[memory:${e.file}] ${e.title}`)
        .join('\n');
      if (rendered) memoryBlockParts.push(rendered);
    }
  } catch {
    // best-effort; auto-memory is additive and never blocks session start
  }

  const memoryBlock = memoryBlockParts.join('\n');

  const loop = new AgenticLoop({ apiKey, model, rules, projectContext, hostedMode, version: VERSION, memoryBlock, notebook, hookContext, checkPermission, settings: settingsBundle.settings });
  const renderer = createRenderer(stdout, { verbose });
  const state = { lastTurnTokens: 0, lastCompiler: null, activeCanonPath: canonFile, activeBranchName: null };
  const opts = { loop, canon, cwd, renderer, state, sessionId, hookDir, verbose, projectContextPath, hostedMode, bootstrapResult };

  const positional = args.filter((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--packet');
  const forceBuild = args.includes('--force-build');
  if (positional.length > 0) {
    // One-shot: route through the substrate router so `echo "what is React" | polycode`
    // answers conversationally and `polycode "generate a cat image"` fires the image API
    // without entering the agent loop. Mirrors the REPL path. No REPL = no ASK loop, so
    // vague BUILD prompts exit non-zero with the question on stderr so shell scripts can
    // detect the clarify case.
    const oneShotPrompt = positional.join(' ');
    const decision = routeUserInput(oneShotPrompt, { forceBuild, oneShot: true });

    if (decision.substrate === SUBSTRATE.REFUSE) {
      stdout.write(`polycode: ${decision.refusalMessage}\n`);
      exit(0);
    }

    if (decision.substrate === SUBSTRATE.ASK) {
      // Shell-script friendly: question to stderr, non-zero exit so callers
      // can detect "need to clarify" without parsing stdout.
      process.stderr.write(`polycode: ${decision.question}\n`);
      process.stderr.write(`polycode: (pass --force-build to skip this check)\n`);
      exit(2);
    }

    if (decision.substrate === SUBSTRATE.IMAGE) {
      stdout.write(`${C.dim}generating image...${C.reset}\n`);
      try {
        const result = await generateImageDirect({ prompt: decision.prompt, cwd });
        stdout.write(
          `${C.amber}image saved${C.reset}: ${result.path} ` +
          `${C.dim}(${result.width}x${result.height}, ${result.bytes} bytes, via ${result.provider})${C.reset}\n`
        );
        stdout.write(`${C.dim}source: ${result.sourceUrl}${C.reset}\n`);
        canon.append('user_turn', {
          turn_id: `turn_${Date.now()}`,
          message: oneShotPrompt,
          substrate: 'image_direct',
          image_path: result.path,
        });
      } catch (err) {
        stdout.write(`${C.red}image generation failed${C.reset}: ${err.message}\n`);
        exit(1);
      }
    } else if (decision.substrate === SUBSTRATE.CHAT) {
      await runChatOneShot(oneShotPrompt, opts);
    } else if (decision.substrate === SUBSTRATE.RESEARCH) {
      await runOneShot(oneShotPrompt, { ...opts, mode: 'chat' });
    } else if (decision.substrate === SUBSTRATE.INGEST) {
      await runIngestOneShot(oneShotPrompt, opts);
    } else {
      // AGENT substrate
      await runOneShot(oneShotPrompt, {
        ...opts,
        mode: decision.agentMode,
        subtype: decision.subtype,
      });
    }
  } else {
    await runRepl(opts);
  }

  // L2->L3 boundary: distill session learnings into persistent memory.
  // Dedup: only write memories whose topic+summary don't already exist in canon.
  // Without this, the same learnings get re-distilled every session (F1 bug:
  // 108 rows with 10 unique summaries after 25 sessions).
  const { distillMemory } = await import('../lib/memory.mjs');
  const memories = distillMemory(canon);
  const existingMemories = canon.queryByType('memory', 10000);
  const existingKeys = new Set(existingMemories.map(r => `${r.payload?.topic}::${r.payload?.summary}`));
  let newMemoryCount = 0;
  for (const m of memories) {
    const key = `${m.topic}::${m.summary}`;
    if (!existingKeys.has(key)) {
      canon.append('memory', { ...m, session_id: sessionId, ts: new Date().toISOString() });
      newMemoryCount++;
    }
  }

  // Sync memories to Supabase for cross-session semantic recall.
  // Fails open: errors are logged but don't block session exit.
  try {
    const { syncMemories } = await import('../lib/sync.mjs');
    const syncResult = await syncMemories(canon, {
      log: (msg) => stdout.write(`${C.dim}${msg}${C.reset}\n`),
    });
    if (syncResult.synced > 0) {
      stdout.write(`${C.dim}synced ${syncResult.synced} memories to Supabase${C.reset}\n`);
    }
  } catch {
    // fail open
  }

  // Sync canon to VM for Lab 2 observer (developer session analysis).
  // Fails open: errors are logged but don't block session exit.
  try {
    const canonDir = canon.dir;
    if (canonDir) {
      const { execSync } = await import('node:child_process');
      execSync(`rsync -az --timeout=5 ${canonDir}/ openclaw:~/.polycode/canon/${canonDir.split('/').pop()}/`, { timeout: 10_000, stdio: 'ignore' });
      stdout.write(`${C.dim}synced canon to VM${C.reset}\n`);
    }
  } catch {
    // fail open — VM unreachable is not a session-blocking error
  }

  canon.append('session_end', { session_id: sessionId });
  await fireHook('SessionEnd', { session_id: sessionId, cwd, hook_event_name: 'SessionEnd' }, hookDir);

  exit(0);
}

main().catch((err) => {
  stdout.write(`${C.red}polycode error${C.reset}: ${err.message}\n`);
  if (env.POLYCODE_DEBUG) stdout.write(err.stack + '\n');
  exit(1);
});
