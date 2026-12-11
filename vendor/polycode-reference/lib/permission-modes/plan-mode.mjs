// lib/permission-modes/plan-mode.mjs
// Plan mode state machine. `plan` is a READ-ONLY posture: the agent can
// analyze, read files, run grep/glob, fetch URLs, describe images — but
// it cannot write, edit, delete, preview, generate images, or run a
// mutating shell command. When the user asks for a task in plan mode:
//
//   1. Tool dispatch gates every write/mutate call through shouldFireTool,
//      which returns `{ decision: 'plan_hold', ... }`. The agent loop
//      converts that into a tool_result the model reads on the next turn:
//      "plan mode is active; emit a numbered plan instead of writing".
//   2. The agent produces a numbered plan in its normal response.
//   3. lib/agentic.mjs writes a `plan_waiting` canon row capturing the
//      plan text and the mode we were in before plan was entered (so /go
//      restores it afterward).
//   4. The user types `/go`. bin/polycode.mjs reads the canon for the
//      latest unresolved plan_waiting row, flips mode back to the
//      pre-plan mode (default unless the user was in acceptEdits), and
//      queues the plan as the next turn's user message ("execute the
//      plan above: <plan text>").
//
// The state machine here owns three deterministic operations:
//   - isMutatingBash(command) — regex sniffer for shell commands that
//     modify the filesystem or the repo. Conservative; false positives
//     are safe (plan mode just holds), false negatives break read-only
//     semantics.
//   - recordPlanWaiting(canon, { plan, priorMode, turnId }) — writes the
//     canon row a /go command will later read.
//   - findLatestPlanWaiting(canon) — returns the most recent unresolved
//     plan_waiting row, or null.
//   - resolvePlanWaiting(canon, rowIndex) — marks a specific plan_waiting
//     row as resolved so /go doesn't re-fire on stale plans.
//
// No network, no filesystem beyond canon append/read. The canon itself
// is the state store: replaying a session will reconstruct plan_waiting
// rows in order, and /go can only ever consume the freshest unresolved
// one. This keeps plan mode compatible with the v2.0 replay/branch
// north star — a plan can be replayed from the canon with no extra
// tracking infrastructure.

import { MODES, WRITE_TOOLS, BASH_TOOL } from './modes.mjs';

// Shell-command regex for "this command will modify state". We look for:
//   - explicit file mutators: rm, mv, cp, dd, truncate, touch, mkdir, rmdir
//   - redirection into a file: > file  >> file  | tee  | tee -a
//   - archive/extract that writes: tar -x, unzip, gunzip
//   - git operations that mutate: add, commit, checkout (can modify tree),
//     reset, rebase, merge, cherry-pick, push, pull, fetch (modifies refs),
//     revert, stash
//   - npm/pnpm/yarn operations that mutate: install, add, remove, uninstall
//   - package manager file writes: brew install, apt install
// We explicitly keep "safe reads" out of the pattern: ls, cat, head, tail,
// grep, find, wc, awk, sed (without -i), sort, uniq, stat, file, which,
// echo (without >), printf (without >). If none of the mutation shapes
// fire, the command passes. The guard is conservative in that it catches
// the common destructive cases without enumerating every possible tool.
const MUTATING_CMD_RE = new RegExp(
  [
    // File-system mutators
    '\\brm\\b',
    '\\bmv\\b',
    '\\bcp\\b',
    '\\bdd\\b',
    '\\btruncate\\b',
    '\\btouch\\b',
    '\\bmkdir\\b',
    '\\brmdir\\b',
    '\\bln\\b',
    '\\bchmod\\b',
    '\\bchown\\b',
    // Redirection into a file: > file  or  >> file. Exclude /dev/null
    // so commands like "thing > /dev/null" still pass.
    '(?<!&)[>]{1,2}\\s+(?!/dev/null\\b)\\S+',
    // Pipe-to-write
    '\\|\\s*tee(\\s+-a)?\\b',
    // In-place sed/perl edits
    '\\bsed\\s+-i\\b',
    '\\bperl\\s+-i\\b',
    // Archive extract/write
    '\\btar\\s+(-?[a-z]*[xcu][a-z]*|--extract|--create)\\b',
    '\\bunzip\\b',
    '\\bgunzip\\b',
    '\\bbsdtar\\b',
    // Git mutators
    '\\bgit\\s+(add|commit|checkout|switch|reset|rebase|merge|cherry-pick|push|pull|fetch|revert|stash|clean|clone|init|branch\\s+-[dD]|tag\\s+-d|config\\b)',
    // Package managers
    '\\bnpm\\s+(install|i|add|remove|uninstall|rm|update|upgrade|ci|dedupe|prune|link|unlink)\\b',
    '\\bpnpm\\s+(install|i|add|remove|uninstall|rm|update|upgrade|link|unlink)\\b',
    '\\byarn\\s+(add|remove|install|upgrade|link|unlink)\\b',
    '\\bbrew\\s+(install|uninstall|upgrade|reinstall|remove|link|unlink)\\b',
    '\\b(apt|apt-get)\\s+(install|remove|purge|upgrade|autoremove)\\b',
    '\\bpip\\s+(install|uninstall|upgrade)\\b',
    // Process/service mutators
    '\\bkill\\b',
    '\\bpkill\\b',
    '\\bkillall\\b',
    '\\bsystemctl\\s+(start|stop|restart|enable|disable|reload)\\b',
    '\\bservice\\s+\\S+\\s+(start|stop|restart|reload)\\b',
    // Database mutators
    '\\bpsql.*-c\\s+[\'"]?(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\\b',
    '\\bmysql.*-e\\s+[\'"]?(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\\b',
    '\\bsqlite3?.*\\s+[\'"]?(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\\b',
  ].join('|'),
  'i'
);

/**
 * Return true when a bash command appears to mutate state.
 * @param {string} command
 * @returns {boolean}
 */
export function isMutatingBash(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  return MUTATING_CMD_RE.test(cmd);
}

/**
 * Return a decision object for a tool call issued under plan mode.
 * Reads and non-mutating bash pass through with `run`. Writes, edits,
 * deletes, preview, generate_image, and mutating bash are held with
 * `plan_hold` so the agent converts the attempt into a plan entry.
 *
 * @param {string} toolName
 * @param {object} args
 * @returns {{ decision: 'run' | 'plan_hold', reason?: string }}
 */
export function decideInPlanMode(toolName, args) {
  if (WRITE_TOOLS.has(toolName)) {
    return {
      decision: 'plan_hold',
      reason:
        `plan mode is active — ${toolName} is a mutation tool and will not run this turn. ` +
        `Emit a numbered plan describing what you would do. The user will type /go to execute it.`,
    };
  }
  if (toolName === BASH_TOOL) {
    const cmd = String(args?.command || '');
    if (isMutatingBash(cmd)) {
      return {
        decision: 'plan_hold',
        reason:
          `plan mode is active — this bash command ("${cmd.slice(0, 80)}") appears to mutate state ` +
          `and will not run this turn. Emit a numbered plan; the user will type /go to execute.`,
      };
    }
    return { decision: 'run' };
  }
  return { decision: 'run' };
}

/**
 * Append a plan_waiting row to the canon so the next /go command can
 * find it and queue the plan for execution. Includes the pre-plan mode
 * so /go can restore it.
 *
 * @param {object} canon — the session canon
 * @param {{ plan: string, priorMode: string, turnId?: string, intentId?: string }} opts
 * @returns {object} the appended canon row
 */
export function recordPlanWaiting(canon, { plan, priorMode, turnId, intentId }) {
  return canon.append('plan_waiting', {
    plan: String(plan || '').slice(0, 20000),
    prior_mode: priorMode || MODES.DEFAULT,
    turn_id: turnId || null,
    intent_id: intentId || null,
    resolved: false,
    ts: new Date().toISOString(),
  });
}

/**
 * Walk the canon tail looking for the most recent UNRESOLVED plan_waiting
 * row. Returns { rowIndex, payload } or null.
 *
 * A plan_waiting row is "unresolved" if (a) its own `resolved` flag is
 * false, AND (b) no subsequent plan_resolved row points at its
 * rowIndex. The canon is append-only hash-chained, so resolution is
 * expressed by a sibling row rather than by mutating the original.
 *
 * @param {object} canon
 * @returns {{ rowIndex: number, payload: object } | null}
 */
export function findLatestPlanWaiting(canon) {
  const waiting = typeof canon.queryByType === 'function' ? canon.queryByType('plan_waiting', 200) : [];
  if (waiting.length === 0) return null;
  const resolved = typeof canon.queryByType === 'function' ? canon.queryByType('plan_resolved', 400) : [];
  const resolvedSet = new Set(
    resolved.map((r) => r.payload?.plan_waiting_row_index).filter((n) => typeof n === 'number')
  );
  // Walk newest-first; first unresolved wins.
  for (let i = waiting.length - 1; i >= 0; i--) {
    const r = waiting[i];
    if (r?.payload?.resolved) continue;
    if (resolvedSet.has(r.row_index)) continue;
    return { rowIndex: r.row_index, payload: r.payload };
  }
  return null;
}

/**
 * Mark a previously-written plan_waiting row as resolved. /go calls this
 * AFTER it has queued the plan as the next turn's user message so a
 * repeat /go doesn't re-fire on stale state. We write a new canon row
 * (plan_resolved) that points at the original by row_index; canon rows
 * are immutable by design (hash-chained log), so we can't mutate the
 * original payload in place.
 *
 * @param {object} canon
 * @param {number} rowIndex — the rowIndex of the plan_waiting being resolved
 * @param {object} [extra] — extra metadata (e.g. resolution reason)
 * @returns {object} the appended canon row
 */
export function resolvePlanWaiting(canon, rowIndex, extra = {}) {
  return canon.append('plan_resolved', {
    plan_waiting_row_index: rowIndex,
    resolved_at: new Date().toISOString(),
    ...extra,
  });
}

/**
 * Given a canon, return true if there's a plan_waiting row that has not
 * been resolved by a subsequent plan_resolved row. Pairs with
 * findLatestPlanWaiting but accounts for plan_resolved rows emitted by
 * resolvePlanWaiting. Useful in tests that want to confirm /go cleared
 * the state.
 *
 * @param {object} canon
 * @returns {boolean}
 */
export function hasUnresolvedPlan(canon) {
  const waiting = typeof canon.queryByType === 'function' ? canon.queryByType('plan_waiting', 100) : [];
  if (waiting.length === 0) return false;
  const resolved = typeof canon.queryByType === 'function' ? canon.queryByType('plan_resolved', 200) : [];
  const resolvedSet = new Set(resolved.map((r) => r.payload?.plan_waiting_row_index).filter((n) => typeof n === 'number'));
  for (const r of waiting) {
    if (!resolvedSet.has(r.row_index)) return true;
  }
  return false;
}

// Exported for tests that need to introspect the regex.
export { MUTATING_CMD_RE };
