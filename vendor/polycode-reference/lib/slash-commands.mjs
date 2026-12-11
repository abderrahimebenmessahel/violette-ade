// lib/slash-commands.mjs
// Slash command dispatcher for the interactive REPL. Each command is a pure
// function over (canon, args, state, stdout). The dispatcher returns either
// {continue: true} or {exit: true}.

import { C } from './repl-ui.mjs';
import { rotateIntent } from '../packages/core/src/canon/intent.mjs';
import { runInteractiveKeyFlow, PROVIDERS, getProviderById } from './key-store.mjs';
import { syncMemories } from './sync.mjs';
import { bootstrap, ensureProjectContext } from './bootstrap.mjs';
import { auditSession } from '../packages/core/src/learning/self-lessons.mjs';
import { findTurnById, snapshotAt, formatSnapshot } from '../packages/core/src/canon/replay.mjs';
import { rewindToTurn, listHistorical, formatHistorical, getHeadMarker } from '../packages/core/src/canon/rewind.mjs';
import {
  createBranch,
  listBranches,
  switchBranch,
  mergeBranch,
  formatBranchList,
  resolveBranchPath,
} from '../packages/core/src/canon/branch.mjs';
import { exportCanon, importCanon, verifyPolycanon } from '../packages/core/src/canon/export.mjs';
import { loadSkills, invokeSkill, watchSkills } from './skills/index.mjs';

export const SLASH_HELP = `
${C.bold}polycode commands${C.reset}
  /help                       Show this help
  /help advanced              Show every discovered skill (hidden by default)
  /bootstrap                  Run bootstrap in this folder — creates POLYCODE.md if missing and reports current agent level
  /audit                      Scan this session's canon for recurring failure patterns → lessons in ~/.polycode/notebook.md
  /mode                       Show current turn mode + permission mode; /mode chat|build toggles turn mode; /mode <name> sets permission (default, acceptEdits, plan, auto, dontAsk, bypassPermissions). Shift+Tab cycles.
  /go                         Execute the most recent plan emitted under /mode plan
  /key [provider]             Save an API key (Groq, Anthropic, OpenAI). Input is masked.
  /log                        Show session log path, row count, and last hash
  /memory                     Show persistent memory and session learnings
  /remember <text>            Save a personal memory (persists across sessions)
  /sync                       Sync memories to Supabase for cross-session recall
  /replay <turn_id>           Snapshot any past turn — user msg, agent response, tool calls, VFS state. Accepts a prefix (>=4 chars). Use /log to find turn ids.
  /replay <n>                 Print the last N session log rows (numeric arg — legacy mode)
  /replay <turn_id> --rewind  Rewind HEAD to that turn so the next turn continues from that state (appends head_marker)
  /branch <turn_id> [name]    Fork a parallel session from that turn into ./branches/<name>-<parentSha>.jsonl
  /branches                   List parallel branches in this scope
  /switch <branch>            Switch the active canon to a branch (next turn writes to it)
  /merge <branch>             Import a branch's turns into the current canon as imported_turn events
  /export [name]              Export this session's canon (+ VFS) to <name>.polycanon in cwd
  /import <file.polycanon>    Verify and import a .polycanon into ~/.polycode/canon/imports (does not switch)
  /verify                     Verify session log SHA-256 chain integrity
  /intent                     Show the active intent
  /intent <text>              Set a new active intent
  /clear                      Clear the screen (session log is untouched)
  /exit, /quit                Leave polycode
`;

// ── Skill registry (live-reloaded) ─────────────────────────────────
// Skills live in ~/.polycode/skills, ./.polycode/skills, and the
// bundled lib/skills/bundled directory. They're NOT listed in
// SLASH_HELP by default — per POLYCODE_V2_APP.md §10 the visible
// surface is the 5 built-in commands. Skills still dispatch when
// typed, and `/help advanced` enumerates them.

let SKILL_REGISTRY = null;
let SKILL_WATCHER = null;
let SKILL_REGISTRY_CWD = null;

function ensureSkillRegistry(cwd) {
  if (SKILL_REGISTRY && SKILL_REGISTRY_CWD === cwd) return SKILL_REGISTRY;
  if (SKILL_WATCHER) {
    try { SKILL_WATCHER(); } catch { /* ignore */ }
    SKILL_WATCHER = null;
  }
  SKILL_REGISTRY = loadSkills(cwd);
  SKILL_REGISTRY_CWD = cwd;
  try {
    SKILL_WATCHER = watchSkills(cwd, (next) => { SKILL_REGISTRY = next; });
  } catch { /* watch best-effort */ }
  return SKILL_REGISTRY;
}

/** Reset the cached registry (test hook). */
export function resetSkillRegistry() {
  if (SKILL_WATCHER) {
    try { SKILL_WATCHER(); } catch { /* ignore */ }
    SKILL_WATCHER = null;
  }
  SKILL_REGISTRY = null;
  SKILL_REGISTRY_CWD = null;
}

/** Force a reload of the skill registry from disk. */
export function reloadSkillRegistry(cwd) {
  const target = cwd || SKILL_REGISTRY_CWD || process.cwd();
  SKILL_REGISTRY = loadSkills(target);
  SKILL_REGISTRY_CWD = target;
  return SKILL_REGISTRY;
}

/** Tests call this to invoke a skill without going through the REPL. */
export function tryInvokeSkill(name, args, ctx = {}) {
  const reg = ensureSkillRegistry(ctx.cwd || process.cwd());
  return invokeSkill(reg, name, args, ctx);
}

export async function dispatchSlash(line, { canon, state, stdout, loop }) {
  // Single stdin owner principle: no readline instance is passed in. Slash
  // commands that need masked input fall through to the raw-mode helper
  // in lib/key-store.mjs.
  const [cmd, ...rest] = line.slice(1).split(/\s+/);
  const args = rest.join(' ').trim();

  switch (cmd) {
    case 'help': {
      if (args === 'advanced' || args === 'all' || args === 'skills') {
        stdout.write(SLASH_HELP + '\n');
        const reg = ensureSkillRegistry(state?.cwd || process.cwd());
        const all = Array.from(reg.byName.values())
          .filter((s) => s.user_invocable !== false)
          .sort((a, b) => a.name.localeCompare(b.name));
        if (all.length === 0) {
          stdout.write(`${C.dim}no skills discovered in ~/.polycode/skills, ./.polycode/skills, or bundled${C.reset}\n\n`);
        } else {
          stdout.write(`${C.bold}discovered skills${C.reset} ${C.dim}(${all.length}, type /<name> to invoke)${C.reset}\n`);
          for (const s of all) {
            const src = s.source.padEnd(8);
            const name = `/${s.name}`.padEnd(20);
            const desc = (s.description || '').slice(0, 80);
            stdout.write(`  ${C.dim}[${src}]${C.reset} ${C.amber}${name}${C.reset} ${desc}\n`);
          }
          stdout.write('\n');
        }
        return { continue: true };
      }
      stdout.write(SLASH_HELP + '\n');
      return { continue: true };
    }

    case 'audit': {
      // Manual trigger for the L5 self-evolution loop. Scans this
      // session's canon for recurring failure patterns, writes one-line
      // lessons to ~/.polycode/notebook.md. Dry-run first so user sees
      // what would land before committing. Pass --write to actually write.
      const dryRun = !args.includes('--write');
      const result = auditSession(canon, { dryRun });
      stdout.write(`${C.bold}${C.amber}session audit${C.reset} ${C.dim}(${result.patterns?.size || 0} patterns tracked)${C.reset}\n`);
      if ((result.lessons || []).length === 0) {
        stdout.write(`  ${C.dim}no recurring failure patterns (need 2+ hits to promote)${C.reset}\n\n`);
        return { continue: true };
      }
      stdout.write(`  ${C.bold}${result.lessons.length} lesson(s) ${dryRun ? 'would be written' : 'written'} to ~/.polycode/notebook.md:${C.reset}\n`);
      for (const l of result.lessons) stdout.write(`  ${l}\n`);
      if (dryRun) {
        stdout.write(`\n  ${C.dim}type /audit --write to persist these lessons.${C.reset}\n\n`);
      } else {
        stdout.write(`\n  ${C.dim}added ${result.added} new lesson(s) (total ${result.total}). Next session loads them automatically.${C.reset}\n\n`);
      }
      return { continue: true };
    }

    case 'bootstrap': {
      // Deterministic self-setup. Runs the same bootstrap() that fires on
      // startup but reports what it did. Auto-creates POLYCODE.md in the
      // current folder if missing. Users hit this when they start polycode
      // in a new folder and want to know what's required to reach level 3
      // (the agent itself is taught via notebook.md that level 3 = rules +
      // notebook + project context + inference working).
      const cwd = state.cwd || process.cwd();
      const result = bootstrap(cwd);
      stdout.write(`${C.bold}${C.amber}polycode bootstrap${C.reset}\n`);
      if (result.actions.length > 0) {
        for (const a of result.actions) {
          stdout.write(`  ${C.amber}+${C.reset} ${a}\n`);
        }
      } else {
        stdout.write(`  ${C.dim}already set up, nothing to create${C.reset}\n`);
      }
      if (result.errors.length > 0) {
        for (const e of result.errors) {
          stdout.write(`  ${C.red}!${C.reset} ${e}\n`);
        }
      }
      const r = result.readiness;
      const LEVEL_LABELS = ['none', 'equipped', 'project-aware', 'full'];
      stdout.write(`\n  ${C.bold}agent level${C.reset} ${C.amber}${r.level}/3${C.reset} ${C.dim}(${LEVEL_LABELS[r.level]}, tier: ${r.tier})${C.reset}\n`);
      if (r.missing.length > 0) {
        stdout.write(`  ${C.dim}missing: ${r.missing.join(', ')}${C.reset}\n`);
      } else {
        stdout.write(`  ${C.dim}fully equipped.${C.reset}\n`);
      }
      stdout.write('\n');
      return { continue: true };
    }

    case 'key':
    case 'login': {
      const providerHint = args || null;
      if (providerHint && !getProviderById(providerHint)) {
        stdout.write(`${C.red}unknown provider${C.reset}: ${providerHint}. Known: ${PROVIDERS.map((p) => p.id).join(', ')}\n`);
        return { continue: true };
      }
      stdout.write(`${C.dim}Your key will be saved locally to ~/.polycode/secrets.env (chmod 600) and never sent to the model.${C.reset}\n`);
      const result = await runInteractiveKeyFlow({ providerHint, stdout });
      if (!result.ok) {
        if (result.reason === 'cancelled') {
          stdout.write(`${C.dim}cancelled${C.reset}\n`);
        } else {
          stdout.write(`${C.red}error${C.reset}: ${result.reason}\n`);
        }
        return { continue: true };
      }
      stdout.write(`${C.amber}saved${C.reset}: ${result.provider.name} key (${result.provider.envVar})\n`);
      // Hot-swap the live loop: if the saved key is for the current provider
      // (Groq), flip out of hosted mode so the next turn goes direct to the
      // provider. Other providers just land in env for next compile.
      if (loop && result.provider.id === 'groq') {
        loop.apiKey = process.env[result.provider.envVar];
        loop.hostedMode = false;
        stdout.write(`${C.dim}switched this session from hosted tier to direct Groq. Unlimited use.${C.reset}\n`);
      }
      return { continue: true };
    }

    case 'log':
    case 'history':
    case 'canon': {
      stdout.write(`${C.amber}session log${C.reset}: ${canon.size()} rows, last ${canon.lastHash().slice(0, 16)}...\n`);
      stdout.write(`${C.dim}path: ${canon.path}${C.reset}\n`);
      return { continue: true };
    }

    case 'memory': {
      // Show persistent memory from prior sessions
      const memoryRows = canon.queryByType('memory', 50);
      if (memoryRows.length > 0) {
        stdout.write(`${C.amber}PERSISTENT MEMORY${C.reset} (${memoryRows.length} items):\n`);
        for (const row of memoryRows) {
          const p = row.payload || {};
          const topic = p.topic || 'general';
          const summary = String(p.summary || '').slice(0, 120);
          stdout.write(`  ${C.amber}[${topic}]${C.reset} ${summary}\n`);
        }
      } else {
        stdout.write(`${C.dim}No persistent memory from prior sessions${C.reset}\n`);
      }

      // Show session learnings from current session
      const learningRows = canon.queryByType('learning', 50);
      const sessionStarts = canon.queryByType('session_start', 2);
      const sessionIdx = sessionStarts.length > 0 ? sessionStarts[sessionStarts.length - 1].row_index : 0;
      const currentLearnings = learningRows.filter(r => r.row_index > sessionIdx);
      if (currentLearnings.length > 0) {
        stdout.write(`\n${C.amber}SESSION LEARNINGS${C.reset} (${currentLearnings.length} items):\n`);
        for (const row of currentLearnings) {
          const p = row.payload || {};
          const files = (p.files_touched || []).slice(0, 3).join(', ');
          const summary = String(p.summary || '').slice(0, 120);
          stdout.write(`  ${files ? `${C.amber}[${files}]${C.reset} ` : ''}${summary}\n`);
        }
      } else {
        stdout.write(`\n${C.dim}No learnings from this session yet${C.reset}\n`);
      }
      return { continue: true };
    }

    case 'remember': {
      if (!args) {
        stdout.write(`${C.dim}Usage: /remember <text> — saves a personal memory that persists across sessions${C.reset}\n`);
        return { continue: true };
      }
      canon.append('memory', {
        topic: 'user',
        kind: 'preference',
        summary: args.slice(0, 280),
        source: 'user',
        grounded_in_turns: 0,
        total_verified: 0,
        ts: new Date().toISOString(),
      });
      stdout.write(`${C.amber}remembered${C.reset}: ${args.slice(0, 80)}${args.length > 80 ? '...' : ''}\n`);
      return { continue: true };
    }

    case 'sync': {
      stdout.write(`${C.dim}syncing memories to Supabase...${C.reset}\n`);
      try {
        const r = await syncMemories(canon, {
          log: (msg) => stdout.write(`${C.dim}${msg}${C.reset}\n`),
          dryRun: args === '--dry-run',
        });
        if (r.synced > 0) {
          stdout.write(`${C.amber}synced${C.reset}: ${r.synced} memories pushed to Supabase\n`);
        }
        if (r.errors > 0) {
          stdout.write(`${C.red}errors${C.reset}: ${r.errors}\n`);
        }
      } catch (err) {
        stdout.write(`${C.red}sync failed${C.reset}: ${err.message}\n`);
      }
      return { continue: true };
    }

    case 'intent': {
      if (!args) {
        const cur = canon.activeIntent();
        if (cur) stdout.write(`${C.amber}active intent${C.reset}: ${cur.payload.text}\n`);
        else stdout.write(`${C.dim}no active intent${C.reset}\n`);
        return { continue: true };
      }
      const row = rotateIntent(canon, args);
      stdout.write(`${C.amber}intent set${C.reset}: ${row.payload.intent_id}\n`);
      return { continue: true };
    }

    case 'replay': {
      // Phase 1 of the v2.0 north star (Git for your agent turns). When
      // the arg is a turn-id-or-prefix, reconstruct the state of the
      // world as of that turn: user msg, agent response, tool calls,
      // VFS state rebuilt by walking canon's file events forward. When
      // the arg is numeric, preserve the v1.3 behavior (print the last
      // N rows) so muscle memory still works. Empty arg prints usage.
      //
      // Phase 2 extension: when `--rewind` follows the prefix, we don't
      // just snapshot — we append a head_marker row and flag every
      // subsequent user_turn as orphaned. The next real turn in this
      // session picks up from the reconstructed state at the target.
      if (!args) {
        stdout.write(`${C.dim}usage: /replay <turn_id_prefix>          —  snapshot any past turn (prefix >= 4 chars)${C.reset}\n`);
        stdout.write(`${C.dim}       /replay <turn_id_prefix> --rewind —  rewind HEAD and continue from that state${C.reset}\n`);
        stdout.write(`${C.dim}       /replay <n>                       —  print the last N session log rows${C.reset}\n`);
        stdout.write(`${C.dim}       use /log to see recent turn ids${C.reset}\n`);
        return { continue: true };
      }

      // Parse --rewind off the tail. Everything else is the prefix.
      const parts = args.split(/\s+/);
      const rewindFlag = parts.includes('--rewind');
      const prefix = parts.filter((p) => p !== '--rewind').join(' ').trim();

      // Numeric-only arg → legacy row tail. Anything with a letter / dash
      // / underscore goes through the snapshot path.
      if (!rewindFlag && /^\d+$/.test(prefix)) {
        const n = Math.max(1, Number(prefix));
        const rows = canon.tail(n);
        for (const r of rows) {
          const kind = r.type.padEnd(22);
          const snippet = JSON.stringify(r.payload).slice(0, 140);
          stdout.write(`${C.dim}#${r.row_index} ${kind} ${snippet}${C.reset}\n`);
        }
        return { continue: true };
      }

      if (prefix.length < 4) {
        stdout.write(`${C.red}prefix too short${C.reset}: give at least 4 chars of the turn_id. Run /log to see recent turn ids.\n`);
        return { continue: true };
      }

      const rowIndex = findTurnById(canon, prefix);
      if (rowIndex == null) {
        stdout.write(`${C.red}no turn matches prefix${C.reset} ${prefix}. Try /log for recent turn ids.\n`);
        return { continue: true };
      }

      const snap = snapshotAt(canon, rowIndex);
      if (!snap) {
        stdout.write(`${C.red}snapshot failed${C.reset}: row ${rowIndex} did not yield a turn.\n`);
        return { continue: true };
      }

      if (rewindFlag) {
        // Append head_marker + orphaned_turn rows and update session pointer
        // so the next turn builds on the reconstructed state. Bin/polycode
        // reads state.rewindAnchor before each turn and passes it to the
        // agent loop as the VFS / unresolved starting point.
        let rewindResult;
        try {
          rewindResult = rewindToTurn(canon, prefix);
        } catch (err) {
          stdout.write(`${C.red}rewind failed${C.reset}: ${err.message}\n`);
          return { continue: true };
        }
        if (state) {
          state.rewindAnchor = {
            row_index: rewindResult.new_head_row_index,
            target_turn_id: rewindResult.target_turn_id,
          };
        }
        stdout.write(
          `${C.amber}rewound${C.reset} to row ${rewindResult.new_head_row_index}` +
          (rewindResult.target_turn_id ? ` (turn ${rewindResult.target_turn_id})` : '') +
          `. ${rewindResult.orphaned_count} subsequent turn${rewindResult.orphaned_count === 1 ? '' : 's'} flagged orphaned.\n`
        );
        stdout.write(`${C.dim}next turn will continue from the reconstructed state at this anchor.${C.reset}\n`);
        return { continue: true };
      }

      const text = formatSnapshot(snap);
      // Highlight the turn header line in amber so it reads visually in the REPL.
      const colored = text.replace(/^-- Turn (.+?) --$/m, `${C.bold}${C.amber}-- Turn $1 --${C.reset}`);
      stdout.write(colored);
      return { continue: true };
    }

    case 'branch': {
      // Fork a parallel session from a past turn. New canon file lives at
      // <scopeDir>/branches/<name>-<parentSha>.jsonl with its own
      // independent hash chain. First row is branch_from with the parent
      // pointer.
      if (!args) {
        stdout.write(`${C.dim}usage: /branch <turn_id_prefix> [name]  —  fork a parallel session from that turn${C.reset}\n`);
        stdout.write(`${C.dim}       default name is branch-<NN>; supply your own to label it.${C.reset}\n`);
        return { continue: true };
      }
      const parts = args.split(/\s+/);
      const prefix = parts[0];
      const name = parts.slice(1).join(' ').trim() || null;
      if (!prefix || prefix.length < 4) {
        stdout.write(`${C.red}prefix too short${C.reset}: give at least 4 chars of the turn_id.\n`);
        return { continue: true };
      }
      try {
        const result = createBranch(canon, prefix, name);
        stdout.write(`${C.amber}branched${C.reset} ${result.branchName} from turn ${result.parentTurnId || '(unknown)'} row ${result.parentTurnIdx}\n`);
        stdout.write(`${C.dim}path: ${result.branchPath}${C.reset}\n`);
        stdout.write(`${C.dim}parent sha: ${result.parentSha}${C.reset}\n`);
        stdout.write(`${C.dim}type /switch ${result.branchName} to move the active canon to this branch.${C.reset}\n`);
      } catch (err) {
        stdout.write(`${C.red}branch failed${C.reset}: ${err.message}\n`);
      }
      return { continue: true };
    }

    case 'branches': {
      if (!canon.dir) {
        stdout.write(`${C.red}no scope directory${C.reset}: this canon does not expose .dir\n`);
        return { continue: true };
      }
      const branches = listBranches(canon.dir);
      stdout.write(formatBranchList(branches));
      return { continue: true };
    }

    case 'switch': {
      if (!args) {
        stdout.write(`${C.dim}usage: /switch <branch>  —  swap the active canon to this branch${C.reset}\n`);
        return { continue: true };
      }
      if (!canon.dir) {
        stdout.write(`${C.red}no scope directory${C.reset}: cannot resolve branch path\n`);
        return { continue: true };
      }
      const path = resolveBranchPath(canon.dir, args);
      if (!path) {
        stdout.write(`${C.red}no branch matches${C.reset} ${args}. Run /branches to see the list.\n`);
        return { continue: true };
      }
      // Tell the REPL to swap its canon pointer. The REPL owns the actual
      // AgenticLoop binding; we just set a flag on state so bin/polycode
      // can pick it up on the next prompt cycle.
      if (state) {
        state.switchToCanonPath = path;
        state.switchToBranchName = args;
      }
      stdout.write(`${C.amber}switched${C.reset} to branch ${args}\n`);
      stdout.write(`${C.dim}path: ${path}${C.reset}\n`);
      stdout.write(`${C.dim}next turn will write to this canon.${C.reset}\n`);
      return { continue: true };
    }

    case 'merge': {
      if (!args) {
        stdout.write(`${C.dim}usage: /merge <branch>  —  import a branch's turns into the current canon${C.reset}\n`);
        return { continue: true };
      }
      if (!canon.dir) {
        stdout.write(`${C.red}no scope directory${C.reset}: cannot resolve branch path\n`);
        return { continue: true };
      }
      try {
        const result = mergeBranch(canon, canon.dir, args);
        stdout.write(`${C.amber}merged${C.reset} ${args}: imported ${result.imported} turn${result.imported === 1 ? '' : 's'} as imported_turn events.\n`);
        stdout.write(`${C.dim}source: ${result.branchPath}${C.reset}\n`);
      } catch (err) {
        stdout.write(`${C.red}merge failed${C.reset}: ${err.message}\n`);
      }
      return { continue: true };
    }

    case 'export': {
      // L5 portable session bundle. Writes <name>.polycanon in cwd;
      // contains the canon rows, a reconstructed VFS snapshot, and a
      // SHA-256 chain proof so another user can /import + /replay it.
      try {
        const name = args || ('session-' + new Date().toISOString().slice(0, 10));
        const result = exportCanon(canon.path, {
          name,
          includeVfsSnapshot: true,
          targetDir: state?.cwd || process.cwd(),
        });
        const kb = (result.size_bytes / 1024).toFixed(1);
        stdout.write(`${C.amber}exported${C.reset}: ${result.path} ${C.dim}(${kb} KB, ${result.manifest.turn_count} turn(s))${C.reset}\n`);
        stdout.write(`${C.dim}sha256: ${result.sha256.slice(0, 16)}...  last_turn: ${(result.manifest.last_turn_id || '(none)').slice(0, 24)}${C.reset}\n`);
      } catch (err) {
        stdout.write(`${C.red}export failed${C.reset}: ${err.message}\n`);
      }
      return { continue: true };
    }

    case 'import': {
      if (!args) {
        stdout.write(`${C.dim}usage: /import <file.polycanon>${C.reset}\n`);
        return { continue: true };
      }
      try {
        const srcPath = args.startsWith('~/') ? (process.env.HOME || '') + args.slice(1) : args;
        const verification = verifyPolycanon(srcPath);
        if (!verification.valid) {
          stdout.write(`${C.red}chain verification failed${C.reset}: ${verification.reason}\n`);
          return { continue: true };
        }
        const result = importCanon(srcPath, { verify: true });
        stdout.write(`${C.amber}imported${C.reset}: ${result.canon_path}\n`);
        stdout.write(`${C.dim}turns: ${result.manifest.turn_count}, author: ${result.manifest.author || '(none)'}, tags: ${(result.manifest.tags || []).join(',') || '(none)'}${C.reset}\n`);
        stdout.write(`${C.dim}use /replay <turn_id_prefix> on the imported canon via the switch flow when phase 5A lands.${C.reset}\n`);
      } catch (err) {
        stdout.write(`${C.red}import failed${C.reset}: ${err.message}\n`);
      }
      return { continue: true };
    }

    case 'verify': {
      const r = canon.verify();
      if (r.valid) {
        stdout.write(`${C.amber}session log verified${C.reset}: ${r.rows} rows, last ${r.last_hash.slice(0, 16)}...\n`);
      } else {
        stdout.write(`${C.red}session log broken${C.reset}: ${r.reason}\n`);
      }
      return { continue: true };
    }

    case 'clear':
      stdout.write('\x1b[2J\x1b[H');
      return { continue: true };

    case 'exit':
    case 'quit':
      return { exit: true };

    default: {
      // Skill fallback. Before declaring the command unknown, try the
      // skill registry. Bundled skills like /witness, /interview,
      // /factory resolve here. Built-ins (/audit, /replay, /help ...)
      // are handled above and win over same-name skills by design.
      const reg = ensureSkillRegistry(state?.cwd || process.cwd());
      const result = invokeSkill(reg, cmd, args, {
        cwd: state?.cwd || process.cwd(),
        env: process.env,
      });
      if (result.ok) {
        const r = result.rendered;
        stdout.write(`${C.bold}${C.amber}/${r.name}${C.reset} ${C.dim}(${result.skill.source}${result.skill.path ? ': ' + result.skill.path : ''})${C.reset}\n`);
        if (r.frontmatter.description) {
          stdout.write(`${C.dim}${r.frontmatter.description}${C.reset}\n`);
        }
        if (r.shellDisabled && r.executions.length > 0) {
          stdout.write(`${C.dim}shell injection disabled by policy (${r.executions.length} block(s) replaced).${C.reset}\n`);
        }
        for (const w of r.warnings) stdout.write(`${C.dim}note: ${w}${C.reset}\n`);
        stdout.write('\n' + r.body + (r.body.endsWith('\n') ? '' : '\n'));
        try {
          canon.append('skill_invocation', {
            name: r.name,
            source: result.skill.source,
            path: result.skill.path,
            args,
            shell_disabled: r.shellDisabled,
            executions: r.executions.map((e) => ({
              command: e.command,
              ok: e.ok,
              disabled: e.disabled || false,
              exit_code: e.exit_code ?? null,
            })),
            ts: new Date().toISOString(),
          });
        } catch { /* canon append is best-effort from a slash command */ }
        return { continue: true, skill: r };
      }
      if (result.reason === 'not-user-invocable') {
        stdout.write(`${C.red}/${cmd}${C.reset} is not user-invocable (frontmatter says user-invocable: false).\n`);
        return { continue: true };
      }
      stdout.write(`${C.red}unknown command${C.reset}: /${cmd}. Type /help for commands, /help advanced for skills.\n`);
      return { continue: true };
    }
  }
}
