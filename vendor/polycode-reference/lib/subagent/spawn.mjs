// lib/subagent/spawn.mjs
// Subagent dispatcher. Spawns a nested AgenticLoop with a constrained
// config, a fresh scoped canon file, and optional filesystem isolation via
// a git worktree. The loop runs until `task_done` or a turn-count limit,
// then returns a structured result so the parent only has to absorb the
// outcome (not every child row) into its own canon.
//
// The dispatcher is testable offline by passing a `loopFactory` option.
// The default factory creates a real AgenticLoop, which requires GROQ
// access. Tests inject a stub factory that simulates the loop without
// network I/O — the canon write path, worktree lifecycle, and hash chain
// are all exercised without touching any model provider.

import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { createCanon } from '../canon.mjs';
import { fireHook } from '../hooks.mjs';
import {
  createWorktree,
  removeWorktree,
  hasUncommittedChanges,
  sanitizeName,
} from './isolation.mjs';
import { appendSubagentTurn, hashCanonFile } from './canon-chain.mjs';

const DEFAULT_MAX_TURNS = 20;
const SUBAGENT_CANON_DIR = '.polycode/subagent-canons';

/**
 * Short hash of (name + ISO timestamp + random) used to disambiguate
 * concurrent dispatches of the same subagent name.
 */
function shortHash() {
  const seed = `${process.pid}-${Date.now()}-${Math.random()}`;
  return createHash('sha256').update(seed).digest('hex').slice(0, 8);
}

/**
 * Resolve the memory directory for a given memory scope.
 *
 * @param {'user'|'project'|'local'} scope
 * @param {string} repoRoot
 * @returns {string|null}
 */
function memoryDirFor(scope, repoRoot) {
  if (scope === 'user') return join(homedir(), '.polycode', 'memory');
  if (scope === 'project') return join(repoRoot, '.polycode', 'memory');
  return null; // 'local' — fresh, no memory loaded
}

/**
 * Read and concatenate memory entries from a directory if it exists.
 * Returns empty string on any error (memory load failures must not block a
 * subagent — loading memory is a best-effort affordance).
 *
 * @param {string|null} dir
 * @returns {Promise<string>}
 */
async function loadMemoryBlock(dir) {
  if (!dir) return '';
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) return '';
    const entries = await fs.readdir(dir);
    const parts = [];
    for (const name of entries) {
      if (!name.endsWith('.md') && !name.endsWith('.txt')) continue;
      try {
        const content = await fs.readFile(join(dir, name), 'utf8');
        parts.push(`[${name}] ${content.trim()}`);
      } catch {
        // ignore unreadable files
      }
    }
    return parts.join('\n\n');
  } catch {
    return '';
  }
}

/**
 * Default loop factory. Lazily imports AgenticLoop to avoid circular import
 * penalties when this module is loaded in a test harness that never
 * actually dispatches.
 */
async function defaultLoopFactory(config) {
  const { AgenticLoop } = await import('../agentic.mjs');
  return new AgenticLoop(config);
}

/**
 * Dispatch a subagent. Runs the full lifecycle:
 *   1. Optional worktree creation under `.polycode/worktrees/<name>/`.
 *   2. Scoped canon file under `.polycode/subagent-canons/<name>-<sha>.jsonl`.
 *   3. Spawn a new AgenticLoop scoped to that canon.
 *   4. Run until `task_done` or `maxTurns`.
 *   5. Compute child canon SHA, append `subagent_turn` row to parent canon.
 *   6. Cleanup: remove worktree if success AND no changes; keep + warn otherwise.
 *   7. Fire `SubagentStart` / `SubagentStop` hook events.
 *
 * @param {string} name - subagent name (will be sanitized)
 * @param {object} opts
 * @param {string} opts.prompt - the task (what the subagent should do)
 * @param {object} opts.parentCanon - parent canon instance (for chaining)
 * @param {string} [opts.cwd=process.cwd()] - parent's working directory
 * @param {'worktree'|'none'} [opts.isolation='none']
 * @param {'user'|'project'|'local'} [opts.memory='local']
 * @param {string} [opts.initialPrompt] - optional extra priming prompt
 *   injected into the subagent's context alongside `prompt`. Used when the
 *   parent has extra context it wants the subagent to operate under.
 * @param {number} [opts.maxTurns=20]
 * @param {string} [opts.model] - override default model for this subagent
 * @param {string} [opts.apiKey] - parent passes through its Groq key (or
 *   hosted mode kicks in)
 * @param {string} [opts.sessionId] - parent's session id, for hook payloads
 * @param {string} [opts.hookDir]
 * @param {boolean} [opts.hostedMode]
 * @param {string} [opts.version]
 * @param {string} [opts.parentIntentId] - for cross-ref in the subagent_turn row
 * @param {string} [opts.parentTurnId]
 * @param {Function} [opts.loopFactory] - DI for testing; see module docstring
 * @param {Function} [opts.onEvent] - event sink for the child loop
 * @returns {Promise<{
 *   status: 'done'|'failed'|'timeout',
 *   summary: string,
 *   turnsUsed: number,
 *   canonRef: { file: string, sha256: string },
 *   worktree: { path: string, kept: boolean, reason?: string } | null,
 *   subagentTurnRow: object,
 * }>}
 */
export async function dispatchSubagent(name, {
  prompt,
  parentCanon,
  cwd = process.cwd(),
  isolation = 'none',
  memory = 'local',
  initialPrompt = '',
  maxTurns = DEFAULT_MAX_TURNS,
  model,
  apiKey,
  sessionId,
  hookDir,
  hostedMode,
  version,
  parentIntentId,
  parentTurnId,
  loopFactory,
  onEvent,
} = {}) {
  if (!parentCanon || typeof parentCanon.append !== 'function') {
    throw new Error('dispatchSubagent requires a parentCanon instance');
  }
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('dispatchSubagent requires a non-empty prompt');
  }

  const safeName = sanitizeName(name);
  const factory = loopFactory || defaultLoopFactory;
  const emit = typeof onEvent === 'function' ? onEvent : () => {};

  // Worktree setup (optional). Failure to create a worktree is fatal —
  // the caller asked for isolation, so falling back to shared cwd would
  // violate the contract. Emit a clear reason and short-circuit.
  let worktreeInfo = null;
  if (isolation === 'worktree') {
    try {
      worktreeInfo = await createWorktree(safeName, { repoRoot: cwd });
    } catch (err) {
      const reason = err?.message || String(err);
      const failRow = appendSubagentTurn(parentCanon, {
        name: safeName,
        prompt,
        childCanonFile: '(worktree-setup-failed)',
        status: 'failed',
        summary: `worktree setup failed: ${reason}`,
        turnsUsed: 0,
        isolation: 'worktree',
        memory,
        worktreePath: null,
        intentId: parentIntentId,
        turnId: parentTurnId,
      });
      return {
        status: 'failed',
        summary: `worktree setup failed: ${reason}`,
        turnsUsed: 0,
        canonRef: { file: null, sha256: '0'.repeat(64) },
        worktree: null,
        subagentTurnRow: failRow,
      };
    }
  }

  // Scoped canon file. Path is always relative to the repo root (parent
  // cwd) regardless of worktree — the subagent's canon is an audit artifact
  // of the parent's session, not of the child worktree.
  const canonDirAbs = resolve(cwd, SUBAGENT_CANON_DIR);
  await fs.mkdir(canonDirAbs, { recursive: true });
  const childCanonFile = join(canonDirAbs, `${safeName}-${shortHash()}.jsonl`);
  const childCanon = createCanon(childCanonFile);

  // Subagent's working directory. Worktree isolates the filesystem;
  // otherwise the child shares the parent cwd.
  const childCwd = worktreeInfo ? worktreeInfo.path : cwd;

  // Memory scoping.
  const memoryDir = memoryDirFor(memory, cwd);
  const memoryBlock = await loadMemoryBlock(memoryDir);

  // Fire SubagentStart. Handlers may enrich context, but we do not block
  // on their decision — subagent dispatch is a cooperative affordance.
  try {
    await fireHook('SubagentStart', {
      agentName: safeName,
      input: prompt,
      session_id: sessionId,
      cwd: childCwd,
      hook_event_name: 'SubagentStart',
      ts: new Date().toISOString(),
    }, hookDir);
  } catch {
    // best-effort; never block the dispatch on a hook error
  }

  // Seed child canon with a session_start + user_intent row so its chain
  // is self-contained and replayable.
  childCanon.append('session_start', {
    session_id: `${sessionId || 'subagent'}-${safeName}-${shortHash()}`,
    cwd: childCwd,
    subagent_of: parentTurnId || null,
    subagent_name: safeName,
  });

  // Build the effective prompt. If the parent passed initialPrompt, it's
  // folded in as prior context.
  const effectivePrompt = initialPrompt
    ? `${initialPrompt.trim()}\n\n---\n\n${prompt.trim()}`
    : prompt.trim();

  // Construct the child loop via the injected factory so tests can stub
  // out the Groq-dependent path.
  const loop = await factory({
    apiKey,
    model,
    rules: {},
    projectContext: '',
    hostedMode,
    version: version || 'subagent',
    memoryBlock,
    notebook: '',
    hookContext: '',
  });

  // Run the child loop. The factory returns an object that implements
  // runTurn({ canon, userMessage, cwd, onEvent, maxIterations }) — real
  // AgenticLoop has this signature; test stubs match it.
  let childResult;
  let status = 'done';
  let summary = '';
  let turnsUsed = 0;
  try {
    childResult = await loop.runTurn({
      canon: childCanon,
      userMessage: effectivePrompt,
      cwd: childCwd,
      onEvent: emit,
      maxIterations: maxTurns,
      mode: 'build',
    });
    summary = childResult?.finalMessage || '';
    turnsUsed = childResult?.iterations || 0;
    // Timeout detection: loop hit the iteration cap without emitting a
    // task_done commitment. A successful task_done always emits a final
    // message; missing finalMessage plus iterations===maxTurns is our
    // canonical signal.
    if (turnsUsed >= maxTurns && !hasTaskDone(childCanon)) {
      status = 'timeout';
      if (!summary) {
        summary = `subagent ${safeName} hit the ${maxTurns}-turn limit without completing`;
      }
    }
  } catch (err) {
    status = 'failed';
    summary = `subagent ${safeName} threw: ${err?.message || String(err)}`;
    turnsUsed = 0;
  }

  // Fire SubagentStop. Payload includes the summary so downstream hooks
  // can ingest it (telemetry, notifications, etc.).
  try {
    await fireHook('SubagentStop', {
      agentName: safeName,
      output: summary,
      status,
      turns_used: turnsUsed,
      session_id: sessionId,
      cwd: childCwd,
      hook_event_name: 'SubagentStop',
      ts: new Date().toISOString(),
    }, hookDir);
  } catch {
    // best-effort
  }

  // Worktree cleanup. Success + clean = auto-remove. Anything else = keep.
  let worktreeReport = null;
  if (worktreeInfo) {
    const dirty = await hasUncommittedChanges(worktreeInfo.path);
    if (status === 'done' && !dirty) {
      const removeRes = await removeWorktree(safeName, { repoRoot: cwd });
      worktreeReport = {
        path: worktreeInfo.path,
        kept: !removeRes.removed,
        reason: removeRes.removed ? undefined : removeRes.reason,
      };
    } else {
      worktreeReport = {
        path: worktreeInfo.path,
        kept: true,
        reason: status !== 'done'
          ? `subagent status: ${status} (worktree preserved for inspection)`
          : 'worktree has uncommitted changes (preserved for review)',
      };
    }
  }

  // Parent canon absorbs a subagent_turn row that references the child
  // canon's SHA. The SHA is computed from the file AFTER the child loop
  // has finished writing to it, so it captures the full audit trail.
  const childSha = hashCanonFile(childCanonFile);
  const subagentTurnRow = appendSubagentTurn(parentCanon, {
    name: safeName,
    prompt,
    childCanonFile,
    status,
    summary,
    turnsUsed,
    isolation: worktreeInfo ? 'worktree' : 'none',
    memory,
    worktreePath: worktreeInfo ? worktreeInfo.path : null,
    intentId: parentIntentId,
    turnId: parentTurnId,
  });

  return {
    status,
    summary,
    turnsUsed,
    canonRef: { file: childCanonFile, sha256: childSha },
    worktree: worktreeReport,
    subagentTurnRow,
  };
}

/**
 * Did the child canon record a task_done commitment? Used to discriminate
 * timeout (hit maxTurns without task_done) from natural completion.
 *
 * @param {object} canon
 * @returns {boolean}
 */
function hasTaskDone(canon) {
  try {
    const commits = canon.queryByType('witnessed_commitment', 10000);
    return commits.some((r) => r.payload?.tool_name === 'task_done');
  } catch {
    return false;
  }
}
