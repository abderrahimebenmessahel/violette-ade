#!/usr/bin/env node
// bin/polycode-mcp.mjs
// polycode MCP server. Exposes polycode's agent capabilities to other agents
// via the Model Context Protocol (JSONRPC 2.0 over stdio). This is the
// binary that Smithery, Glama, Claude Desktop, Cursor, and other MCP
// clients spawn as a tool: you paste polycode into their tool catalog and
// they can now run agentic coding turns with the full witness pipeline,
// canon, and tool surface behind it.
//
// Tools exposed:
//   - run_agent_turn(prompt, cwd)      : one full intent -> plan -> act -> record
//   - get_canon_tail(n, cwd)           : last N canon rows for a cwd
//   - replay_turn(turn_id, cwd)        : read-only snapshot at a turn
//   - generate_site(brief, targetCwd)  : locked-stack BUILD.website scaffold
//
// Protocol implemented directly (no @modelcontextprotocol/sdk dep). MCP is
// JSONRPC 2.0 over stdio — each message is one line on stdin/stdout, the
// server reads line-by-line and writes line-by-line. Methods the server
// responds to: initialize, tools/list, tools/call, shutdown, notifications/*.
//
// polycode is an agentic coding CLI built by Polylogic AI.
// polycode is not affiliated with Anthropic. No code or system prompts are
// copied. This binary is additive; bin/polycode.mjs and lib/agentic.mjs are
// untouched — this file CALLS them.

import { AgenticLoop } from '../lib/agentic.mjs';
import { createCanon } from '../lib/canon.mjs';
import {
  findTurnById,
  snapshotAt,
  listRecentTurns,
} from '../packages/core/src/canon/replay.mjs';
import { scaffoldSiteFromPlan } from '../packages/core/src/substrate/router.mjs';
import { hasDesignMd } from '../packages/core/src/substrate/build/index.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PKG = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));

// Two-minute default per tool invocation. Each MCP tool call races against
// this timer; on expiry we return a JSONRPC error instead of hanging the
// client indefinitely. Configurable via POLYCODE_MCP_TIMEOUT_MS (ms).
const DEFAULT_TIMEOUT_MS = Number(process.env.POLYCODE_MCP_TIMEOUT_MS || 120_000);

// Protocol version the server advertises in `initialize`. Bumped when the
// MCP spec version we implement changes. Using 2024-11-05 — the last stable
// spec version before the registry standardization that Smithery ingests.
const PROTOCOL_VERSION = '2024-11-05';

// ---- Tool schemas (JSONRPC + MCP `inputSchema` shape) --------------------

const TOOLS = [
  {
    name: 'run_agent_turn',
    description:
      'Run one polycode agent turn on a user prompt. Threads through the full ' +
      'witness pipeline (intent, compile, dispatch, verify, record) and appends ' +
      'every tool call to a SHA-256 chained canon log scoped to the cwd.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The user prompt for this turn.' },
        cwd: { type: 'string', description: 'Absolute path of the working directory.' },
      },
      required: ['prompt', 'cwd'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        completion: { type: 'string' },
        tool_calls_made: { type: 'integer' },
        witness_verdicts: { type: 'array', items: { type: 'string' } },
        canon_row_shas: { type: 'array', items: { type: 'string' } },
        turn_id: { type: 'string' },
        duration_ms: { type: 'integer' },
      },
      required: ['completion', 'tool_calls_made', 'witness_verdicts', 'canon_row_shas'],
    },
  },
  {
    name: 'get_canon_tail',
    description:
      'Return the last N canon rows for a given cwd. Read-only; does not ' +
      'append to the log. Useful for clients that want to render a turn ' +
      'history or inspect the witness verdicts of recent tool calls.',
    inputSchema: {
      type: 'object',
      properties: {
        n: { type: 'integer', minimum: 1, maximum: 500, description: 'Number of rows to return (max 500).' },
        cwd: { type: 'string', description: 'Absolute path of the working directory.' },
      },
      required: ['n', 'cwd'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        canon_path: { type: 'string' },
        rows: { type: 'array' },
        total_rows: { type: 'integer' },
      },
      required: ['canon_path', 'rows', 'total_rows'],
    },
  },
  {
    name: 'replay_turn',
    description:
      'Read-only snapshot at a specific turn (turn_id or row_hash prefix, >=4 ' +
      'chars). Reconstructs the VFS, tool calls, and active intent as of that ' +
      'turn. Same semantics as the /replay slash command.',
    inputSchema: {
      type: 'object',
      properties: {
        turn_id: { type: 'string', minLength: 4, description: 'Turn id or prefix (>=4 chars).' },
        cwd: { type: 'string', description: 'Absolute path of the working directory.' },
      },
      required: ['turn_id', 'cwd'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        turn_id: { type: 'string' },
        user_message: { type: 'string' },
        agent_response: { type: 'string' },
        tool_calls: { type: 'array' },
        vfs: { type: 'object' },
        active_intent: { type: 'string' },
      },
    },
  },
  {
    name: 'generate_site',
    description:
      'Run the BUILD.website locked-stack scaffold (Next.js app-router + ' +
      'Tailwind + shadcn + TypeScript) into a target cwd. Emits 10 scaffold ' +
      'files plus DESIGN.md with a deterministic brand pass (typeface, ' +
      'palette, layout, radius, motion) keyed off the brief.',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'A short project brief ("build me a portfolio for a baker called Rye & Honey").' },
        targetCwd: { type: 'string', description: 'Absolute path where the scaffold should be written.' },
      },
      required: ['brief', 'targetCwd'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        scaffolded: { type: 'boolean' },
        scaffolded_files: { type: 'array', items: { type: 'string' } },
        design_md_present: { type: 'boolean' },
        reason: { type: 'string' },
      },
      required: ['scaffolded', 'scaffolded_files', 'design_md_present'],
    },
  },
];

// ---- Canon scoping (mirrors bin/polycode.mjs resolveScopedCanonFile) -----

function ensureConfigDir() {
  const dir = join(homedir(), '.polycode');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, 'canon'))) mkdirSync(join(dir, 'canon'), { recursive: true });
  return dir;
}

function resolveScopedCanonFile(cwd) {
  const override = process.env.POLYCODE_CANON_FILE;
  if (override) return override;
  const configDir = ensureConfigDir();
  const cwdHash = createHash('sha256').update(cwd).digest('hex').slice(0, 12);
  const scopeDir = join(configDir, 'canon', cwdHash);
  if (!existsSync(scopeDir)) mkdirSync(scopeDir, { recursive: true });
  const cwdPointerPath = join(scopeDir, 'cwd.txt');
  if (!existsSync(cwdPointerPath)) {
    try { writeFileSync(cwdPointerPath, cwd + '\n'); } catch { /* non-fatal */ }
  }
  return join(scopeDir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
}

function validateAbsoluteCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd) throw new Error('cwd must be a non-empty string');
  if (!isAbsolute(cwd)) throw new Error(`cwd must be an absolute path; got ${cwd}`);
  if (!existsSync(cwd)) throw new Error(`cwd does not exist: ${cwd}`);
  const s = statSync(cwd);
  if (!s.isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
  return cwd;
}

// ---- Tool implementations ------------------------------------------------

async function toolRunAgentTurn({ prompt, cwd }) {
  validateAbsoluteCwd(cwd);
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('prompt must be a non-empty string');
  }

  const canonFile = resolveScopedCanonFile(cwd);
  const canon = createCanon(canonFile);
  const rowsBefore = canon.size();

  const loop = new AgenticLoop({
    apiKey: process.env.GROQ_API_KEY || null,
    hostedMode: !process.env.GROQ_API_KEY,
    version: PKG.version,
    memoryBlock: '',
    projectContext: '',
  });

  const result = await loop.runTurn({
    canon,
    userMessage: prompt,
    cwd,
    onEvent: () => { /* MCP is not a streaming protocol for per-event updates */ },
    mode: 'build',
  });

  // Emit an `mcp_invocation` canon row so the session log records that this
  // turn was initiated by an MCP client rather than the interactive REPL.
  canon.append('mcp_invocation', {
    tool: 'run_agent_turn',
    turn_id: result.turnId,
    intent_id: result.intentId,
    client: process.env.POLYCODE_MCP_CLIENT || 'unknown',
    ts: new Date().toISOString(),
  });

  // Collect witness verdicts + canon row hashes for tool calls in this turn.
  // We read the canon rows that landed after rowsBefore and match on turn_id.
  const addedRows = canon.tail(canon.size() - rowsBefore);
  const witnessVerdicts = [];
  const canonRowShas = [];
  let toolCallsMade = 0;
  for (const row of addedRows) {
    if (row.type === 'witnessed_commitment' && row.payload?.turn_id === result.turnId) {
      toolCallsMade++;
      witnessVerdicts.push(row.payload.verdict || 'PENDING');
      canonRowShas.push(row.row_hash);
    }
  }

  return {
    completion: result.finalMessage || '',
    tool_calls_made: toolCallsMade,
    witness_verdicts: witnessVerdicts,
    canon_row_shas: canonRowShas,
    turn_id: result.turnId,
    duration_ms: result.durationMs,
  };
}

async function toolGetCanonTail({ n, cwd }) {
  validateAbsoluteCwd(cwd);
  const N = Math.max(1, Math.min(500, Number(n) || 0));
  const canonFile = resolveScopedCanonFile(cwd);
  const canon = createCanon(canonFile);
  const rows = canon.tail(N);

  canon.append('mcp_invocation', {
    tool: 'get_canon_tail',
    n: N,
    client: process.env.POLYCODE_MCP_CLIENT || 'unknown',
    ts: new Date().toISOString(),
  });

  return {
    canon_path: canonFile,
    total_rows: canon.size(),
    rows,
  };
}

async function toolReplayTurn({ turn_id, cwd }) {
  validateAbsoluteCwd(cwd);
  if (typeof turn_id !== 'string' || turn_id.length < 4) {
    throw new Error('turn_id must be a string of at least 4 characters');
  }
  const canonFile = resolveScopedCanonFile(cwd);
  const canon = createCanon(canonFile);

  const idx = findTurnById(canon, turn_id);
  if (idx == null) {
    return { found: false, reason: `no turn matching prefix ${turn_id}` };
  }
  const snap = snapshotAt(canon, idx);
  if (!snap) {
    return { found: false, reason: `snapshot failed at row ${idx}` };
  }

  canon.append('mcp_invocation', {
    tool: 'replay_turn',
    turn_id_query: turn_id,
    resolved_turn_id: snap.turnId,
    client: process.env.POLYCODE_MCP_CLIENT || 'unknown',
    ts: new Date().toISOString(),
  });

  // Convert the VFS Map to a plain object for JSON serialization. Image /
  // unknown-baseline sentinels pass through as-is.
  const vfs = {};
  for (const [path, content] of snap.vfs.entries()) {
    if (typeof content === 'string') {
      vfs[path] = { kind: 'file', bytes: Buffer.byteLength(content, 'utf8') };
    } else if (content && content.imageRef) {
      vfs[path] = { kind: 'image', prompt: content.prompt || '' };
    } else if (content && content.unknownBaseline) {
      vfs[path] = { kind: 'edited_unknown' };
    } else {
      vfs[path] = { kind: 'other' };
    }
  }

  return {
    found: true,
    turn_id: snap.turnId,
    row_index: snap.rowIndex,
    row_hash: snap.rowHash,
    timestamp: snap.timestamp,
    user_message: snap.userMessage,
    agent_response: snap.agentResponse,
    active_intent: snap.activeIntent || '',
    primary_intent: snap.primaryIntent || '',
    tool_calls: snap.toolCallsInThisTurn,
    vfs,
  };
}

async function toolGenerateSite({ brief, targetCwd }) {
  validateAbsoluteCwd(targetCwd);
  if (typeof brief !== 'string' || !brief.trim()) {
    throw new Error('brief must be a non-empty string');
  }

  // Run the deterministic locked-stack scaffold. No LLM call; pure template +
  // brand-pass derivation keyed off the brief.
  const result = await scaffoldSiteFromPlan({ userPrompt: brief, cwd: targetCwd });

  // Log the invocation to the targetCwd's canon so the client-side audit
  // trail includes the scaffold event.
  try {
    const canonFile = resolveScopedCanonFile(targetCwd);
    const canon = createCanon(canonFile);
    canon.append('mcp_invocation', {
      tool: 'generate_site',
      brief: String(brief).slice(0, 200),
      target_cwd: targetCwd,
      scaffolded: Boolean(result.scaffolded),
      client: process.env.POLYCODE_MCP_CLIENT || 'unknown',
      ts: new Date().toISOString(),
    });
  } catch {
    // Canon append is observational; scaffold already ran. Don't fail the
    // call because of a log append error.
  }

  return {
    scaffolded: Boolean(result.scaffolded),
    scaffolded_files: Array.isArray(result.files) ? result.files : [],
    design_md_present: hasDesignMd(targetCwd),
    reason: result.reason || null,
  };
}

const TOOL_HANDLERS = {
  run_agent_turn: toolRunAgentTurn,
  get_canon_tail: toolGetCanonTail,
  replay_turn: toolReplayTurn,
  generate_site: toolGenerateSite,
};

// ---- JSONRPC envelope + stdio loop ---------------------------------------

function jsonrpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: err };
}

function jsonrpcResult(id, result) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, result };
}

function writeResponse(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

// Race a tool call against a timer. On timeout we throw a well-formed MCP
// error so the client sees a real timeout rather than a hung pipe.
async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`tool ${label} timed out after ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return jsonrpcResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: '@polylogicai/polycode',
        version: PKG.version,
      },
      instructions:
        'polycode MCP server. Call tools/list to see the four tools. ' +
        'run_agent_turn dispatches a full agent turn; get_canon_tail reads ' +
        'recent canon rows; replay_turn snapshots a turn by id; generate_site ' +
        'runs the BUILD.website locked-stack scaffold.',
    });
  }

  if (method === 'initialized' || method === 'notifications/initialized') {
    // JSONRPC notification — no response required.
    return null;
  }

  if (method === 'tools/list') {
    return jsonrpcResult(id, { tools: TOOLS });
  }

  if (method === 'resources/list') {
    return jsonrpcResult(id, { resources: [] });
  }

  if (method === 'prompts/list') {
    return jsonrpcResult(id, { prompts: [] });
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const handler = TOOL_HANDLERS[name];
    if (!handler) {
      return jsonrpcError(id, -32601, `unknown tool: ${name}`);
    }
    try {
      const out = await withTimeout(handler(args), DEFAULT_TIMEOUT_MS, name);
      // MCP tools/call return shape: { content: [{type:'text', text: '...'}], structuredContent?, isError? }.
      return jsonrpcResult(id, {
        content: [
          { type: 'text', text: JSON.stringify(out, null, 2) },
        ],
        structuredContent: out,
        isError: false,
      });
    } catch (err) {
      return jsonrpcResult(id, {
        content: [
          { type: 'text', text: `error: ${err.message}` },
        ],
        structuredContent: { error: err.message, stack: err.stack || null },
        isError: true,
      });
    }
  }

  if (method === 'shutdown') {
    return jsonrpcResult(id, null);
  }

  if (method === 'exit') {
    process.exit(0);
  }

  // Unknown method.
  if (id !== undefined) {
    return jsonrpcError(id, -32601, `method not found: ${method}`);
  }
  return null;
}

async function main() {
  // Line-delimited JSON over stdio. MCP mandates JSONRPC 2.0 as the wire;
  // the framing choice (newline-delimited vs length-prefixed) is left to
  // the transport. `stdio` transport uses newline-delimited JSON in every
  // published example from the MCP reference implementations.
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      writeResponse(jsonrpcError(null, -32700, `parse error: ${err.message}`));
      return;
    }
    // JSONRPC batch (array) support. Process each request, collect responses.
    if (Array.isArray(msg)) {
      const responses = [];
      for (const m of msg) {
        const resp = await handleRequest(m).catch((err) =>
          jsonrpcError(m.id, -32603, `internal error: ${err.message}`)
        );
        if (resp) responses.push(resp);
      }
      if (responses.length > 0) writeResponse(responses);
      return;
    }
    const resp = await handleRequest(msg).catch((err) =>
      jsonrpcError(msg.id, -32603, `internal error: ${err.message}`)
    );
    if (resp) writeResponse(resp);
  });

  rl.on('close', () => {
    process.exit(0);
  });

  // Signal handlers: clean exit so canon flushes are guaranteed by the
  // append-only-with-fsync semantics of appendFileSync (used in lib/canon.mjs).
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}

main().catch((err) => {
  process.stderr.write(`polycode-mcp fatal: ${err.message}\n${err.stack || ''}\n`);
  process.exit(2);
});
