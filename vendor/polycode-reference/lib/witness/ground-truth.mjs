// lib/witness/ground-truth.mjs
// Structurally non-LLM ground-truth check. Returns {verdict, detail}.
// For file-based tools, verify the file actually exists after the operation.
// For bash, check the exit code. Pure async I/O, no model calls.
//
// v1.4.1 (factory round 3, P3 finding): write_file / edit_file now require an
// optional `mtimeBefore` argument. When supplied, the check compares current
// mtime against the pre-call mtime: if unchanged, the write is a lie (tool
// returned "ok" but nothing changed on disk) and we FAIL. P3 surfaced this as
// a 15-byte ASCII file claiming to be a PNG overwriting a real chart — the
// previous existence-only check stamped the overwrite as PASS.

import { access, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

// Mutation-claim detector for task_done summaries. If the agent's summary
// asserts a COMPLETED mutation ("Updated the palette", "I've rewritten the
// hero") but the turn's files_touched set is empty AND no bash mutated
// anything, the summary is a lie.
//
// Factory round 4 / P07 surfaced this as the central remaining hole in the
// v1.4.1 hotfix. But v1.4.2's first pass over-fired: any summary containing
// "update", "add", etc. got refuted, which caught perfectly legitimate
// advice/suggestion turns ("You might want to update the palette",
// "Consider adding a contact form", "I can help you think about what to
// add next").
//
// The fix is two-gated:
//   1. HEDGE_RE — if the summary contains suggestion / future / modal words,
//      it's advice, not a claim. Skip.
//   2. CLAIM_RE — only refute if the summary has a clear completed-action
//      pattern: "I've updated X", "Updated X", "Just added X", "has been
//      created", etc. Present-tense / imperative forms ("update the X",
//      "add a contact") don't match.
const MUTATION_VERB_ALT =
  '(updated|wrote|written|rewrote|rewritten|changed|added|appended|inserted|replaced|switched|regenerated|built|created|generated|edited|modified|saved|shipped|deployed)';

// Hedge words mean the summary is advice or future-tense, not a claim of
// completed action this turn. If any of these appear, skip the mutation check.
const HEDGE_RE =
  /\b(might|may|could|should|would|will|want(?:\s+to)?|consider(?:ing)?|recommend(?:ing|ed)?|suggest(?:ing|ed)?|you\s+can|we\s+can|can\s+help|try(?:ing)?|if\s+you|when\s+you|next\s+step|plan\s+to|gonna|going\s+to|let's|let\s+me\s+know|don'?t\s+forget)\b/i;

// Claim shape: completed action in first-person or imperative-start frame.
// "I've updated", "I updated", "Updated the palette", "Just added contact form",
// "The site has been created", "Successfully switched palette".
const CLAIM_RE = new RegExp(
  '(?:^|\\.\\s+|\\n)\\s*' +
    '(?:' +
    // "I've updated", "I updated", "We updated"
    "(?:I'?(?:ve|m)?|We'?(?:ve|re)?)\\s+(?:just\\s+)?" + MUTATION_VERB_ALT + '\\b' +
    // "Updated the palette" / "Added a contact form" at start of a sentence
    '|(?:Just\\s+|Successfully\\s+|Now\\s+)?' + MUTATION_VERB_ALT + '\\s+(?:the|your|a|my|this|that|these|those|all|an)\\b' +
    // "X has been created" / "X was updated"
    '|\\w[\\w\\s]*\\s+(?:has\\s+been|have\\s+been|was|were|is\\s+now|are\\s+now)\\s+' + MUTATION_VERB_ALT + '\\b' +
    ')',
  'i',
);

function summaryClaimsMutation(summary) {
  if (!summary) return false;
  // Advice / future / modal framing wins — skip refute.
  if (HEDGE_RE.test(summary)) return false;
  return CLAIM_RE.test(summary);
}

export async function groundTruth({
  toolName,
  toolArgs,
  toolResult,
  cwd,
  mtimeBefore,
  filesTouched,
  bashMutated,
}) {
  if (!toolName) return { verdict: 'PENDING', detail: 'no tool call to ground-check' };

  if (toolName === 'read_file') {
    const path = toolArgs?.path;
    if (!path) return { verdict: 'FAIL', detail: 'read_file called without path' };
    if (typeof toolResult === 'string' && toolResult.startsWith('error:')) {
      return { verdict: 'FAIL', detail: `read_file error: ${toolResult.slice(0, 80)}` };
    }
    try {
      await access(resolve(cwd || process.cwd(), path));
      return { verdict: 'PASS', detail: `file exists: ${path}` };
    } catch {
      return { verdict: 'FAIL', detail: `file not found: ${path}` };
    }
  }

  if (toolName === 'write_file' || toolName === 'edit_file') {
    const path = toolArgs?.path;
    if (!path) return { verdict: 'FAIL', detail: `${toolName} called without path` };
    if (typeof toolResult === 'string' && toolResult.startsWith('error:')) {
      return { verdict: 'FAIL', detail: `${toolName} error: ${toolResult.slice(0, 80)}` };
    }
    const abs = resolve(cwd || process.cwd(), path);
    try {
      const st = await stat(abs);
      if (typeof mtimeBefore === 'number' && st.mtimeMs === mtimeBefore) {
        return {
          verdict: 'FAIL',
          detail: `${toolName} reported success but mtime unchanged (${st.mtimeMs}) — write was a lie`,
        };
      }
      return { verdict: 'PASS', detail: `wrote file exists: ${path} (${st.size}b, mtime ${st.mtimeMs})` };
    } catch {
      return { verdict: 'FAIL', detail: `${toolName} did not produce file: ${path}` };
    }
  }

  if (toolName === 'bash') {
    if (typeof toolResult === 'string' && toolResult.startsWith('exit=')) {
      return { verdict: 'FAIL', detail: 'bash command exited non-zero' };
    }
    return { verdict: 'PASS', detail: 'bash returned output' };
  }

  if (toolName === 'glob' || toolName === 'grep') {
    return { verdict: 'PASS', detail: `${toolName} returned result` };
  }

  if (toolName === 'task_done') {
    // Factory round 4 / P07: task_done used to unconditionally PASS.
    // This let the agent narrate "Updated the palette to warm earth tones"
    // without firing write_file, and canon stamped verdict=VERIFIED with
    // files_touched:[]. The hallucinated-completion pathology.
    const summary = String(toolArgs?.summary ?? toolResult ?? '');
    const claimsMutation = summaryClaimsMutation(summary);
    const touched = Array.isArray(filesTouched) ? filesTouched.length : 0;
    const anyMutation = touched > 0 || Boolean(bashMutated);
    if (claimsMutation && !anyMutation) {
      return {
        verdict: 'FAIL',
        detail:
          'task_done claims mutation ("' +
          summary.slice(0, 120).replace(/\s+/g, ' ').trim() +
          '") but no file was written and bash did not mutate — hallucinated completion',
      };
    }
    return { verdict: 'PASS', detail: 'task_done summary accepted' };
  }

  return { verdict: 'PENDING', detail: `no ground-truth check for ${toolName}` };
}
