// lib/learning.mjs
// Turn-end L1->L2 learning extraction. Pure-Node module, zero LLM calls.
// Extracts structured learning from a turn's witnessed commitments so the
// canon records WHAT happened, not just that something was verified.

/**
 * Extract a structured learning record from a turn's commitments.
 *
 * @param {Array<{row: {payload: object}, verdict: string, primitives: object, trustDelta: number}>} commitments
 * @param {string} userMessage - The user's message that initiated this turn.
 * @returns {{user_message: string, files_touched: string[], commands_run: string[], summary: string, verified_count: number, refuted_count: number}}
 */
export function extractLearning(commitments, userMessage) {
  const filesSet = new Set();
  const commands = [];
  let verified = 0;
  let refuted = 0;
  let lastNonToolClaim = '';

  for (const c of commitments) {
    const p = c.row?.payload ?? {};
    const verdict = c.verdict || p.verdict || '';

    if (verdict === 'VERIFIED' || verdict === 'SURVIVED') verified++;
    if (verdict === 'REFUTED') refuted++;

    // Collect file paths from tool_args.path
    const toolArgs = p.tool_args;
    if (toolArgs && typeof toolArgs.path === 'string' && toolArgs.path.length > 0) {
      filesSet.add(toolArgs.path);
    }

    // Collect bash commands
    if (p.tool_name === 'bash' || p.tool_name === 'run_command') {
      const cmd = toolArgs?.command;
      if (typeof cmd === 'string' && cmd.length > 0 && commands.length < 5) {
        commands.push(cmd.length > 120 ? cmd.slice(0, 117) + '...' : cmd);
      }
    }

    // Track last non-tool commitment's claim for summary fallback
    if (!p.tool_name && typeof p.claim === 'string' && p.claim.length > 0) {
      lastNonToolClaim = p.claim;
    }
  }

  // Build summary: prefer last non-tool claim, fall back to structured description
  let summary;
  if (lastNonToolClaim) {
    summary = lastNonToolClaim;
  } else {
    const parts = [];
    if (filesSet.size > 0) parts.push(`touched ${filesSet.size} file(s)`);
    if (commands.length > 0) parts.push(`ran ${commands.length} command(s)`);
    if (verified > 0) parts.push(`${verified} verified`);
    if (refuted > 0) parts.push(`${refuted} refuted`);
    summary = parts.length > 0 ? parts.join(', ') : 'no actionable commitments';
  }

  // Enforce 280-char limit on summary
  if (summary.length > 280) {
    summary = summary.slice(0, 277) + '...';
  }

  return {
    user_message: typeof userMessage === 'string' ? userMessage.slice(0, 200) : '',
    files_touched: [...filesSet],
    commands_run: commands,
    summary,
    verified_count: verified,
    refuted_count: refuted,
  };
}

/**
 * Determine whether a turn's commitments are worth recording as a learning event.
 *
 * Previous behavior recorded a learning for ANY turn with at least one tool
 * call OR a VERIFIED/SURVIVED verdict. Chat turns always produce a task_done
 * commitment + an agent_response, both of which got VERIFIED, so EVERY chat
 * turn became a "learning". Result: persistent memory filled up with 10+
 * copies of "Hi I'm polycode" from repeated greetings (the 22-item /memory
 * dump Andy shared on 2026-04-17).
 *
 * New rule: a turn is a learning only if it actually DID something the
 * agent wants to remember next session — i.e., it invoked a real tool
 * (read_file, write_file, edit_file, bash, grep, glob, web_search,
 * fetch_url, generate_image). task_done alone doesn't count; that's just
 * "turn ended cleanly". Pure conversation doesn't count either — transcripts
 * belong in the session log, not in persistent memory.
 *
 * Bateson L2 fix: log ≠ memory. Memory is a curated distillation of
 * what was WORTH remembering, not a transcript of every turn.
 *
 * @param {Array<{row: {payload: object}, verdict: string}>} commitments
 * @returns {boolean}
 */
export function shouldRecordLearning(commitments) {
  if (!Array.isArray(commitments) || commitments.length === 0) return false;

  for (const c of commitments) {
    const p = c.row?.payload ?? {};
    const toolName = typeof p.tool_name === 'string' ? p.tool_name : '';
    // task_done is the turn-terminator, not a learning signal. Everything
    // else that invoked a tool counts as real work.
    if (toolName && toolName !== 'task_done') return true;
  }

  return false;
}
