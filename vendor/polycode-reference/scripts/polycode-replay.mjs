#!/usr/bin/env node
// scripts/polycode-replay.mjs
// Standalone canon-replay tool. Same snapshot logic as the /replay slash
// command, callable from the shell without starting a REPL. Phase 1 of
// the v2.0 north star (Git for your agent turns) — read-only, no mutation.
//
// Usage.
//   polycode-replay --list                       # 20 most recent turns
//   polycode-replay <turn_id_prefix>             # snapshot by prefix
//   polycode-replay --cwd /path <prefix>         # scope to a different project
//   polycode-replay --date 2026-04-15 <prefix>   # look up a specific day
//
// Exit codes.
//   0  success (snapshot printed, or --list printed)
//   1  no turn matches / empty canon
//   2  canon load error (scope or file not found)

import { createCanon } from '../lib/canon.mjs';
import { findTurnById, snapshotAt, listRecentTurns, formatSnapshot, formatTurnList } from '../packages/core/src/canon/replay.mjs';
import { existsSync, mkdirSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

function parseArgs(argv) {
  const out = { list: false, cwd: null, date: null, prefix: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--cwd') out.cwd = argv[++i];
    else if (a === '--date') out.date = argv[++i];
    else if (a.startsWith('--')) {
      // unknown flag — surface but keep parsing
      process.stderr.write(`unknown flag: ${a}\n`);
    } else {
      out.prefix = a;
    }
  }
  return out;
}

function usage() {
  return [
    'polycode-replay — snapshot any past polycode turn by turn_id prefix (phase 1 read-only).',
    '',
    'Usage:',
    '  polycode-replay --list                        20 most recent turns in this scope',
    '  polycode-replay <turn_id_prefix>              snapshot the matching turn',
    '  polycode-replay --cwd <path> <prefix>         look at a different project scope',
    '  polycode-replay --date YYYY-MM-DD <prefix>    look at a specific day',
    '',
    'Exit codes: 0 ok, 1 no match, 2 canon load error.',
    '',
    '(phase 1 is read-only. phases 2-5 add rewind + branch + web UI.)',
    '',
  ].join('\n');
}

function resolveScopeDir(configDir, cwdArg) {
  const cwd = cwdArg ? (cwdArg.startsWith('/') ? cwdArg : join(process.cwd(), cwdArg)) : process.cwd();
  const cwdHash = createHash('sha256').update(cwd).digest('hex').slice(0, 12);
  const scopeDir = join(configDir, 'canon', cwdHash);
  return { scopeDir, cwd, cwdHash };
}

function pickCanonFile(scopeDir, dateArg) {
  // If --date was passed, honor it literally. Otherwise fall back in order:
  // today's file -> most recent .jsonl in the scope -> null.
  if (dateArg) {
    const candidate = join(scopeDir, `${dateArg}.jsonl`);
    if (existsSync(candidate)) return candidate;
    return null;
  }
  const today = join(scopeDir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
  if (existsSync(today)) return today;
  if (!existsSync(scopeDir)) return null;
  const files = readdirSync(scopeDir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort();
  if (files.length === 0) return null;
  return join(scopeDir, files[files.length - 1]);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.list && !args.prefix)) {
    process.stdout.write(usage());
    process.exit(args.help ? 0 : 1);
  }

  const configDir = join(homedir(), '.polycode');
  if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
  const { scopeDir, cwd, cwdHash } = resolveScopeDir(configDir, args.cwd);

  if (!existsSync(scopeDir)) {
    process.stderr.write(`no canon scope for cwd ${cwd} (expected ${scopeDir}).\n`);
    process.stderr.write(`tip: polycode-replay uses the same cwd-hash scoping as the polycode REPL. Start polycode in a project to create its scope.\n`);
    process.exit(2);
  }

  const canonFile = pickCanonFile(scopeDir, args.date);
  if (!canonFile) {
    process.stderr.write(`no canon file found in ${scopeDir}${args.date ? ` for date ${args.date}` : ''}.\n`);
    process.exit(2);
  }

  // createCanon loads every sibling .jsonl in the scope dir (prior-day files)
  // PLUS the current file, so we get a single combined row stream.
  let canon;
  try {
    canon = createCanon(canonFile);
  } catch (err) {
    process.stderr.write(`canon load failed: ${err.message}\n`);
    process.exit(2);
  }

  if (args.list) {
    const turns = listRecentTurns(canon, 20);
    process.stdout.write(`canon: ${canonFile}\n`);
    process.stdout.write(`scope: ${cwd} (hash ${cwdHash})\n`);
    process.stdout.write(`rows:  ${canon.size()}\n`);
    process.stdout.write('\n');
    process.stdout.write(formatTurnList(turns));
    process.exit(turns.length === 0 ? 1 : 0);
  }

  if (!args.prefix || args.prefix.length < 4) {
    process.stderr.write(`give a turn_id prefix of at least 4 chars. Run with --list to see recent ids.\n`);
    process.exit(1);
  }

  const rowIndex = findTurnById(canon, args.prefix);
  if (rowIndex == null) {
    process.stderr.write(`no turn matches prefix ${args.prefix}. Try --list.\n`);
    process.exit(1);
  }

  const snap = snapshotAt(canon, rowIndex);
  if (!snap) {
    process.stderr.write(`snapshot failed for row ${rowIndex}.\n`);
    process.exit(1);
  }

  process.stdout.write(`canon: ${canonFile}\n`);
  process.stdout.write(`scope: ${cwd} (hash ${cwdHash})\n`);
  process.stdout.write('\n');
  process.stdout.write(formatSnapshot(snap));
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`polycode-replay error: ${err.stack || err.message}\n`);
  process.exit(2);
});
