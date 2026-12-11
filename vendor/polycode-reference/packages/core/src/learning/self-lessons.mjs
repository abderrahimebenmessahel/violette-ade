// lib/self-lessons.mjs
// Self-evolution loop. Mines the canon for repeated failure patterns in
// this session and distills each recurring pattern into a one-line lesson
// appended to ~/.polycode/notebook.md under an auto-managed "Session
// lessons" section. Next session, notebook.md is loaded into the agent's
// system prompt — so the lesson propagates automatically and polycode
// doesn't repeat the failure.
//
// This is the L5 substrate that differentiates polycode from Claude Code:
// polycode has a hash-chained canon + structured witness stack; it can
// audit its own past behavior and update its own guidance. Claude Code
// cannot — its memory is user-curated markdown, its witness layer doesn't
// exist, and its session log has no cross-session structure.
//
// Pure Node. No LLM calls. Deterministic pattern extraction from canon
// payloads. Idempotent: repeated lessons get deduped before write.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LESSONS_SECTION_HEADER = '## Session lessons (auto-managed — polycode writes here)';
const LESSONS_SECTION_FOOTER = '<!-- end session lessons -->';
const MAX_LESSONS = 40;
const MIN_PATTERN_HITS = 2;  // fire 2+ times in a session before promoting

// Count patterns from a session's canon rows. Returns a Map of
// pattern_key -> { count, sample, category }. Patterns we track:
//
//   tool_error:<tool_name>   — tool returned an error result
//   phantom_success_gate     — HONESTY REMINDER was injected (tool returned error, agent might have claimed success)
//   refuted:<tool_name>      — witness stack REFUTED the commitment
//   loop_limit_hit           — iteration limit exhausted without task_done
//   model_fallback:<model>   — stuck-model escalation fired
export function extractFailurePatterns(rows) {
  const patterns = new Map();
  const bump = (key, sample, category) => {
    const existing = patterns.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      patterns.set(key, { count: 1, sample, category });
    }
  };

  for (const row of rows) {
    const p = row.payload || {};

    // Refuted commitments (witness stack said the claim didn't hold).
    if (row.type === 'commitment' && p.verdict === 'REFUTED') {
      const tool = p.tool_name || 'message';
      bump(
        `refuted:${tool}`,
        `${tool}: ${String(p.claim || p.tool_result || '').slice(0, 120)}`,
        'refuted_commitment'
      );
    }

    // Tool errors (result started with "error:" or contained failure keywords).
    if (row.type === 'commitment' && typeof p.tool_result === 'string') {
      const r = p.tool_result;
      const errorShaped =
        r.startsWith('error:') ||
        r.includes('[HONESTY REMINDER') ||
        /\b(failed|not\s+found|denied|refused|invalid)\b/i.test(r.slice(0, 200));
      if (errorShaped && p.tool_name && p.tool_name !== 'task_done') {
        // Narrow the error shape a bit so e.g. "edit_file old_string not
        // found" is a distinct pattern from "edit_file file not found".
        const shape = r.match(/old_string not found/i)
          ? 'old_string_not_found'
          : r.match(/not\s+found/i)
            ? 'not_found'
            : r.match(/denied|refused/i)
              ? 'denied'
              : r.match(/invalid/i)
                ? 'invalid'
                : 'other';
        bump(
          `tool_error:${p.tool_name}:${shape}`,
          `${p.tool_name} ${shape}: ${String(r).slice(0, 120).replace(/\s+/g, ' ')}`,
          'tool_error'
        );
      }
    }

    // Model fallback fires (stuck-model escalation).
    if (row.type === 'fallback' || p.phase === 'fallback') {
      const to = p.to || 'unknown';
      bump(`model_fallback:${to}`, `model escalated to ${to}`, 'model_fallback');
    }

    // Loop limit hit (agent ran out of iterations without task_done).
    if (row.type === 'turn_incomplete' || p.loop_limit_hit) {
      bump('loop_limit_hit', 'agent ran iteration limit without task_done', 'loop_limit');
    }
  }

  return patterns;
}

// Turn a pattern into a one-line lesson. Prose-y, memorable, teaches
// the agent what to do differently next time.
function patternToLesson(key, record, date) {
  const { count, sample, category } = record;
  switch (category) {
    case 'tool_error': {
      const [, tool, shape] = key.split(':');
      if (tool === 'edit_file' && shape === 'old_string_not_found') {
        return `- ${date}: edit_file old_string-not-found fired ${count}× — lesson: read_file first to see the actual content, then retry edit_file with the correct old_string. Do not claim success on a failed edit.`;
      }
      if (tool === 'bash' && shape === 'denied') {
        return `- ${date}: bash denied ${count}× — lesson: check the command against ~/.polycode/security.yaml before calling. If blocked, ask the user for an alternative approach.`;
      }
      return `- ${date}: ${tool} ${shape} fired ${count}× — lesson: handle this error shape explicitly next time instead of narrating success.`;
    }
    case 'refuted_commitment': {
      const [, tool] = key.split(':');
      return `- ${date}: witness REFUTED ${tool} commitment ${count}× — lesson: the claim I made about ${tool} didn't hold up. Next time, verify the actual state (read_file, bash check) before claiming the action succeeded.`;
    }
    case 'model_fallback': {
      const [, model] = key.split(':');
      return `- ${date}: model escalation to ${model} fired ${count}× — lesson: the primary model gets stuck on certain question shapes. If the user asks something similar again, start with ${model} directly.`;
    }
    case 'loop_limit': {
      return `- ${date}: iteration limit exhausted ${count}× without task_done — lesson: break complex asks into smaller turns, call task_done with partial progress instead of looping.`;
    }
    default:
      return `- ${date}: ${key} fired ${count}× — lesson: watch for this pattern. Sample: ${sample}`;
  }
}

// Append new lessons to the notebook, idempotently. Existing lessons with
// the same key are not re-added. The section is bounded by header+footer
// markers so the rest of the notebook (user-edited, tool-usage notes, etc.)
// is never touched.
export function writeLessonsToNotebook(lessons, notebookPath = null) {
  if (lessons.length === 0) return { added: 0, total: 0 };
  const path = notebookPath || join(homedir(), '.polycode', 'notebook.md');
  const dir = join(homedir(), '.polycode');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  let existing = '';
  try { existing = readFileSync(path, 'utf8'); } catch { existing = ''; }

  let section = '';
  const headerIdx = existing.indexOf(LESSONS_SECTION_HEADER);
  const footerIdx = existing.indexOf(LESSONS_SECTION_FOOTER);
  let before = existing;
  let after = '';
  if (headerIdx !== -1 && footerIdx !== -1 && footerIdx > headerIdx) {
    before = existing.slice(0, headerIdx);
    section = existing.slice(headerIdx + LESSONS_SECTION_HEADER.length, footerIdx).trim();
    after = existing.slice(footerIdx + LESSONS_SECTION_FOOTER.length);
  } else {
    // Append a fresh section at the end of the notebook
    before = existing.replace(/\s+$/, '') + '\n\n';
    section = '';
    after = '\n';
  }

  // Dedup: a lesson is considered the same if its body (everything after the
  // first date field) already appears in the section.
  const existingLines = new Set(
    section.split('\n').map((l) => l.replace(/^-\s+\d{4}-\d{2}-\d{2}:\s*/, '').trim()).filter(Boolean)
  );

  let added = 0;
  const newLines = [];
  for (const lesson of lessons) {
    const body = lesson.replace(/^-\s+\d{4}-\d{2}-\d{2}:\s*/, '').trim();
    if (existingLines.has(body)) continue;
    newLines.push(lesson);
    existingLines.add(body);
    added += 1;
  }

  // Keep the section capped at MAX_LESSONS; oldest drop first.
  const allLines = [
    ...(section ? section.split('\n').filter(Boolean) : []),
    ...newLines,
  ];
  const trimmed = allLines.slice(-MAX_LESSONS);
  const nextSection = `\n${trimmed.join('\n')}\n`;

  const out =
    before +
    LESSONS_SECTION_HEADER +
    nextSection +
    LESSONS_SECTION_FOOTER +
    after;

  writeFileSync(path, out, 'utf8');
  return { added, total: trimmed.length, path };
}

// End-to-end: given a canon, scan this session's rows, extract failure
// patterns, promote the recurring ones (>= MIN_PATTERN_HITS) to lessons,
// and write them to the notebook. Returns { added, total, patterns }.
export function auditSession(canon, options = {}) {
  const minHits = options.minHits ?? MIN_PATTERN_HITS;
  const dryRun = Boolean(options.dryRun);

  // Scope to this session (rows after the last session_start, falling
  // back to the whole canon if no session_start marker is present).
  let rows = [];
  try {
    const sessionStarts = canon.queryByType('session_start', 10000);
    const lastStart = sessionStarts.length > 0 ? sessionStarts[sessionStarts.length - 1] : null;
    const startIdx = lastStart ? lastStart.row_index : -1;
    rows = canon.tail(10000).filter((r) => r.row_index > startIdx);
  } catch {
    rows = canon.tail(500);
  }

  const patterns = extractFailurePatterns(rows);
  const date = new Date().toISOString().slice(0, 10);
  const lessons = [];
  for (const [key, record] of patterns) {
    if (record.count >= minHits) {
      lessons.push(patternToLesson(key, record, date));
    }
  }

  if (dryRun) {
    return { added: 0, total: lessons.length, patterns, lessons, dryRun: true };
  }

  const writeResult = writeLessonsToNotebook(lessons);
  return { ...writeResult, patterns, lessons };
}
