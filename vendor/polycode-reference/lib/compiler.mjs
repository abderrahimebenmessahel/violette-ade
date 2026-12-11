// lib/compiler.mjs
// Builds a bounded context window for the agent loop from the session log.
// Two-phase: an optional high-quality model selects which log rows are most
// relevant to the current turn, and a deterministic assembler composes them
// into the final prompt. The prompt is then scrubbed for secrets before any
// network call.
//
// polycode is an agentic coding CLI built by Polylogic AI.
// polycode is not affiliated with Anthropic. No code or system
// prompts are copied. This file consumes the Anthropic Claude SDK as a paid
// API client if an ANTHROPIC_API_KEY is available; otherwise it falls back to
// a pure-Node selection path.

import Anthropic from '@anthropic-ai/sdk';
import { loadAnthropicKeys } from './inference-router.mjs';

const COMPILER_MODEL = 'claude-haiku-4-5-20251001';
const GROQ_COMPILER_MODEL = 'llama-3.3-70b-versatile';
const COMPILER_MAX_TOKENS = 900;
const SUMMARY_ROW_LIMIT = 400;

// Conversational fast-path. Short user messages that look like greetings,
// acknowledgements, or self-questions skip the LLM compile step entirely
// and use a minimal pure-Node packet. Cuts per-turn latency from ~3s to
// sub-second for these cases and keeps the LLM from being told to continue
// any prior task when the user clearly is not asking about one.
const CONVERSATIONAL_MAX_LEN = 80;
// Conversational fast-path: ONLY pure social greetings and farewells.
// Questions about the project, the repo, what polycode can do, or anything
// substantive MUST go through the full compile step so the model sees
// project context and memory. The previous version caught "who are you",
// "what can you do", etc. and bypassed context, making polycode unable to
// answer project questions. Narrowed to greetings only.
const CONVERSATIONAL_PATTERNS = [
  /^hi+\b$/i,
  /^hello\b$/i,
  /^hey\b$/i,
  /^yo\b$/i,
  /^howdy\b$/i,
  /^greetings\b$/i,
  /^thanks?\b$/i,
  /^thank you\b$/i,
  /^thx\b$/i,
  /^ty\b$/i,
  /^ok(ay)?\s*$/i,
  /^cool\s*$/i,
  /^nice\s*$/i,
  /^great\s*$/i,
  /^got it\s*$/i,
  /^sure\s*$/i,
  /^sounds good\s*$/i,
  /^good\s*$/i,
  /^bye\s*$/i,
  /^goodbye\s*$/i,
  /^see you\s*$/i,
  /^later\s*$/i,
];

function isConversational(message) {
  if (!message || typeof message !== 'string') return false;
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > CONVERSATIONAL_MAX_LEN) return false;
  return CONVERSATIONAL_PATTERNS.some((re) => re.test(trimmed));
}

function buildConversationalPacket(userMessage, cwd) {
  const lines = [
    `[polycode conversational-fast-path]`,
    `working_directory: ${cwd || process.cwd()}`,
    '',
    `CURRENT USER MESSAGE:`,
    userMessage,
    '',
    `Respond with one short sentence and call task_done immediately. Do not use any tools.`,
  ];
  const prompt = lines.join('\n');
  return {
    prompt,
    estimatedTokens: Math.ceil(prompt.length / 4),
    selectedRows: [],
    compilerProvider: 'conversational-fast-path',
    compilerUsage: null,
    fallback: false,
  };
}

const COMPILER_SYSTEM_PROMPT = `You are a context selection helper. You receive a summary of a user's append-only session log (each row has an index, a type, and a short preview) and the user's current message. Your job is to return the most relevant row indices AND a running summary of the session.

Selection rules:
- Prefer rows that reference entities, decisions, file paths, or numbers in the current message.
- Prefer rows with VERIFIED outcome over REFUTED or PENDING.
- Include the active intent row if it clarifies what the user is working on.
- Cap your selection at 8 rows. Fewer is better.
- If the current message asks about a specific prior turn or file, pull the rows that mention it directly.

Summary rules:
- Write 2-3 sentences summarizing everything that has happened in this session so far.
- Include: what the user is building, key decisions made, files changed, current state.
- If a previous session_summary is provided, update it rather than starting from scratch.
- The summary should let a reader understand the full arc of the session without reading every row.

Output JSON only, no prose, no backticks, no explanation.
Schema: {"relevant_rows": [integer, ...], "session_summary": "2-3 sentence summary of session"}.`;

function buildCanonSummary(canon) {
  const rows = [];
  let latestSummary = null;
  const all = canon.tail(SUMMARY_ROW_LIMIT);
  for (const r of all) {
    if (r.type === 'session_start' || r.type === 'session_end' || r.type === 'compile_result' || r.type === 'fidelity_check') continue;
    // Track the latest session summary so the compiler can compound on it
    if (r.type === 'session_summary') {
      latestSummary = String(r.payload?.summary || '').slice(0, 400);
      continue; // don't include summary rows in the row list
    }
    const preview = r.type === 'witnessed_commitment'
      ? `${r.payload?.verdict || '?'} ${String(r.payload?.claim || '').slice(0, 140)}`
      : r.type === 'user_turn'
        ? String(r.payload?.message || '').slice(0, 140)
        : r.type === 'user_intent'
          ? `intent: ${String(r.payload?.text || '').slice(0, 140)}`
          : JSON.stringify(r.payload).slice(0, 140);
    rows.push(`#${r.row_index} ${r.type}: ${preview}`);
  }
  let result = rows.join('\n');
  if (latestSummary) {
    result = `PREVIOUS SESSION SUMMARY (update this, don't start from scratch):\n${latestSummary}\n\n${result}`;
  }
  return result;
}

async function selectRelevantRows(canon, userMessage, groqClient) {
  const summary = buildCanonSummary(canon);
  const userContent = `Canon summary (${canon.size()} total rows; last ${Math.min(SUMMARY_ROW_LIMIT, canon.size())} shown):\n${summary}\n\nCurrent user message:\n${userMessage}\n\nOutput JSON only.`;

  // Phase A: try Anthropic Haiku (best quality compiler)
  const keys = loadAnthropicKeys();
  let lastError = null;
  for (const { role, key } of keys) {
    try {
      const client = new Anthropic({ apiKey: key });
      const response = await client.messages.create({
        model: COMPILER_MODEL,
        max_tokens: COMPILER_MAX_TOKENS,
        system: COMPILER_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userContent }],
      });
      const text = response.content?.[0]?.text || '';
      const parsed = parseCompilerResponse(text);
      if (parsed) return { ...parsed, usage: response.usage, provider: `anthropic-haiku-4.5:${role}` };
    } catch (err) {
      lastError = err;
    }
  }

  // Phase B: try Groq (free-tier and Groq-key users)
  if (groqClient) {
    try {
      const response = await groqClient.chat.completions.create({
        model: GROQ_COMPILER_MODEL,
        messages: [
          { role: 'system', content: COMPILER_SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        temperature: 0.1,
        max_tokens: COMPILER_MAX_TOKENS,
        response_format: { type: 'json_object' },
      });
      const text = response.choices?.[0]?.message?.content || '';
      const parsed = parseCompilerResponse(text);
      if (parsed) return { ...parsed, usage: response.usage, provider: `groq:${GROQ_COMPILER_MODEL}` };
    } catch (err) {
      lastError = err;
    }
  }

  return { selected: null, sessionSummary: null, usage: null, provider: null, error: lastError?.message || 'no compiler backend available' };
}

function parseCompilerResponse(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    if (Array.isArray(parsed.relevant_rows)) {
      return { selected: parsed.relevant_rows, sessionSummary: parsed.session_summary || null };
    }
  } catch { /* invalid JSON */ }
  return null;
}

export async function compilePacket(canon, userMessage, cwd, groqClient) {
  // Fast-path: trivial conversational messages skip the LLM compile step and
  // get a minimal packet that tells the generator to respond briefly and stop.
  // This structurally prevents prior-session contamination from poisoning
  // short greetings and acknowledgements.
  if (isConversational(userMessage)) {
    return buildConversationalPacket(userMessage, cwd);
  }

  const selection = await selectRelevantRows(canon, userMessage, groqClient);
  const selectedIndices = new Set(selection.selected || []);

  // Pure-Node Phase B: assemble the packet deterministically.
  const intent = canon.activeIntent();
  const rowsToInclude = [];

  if (intent) rowsToInclude.push(intent);

  const all = canon.tail(SUMMARY_ROW_LIMIT);
  for (const r of all) {
    if (selectedIndices.has(r.row_index)) rowsToInclude.push(r);
  }

  if (rowsToInclude.length <= (intent ? 1 : 0)) {
    // Fallback: no LLM selection (key unavailable or parse failure). Use the last
    // few canon rows by intent scope, same shape as the v1.0.0 pure-Node query.
    const fallback = intent && intent.payload?.intent_id
      ? canon.queryByIntent(intent.payload.intent_id, 10)
      : canon.tail(6);
    for (const r of fallback) {
      if (r.type !== 'session_start' && r.type !== 'session_end') rowsToInclude.push(r);
    }
  }

  const seen = new Set();
  const uniqueRows = [];
  for (const r of rowsToInclude) {
    if (!seen.has(r.row_index)) {
      seen.add(r.row_index);
      uniqueRows.push(r);
    }
  }
  uniqueRows.sort((a, b) => a.row_index - b.row_index);

  // Store the session summary in canon so it compounds across turns.
  // Each turn's summary builds on the previous one, carrying the full
  // arc of the session forward even after raw rows fall off the window.
  if (selection.sessionSummary) {
    canon.append('session_summary', { summary: selection.sessionSummary });
  }

  const lines = [];
  lines.push(`[polycode compile-packet · compiler: ${selection.provider || 'pure-node-fallback'}]`);
  lines.push(`working_directory: ${cwd || process.cwd()}`);
  lines.push(`canon_size: ${canon.size()} rows`);
  lines.push(`canon_last_hash: ${canon.lastHash().slice(0, 16)}...`);

  // Session summary: the full arc of the conversation in 2-3 sentences.
  // This is how turn 50 knows what happened at turn 1.
  if (selection.sessionSummary) {
    lines.push('');
    lines.push('SESSION SUMMARY (full conversation arc):');
    lines.push(`  ${selection.sessionSummary}`);
  }

  // L3: persistent memory (cross-session knowledge)
  const memoryRows = canon.queryByType('memory', 15);
  if (memoryRows.length > 0) {
    lines.push('');
    lines.push(`PERSISTENT MEMORY (${memoryRows.length} items from prior sessions, verified):`);
    for (const r of memoryRows) {
      const p = r.payload || {};
      const topic = p.topic || 'general';
      const summary = String(p.summary || '').slice(0, 200);
      lines.push(`  [${topic}] ${summary}`);
    }
  }

  // L2: session learnings (what this session has learned so far)
  const learningRows = canon.queryByType('learning', 15);
  // Filter to current session only
  const sessionStarts = canon.queryByType('session_start', 2);
  const currentSessionIndex = sessionStarts.length > 0
    ? sessionStarts[sessionStarts.length - 1].row_index : 0;
  const sessionLearnings = learningRows.filter(r => r.row_index > currentSessionIndex);
  if (sessionLearnings.length > 0) {
    lines.push('');
    lines.push(`SESSION LEARNINGS (${sessionLearnings.length} items from this session):`);
    for (const r of sessionLearnings) {
      const p = r.payload || {};
      const files = (p.files_touched || []).slice(0, 3).join(', ');
      const summary = String(p.summary || '').slice(0, 200);
      lines.push(`  ${files ? `[${files}] ` : ''}${summary}`);
    }
  }

  if (intent) {
    lines.push('');
    lines.push(`ACTIVE INTENT (${intent.payload.intent_id}):`);
    lines.push(`  ${String(intent.payload.text || '').slice(0, 500)}`);
  }

  const nonIntentRows = uniqueRows.filter((r) => r.type !== 'user_intent');
  if (nonIntentRows.length > 0) {
    lines.push('');
    lines.push(`SELECTED CANON ROWS (${nonIntentRows.length}, compiler-selected by relevance):`);
    for (const r of nonIntentRows) {
      const p = r.payload || {};
      if (r.type === 'witnessed_commitment') {
        const verdict = p.verdict || 'PENDING';
        const claim = String(p.claim || '').slice(0, 280);
        const tool = p.tool_name ? ` [tool=${p.tool_name}]` : '';
        lines.push(`  #${r.row_index} [${verdict}]${tool} ${claim}`);
        if (p.tool_result_snippet) {
          lines.push(`      result: ${String(p.tool_result_snippet).slice(0, 160).replace(/\n/g, ' ')}`);
        }
      } else if (r.type === 'user_turn') {
        lines.push(`  #${r.row_index} user: ${String(p.message || '').slice(0, 280)}`);
      }
    }
  }

  lines.push('');
  lines.push('CURRENT USER MESSAGE:');
  lines.push(userMessage);

  const prompt = lines.join('\n');
  return {
    prompt,
    estimatedTokens: Math.ceil(prompt.length / 4),
    selectedRows: selection.selected || [],
    compilerProvider: selection.provider || 'pure-node-fallback',
    compilerUsage: selection.usage || null,
    fallback: !selection.selected,
  };
}
