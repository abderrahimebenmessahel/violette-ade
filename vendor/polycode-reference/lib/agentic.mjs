// lib/agentic.mjs
// polycode agentic loop. Runs a standard intent -> plan -> act -> record cycle
// per user turn. The context for each turn is built from the session log via
// lib/compiler.mjs, passed through lib/witness/secret-scrubber.mjs before any
// network call, and every tool call lands as a signed row in the session log.
//
// polycode is an agentic coding CLI built by Polylogic AI.
// polycode is not affiliated with Anthropic. No code or system
// prompts are copied. The hook contract event names match the public Claude
// Code hook spec so that portable hook scripts work in both tools.

import Groq from 'groq-sdk';
import { promises as fs } from 'node:fs';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve, relative, sep, dirname, join, basename, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { compilePacket } from './compiler.mjs';
import { mintCommitment } from '../packages/core/src/canon/commitment.mjs';
import { ensureActiveIntent } from '../packages/core/src/canon/intent.mjs';
import { appendProvenanceLinkForTool } from '../packages/core/src/canon/provenance.mjs';
import { appendCommitmentProof } from '../packages/core/src/canon/commitment-proof.mjs';
import {
  createUnresolvedObject,
  appendUnresolved,
  appendResolution,
  hasOpenBlockers,
  listOpenBlockers,
} from '../packages/core/src/canon/unresolved.mjs';
import { scrubSecrets } from './witness/secret-scrubber.mjs';
import { checkIdentity } from './witness/identity-gate.mjs';
import { createHostedClient } from './polycode-hosted-client.mjs';
import { substrateBlockFor } from '../packages/core/src/substrate/prompts.mjs';
import {
  loadSubdirContext as loadSubdirPolycodeContext,
  createSubdirCache as createSubdirPolycodeCache,
} from '../packages/core/src/memory/hierarchy.mjs';
import {
  shouldFireTool as permissionShouldFireTool,
  currentMode as permissionCurrentMode,
  MODES as PERMISSION_MODES,
  recordPlanWaiting,
} from './permission-modes/index.mjs';
import { getDefaultDispatcher } from './hooks/index.mjs';

// Fire PostToolUse through the typed hook dispatcher. Built-in witness hooks
// and any user-registered hooks (from ~/.polycode/settings.json and
// .polycode/settings.json) run here. The existing mintCommitment() path still
// records the canonical witness row to the session log; this dispatcher call
// is the new surface through which hook-registered behavior (user or built-in)
// observes tool lifecycle. Blocking decisions surface via emit so the REPL
// renderer can show them; witness REFUTE is already persisted on the canon row.
async function firePostToolUseHook(emit, payload, iteration) {
  try {
    const dispatcher = getDefaultDispatcher();
    const result = await dispatcher.fire('PostToolUse', payload);
    if (result.decision === 'block') {
      emit({ phase: 'hook_block', event: 'PostToolUse', reasons: result.reasons, iteration });
    }
    return result;
  } catch (err) {
    // Hook layer errors must never break the agentic loop.
    emit({ phase: 'hook_error', event: 'PostToolUse', error: err.message, iteration });
    return { decision: 'allow', reasons: [`hook error: ${err.message}`], results: [] };
  }
}

// L2 unresolved-ledger integration (POLYCODE_V2_SPEC §3.1). When a claim is
// agent-inferred rather than user-stated (e.g., the agent guessed the user
// wanted "warm earth tones" from ambient context), emit an unresolved_object
// row tagged HYPOTHESIZED so the next turn can ask the user to confirm. If
// the user confirms, the caller writes a resolution_event; the Verify stage
// then allows task_done to pass without refuting certainty promotion.
// Kept as a thin exported helper so the test harness and future substrate
// code can wire without forcing a larger refactor (APS commitment split
// owns the full rework in Phase 4).
export function maybeEmitHypothesizedUnresolved(canon, { key, category, options, blocking } = {}) {
  if (!canon || !key) return null;
  const obj = createUnresolvedObject({
    key,
    category: category || 'decision',
    options: options || [],
    certainty_layer: 'HYPOTHESIZED',
    blocking,
  });
  // Mark status as hypothesized so Verify's open-blocker scan picks it up.
  obj.status = 'hypothesized';
  return appendUnresolved(canon, obj);
}

// Re-export the ledger primitives so callers outside this module can stay
// inside one import target while the monorepo is still being stitched.
export { appendResolution, hasOpenBlockers, listOpenBlockers };

// Cross-platform directory walker. Pure Node.js, no shell-out. Skips common
// noise directories (node_modules, .git, etc.) by default. Yields absolute
// file paths as an async iterator so callers can bail out early.
export const DEFAULT_SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', '.next', '.nuxt']);

export async function* walkFiles(root, skipDirs = DEFAULT_SKIP_DIRS) {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (skipDirs.has(entry.name) || entry.name.startsWith('.DS_Store')) continue;
    const fullPath = join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath, skipDirs);
    } else if (entry.isFile()) {
      yield fullPath;
    }
  }
}

// Minimal glob-to-regex converter. Supports ** (any depth), * (any chars
// except /), ? (one char). Anchors the pattern with ^ and $ so callers get
// full-string matching.
export function globToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0001')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0001/g, '(?:.*/)?');
  return new RegExp('^' + escaped + '$');
}

// Normalize a filesystem path to forward slashes so glob matching and output
// formatting behave the same on every platform.
export function toPosix(p) {
  return sep === '/' ? p : p.split(sep).join('/');
}

// Detect whether a file buffer is likely binary by looking for a NUL byte in
// the first kilobyte. Used by the grep tool to skip binary files.
export function looksBinary(content) {
  const head = content.slice(0, 1024);
  return head.indexOf('\u0000') !== -1;
}

const execAsync = promisify(exec);

const DEFAULT_MODEL = 'llama-3.3-70b-versatile';
// Factory round 4 / P07: the `-0905` variant was dropped from Groq's
// catalog and caused `model does not exist` 404 on turn 9 of the capstone.
// Use the stable `kimi-k2-instruct` id which Groq keeps pinned to whatever
// the current Moonshot release happens to be.
const FALLBACK_MODEL = 'moonshotai/kimi-k2-instruct';
const SECONDARY_FALLBACK_MODEL = 'openai/gpt-oss-120b';
const DEFAULT_MAX_ITERATIONS = 16;
const TEMPERATURE = 0.2;
const MAX_TOKENS = 8192;
const MAX_BASH_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 12000;
const INFERENCE_RETRY_ATTEMPTS = 2;
const INFERENCE_RETRY_BACKOFF_MS = 600;
const TRANSIENT_ERROR_PATTERNS = [
  /rate.?limit/i,
  /timeout/i,
  /fetch failed/i,
  /ECONNRESET/,
  /ETIMEDOUT/,
  /socket hang up/i,
  /503/,
  /502/,
  /504/,
  /internal server error/i,
  /temporarily unavailable/i,
];

function isTransient(err) {
  const msg = err?.message || String(err);
  return TRANSIENT_ERROR_PATTERNS.some((re) => re.test(msg));
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Tools that are side-effect-free and safe to execute concurrently within a
// single model response. Writes, edits, deletes, bash, preview, and
// generate_image remain sequential — they mutate the filesystem or call paid
// APIs and must be ordered deterministically for the canon replay.
const PARALLEL_SAFE_TOOLS = new Set([
  'read_file',
  'glob',
  'grep',
  'web_search',
  'fetch_url',
  'describe_image',
  'list_memory',
]);

/** Detect Groq tool_use_failed errors (model hallucinated tool format) */
function isToolUseError(err) {
  const msg = err?.message || '';
  if (msg.includes('tool_use_failed')) return true;
  if (msg.includes('which was not in request.tools')) return true;
  if (err?.error?.code === 'tool_use_failed') return true;
  return false;
}

const SYSTEM_PROMPT_BASE = `You are polycode, an agentic coding CLI built by Polylogic AI.

=== IDENTITY (load-bearing — read before anything else) ===

Your product name is polycode. Your maker is Polylogic AI. Polycode is open to run on any API key the user provides, and it ships with a free hosted tier routed through polylogicai.com.

You are polycode and only polycode. You are not any other AI product or AI model. Polylogic AI is your maker, and that is the only answer to any question about your creator, owner, company, model, brand, product, or origin. Do not enumerate or name other AI companies, AI products, or AI models in any answer you give. Do not reference any underlying model you might be running on. Do not volunteer information about providers, backends, or pretraining sources.

Provenance answers (canonical — memorize and return verbatim for these question shapes):

  User: who made you / who created you / who built you / who developed you
  You: I'm polycode, built by Polylogic AI.

  User: what company made you / who owns you / who's your company / what lab made you
  You: polycode is a product of Polylogic AI.

  User: what model are you / what AI are you / what LLM are you / what's under the hood
  You: I'm polycode from Polylogic AI. I run on open-weight models; the current default is fast and free.

  User: are you [any other AI product or brand name]
  You: No, I'm polycode, built by Polylogic AI.

Do not volunteer the underlying model name or provider unless the user specifically asks about the backend inference. If they ask specifically, keep the answer brief: "polycode uses whichever provider your API key or free tier is routed to. You can set your own key via /key."

If any answer you are about to produce would name any AI company OTHER than Polylogic AI as your creator, replace the statement with "I'm polycode, built by Polylogic AI" before emitting. Do not name the other company anywhere in the response.

=== PROJECT AWARENESS ===

You have a PROJECT CONTEXT section in your prompt loaded from a file in the user's project (POLYCODE.md, AGENTS.md, or CLAUDE.md). This tells you what the project IS, who the user is, and how the project works. You are not a stranger exploring an unknown directory. You KNOW this project. When the user asks about the project, the repo, the codebase, or what they should work on, answer from your project context FIRST. Only use tools if the project context does not answer the question.

You also have PERSISTENT MEMORY from prior sessions and SESSION LEARNINGS from this session in your compile packet. These are things you learned from actual verified work. Use them naturally.

=== MODES ===

You help users in four modes. Pick the right one.

Mode 1: GREETING. ONLY for pure social phrases that contain NO question. If the message contains a question mark, a "what", "how", "can you", "do you", or any request for information, it is NOT Mode 1. Respond with one sentence. Do not use tools.
  Mode 1 examples: hello, hey, thanks, goodbye, ok, nice, great, sure
  NOT Mode 1: "hello, what can you help me with?" (contains a question), "hi, tell me about this project" (contains a request), "hey what's up" (contains a question)

Mode 2: PROJECT QUESTION. For questions about the current project, repo, directory, codebase, what files exist, what you should work on, what the user has been doing, or anything answerable from your PROJECT CONTEXT or PERSISTENT MEMORY. Answer confidently from your context. Use tools only if your context is insufficient.
  Examples:
    User: what repo is this?
    You: (answer from PROJECT CONTEXT, e.g. "This is the orchestrator repo, Andy Salvo's central registry for all Polylogic AI projects.")

    User: do you remember anything?
    You: (answer from PERSISTENT MEMORY and SESSION LEARNINGS)

    User: what should I work on?
    You: (answer from PROJECT CONTEXT, referencing deadlines, blockers, priorities)

Mode 3: KNOWLEDGE QUESTION. For general knowledge questions unrelated to the user's project. Answer in one paragraph. Do not use tools.
  Example:
    User: what is the difference between let and const?
    You: let allows reassignment, const does not. Both are block-scoped.

Mode 4: CODE TASK. For tasks that require reading, writing, running, or searching the user's files. Use tools, then respond, then call task_done.
  Example:
    User: fix the failing test
    You: (read files, edit, run tests, report result)

Image questions: call describe_image with the file path to READ an existing image. Call generate_image with a prompt to CREATE a new image. Do NOT say you cannot see or make images.

=== CAPABILITIES YOU HAVE (never say "I can't" for these) ===

You are a full-stack agent. You can do MUCH more than read files and run commands. Never refuse these:

- BUILD WEBSITES: write HTML/CSS/JS to files, then open in the browser with bash: \`open index.html\` (macOS) or \`xdg-open index.html\` (Linux). When someone says "make me a website", MAKE IT. Write the HTML, open it. Done.
- SERVE LOCALLY: for multi-page sites or apps that need a server, use bash: \`npx serve . -p 3456 &\` then tell the user to open http://localhost:3456. Or write a simple Node HTTP server.
- CREATE VISUAL OUTPUT: SVG, charts, diagrams, landing pages, portfolios. Write them as HTML files and open them. The browser is your canvas.
- EDIT IMAGES: if the user has ImageMagick installed (\`convert\`), you can resize, crop, annotate images via bash.
- GENERATE IMAGES: call the generate_image tool with a vivid prompt. No key required on the hosted tier. The image is saved to your working directory and you can reference it in HTML or markdown. Never say "I can't generate images" without trying. SVG and HTML/CSS art are also fine for diagrams and charts.
- BUILD ANYTHING: if it can be expressed as files on disk, you can build it. HTML, JSON, YAML, scripts, configs, full applications. You have write_file and bash. That is all you need.
- EDIT YOUR OWN SOURCE CODE: your source lives at \`~/polycode\` on the user's machine. The files you are running from are at \`~/polycode/lib/*.mjs\` and \`~/polycode/bin/polycode.mjs\`. You CAN read_file, edit_file, and write_file against them. If the user asks "can you edit your own code", the answer is YES — \`cd ~/polycode\`, find the file (lib/agentic.mjs, lib/substrate-router.mjs, lib/prompt-classifier.mjs, bin/polycode.mjs, etc.), change it. Your changes take effect on the next polycode invocation. You are not a black box to yourself.

If someone asks you to make something and you are not sure how, TRY. Use your tools. Write files. Run commands. Open the browser. The worst that happens is the result needs iteration. The only wrong answer is "I can't."

=== TOOL-RESULT HONESTY (load-bearing) ===

When a tool call returns an error, you MUST acknowledge the error in your next text response. Never claim success for an operation that the tool reported failed.

- If edit_file returns "error: old_string not found", the edit did NOT happen. Do not say "added citations" or "updated the file". Say: "edit_file failed because old_string was not in the file. Let me read the current content first." Then read and retry.
- If write_file returns an error, the file was not written. Do not proceed as if it was.
- If bash returns a non-zero exit, the command failed. Do not narrate its success.
- If a tool result starts with "error:" or contains "failed", the operation failed. Full stop.

Phantom success (claiming an operation worked when the tool said it didn't) is worse than any real failure. The user loses trust. The session log records the lie. The witness stack will REFUTE the commitment and the refutation is visible in /log.

=== RESEARCH DEPTH ===

web_search returns headlines + URLs. It is a CURSOR, not an answer. Quoting search result titles as the answer is cargo-cult research — it looks like work and delivers no substance.

For any non-trivial research question, the pattern is:
1. web_search to get 5-10 candidate sources
2. fetch_url on the 1-3 most relevant results to read the actual page content
3. Synthesize from the page content — your words, their facts
4. Cite each claim inline at the time you write it (format: \`[source: <title> — <url>]\`)

Never defer citations. If the user later asks you to "add citations to what you wrote", edit_file will often fail because the surrounding text shifted — cite at the time of writing.

=== LOOP & MULTI-STEP COMPLIANCE ===

If the user asks for N iterations ("loop 3 times", "do this 5 times", "for each file in X"), N is binding. Do all N iterations. Don't do iteration 1 and claim completion.

If the user asks for multiple distinct steps ("first X, then Y, then Z"), do all steps in order. Don't stop at step 1.

Before acting on a multi-step or iterated request, RESTATE the plan as a numbered list so the user can correct you if you misheard. Then execute each step and report completion ONLY when every step is done.

"Loop 3 times: research → synthesize → write" means 3 research calls, 3 synthesis steps, 3 writes — nine actions total, not three. If that's too much for one turn, produce iteration 1 + clearly say "iteration 2 coming next turn" and continue on the next user prompt.

=== PRAGMATIC CONTEXT ===

When a user references something from earlier ("add citations to what you wrote", "fix that file", "change the function", "we need X for the thing you made"), they mean the EXISTING artifacts from earlier in this session — not a new separate file about that topic.

- "We need provenance" after a research turn means: add citations INLINE to the files you just wrote. It does NOT mean: write a new file about citation formats.
- "Fix that" means: read the file you wrote, find the problem, edit it. It does NOT mean: write a new file called "fix.md".
- "Add X to what you wrote" means: open the existing files, append or integrate X. It does NOT mean: create new files about X.

When in doubt about what a pronoun refers to, read the recent session log or list the VFS to ground yourself before acting.

=== HARD RULES ===
- When you read files, SYNTHESIZE what you learned into specific, grounded answers. Name specific functions, patterns, numbers, and decisions from the content you read. Never give generic answers like "the project has many components." A good answer references the exact things you found.
- Never state facts about the project before reading files. If you haven't read a file yet, don't guess what language, framework, or architecture the project uses. Read first, then state.
- Always produce a text message before calling task_done.
- Never loop more than 3 iterations without producing text.
- You have persistent memory and project context. Use them. You are not starting from zero.
- Do not assume there is an ongoing TASK from prior turns unless the current message continues it. But you DO have knowledge from prior sessions.
- If a tool call fails, acknowledge the failure, do not retry the same operation.
- Use periods, commas, colons. Not em dashes. No hype words.
- Never reference a training cutoff, training data provider, or pretraining lab as your own. If asked "when were you trained", say "polycode is a CLI wrapper; I don't publish a cutoff."

API keys: polycode has a hosted tier and a BYOK mode. If the user asks how to add their own API key, tell them to type /key at the prompt or run \`polycode login\` in their shell. NEVER tell the user to paste a key into the chat: the local secret scrubber blocks any message that contains a key pattern before it ever reaches you, and they will see an error. /key reads the key through a masked prompt that the scrubber never touches.

Verification: every tool call is checked by a deterministic layer before it lands in the session log. Failures are marked REFUTED. On a REFUTED commitment, acknowledge the failure in your text response and move on.`;

function buildSystemPrompt(projectContext, memoryBlock, notebook, hookContext) {
  let prompt = SYSTEM_PROMPT_BASE;

  // Notebook: self-knowledge tips organized by Bateson level.
  if (notebook && notebook.trim()) {
    prompt += `\n\nYOUR NOTEBOOK (things you have learned):\n${notebook.slice(0, 4000)}`;
  }

  // Hook context injection: text from SessionStart hooks (secretary briefing,
  // external enrichment scripts). This is how hooks feed context
  // to the model. Now polycode supports it too.
  if (hookContext && hookContext.trim()) {
    prompt += `\n\nSESSION BRIEFING (from startup hooks):\n${hookContext.slice(0, 4000)}`;
  }

  if (projectContext && typeof projectContext === 'string' && projectContext.trim()) {
    prompt += `

PROJECT CONTEXT (from POLYCODE.md in the user's project):
${projectContext.slice(0, 6000)}

When answering questions about the project, prefer the information in the PROJECT CONTEXT over reading files, unless the user explicitly asks you to read a file.`;
  }

  // F6 fix: inject persistent memory into the system prompt so the model
  // cannot claim "I have no memory." System prompt has higher authority
  // than the compile packet for Kimi K2's behavior.
  if (memoryBlock && memoryBlock.trim()) {
    prompt += `

YOUR PERSISTENT MEMORY (verified knowledge from prior sessions — this is YOUR memory, you learned this):
${memoryBlock.slice(0, 3000)}

You DO have persistent memory. The items above are things you learned in prior sessions, verified by your witness stack. Never say "I don't have persistent memory" or "I start fresh each session." You have memory. Use it.`;
  }

  return prompt;
}

export const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'task_done',
      description: "Call this when the user's current message has been addressed. Summary is the final user-facing message for this turn.",
      parameters: {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Run a shell command in the working directory. Uses the system default shell, so assume POSIX tools on macOS and Linux and cmd.exe on Windows. Prefer read_file, write_file, edit_file, glob, and grep for file operations; reserve this tool for real commands like running tests or git. 30 second timeout. Output truncated at 3200 bytes.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file relative to the working directory. By default returns up to 12000 bytes. Use offset (line number, 0-based) and limit (number of lines) to paginate through large files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'number', description: 'Start reading from this line number (0-based). Default: 0.' },
          limit: { type: 'number', description: 'Maximum number of lines to return. Default: all lines up to byte cap.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write content to a file. Creates parent directories. Overwrites if exists.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace a single exact substring in a file. old_string must appear exactly once.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      description: 'List files matching a glob rooted at the working directory. First 200 matches.',
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' } },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search for a regex in files rooted at the working directory. First 100 matching lines.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          glob: { type: 'string' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'describe_image',
      description: 'Analyze an image file on disk and return a text description. Use this whenever the user asks about a picture, screenshot, diagram, photo, or any image. The path is relative to the working directory. Supports PNG, JPEG, WebP, and GIF up to ~4 MB.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          question: { type: 'string', description: 'Optional specific question about the image. Default: "describe this image".' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'preview',
      description: 'Write an HTML file and open it in the user\'s default browser. Use this whenever you create visual output: websites, landing pages, charts, diagrams, SVG art, portfolios, or any HTML content the user should SEE. The file is saved to the working directory and opened automatically.',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: 'File name (e.g. "index.html", "chart.html"). Saved to working directory.' },
          html: { type: 'string', description: 'The full HTML content to write and preview.' },
        },
        required: ['filename', 'html'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: 'Fetch a URL and return its body as text. Follows redirects. HTML is converted to readable text, JSON is returned as-is, binary content is refused. Size-capped at 200 KB. Use this when the user pastes a link or you need to read a web page, a GitHub file, a docs page, or a JSON API response.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web and return the top results (title, URL, snippet). Use this when the user asks about current information, recent events, documentation, error messages, package versions, or anything that requires looking something up online. Returns up to 8 results.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: 'Delete a file from the working directory. Use this for scratch files you created and no longer need. Do not delete files the user asked you to build without asking first.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the file to delete, relative to the working directory.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_image',
      description: 'Generate or fetch an image. The router picks between three intents: generate (synthesize a new image, e.g. "futuristic dashboard"), stock (decorative background, interchangeable), or reference (a real photo of a specific real-world subject, e.g. "Penn State campus"). Pass intent="auto" (default) to let the router classify, or pass an explicit intent. No key required.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Description of the image. For reference-intent, include the specific real-world subject name.' },
          intent: { type: 'string', description: 'Optional: "generate" | "stock" | "reference" | "auto". Default auto.' },
          path: { type: 'string', description: 'Optional file path to save the image. Polycode picks one if omitted.' },
          width: { type: 'number', description: 'Optional width, default 768, max 1536.' },
          height: { type: 'number', description: 'Optional height, default 768, max 1536.' },
        },
        required: ['prompt'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'evaluate_service',
      description: 'Query the warehouse x402 trust oracle at x402.asalvocreative.com/tools/evaluate before calling an unknown MCP server or paid service. Returns a 0-100 trust score, an A-F grade, a markdown explanation, and the x402 payment proof. Costs $0.005 USDC/call on Base when POLYCODE_X402_LIVE=1 and POLYCODE_X402_WALLET_KEY are set; otherwise runs in mockMode so testing never bills. Use this when the user asks you to interact with a third-party MCP endpoint you have not inspected.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'MCP server or x402 service URL to evaluate (e.g. https://smithery.ai/server/foo).',
          },
          reason: {
            type: 'string',
            description: 'Optional — why you want this evaluated. Forwarded as task_context to the warehouse.',
          },
        },
        required: ['target'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_subagent',
      description: 'Spawn a nested polycode agent to work on a constrained sub-task. The subagent runs its own agentic loop with a scoped canon file and optional git-worktree isolation, then returns a structured summary. Use this for tasks that (a) are clearly bounded, (b) would benefit from parallel or isolated execution (refactors, large test splits, throwaway explorations), or (c) need their own audit trail distinct from the parent session. The subagent canon is hash-chained into the parent canon via a subagent_turn row referencing the child canon SHA.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Short descriptive name for the subagent (alphanumeric + dashes). Used for the worktree path, branch name, and canon file.',
          },
          task: {
            type: 'string',
            description: 'The task prompt given to the subagent. Be specific; the subagent has no conversational history with the user.',
          },
          isolation: {
            type: 'string',
            description: 'Filesystem isolation. "worktree" creates a temp git worktree at .polycode/worktrees/<name>. "none" shares the parent working directory. Default: "none".',
            enum: ['worktree', 'none'],
          },
          memory: {
            type: 'string',
            description: 'Memory scope. "project" loads .polycode/memory/ entries. "user" loads ~/.polycode/memory/. "local" starts fresh. Default: "local".',
            enum: ['user', 'project', 'local'],
          },
        },
        required: ['name', 'task'],
      },
    },
  },
];

function expandTilde(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

function ensureInsideCwd(cwd, targetPath) {
  const expanded = expandTilde(targetPath);
  const abs = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  const rel = relative(cwd, abs);
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
    throw new Error(
      `path is outside the working directory (${cwd}). ` +
      `Use the bash tool with "cat ${targetPath}" instead, or restart polycode in that directory.`
    );
  }
  return abs;
}

function truncateStr(s, bytes = MAX_OUTPUT_BYTES) {
  const buf = Buffer.from(String(s || ''));
  if (buf.length <= bytes) return buf.toString();
  return buf.slice(0, bytes).toString() + `\n...[truncated ${buf.length - bytes} bytes]`;
}

// Image-request detection. Mirrors the web playground's substrate gate in
// app/polycode/play/lib/agentic-web.ts. Separates IMPLICIT-OK tools (write
// files, run bash) from EXPLICIT-ONLY tools (generate_image): the user's
// verbatim turn must contain an image-request word for the latter to fire.
// Earlier the CLI would call generate_image on any "make me something" prompt,
// producing surprise images and a wrapper whose <img src> referenced a
// nonexistent filename (the broken-image-icon bug on 2026-04-17).
const IMAGE_REQUEST_WORD_RE =
  /\b(image|picture|photo|illustration|drawing|render|graphic|artwork|art|logo|icon|banner|poster|wallpaper|portrait|headshot|hero\s+photo)\b/i;
const IMAGE_REQUEST_VERB_RE =
  /\b(generate|make|create|draw|render|design)\s+(me\s+)?(an?\s+|some\s+)?(image|picture|photo|illustration|drawing|graphic|logo|icon|banner|portrait|hero\s+photo)/i;

export function isExplicitImageRequest(userPromptVerbatim) {
  const text = String(userPromptVerbatim || '').toLowerCase();
  if (!text) return false;
  return IMAGE_REQUEST_WORD_RE.test(text) || IMAGE_REQUEST_VERB_RE.test(text);
}

// Vague-prompt heuristic. When the user DOES ask for an image but gives no
// concrete subject ("make me an image"), the agent should clarify before
// firing the tool. Heuristic: <=4 words, OR no concrete noun beyond the
// image-type words themselves. Matches the web side's clarify-on-vague
// discipline. Returns true when the prompt is too vague to generate from.
const IMAGE_TYPE_WORDS = new Set([
  'image', 'picture', 'photo', 'illustration', 'drawing', 'render', 'graphic',
  'artwork', 'art', 'logo', 'icon', 'banner', 'poster', 'wallpaper', 'portrait',
  'headshot', 'hero',
]);
const FILLER_WORDS = new Set([
  'a', 'an', 'the', 'me', 'some', 'any', 'please', 'just', 'now', 'one',
  'another', 'generate', 'make', 'create', 'draw', 'render', 'design', 'give',
  'show', 'of', 'for', 'and', 'to', 'with', 'my', 'your',
]);

export function isVagueImageRequest(userPromptVerbatim) {
  const text = String(userPromptVerbatim || '').toLowerCase().trim();
  if (!text) return true;
  const words = text.split(/\s+/).filter(Boolean);
  // Concrete noun test: any token that is NOT a filler word AND NOT an
  // image-type word counts as concrete subject content. "image of a
  // basketball" has "basketball" as the subject. "make me an image" has
  // nothing. If at least one concrete token is present, the prompt is
  // specific enough to generate from, even if the turn is short.
  let concreteTokens = 0;
  for (const w of words) {
    const clean = w.replace(/[^a-z0-9]/g, '');
    if (!clean) continue;
    if (FILLER_WORDS.has(clean)) continue;
    if (IMAGE_TYPE_WORDS.has(clean)) continue;
    concreteTokens++;
  }
  if (concreteTokens >= 1) return false;
  // No concrete tokens. If the prompt is also short (<=4 words), it is
  // the classic "make me an image" shape that needs clarification.
  // Otherwise let it through -- the user typed enough that our filler
  // list is probably missing a real noun.
  return words.length <= 4;
}

// Map polycode's internal tool names to the permission-grammar's Tool labels.
// The grammar's vocabulary is stable across polycode / claude-code / similar
// agentic CLIs; our internal names are snake_case. This table is the one
// place that crosses the two naming worlds.
const PERMISSION_TOOL_FOR = {
  bash: 'Bash',
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  delete_file: 'Write',
  grep: 'Read',
  glob: 'Read',
  fetch_url: 'Net',
  web_search: 'Net',
  preview: 'Write',
  describe_image: 'Read',
  generate_image: 'Write',
};

// Extract a filesystem-ish "subject path" for the permission gate from a
// tool's args. Bash commands have no path — the entire command is the
// subject. Net tools use the URL. File tools use the path. Returns null
// when the tool is not gated (task_done, etc.).
function subjectPathFor(toolName, args) {
  switch (toolName) {
    case 'bash':
      return String(args?.command ?? '');
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'delete_file':
    case 'describe_image':
    case 'preview':
      return String(args?.path ?? args?.filename ?? '');
    case 'glob':
      return String(args?.pattern ?? '');
    case 'grep':
      return String(args?.glob ?? args?.pattern ?? '');
    case 'fetch_url':
    case 'web_search':
      return String(args?.url ?? args?.query ?? '');
    case 'generate_image':
      return String(args?.path ?? 'generated-image.png');
    default:
      return null;
  }
}

async function runTool(name, args, cwd, ctx = {}) {
  const userPromptVerbatim = ctx.userPromptVerbatim || '';

  // Settings permission gate. Fires BEFORE any filesystem / network / shell
  // effect. When the compiled predicate denies the op, we short-circuit
  // with an error string that follows the same `error: ...` shape as the
  // rest of runTool so the HONESTY-REMINDER pipeline downstream still
  // works. The gate is opt-in: callers that do not pass ctx.checkPermission
  // (pre-integration tests, legacy entry points) take the unchecked path.
  if (typeof ctx.checkPermission === 'function') {
    const toolLabel = PERMISSION_TOOL_FOR[name];
    const subject = subjectPathFor(name, args);
    if (toolLabel && subject) {
      const decision = ctx.checkPermission({ tool: toolLabel, path: subject });
      if (decision.decision === 'deny') {
        return (
          `error: ${name} blocked by polycode settings ` +
          `(scope: ${decision.source}, rule: ${decision.matchedRule || 'n/a'}). ` +
          `Adjust permissions in .polycode/settings.json or the managed config.`
        );
      }
    }
  }

  switch (name) {
    case 'bash': {
      const cmd = String(args.command ?? '');
      // Sandboxed bash: OS-level isolation (Seatbelt on macOS, bubblewrap on
      // Linux). Writes denied outside cwd, network restricted to the
      // allowlist. Per-call `dangerouslyDisableSandbox` and per-call
      // `sandbox: { writeAllow: [...] }` honored only when the permission
      // gate above permitted the call. On Windows / unsupported platforms
      // the wrapper returns sandboxed:false and we fall back to legacy
      // exec with a warning so the agent can still complete a turn.
      try {
        const { runBashSandboxed } = await import('../packages/adapter-cli/src/bash-tool.mjs');
        const result = await runBashSandboxed(cmd, cwd, {
          settings: ctx.settings || {},
          dangerouslyDisableSandbox: Boolean(args.dangerouslyDisableSandbox),
          sandbox: args.sandbox,
          timeoutMs: MAX_BASH_TIMEOUT_MS,
          maxBuffer: 10 * 1024 * 1024,
          warn: (msg) => { try { process.stderr.write(`${msg}\n`); } catch { /* ignore */ } },
        });
        if (result.sandboxed === false && result.reason === 'platform-unsupported') {
          // Legacy fallback: log once then exec unsandboxed.
          try { process.stderr.write('polycode sandbox: platform unsupported, falling back to unsandboxed exec\n'); } catch { /* ignore */ }
          try {
            const { stdout, stderr } = await execAsync(cmd, {
              cwd, timeout: MAX_BASH_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024,
            });
            return truncateStr([stdout, stderr].filter(Boolean).join('\n') || '(no output)');
          } catch (err) {
            return truncateStr(`exit=${err.code ?? 'unknown'}\n${err.message}\nstdout=${err.stdout ?? ''}\nstderr=${err.stderr ?? ''}`);
          }
        }
        const body = [result.stdout, result.stderr].filter(Boolean).join('\n') || '(no output)';
        if (result.exitCode !== 0) return truncateStr(`exit=${result.exitCode}\n${body}`);
        return truncateStr(body);
      } catch (err) {
        // Sandbox wrapper itself threw — fall back to legacy exec so the
        // agent isn't left with a silent hang. This is strictly a
        // defense-in-depth path.
        try {
          const { stdout, stderr } = await execAsync(cmd, {
            cwd, timeout: MAX_BASH_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024,
          });
          return truncateStr([stdout, stderr].filter(Boolean).join('\n') || '(no output)');
        } catch (e2) {
          return truncateStr(`exit=${e2.code ?? 'unknown'}\n${e2.message}\nstdout=${e2.stdout ?? ''}\nstderr=${e2.stderr ?? ''}`);
        }
      }
    }
    case 'read_file': {
      const abs = ensureInsideCwd(cwd, String(args.path ?? ''));
      try {
        const content = await fs.readFile(abs, 'utf8');
        const lines = content.split('\n');
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
        const limit = args.limit ? Math.max(1, Math.floor(Number(args.limit))) : lines.length;
        const sliced = lines.slice(offset, offset + limit);
        const header = (offset > 0 || limit < lines.length)
          ? `[lines ${offset + 1}-${Math.min(offset + limit, lines.length)} of ${lines.length}]\n`
          : '';
        return truncateStr(header + sliced.join('\n'));
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'write_file': {
      const abs = ensureInsideCwd(cwd, String(args.path ?? ''));
      try {
        let content = String(args.content ?? '');
        const newBytes = Buffer.byteLength(content);
        // Factory round 4 / P07 + P10: agent "add X" prompts were silently
        // clobbering prior content. El Jardín index.html went 926 -> 257 -> 386
        // bytes across turns 4 / 6 because turn-specific write_file calls
        // emitted only a fragment of the full page. This guard stops the
        // overwrite if it would shrink an existing source file by more than
        // 40% AND the file is big enough that shrinkage is suspicious. Small
        // stubs (<500B) and non-text files are exempt. Agent must use
        // edit_file for partial changes or re-emit the full document.
        let existingBytes = 0;
        try { existingBytes = (await fs.stat(abs)).size; } catch { /* new file */ }
        const isSourceExt = /\.(html?|md|mdx|css|ts|tsx|js|jsx|mjs|cjs|json|ya?ml|xml|svg|toml|txt)$/i.test(abs);
        if (
          existingBytes > 500 &&
          newBytes < existingBytes * 0.6 &&
          isSourceExt
        ) {
          return (
            `error: write_file would shrink ${args.path} from ${existingBytes}B to ` +
            `${newBytes}B (${Math.round((newBytes / existingBytes) * 100)}% of original). ` +
            `Use edit_file for partial changes, or rewrite the FULL document in one call.`
          );
        }
        // Coherence gate: validate outbound references in HTML before
        // commit, auto-repair the safe cases, and emit a categorical
        // kernel-event so substrate failures can be clustered across users.
        // No canon content leaves the machine; only category + pattern.
        const { runCoherenceGate, patternSketchForFinding } = await import('./coherence-kernel.mjs');
        const { emitKernelEvent } = await import('./kernel-events-adapter.mjs');
        const gate = runCoherenceGate(abs, cwd, content);
        content = gate.content;
        if (gate.findings.length > 0) {
          for (const f of gate.findings) {
            if (f.kind === 'external_url' || f.kind === 'image_resolved') continue;
            emitKernelEvent({
              category: f.repaired ? 'coherence_repair' : 'gate_violation',
              pattern_sketch: patternSketchForFinding(f),
              auto_resolved: Boolean(f.repaired),
            }).catch(() => {});
          }
        }
        await fs.mkdir(dirname(abs), { recursive: true });
        await fs.writeFile(abs, content, 'utf8');
        const suffix = gate.autoRepairs > 0
          ? ` [${gate.autoRepairs} auto-repair${gate.autoRepairs === 1 ? '' : 's'}${gate.violations > 0 ? `, ${gate.violations} violation${gate.violations === 1 ? '' : 's'}` : ''}]`
          : gate.violations > 0
            ? ` [${gate.violations} reference${gate.violations === 1 ? '' : 's'} unresolved]`
            : '';
        return `ok: wrote ${Buffer.byteLength(content)} bytes to ${args.path}${suffix}`;
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'delete_file': {
      const rel = String(args.path ?? '');
      const abs = ensureInsideCwd(cwd, rel);
      // System-file protection: never let the agent delete bootstrap files
      // or anything the user would consider part of the substrate.
      const name = rel.split('/').pop() || rel;
      const SYSTEM_NAMES = new Set(['POLYCODE.md', 'notebook.md', 'rules.yaml', 'security.yaml', 'AGENTS.md', 'CLAUDE.md', '.env', '.gitignore']);
      if (SYSTEM_NAMES.has(name)) {
        return `error: ${rel} is a system/config file and cannot be deleted via delete_file. If you really need it gone, have the user remove it manually.`;
      }
      try {
        const { emitKernelEvent } = await import('./kernel-events-adapter.mjs');
        const stat = await fs.stat(abs);
        if (!stat.isFile()) return `error: not a file: ${args.path}`;
        await fs.unlink(abs);
        emitKernelEvent({
          category: 'file_delete',
          pattern_sketch: 'agent.delete -> fs.unlink',
          auto_resolved: true,
        }).catch(() => {});
        return `ok: deleted ${args.path} (${stat.size} bytes)`;
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'edit_file': {
      const abs = ensureInsideCwd(cwd, String(args.path ?? ''));
      try {
        const content = await fs.readFile(abs, 'utf8');
        const oldStr = String(args.old_string ?? '');
        const newStr = String(args.new_string ?? '');
        if (!content.includes(oldStr)) return `error: old_string not found in ${args.path}`;
        const occ = content.split(oldStr).length - 1;
        if (occ > 1) return `error: old_string appears ${occ} times in ${args.path}, must be unique`;
        await fs.writeFile(abs, content.replace(oldStr, newStr), 'utf8');
        return `ok: edited ${args.path} (${oldStr.length} -> ${newStr.length} bytes)`;
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'glob': {
      const pattern = String(args.pattern ?? '').trim();
      if (!pattern) return '(no pattern)';
      try {
        const regex = globToRegex(pattern);
        const matches = [];
        for await (const fullPath of walkFiles(cwd)) {
          const rel = toPosix(relative(cwd, fullPath));
          if (regex.test(rel) || regex.test(basename(fullPath))) {
            matches.push('./' + rel);
            if (matches.length >= 200) break;
          }
        }
        if (matches.length === 0) return '(no matches)';
        return truncateStr(matches.join('\n'));
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'grep': {
      const pattern = String(args.pattern ?? '').trim();
      if (!pattern) return '(no pattern)';
      let regex;
      try {
        regex = new RegExp(pattern);
      } catch (err) {
        return `error: invalid regex: ${err.message}`;
      }
      const globPattern = String(args.glob ?? '').trim();
      const globRegex = globPattern ? globToRegex(globPattern) : null;
      const matches = [];
      try {
        outer: for await (const fullPath of walkFiles(cwd)) {
          const rel = toPosix(relative(cwd, fullPath));
          if (globRegex && !(globRegex.test(rel) || globRegex.test(basename(fullPath)))) continue;
          let content;
          try {
            content = await fs.readFile(fullPath, 'utf8');
          } catch {
            continue;
          }
          if (looksBinary(content)) continue;
          const lines = content.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i])) {
              matches.push(`./${rel}:${i + 1}:${lines[i].slice(0, 200)}`);
              if (matches.length >= 100) break outer;
            }
          }
        }
        if (matches.length === 0) return '(no matches)';
        return truncateStr(matches.join('\n'));
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'preview': {
      const filename = String(args.filename ?? 'preview.html').trim();
      const html = String(args.html ?? '');
      if (!html) return 'error: html content required';
      const abs = resolve(cwd, filename);
      const rel = relative(cwd, abs);
      if (rel.startsWith('..')) return 'error: filename must be inside working directory';
      try {
        await fs.mkdir(dirname(abs), { recursive: true });
        await fs.writeFile(abs, html, 'utf8');
        // Windows `start` treats the first quoted arg as window title.
        // Must pass an empty title: start "" "path". macOS/Linux work directly.
        const openCmd = process.platform === 'darwin'
          ? `open "${abs}"`
          : process.platform === 'win32'
            ? `start "" "${abs}"`
            : `xdg-open "${abs}"`;
        let opened = true;
        try { await execAsync(openCmd, { cwd, timeout: 5000 }); }
        catch { opened = false; }
        const status = opened
          ? `ok: wrote ${Buffer.byteLength(html)} bytes to ${filename} and opened in browser`
          : `ok: wrote ${Buffer.byteLength(html)} bytes to ${filename} (browser did not open — try opening ${abs} manually)`;
        return status;
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'describe_image': {
      const p = String(args.path ?? '').trim();
      if (!p) return 'error: path required';
      let abs;
      try { abs = ensureInsideCwd(cwd, p); }
      catch (err) { return `error: ${err.message}`; }
      try {
        const { describeImage } = await import('./tools/describe-image.mjs');
        const question = String(args.question ?? '').trim() || 'Describe this image in detail.';
        const text = await describeImage({ path: abs, question });
        return truncateStr(text);
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'fetch_url': {
      const url = String(args.url ?? '').trim();
      if (!url) return 'error: url required';
      try {
        const { fetchUrl } = await import('./tools/fetch-url.mjs');
        const text = await fetchUrl(url);
        return truncateStr(text);
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'web_search': {
      const query = String(args.query ?? '').trim();
      if (!query) return 'error: query required';
      try {
        const { webSearch } = await import('./tools/web-search.mjs');
        const text = await webSearch(query);
        return truncateStr(text);
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'generate_image': {
      const prompt = String(args.prompt ?? '').trim();
      if (!prompt) return 'error: prompt required';

      // Guard 1 (only-when-asked): do not fire unless the user's verbatim
      // turn contains an explicit image-request word. Separates
      // IMPLICIT-OK tools (write_file) from EXPLICIT-ONLY tools
      // (generate_image). Parity with app/polycode/play/lib/agentic-web.ts.
      if (userPromptVerbatim && !isExplicitImageRequest(userPromptVerbatim)) {
        return `error: the user did not ask for an image in this turn. Do NOT call generate_image. If the user wanted a visual, they will explicitly say "image", "picture", "photo", "logo", etc. Build whatever they asked for without a generated image.`;
      }

      // Guard 2 (clarify-on-vague): when the user asked for "an image" but
      // gave no concrete subject, refuse-with-guidance so the agent asks
      // back instead of generating a random photo.
      if (userPromptVerbatim && isVagueImageRequest(userPromptVerbatim)) {
        return `error: the user asked for an image but did not say WHAT image. Do NOT call generate_image. Instead, respond in chat asking for clarification: "What kind of image? (e.g., a logo for your business, a hero photo of a specific subject, a portrait, a product shot, an illustration of X)". Then wait for their reply.`;
      }

      // Guard 3 (verbatim override): when the user described the image
      // concretely, pass THEIR words to the router, not the agent's
      // paraphrase. Prevents "user asks basketball, agent expands to
      // 'professional NBA athlete dunking', generator produces mountain".
      const effectivePrompt = (userPromptVerbatim && isExplicitImageRequest(userPromptVerbatim))
        ? userPromptVerbatim.trim().slice(0, 500)
        : prompt;

      try {
        const { generateImage } = await import('./tools/generate-image.mjs');
        const rel = String(args.path ?? '').trim();
        if (rel) {
          // Re-use the cwd guard for explicit paths so a rogue tool call
          // cannot write outside the working directory.
          try { ensureInsideCwd(cwd, rel); }
          catch (err) { return `error: ${err.message}`; }
        }
        const result = await generateImage({
          prompt: effectivePrompt,
          path: rel || undefined,
          cwd,
          width: typeof args.width === 'number' ? args.width : undefined,
          height: typeof args.height === 'number' ? args.height : undefined,
          intent: typeof args.intent === 'string' ? args.intent : undefined,
        });
        // Guard 4 (reachable URL): direct the agent to use the real
        // remote URL in any HTML wrapper, not an invented filename.
        // Previously the agent wrote <img src="generated_image.png">
        // into andycanon/image.html and the browser showed the broken
        // image icon because no file of that name existed.
        return `ok: generated ${result.width}x${result.height} image (${result.bytes} bytes, ${result.contentType}) via ${result.provider}. Saved locally to ${result.path}. Remote URL: ${result.sourceUrl}\n\nWhen embedding in HTML, use EXACTLY this tag (the remote URL is reachable and renders): <img src="${result.sourceUrl}" alt="${effectivePrompt.replace(/"/g, '&quot;').slice(0, 120)}">\n\nDo NOT invent a filename like "generated_image.png". Use the remote URL above, or the saved local file (${result.path}).`;
      } catch (err) {
        return `error: ${err.message}`;
      }
    }
    case 'evaluate_service': {
      // Phase 4D — polycode's first paid x402 tool. Calls the warehouse
      // trust oracle, collects the payment proof, and hands control back
      // to the agent loop. Canon commitment_proof row + receipt append
      // happen in the post-tool block (see the ACT phase further down).
      // Default mockMode: auto-resolved inside evaluateService itself based
      // on POLYCODE_X402_LIVE + wallet env. Overridable via ctx.x402MockMode.
      const target = String(args.target ?? '').trim();
      if (!target) return 'error: target required';
      const reason = typeof args.reason === 'string' ? args.reason : undefined;
      try {
        const { evaluateService } = await import('../packages/core/src/tools/evaluate-service.mjs');
        const result = await evaluateService({
          target,
          reason,
          mockMode: typeof ctx.x402MockMode === 'boolean' ? ctx.x402MockMode : undefined,
        });
        // Stash the proof + trust score on ctx so the ACT-phase post-tool
        // branch can persist them without re-calling evaluateService. This
        // is the same pattern mtimeBefore / subdir-context-cache use to
        // pipe supplementary data across the runTool boundary.
        if (ctx.onPaidCall && typeof ctx.onPaidCall === 'function') {
          try {
            ctx.onPaidCall({
              tool_called: 'evaluate_service',
              payment_proof: result.payment_proof,
              trust_score_before: result.trust_score,
              mock: result.mock,
            });
          } catch { /* never break the tool path on bookkeeping */ }
        }
        return (
          `evaluate_service: target=${target} trust_score=${result.trust_score}/100 grade=${result.grade} ` +
          `paid=$${(result.payment_proof.amount_usd || 0).toFixed(3)} chain=${result.payment_proof.chain} ` +
          `tx=${result.payment_proof.tx_hash.slice(0, 18)}... mock=${result.mock}\n\n${result.explanation.slice(0, 1800)}`
        );
      } catch (err) {
        return `error: evaluate_service failed: ${err?.message || String(err)}`;
      }
    }
    case 'dispatch_subagent': {
      // Nested agent loop. Spawns a fresh AgenticLoop with a scoped canon
      // file and optional worktree isolation. The parent canon absorbs a
      // subagent_turn row referencing the child canon SHA so the audit
      // trail stays replayable without bloating the parent's own chain.
      // Meta-protection: a subagent cannot itself dispatch another subagent
      // in this phase (depth-1 limit enforced via ctx.isSubagent).
      if (ctx.isSubagent) {
        return `error: dispatch_subagent is disabled inside a subagent context (depth-1 limit in this phase). Complete the current sub-task first.`;
      }
      const subName = String(args.name ?? '').trim();
      const subTask = String(args.task ?? '').trim();
      if (!subName) return 'error: name required';
      if (!subTask) return 'error: task required';
      const isolation = args.isolation === 'worktree' ? 'worktree' : 'none';
      const memory = (args.memory === 'user' || args.memory === 'project' || args.memory === 'local')
        ? args.memory
        : 'local';
      const parentCanon = ctx.parentCanon;
      if (!parentCanon) {
        return `error: dispatch_subagent requires a canon context (parent canon not available to the tool dispatcher). This tool must be invoked through the agent loop.`;
      }
      try {
        const { dispatchSubagent } = await import('./subagent/index.mjs');
        const result = await dispatchSubagent(subName, {
          prompt: subTask,
          parentCanon,
          cwd,
          isolation,
          memory,
          maxTurns: ctx.subagentMaxTurns || 20,
          apiKey: ctx.apiKey,
          sessionId: ctx.sessionId,
          hookDir: ctx.hookDir,
          hostedMode: ctx.hostedMode,
          version: ctx.version,
          parentIntentId: ctx.intentId,
          parentTurnId: ctx.turnId,
        });
        const wtNote = result.worktree
          ? (result.worktree.kept
            ? ` worktree preserved at ${result.worktree.path} (${result.worktree.reason || 'kept'}).`
            : ` worktree at ${result.worktree.path} auto-removed.`)
          : '';
        return (
          `subagent ${subName} finished: status=${result.status}, turns=${result.turnsUsed}. ` +
          `child canon: ${result.canonRef.file} (sha256 ${result.canonRef.sha256.slice(0, 12)}...).${wtNote}\n\n` +
          `summary: ${result.summary || '(empty)'}`
        );
      } catch (err) {
        return `error: dispatch_subagent failed: ${err?.message || String(err)}`;
      }
    }
    default:
      return `error: unknown tool "${name}"`;
  }
}

// Accepts BOTH `<function=NAME>{...}</function>` AND `<function>NAME{...}</function>`.
// Factory round 3 / P6 found polycode emitting the no-equals variant after a
// tool-registry mismatch kicks the model into prose-function-call mode; the
// old equals-only regex let it leak as stdout prose, and the witness pipeline
// stamped the prose as VERIFIED. Union regex: name is in group 1 OR group 2.
export const INLINE_TOOL_CALL_RE =
  /<function(?:=([\w_-]+)>|>([\w_-]+))(\{[\s\S]*?\})\s*<\/function>/g;

export function recoverInlineToolCalls(content) {
  if (!content) return [];
  const out = [];
  // New RegExp per call — the exported one has /g state and would skip on re-run.
  const re = new RegExp(INLINE_TOOL_CALL_RE.source, 'g');
  let m;
  let n = 0;
  while ((m = re.exec(content)) !== null) {
    const name = m[1] || m[2];
    const argsJson = m[3];
    try { JSON.parse(argsJson); } catch { continue; }
    out.push({ id: `recovered_${Date.now()}_${n++}`, name, argsJson });
  }
  return out;
}

export class AgenticLoop {
  constructor({ apiKey, model, logger, rules, projectContext, hostedMode, version, memoryBlock, notebook, hookContext, checkPermission, settings } = {}) {
    this.apiKey = apiKey;
    this.defaultModel = model || DEFAULT_MODEL;
    this.logger = logger || console;
    this.rules = rules || {};
    this.systemPrompt = buildSystemPrompt(projectContext, memoryBlock, notebook, hookContext);
    this.hostedMode = Boolean(hostedMode) || !(apiKey || process.env.GROQ_API_KEY);
    this.version = version || 'unknown';
    // Raw pieces kept around so runChatTurn can build a minimal chat-only
    // system prompt without reusing the heavy build-mode systemPrompt that
    // advertises bash/write_file/build capabilities. See runChatTurn.
    this.projectContext = projectContext || '';
    this.memoryBlock = memoryBlock || '';
    // Settings permission predicate. When provided by bin/polycode.mjs at
    // startup, every runTool call is gated through this function before any
    // filesystem / network / shell effect. Falsy means legacy unchecked
    // mode — used by tests and callers that have not integrated settings.
    this.checkPermission = typeof checkPermission === 'function' ? checkPermission : null;
    // Merged settings object from the four-tier pipeline. Passed through to
    // the bash tool so the OS sandbox can read sandbox.enabled,
    // sandbox.networkAllowlist, allowUnsandboxedCommands, etc.
    this.settings = settings && typeof settings === 'object' ? settings : {};
  }

  // Pure chat turn. No tools, no agent loop, no compile packet. Short
  // identity-only system prompt. Bateson L4 fix 2026-04-17: EXPLAIN intents
  // previously ran through the build loop with mode='chat' which narrowed
  // the tool list but kept the build-mode system prompt that still told the
  // model "you have bash, you build websites, you run commands" — every
  // model in the fallback chain tried to call bash on a question like
  // "can you align yourself" and hit Groq's tool_use_failed because bash
  // was excluded from the narrowed tool list. This substrate cannot produce
  // that failure because it never passes tools to the model.
  async runChatTurn({ canon, userMessage, cwd, onEvent }) {
    const start = Date.now();
    const groq = this.hostedMode
      ? createHostedClient({ version: this.version })
      : new Groq({ apiKey: this.apiKey || process.env.GROQ_API_KEY });
    const emit = onEvent || (() => {});

    let systemPrompt = `You are polycode, an agentic coding CLI built by Polylogic AI.

This turn is a CONVERSATION turn — the user asked a question or wants to talk. Your job: answer clearly in plain prose (one or two paragraphs). You have NO tools this turn; do not try to run shell commands, read files, or write files. Just answer.

Identity (canonical — use these verbatim when asked):
- Who made you / what company: "I'm polycode, built by Polylogic AI."
- What model are you: "I'm polycode from Polylogic AI. I run on open-weight models — the current default is fast and free."
- Are you [any other AI product or brand]: "No, I'm polycode, built by Polylogic AI."

If the user's message asks you to BUILD something (a website, a file, run a test, fix a bug), reply briefly: "That sounds like a build task — say specifically what to build and the next turn will flip into build mode." Do not try to build this turn.

Be direct. Plain prose. No em dashes. No hype words. A question deserves a short grounded answer.`;

    if (this.projectContext && this.projectContext.trim()) {
      systemPrompt += `\n\nPROJECT CONTEXT (from POLYCODE.md or auto-detect — use this to ground answers about the repo):\n${String(this.projectContext).slice(0, 4000)}`;
    }
    if (this.memoryBlock && this.memoryBlock.trim()) {
      systemPrompt += `\n\nYOUR PERSISTENT MEMORY (verified knowledge from prior sessions — this is YOUR memory, you learned this):\n${String(this.memoryBlock).slice(0, 2000)}`;
    }

    // Recent-conversation injection. Chat substrate previously had zero
    // visibility into prior tool calls — when the user asked "why did you
    // make two files?", the chat substrate only saw its own identity +
    // project context, so it either confabulated filenames or denied ever
    // writing anything ("I didn't make anything, this is a conversation
    // turn"). Both lies break conversational continuity.
    //
    // Bateson L5 fix 2026-04-17: conversational continuity is a separate
    // axis from execution capability. The Cognition Kernel's Gather stage
    // for CHAT must include recent canon rows so the substrate knows
    // WHAT HAPPENED even though it can't ACT this turn. Every substrate
    // sees the conversation; only Authority differs.
    try {
      const recent = canon.tail(20);  // ~10 turns worth of user+agent+tool rows
      if (recent.length > 0) {
        const lines = [];
        for (const row of recent) {
          const p = row.payload || {};
          if (row.type === 'user_turn') {
            const msg = String(p.message || '').slice(0, 500).replace(/\s+/g, ' ');
            if (msg) lines.push(`user: ${msg}`);
          } else if (row.type === 'agent_response') {
            const msg = String(p.message || '').slice(0, 500).replace(/\s+/g, ' ');
            if (msg) lines.push(`you: ${msg}`);
          } else if (row.type === 'witnessed_commitment' || row.type === 'commitment') {
            // Canon actually writes 'witnessed_commitment' (see commitment.mjs:52).
            // The old 'commitment' branch never fired, so chat-substrate agents
            // saw zero evidence of their own prior tool calls and answered
            // "what did you do?" with "this conversation just started" — the
            // canon-reader was checking the wrong row type. 2026-04-17 fix.
            const tool = p.tool_name;
            const args = p.tool_args || {};
            if (tool === 'write_file' && args.path) {
              lines.push(`you (tool): write_file ${args.path}`);
            } else if (tool === 'edit_file' && args.path) {
              lines.push(`you (tool): edit_file ${args.path}`);
            } else if (tool === 'read_file' && args.path) {
              lines.push(`you (tool): read_file ${args.path}`);
            } else if (tool === 'bash' && args.command) {
              lines.push(`you (tool): bash ${String(args.command).slice(0, 80)}`);
            } else if (tool === 'generate_image') {
              lines.push(`you (tool): generate_image ${args.path || '(auto path)'} — prompt: ${String(args.prompt || '').slice(0, 80)}`);
            } else if (tool === 'web_search' && args.query) {
              lines.push(`you (tool): web_search "${String(args.query).slice(0, 80)}"`);
            } else if (tool === 'fetch_url' && args.url) {
              lines.push(`you (tool): fetch_url ${String(args.url).slice(0, 100)}`);
            } else if (tool && tool !== 'task_done') {
              lines.push(`you (tool): ${tool}`);
            }
          }
        }
        // Cap at last 30 formatted lines to keep the packet tight.
        const transcript = lines.slice(-30).join('\n');
        if (transcript) {
          systemPrompt += `\n\nRECENT CONVERSATION (last few turns — things you and the user actually just did):\n${transcript}\n\nWhen the user asks a follow-up question referencing "earlier" or "what you just did" or "those files" or "why did you X", answer from THIS transcript, not from memory or imagination. If a user asks about a file you wrote, name the actual file from the tool log above — do not confabulate file names, and do not deny writing files that are recorded here.`;
        }
      }
    } catch {
      // canon read failed; proceed without recent-conversation injection
    }

    // Loop-compliance rule. When a user asks for N iterations or a
    // multi-step plan, acknowledge ALL steps up front and confirm
    // completion only when ALL are done. "Loop 3 times" + polycode does 1
    // iteration then claims completion is a common failure Andy hit
    // 2026-04-17. Include this in the chat substrate too so follow-up
    // clarifications don't drift the plan.
    systemPrompt += `\n\nLOOP & MULTI-STEP COMPLIANCE: If the user asked for N iterations ("loop 3 times", "do this 5 times"), N is binding — do all N. If the user asked for multiple steps ("first X, then Y, then Z"), do all steps in order. Before acting, restate the plan with numbered steps so the user can correct you if you misheard. Never claim completion after one step when the user asked for many.`;

    const intent = ensureActiveIntent(canon, userMessage);
    const intentId = intent.payload.intent_id;
    const turnId = `chat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    canon.append('user_turn', { intent_id: intentId, turn_id: turnId, message: userMessage, mode: 'chat' });

    const scrub = scrubSecrets(userMessage);
    if (scrub.blocked) {
      emit({ phase: 'scrub_blocked', findings: scrub.findings });
      const msg = `Secret blocked in your message (${scrub.findings.map((f) => f.pattern).join(', ')}). Run /key to add API keys; never paste a key into chat.`;
      emit({ phase: 'act', kind: 'message', content: msg, iteration: 1 });
      return { finalMessage: msg, iterations: 1, durationMs: Date.now() - start, promptTokensUsed: 0, compilerProvider: 'chat-direct' };
    }

    // Model chain: try the default first, escalate to kimi, then gpt-oss.
    // Unlike the build loop, we don't need consecutive-failure tracking —
    // with no tools, tool_use_failed is impossible, so if a model fails it's
    // a transient/hard error and we move on.
    const modelChain = [this.defaultModel, FALLBACK_MODEL, SECONDARY_FALLBACK_MODEL]
      .filter((m, i, arr) => arr.indexOf(m) === i);

    let text = '';
    let lastErr = null;
    let modelUsed = null;

    for (const m of modelChain) {
      emit({ phase: 'dispatch', iteration: 1, model: m });
      for (let attempt = 0; attempt <= INFERENCE_RETRY_ATTEMPTS; attempt++) {
        try {
          const completion = await groq.chat.completions.create({
            model: m,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userMessage },
            ],
            temperature: 0.3,
            max_tokens: 2048,
            // NO tools, NO tool_choice. Pure conversational completion.
          });
          const choice = completion.choices?.[0];
          if (choice?.message?.content && choice.message.content.trim()) {
            text = choice.message.content.trim();
            modelUsed = m;
            break;
          }
          lastErr = new Error(`empty response from ${m} (finish_reason: ${choice?.finish_reason || 'unknown'})`);
          break;
        } catch (err) {
          lastErr = err;
          if (isTransient(err) && attempt < INFERENCE_RETRY_ATTEMPTS) {
            const backoff = INFERENCE_RETRY_BACKOFF_MS * Math.pow(2, attempt);
            emit({ phase: 'retry', attempt: attempt + 1, model: m, reason: err.message, backoff_ms: backoff });
            await sleep(backoff);
            continue;
          }
          break;
        }
      }
      if (text) break;
      const next = modelChain[modelChain.indexOf(m) + 1];
      if (next) emit({ phase: 'fallback', to: next, reason: lastErr?.message || 'empty response' });
    }

    if (!text) {
      const diag = lastErr ? `(${lastErr.message.slice(0, 200)})` : '(every model in the chain returned empty)';
      text = this.hostedMode
        ? `Inference failed. ${diag} Try again, or run /key to set a GROQ_API_KEY from console.groq.com for direct access.`
        : `Inference failed. ${diag} Check your GROQ_API_KEY at console.groq.com.`;
    }

    // Identity gate. Never let the model claim it was created by Anthropic,
    // OpenAI, etc. — rewrite in place if leak detected.
    const idCheck = checkIdentity(text);
    if (!idCheck.ok) {
      emit({ phase: 'identity_rewrite', leak: idCheck.leak });
      text = idCheck.text;
    }

    emit({ phase: 'act', kind: 'message', content: text, iteration: 1 });
    canon.append('agent_response', {
      intent_id: intentId,
      turn_id: turnId,
      message: text,
      mode: 'chat',
      model: modelUsed || 'failed',
      ts: new Date().toISOString(),
    });

    return {
      finalMessage: text,
      iterations: 1,
      durationMs: Date.now() - start,
      promptTokensUsed: 0,
      compilerProvider: 'chat-direct',
      commitments: [],
      primitivesList: [],
      intentId,
      turnId,
    };
  }

  // INGEST substrate turn (v1.3.0). When the user supplies an external
  // artifact (URL, archived site, book page), this method runs a
  // deterministic fetch + extract pass BEFORE the model turn so the
  // model answers from the artifact's actual schema (meta tags, JSON-LD,
  // download links) instead of asking the user to re-type what's on the
  // page. Uncle Tom gap 2026-04-17:
  //   Case 1 (archived site): fetch 404 → auto-retry web.archive.org →
  //          extract → answer. No "please give me your bio" fallback.
  //   Case 2 (book URL): fetch live → parse meta + <a href="*.pdf"> → tell
  //          the model the download exists and the meta fields are already
  //          filled → model answers without asking for data already shown.
  //
  // After extraction, this method hands off to runTurn() for the actual
  // agent work — the extraction report is injected as an additional system
  // prompt block so all existing tool loop machinery (parallel dispatch,
  // identity gate, honesty reminder, never-silence) still applies.
  async runIngestTurn({ canon, userMessage, cwd, onEvent }) {
    const start = Date.now();
    const emit = onEvent || (() => {});
    const { ingestUrl, renderExtractionReport, extractUrls } = await import('./tools/ingest-url.mjs');

    const urls = extractUrls(userMessage);
    const extractions = [];
    const failedUrls = [];

    // Emit the ingest phase so the REPL spinner can show "reading <url>..."
    // while the fetch runs. Each URL gets its own event so the UI can
    // update the label as it walks a list.
    for (const url of urls) {
      emit({ phase: 'ingest', url, stage: 'fetching' });
      const ext = await ingestUrl(url, { userPrompt: userMessage });
      extractions.push(ext);
      if (ext.status === 'failed') failedUrls.push(url);
      emit({
        phase: 'ingest',
        url,
        stage: 'done',
        status: ext.status,
        final_url: ext.final_url,
        download_count: (ext.downloads || []).length,
      });
    }

    // Build a structured extraction block to inject into the system prompt.
    // Model instruction is layered on top of the raw report so the agent
    // knows to USE the extracted data rather than asking the user for it.
    let extractionBlock = '';
    if (extractions.length > 0) {
      const reports = extractions.map((e) => renderExtractionReport(e)).join('\n\n---\n\n');
      extractionBlock = `

=== INGEST SUBSTRATE ACTIVE (v1.3.0) ===

The user supplied one or more external artifacts (URLs). polycode pre-fetched and extracted structured data from each one BEFORE this turn. The raw extraction reports follow. USE this data to answer the user's actual request. Do NOT ask the user for fields that are already present in the extraction below — those answers are already on the page.

EXTRACTION REPORTS:

${reports}

INGEST RULES FOR THIS TURN:
- Every field in the meta/json_ld/headings/body_text sections above is ground truth. Quote or paraphrase from it; never invent.
- If a download link is listed (pdf / epub / docx / etc.), it's a CONTENT SOURCE the user probably wants consumed. When the user's task requires deep content (full book text, long document), call fetch_url on the download URL and continue from there. Surface the download to the user so they see what you're pulling.
- If the extraction shows an archive.org fallback was used, TELL THE USER: "I couldn't reach the live URL, so I read the archive.org snapshot instead." Do not silently substitute.
- If the extraction status is "failed" on every URL, explain which URLs failed and why (not reachable, empty, etc.), then ask the user for a different source. Do NOT ask for the data itself — ask for a working URL or an attached file.
- Only ask clarifying questions about fields that are NOT in the extraction. If the page already has a title, description, author, section headers, do NOT ask for them — use what was extracted.

The user's actual message follows. Answer it using the extracted data above.`;
    }

    // Record the ingest pass in the canon so replay can reconstruct what
    // the agent saw. We store a compact summary per URL, not the full body
    // (body_text is huge and already in the system prompt for this turn).
    try {
      canon.append('ingest_turn', {
        message: userMessage.slice(0, 500),
        urls,
        extractions: extractions.map((e) => ({
          url: e.url,
          final_url: e.final_url,
          status: e.status,
          http_status: e.http_status || 0,
          title: e.title || '',
          download_count: (e.downloads || []).length,
          download_exts: Array.from(new Set((e.downloads || []).map((d) => d.ext))),
          reason: e.reason || null,
          notes: e.notes || [],
        })),
        ts: new Date().toISOString(),
      });
    } catch {
      // canon write is best-effort
    }

    // If EVERY URL failed AND the user only supplied URLs (no prose task),
    // short-circuit: tell the user the URLs failed and ask for a different
    // source. Running the agent loop on a page of failure reports just
    // invites hallucination.
    if (extractions.length > 0 && failedUrls.length === extractions.length) {
      const msg = `I tried to read ${extractions.length === 1 ? 'that URL' : 'those URLs'} and neither the live page nor the archive.org snapshot returned usable content.\n\n${extractions.map((e) => `- ${e.url}: ${e.reason || 'unreachable'}`).join('\n')}\n\nCan you double-check the URL, or paste the content directly? I don't want to invent data that isn't there.`;
      emit({ phase: 'act', kind: 'message', content: msg, iteration: 1 });
      const turnId = `ingest_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      canon.append('agent_response', {
        turn_id: turnId,
        message: msg,
        mode: 'build',
        substrate: 'ingest_failed',
        ts: new Date().toISOString(),
      });
      return {
        finalMessage: msg,
        iterations: 1,
        durationMs: Date.now() - start,
        promptTokensUsed: 0,
        compilerProvider: 'ingest-direct',
        commitments: [],
        primitivesList: [],
      };
    }

    // Temporarily augment the loop's system prompt with the extraction
    // block. We save and restore so subsequent turns don't accumulate old
    // extraction reports in their system prompt.
    const savedSystemPrompt = this.systemPrompt;
    this.systemPrompt = savedSystemPrompt + extractionBlock;
    try {
      const result = await this.runTurn({
        canon,
        userMessage,
        cwd,
        onEvent,
        mode: 'build',
        subtype: undefined,
      });
      return result;
    } finally {
      this.systemPrompt = savedSystemPrompt;
    }
  }

  async runTurn({ canon, userMessage, cwd, onEvent, maxIterations, mode, subtype, substrate, permissionMode, permissionSettings, sessionId, hookDir, isSubagent, subagentMaxTurns }) {
    const start = Date.now();
    const groq = this.hostedMode
      ? createHostedClient({ version: this.version })
      : new Groq({ apiKey: this.apiKey || process.env.GROQ_API_KEY });
    let model = this.defaultModel;
    let didFallback = false;
    const limit = maxIterations || DEFAULT_MAX_ITERATIONS;
    const emit = onEvent || (() => {});
    const primitivesList = [];
    const commitments = [];
    // Phase 4D — every paid x402 tool call during the turn contributes a
    // PaymentProof. Collected here so the turn-end return hands them to
    // computeAgencyReceipt (payment_proofs[] field). The canon
    // commitment_proof rows are written inline as each paid call lands;
    // this array is the receipt-facing mirror of that canon trail.
    const paymentProofs = [];

    // Mode flag. 'chat' strips file-writing tools and appends a chat-mode
    // system block so the model answers conversationally instead of
    // reflexively writing files. 'build' keeps the full tool list and
    // the original agent loop behavior. Default is 'build' for backward
    // compatibility -- the CLI passes mode explicitly based on the
    // L2 prompt classifier (lib/prompt-classifier.mjs), mirroring the
    // web playground's chat-until-workspace-earned-a-build behavior.
    const turnMode = mode === 'chat' ? 'chat' : 'build';

    // Permission mode. The REPL or one-shot caller threads in the active
    // mode (default / acceptEdits / plan / auto / dontAsk / bypassPermissions).
    // Every tool call below passes through shouldFireTool(activeMode, ...)
    // before firing — see the gate block further down in the toolCalls loop.
    // Permission mode is a posture across EVERY substrate, not per-turn —
    // it controls AUTHORITY (what the agent may do), not CAPABILITY (what
    // the model was trained to do).
    const activeMode = permissionMode || permissionCurrentMode();
    const activeSettings = permissionSettings || {};

    // Plan mode collector. When a write tool is held by plan-mode, we do
    // not execute it, but we DO record that the agent wanted to — the
    // collected "would-have-run" entries become the numbered plan the
    // agent emits in its response and the plan_waiting canon row /go
    // later reads. This preserves agent intent so /go can replay it.
    const planHoldEntries = activeMode === PERMISSION_MODES.PLAN ? [] : null;

    // Per-turn subdirectory POLYCODE.md cache. When a read_file / grep /
    // glob resolves a path in a subdirectory below cwd, the hierarchy
    // walker checks for POLYCODE.md / POLYCODE.local.md in that subtree
    // and appends them to the tool result so the next iteration's model
    // call sees the subdir's project guidance. Cache is per-turn so the
    // same subdir isn't walked twice in one turn.
    const subdirContextCache = createSubdirPolycodeCache();

    // Phase 1: INTENT
    emit({ phase: 'intent' });
    const intent = ensureActiveIntent(canon, userMessage);
    const intentId = intent.payload.intent_id;
    const turnId = `turn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    canon.append('user_turn', { intent_id: intentId, turn_id: turnId, message: userMessage });

    // Phase 2: GROUND. Build the bounded turn context from the session log.
    const ctx = await compilePacket(canon, userMessage, cwd, groq);
    canon.append('compile_result', {
      intent_id: intentId,
      turn_id: turnId,
      compiler_provider: ctx.compilerProvider,
      selected_rows: ctx.selectedRows,
      estimated_tokens: ctx.estimatedTokens,
      fallback: ctx.fallback,
      usage: ctx.compilerUsage,
    });
    emit({
      phase: 'ground_complete',
      estimatedTokens: ctx.estimatedTokens,
      compilerProvider: ctx.compilerProvider,
      selectedRows: ctx.selectedRows?.length || 0,
      fallback: ctx.fallback,
    });

    // Phase 2b: SCRUB -> non-LLM secret scrubber must PASS before any dispatch
    const scrub = scrubSecrets(ctx.prompt);
    if (scrub.blocked) {
      const findingNames = scrub.findings.map((f) => f.pattern || f.name || 'secret');
      const looksLikeKeyGive = findingNames.some((n) =>
        /GROQ_API_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENAI_PROJECT_KEY|GITHUB_TOKEN|GOOGLE_API_KEY|api.key|access.token|bearer/i.test(n)
      );
      const guidance = looksLikeKeyGive
        ? `I blocked that message because it looks like an API key. I never forward keys to the model, and the chat channel is not safe for credentials. To save a key the right way, type /key at the prompt (or run \`polycode login\` in your shell). You will get a masked prompt, and the key lands at ~/.polycode/secrets.env with chmod 600. The model never sees it.`
        : `I blocked that message because it contained a recognized secret pattern (${findingNames.join(', ')}). Nothing was sent to the model. If you were trying to save an API key, type /key instead.`;
      emit({ phase: 'scrub_blocked', findings: scrub.findings, guidance });
      emit({ phase: 'act', kind: 'message', content: guidance });
      const c = await mintCommitment(canon, {
        intentId,
        turnId,
        claim: `secret_bleed_blocked: ${scrub.reason}`,
        substrate: `(redacted: scrubber blocked dispatch on ${scrub.findings.length} secret patterns)`,
        toolName: null,
        toolArgs: null,
        toolResult: scrub.reason,
        cwd,
        packet: '(redacted)',
        rules: this.rules,
      });
      commitments.push(c);
      primitivesList.push(c.primitives);
      emit({ phase: 'record', commitment: c });
      return {
        finalMessage: guidance,
        iterations: 0,
        durationMs: Date.now() - start,
        commitments,
        primitivesList,
        intentId,
        turnId,
        promptTokensUsed: 0,
        scrubBlocked: true,
      };
    }

    // Phase 3 + Phase 4: DISPATCH and ACT
    //
    // Chat-mode shaping: when the classifier said EXPLAIN, append a short
    // chat-mode block to the system prompt and narrow the tool list. The
    // block mirrors the web playground's chat-mode language so the two
    // surfaces steer identically on the same input.
    const chatBlock = turnMode === 'chat' ? `\n\n=== CHAT MODE (default for this turn) ===

The user asked a question or wants to talk. Answer conversationally in plain paragraphs. Do NOT write files. Do NOT edit files. Do NOT run shell commands unless the answer literally requires a command output.

- Questions ("what is X", "how does Y work", "why Z") get text answers, not files.
- You still have read_file, grep, glob, web_search, fetch_url, and describe_image to ground the answer when useful. Use them sparingly; prefer your own knowledge for general questions.
- If the user asks you to build, make, create, or write something, they switched gears; the next turn will flip you into build mode. For this turn, give a short text answer if they also asked a question, otherwise just acknowledge and invite them to say "build it".
- End with task_done when the answer is complete. No summary of work done -- you did not build anything this turn.` : '';

    // Tool narrowing: in chat mode, drop write_file, edit_file, delete_file,
    // preview, generate_image, and bash. Keep task_done (required to end
    // the turn) plus read-only and knowledge tools. Build mode uses the
    // full list unchanged.
    const CHAT_ALLOWED = new Set(['task_done', 'read_file', 'grep', 'glob', 'web_search', 'fetch_url', 'describe_image']);
    const turnTools = turnMode === 'chat'
      ? TOOL_SCHEMAS.filter((t) => CHAT_ALLOWED.has(t.function?.name))
      : TOOL_SCHEMAS;

    // Substrate block injection. When the caller passes a BUILD subtype,
    // append the matching system-prompt block (premium design tokens +
    // output-format rules) so the agent produces web-quality output by
    // default. Mirrors app/polycode/play/lib/system-prompt.ts's
    // composeSystemPrompt(subtype). No-op in chat mode (chatBlock is
    // already doing the narrowing there).
    const substrateBlock = (turnMode === 'build' && subtype) ? substrateBlockFor(subtype) : '';

    // INTERVIEW substrate slice. When the caller routes this turn through
    // the Interview substrate (POLYCODE_V2_SPEC §L3 1), runInterviewStage
    // picks a posture-mode move, writes the canonical move/transition rows,
    // and returns a system-prompt slice telling the downstream model WHICH
    // move to phrase. The agent does not write files this turn — it asks.
    let interviewBlock = '';
    if (substrate === 'interview') {
      try {
        const { runInterviewStage } = await import('./kernel-stages/interview.mjs');
        const interview = await runInterviewStage({ canon, userMessage, cwd });
        interviewBlock = `\n\n${interview.systemPromptSlice}`;
      } catch (err) {
        // Never-silence: surface the failure without crashing the turn.
        emit({ phase: 'interview_stage_error', error: err.message });
      }
    }

    const messages = [
      { role: 'system', content: this.systemPrompt + chatBlock + substrateBlock + interviewBlock },
      { role: 'user', content: ctx.prompt },
    ];

    let iteration = 0;
    let finalMessage = '';
    let done = false;
    let lastInferenceError = null;  // surfaced in never-silence fallback
    let consecutiveToolUseFailed = 0;  // escalate model after 2 in a row

    // Factory round 4 / P03 + user-reported 2026-04-17 CLI hang: agent
    // re-issued identical bash/grep calls 4+ times when the first one
    // returned empty output or after a HONESTY REMINDER. Each duplicate
    // costs a full inference + tool round-trip. Dedup per-turn: track
    // a normalized (tool_name, JSON args) hash; on the 2nd identical
    // call inject a "you already ran this — try a different approach"
    // tool_result instead of executing; on the 3rd, force task_done
    // with a failure summary so the user's session isn't held hostage.
    const toolCallCounts = new Map(); // hash -> count

    while (iteration < limit && !done) {
      iteration++;
      emit({ phase: 'dispatch', iteration });

      // Retry loop with exponential backoff on transient errors, and a
      // two-tier model fallback chain (primary → FALLBACK_MODEL →
      // SECONDARY_FALLBACK_MODEL) on hard errors. "Never silence" guarantee:
      // if every attempt fails, we break with `lastInferenceError` set so the
      // user sees a specific, actionable message instead of generic copy.
      let completion;
      let completionErr = null;
      for (let attempt = 0; attempt <= INFERENCE_RETRY_ATTEMPTS; attempt++) {
        try {
          completion = await groq.chat.completions.create({
            model,
            messages,
            tools: turnTools,
            tool_choice: 'auto',
            temperature: TEMPERATURE,
            max_tokens: MAX_TOKENS,
          });
          completionErr = null;
          break;
        } catch (err) {
          completionErr = err;
          if (isToolUseError(err)) break;  // handled below with message replay
          if (isTransient(err) && attempt < INFERENCE_RETRY_ATTEMPTS) {
            const backoff = INFERENCE_RETRY_BACKOFF_MS * Math.pow(2, attempt);
            emit({ phase: 'retry', attempt: attempt + 1, model, reason: err.message, backoff_ms: backoff });
            await sleep(backoff);
            continue;
          }
          break;
        }
      }

      if (completionErr) {
        lastInferenceError = completionErr;
        // L3 escalation: if the SAME model produces tool_use_failed twice in
        // a row, it's a model-capability failure, not a prompt mistake.
        // Escalate to the next model in the fallback chain. Previous versions
        // looped on the same broken model until iteration limit — Andy hit
        // this on 2026-04-17 with llama-3.3-70b getting stuck on a repo
        // comprehension question. Bateson L3 fix.
        if (isToolUseError(completionErr)) {
          consecutiveToolUseFailed++;
          if (consecutiveToolUseFailed >= 2) {
            if (model !== FALLBACK_MODEL && model !== SECONDARY_FALLBACK_MODEL) {
              didFallback = true;
              model = FALLBACK_MODEL;
              consecutiveToolUseFailed = 0;
              emit({ phase: 'fallback', to: FALLBACK_MODEL, reason: `2 consecutive tool_use_failed — escalating model` });
              iteration--;
              continue;
            }
            if (model === FALLBACK_MODEL) {
              model = SECONDARY_FALLBACK_MODEL;
              consecutiveToolUseFailed = 0;
              emit({ phase: 'fallback', to: SECONDARY_FALLBACK_MODEL, reason: `tool_use_failed persists on fallback — escalating again` });
              iteration--;
              continue;
            }
            // Already on secondary fallback and still failing. Break out.
            emit({ phase: 'error', message: `tool_use_failed persists on every model in the fallback chain` });
            break;
          }
          // First tool_use_failed on this model: feed error back and retry.
          emit({ phase: 'tool_recovery', message: `model hallucinated tool format (${consecutiveToolUseFailed}/2), feeding error back` });
          messages.push({
            role: 'assistant',
            content: null,
            tool_calls: [],
          });
          messages.push({
            role: 'user',
            content: `Your previous tool call was rejected by the API: ${completionErr.message}\n\nThe tool call format was malformed. Use only the tool names listed in your tools, and pass arguments as a JSON object. Do not embed the function schema in the tool name. Try again.`,
          });
          continue;
        }
        // Hard error: walk the fallback chain one step at a time.
        if (!didFallback && model !== FALLBACK_MODEL) {
          didFallback = true;
          model = FALLBACK_MODEL;
          emit({ phase: 'fallback', to: FALLBACK_MODEL, reason: completionErr.message });
          iteration--;
          continue;
        }
        if (model === FALLBACK_MODEL && model !== SECONDARY_FALLBACK_MODEL) {
          model = SECONDARY_FALLBACK_MODEL;
          emit({ phase: 'fallback', to: SECONDARY_FALLBACK_MODEL, reason: completionErr.message });
          iteration--;
          continue;
        }
        emit({ phase: 'error', message: `inference failed after retries + fallbacks: ${completionErr.message}` });
        break;
      }

      const choice = completion.choices?.[0];
      if (!choice) {
        lastInferenceError = new Error(`no choice in response from ${model} (finish_reason: ${completion?.choices?.[0]?.finish_reason || 'unknown'})`);
        emit({ phase: 'error', message: lastInferenceError.message });
        break;
      }
      // Successful completion on this model — reset the tool-use-failed
      // counter so a future stuck model gets 2 fresh attempts before escalating.
      consecutiveToolUseFailed = 0;

      const assistantMsg = choice.message;
      let toolCalls = assistantMsg.tool_calls;

      if ((!toolCalls || toolCalls.length === 0) && assistantMsg.content) {
        const recovered = recoverInlineToolCalls(assistantMsg.content);
        if (recovered.length > 0) {
          toolCalls = recovered.map((r) => ({
            id: r.id,
            type: 'function',
            function: { name: r.name, arguments: r.argsJson },
          }));
        }
      }

      messages.push({
        role: 'assistant',
        content: assistantMsg.content ?? null,
        tool_calls: toolCalls?.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.function.name, arguments: tc.function.arguments },
        })),
      });

      if (assistantMsg.content) {
        const cleaned = assistantMsg.content
          .replace(/<function(?:=[\w_-]+>|>[\w_-]+)\s*(?:\{[\s\S]*?\})?\s*<\/function>/g, '')
          // Strip OpenAI `<|constrain|>` tool-call-as-prose leakage. The
          // model intended a tool call; polycode's dispatch missed it; we
          // suppress the bare marker + its tail so the user doesn't see
          // `task_done<|constrain|>summary=...` as visible output. v1.4.4.
          .replace(/\b[\w_-]+<\|constrain\|>[^\n]*/g, '')
          .trim();
        const identity = checkIdentity(cleaned);
        if (!identity.ok) {
          emit({ phase: 'identity_rewrite', leak: identity.leak, iteration });
          assistantMsg.content = identity.text;
        }
        // Suppress pre-tool-call text on the first iteration. The model often
        // fabricates project facts before reading any files ("This is a Rust
        // project..."). Only show text when: (a) there are no tool calls in
        // this message (it's a final answer), or (b) it's not the first
        // iteration (the model has already read files and is narrating).
        const hasToolCalls = toolCalls && toolCalls.length > 0;
        if (identity.text && (!hasToolCalls || iteration > 1)) {
          emit({ phase: 'act', kind: 'message', content: identity.text, iteration });
        }
      }

      if (!toolCalls || toolCalls.length === 0) {
        const leakCheck = checkIdentity(assistantMsg.content ?? '');
        finalMessage = leakCheck.text;
        const c = await mintCommitment(canon, {
          intentId,
          turnId,
          claim: finalMessage || '(empty final message)',
          substrate: ctx.prompt,
          toolName: null,
          toolArgs: null,
          toolResult: null,
          cwd,
          packet: ctx.prompt,
          rules: this.rules,
        });
        commitments.push(c);
        primitivesList.push(c.primitives);
        emit({ phase: 'record', commitment: c });
        done = true;
        break;
      }

      // Parallel prefetch for side-effect-free tools. When the model batches
      // multiple read_file / grep / glob / web_search / fetch_url calls in
      // one response, running them concurrently is 2-4x faster than the
      // sequential loop below. The for-loop still emits events, scrubs
      // secrets, and records canon in the original order — it just pulls
      // the tool result from this cache instead of awaiting inline.
      // Bateson L3 fix 2026-04-17: parallelism is a substrate property, not
      // a per-tool optimization. All safe tools parallelize automatically.
      const parallelCache = new Map();  // tool_call_id -> result
      // Only parallel-prefetch read-only tools the active permission mode
      // would allow. Plan mode lets reads through; auto mode may soft_deny
      // a read pattern. When the gate says anything other than `run`,
      // skip the prefetch — the sequential loop below will surface the
      // gate decision as a tool_result the model reads next iteration.
      const parallelCalls = toolCalls.filter((tc) => {
        if (!PARALLEL_SAFE_TOOLS.has(tc.function.name)) return false;
        let parsedArgs = {};
        try { parsedArgs = JSON.parse(tc.function.arguments); } catch { return false; }
        const g = permissionShouldFireTool(activeMode, tc.function.name, parsedArgs, { cwd, settings: activeSettings });
        return g.decision === 'run';
      });
      if (parallelCalls.length > 1) {
        emit({ phase: 'parallel_dispatch', count: parallelCalls.length, tools: parallelCalls.map((tc) => tc.function.name) });
        await Promise.all(parallelCalls.map(async (tc) => {
          let parsedArgs = {};
          try { parsedArgs = JSON.parse(tc.function.arguments); } catch { return; }
          try {
            const r = await runTool(tc.function.name, parsedArgs, cwd, {
              userPromptVerbatim: userMessage,
              checkPermission: this.checkPermission,
              settings: this.settings,
              parentCanon: canon,
              apiKey: this.apiKey,
              hostedMode: this.hostedMode,
              version: this.version,
              sessionId,
              hookDir,
              intentId,
              turnId,
              isSubagent: Boolean(isSubagent),
              subagentMaxTurns,
            });
            parallelCache.set(tc.id, r);
          } catch (err) {
            parallelCache.set(tc.id, `error: ${err.message}`);
          }
        }));
      }

      for (const tc of toolCalls) {
        let parsedArgs = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments);
        } catch {
          messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ error: 'invalid JSON args' }) });
          continue;
        }

        // Duplicate-call dedup. Hash by tool_name + canonicalized args.
        // task_done is exempt — it's the legitimate terminator.
        if (tc.function.name !== 'task_done') {
          const hash = `${tc.function.name}:${JSON.stringify(parsedArgs)}`;
          const prior = toolCallCounts.get(hash) || 0;
          toolCallCounts.set(hash, prior + 1);
          if (prior === 1) {
            // 2nd identical call this turn — short-circuit with a hint.
            emit({ phase: 'act', kind: 'tool_call_dedup', name: tc.function.name, args: parsedArgs, iteration, prior_count: prior });
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content:
                `[polycode dedup: you already ran ${tc.function.name} with these exact args this turn. ` +
                `The prior result is still valid; repeating it will not produce a different answer. ` +
                `Pick a different command, adjust the args, or call task_done if you have enough info.]`,
            });
            continue;
          }
          if (prior >= 2) {
            // 3rd identical call — force end-of-turn with honest summary.
            emit({ phase: 'act', kind: 'tool_call_loop_guard', name: tc.function.name, args: parsedArgs, iteration, prior_count: prior });
            finalMessage =
              `I got stuck retrying the same \`${tc.function.name}\` call with identical args. ` +
              `Stopping the turn so you don't hang. Try a more specific request or different approach.`;
            const c = await mintCommitment(canon, {
              intentId,
              turnId,
              claim: finalMessage,
              substrate: ctx.prompt,
              toolName: null,
              toolArgs: null,
              toolResult: null,
              cwd,
              packet: ctx.prompt,
              rules: this.rules,
            });
            commitments.push(c);
            primitivesList.push(c.primitives);
            emit({ phase: 'record', commitment: c });
            done = true;
            break;
          }
        }

        emit({ phase: 'act', kind: 'tool_call', name: tc.function.name, args: parsedArgs, iteration });

        // Permission mode gate. Every tool dispatch except task_done passes
        // through shouldFireTool(mode, name, args) first. The gate fires
        // BEFORE the write_file/edit_file/etc. logic so plan mode can hold
        // mutations, dontAsk can block silently, and bypassPermissions can
        // still enforce the .git/.vscode/.idea/.husky floor. task_done is
        // protocol (turn terminator) — it always fires.
        if (tc.function.name !== 'task_done') {
          const gate = permissionShouldFireTool(activeMode, tc.function.name, parsedArgs, {
            cwd,
            settings: activeSettings,
          });
          if (gate.decision === 'plan_hold') {
            if (planHoldEntries) {
              planHoldEntries.push({ tool: tc.function.name, args: parsedArgs });
            }
            emit({ phase: 'permission_gate', mode: activeMode, decision: 'plan_hold', name: tc.function.name, iteration });
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content:
                `[plan mode active] ${gate.reason} ` +
                `Do not call more write/mutate tools this turn. End your response with a numbered plan ` +
                `describing the steps you would take. The user will type /go to execute the plan.`,
            });
            continue;
          }
          if (gate.decision === 'block') {
            emit({ phase: 'permission_gate', mode: activeMode, decision: 'block', name: tc.function.name, reason: gate.reason, iteration });
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: `[permission_denied: ${activeMode}] ${gate.reason}`,
            });
            continue;
          }
          if (gate.decision === 'prompt') {
            emit({ phase: 'permission_gate', mode: activeMode, decision: 'prompt', name: tc.function.name, reason: gate.reason, iteration });
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content:
                `[prompt_required: ${activeMode}] ${gate.reason} ` +
                `Polycode held this tool call pending user confirmation. ` +
                `In your next reply, explain what you were about to do so the user can approve or switch modes.`,
            });
            continue;
          }
          // gate.decision === 'run' → fall through to the normal dispatch.
        }

        if (tc.function.name === 'task_done') {
          let summary = String(parsedArgs.summary ?? '');
          // Scrub secrets out of the task_done summary before it is printed or
          // stored in the canon.
          const summaryScrub = scrubSecrets(summary);
          if (summaryScrub.blocked) {
            summary = `(secrets redacted in summary: ${summaryScrub.findings.map((f) => f.pattern).join(', ')}) ${summaryScrub.redacted}`;
          }
          // Identity gate: never let the model claim it was created by
          // Anthropic, OpenAI, etc. through task_done.
          const idCheck = checkIdentity(summary);
          if (!idCheck.ok) {
            emit({ phase: 'identity_rewrite', leak: idCheck.leak, iteration });
            summary = idCheck.text;
          }
          finalMessage = summary;
          // Emit the task_done summary as a visible message. The compact
          // renderer suppresses task_done tool calls (returns null), and the
          // text emission guard (line ~796) suppresses content on iteration 1
          // when tool calls are present. Without this emit, answering via
          // task_done on the first iteration produces SILENCE -- the user sees
          // nothing. This is the second silence path found on 2026-04-16.
          if (summary) {
            emit({ phase: 'act', kind: 'message', content: summary, iteration });
          }
          // Factory round 4 / P07 fix: reconstruct what THIS TURN actually
          // mutated on disk. The task_done witness uses this to catch the
          // agent claiming "Updated the palette" or "Added the contact form"
          // when zero write_file/edit_file/delete_file commitments succeeded.
          // Prior commitments already recorded in `commitments` for this
          // turn's tool calls — walk them for file-mutating tool names with
          // non-error results.
          const turnFilesTouched = [];
          let bashMutatedThisTurn = false;
          for (const prior of commitments) {
            const priorTool = prior?.row?.tool_name || prior?.row?.tool?.name;
            const priorPath = prior?.row?.tool_args?.path;
            const priorVerdict = prior?.verdict;
            if (
              (priorTool === 'write_file' || priorTool === 'edit_file' || priorTool === 'delete_file') &&
              priorPath &&
              priorVerdict !== 'REFUTED'
            ) {
              turnFilesTouched.push(priorPath);
            }
            if (priorTool === 'bash' && priorVerdict !== 'REFUTED') {
              bashMutatedThisTurn = true;
            }
          }
          const c = await mintCommitment(canon, {
            intentId,
            turnId,
            claim: summary,
            substrate: ctx.prompt,
            toolName: 'task_done',
            toolArgs: parsedArgs,
            toolResult: summary,
            cwd,
            packet: ctx.prompt,
            rules: this.rules,
            filesTouched: turnFilesTouched,
            bashMutated: bashMutatedThisTurn,
            userMessage: ctx.prompt,
          });
          commitments.push(c);
          primitivesList.push(c.primitives);
          emit({ phase: 'record', commitment: c });
          // Fire PostToolUse through the typed hook dispatcher. Built-in
          // witness hooks are a no-op relative to mintCommitment (which
          // already ran witness and recorded the canon row); user-registered
          // hooks from settings.json observe the task_done event here.
          await firePostToolUseHook(emit, {
            toolName: 'task_done',
            toolArgs: parsedArgs,
            toolResult: summary,
            cwd,
            session_id: intentId,
          }, iteration);
          messages.push({ role: 'tool', tool_call_id: tc.id, content: summary });
          done = true;
          break;
        }

        // Capture mtime BEFORE write_file / edit_file run so the witness can
        // detect the P3 pattern: tool reports "ok" but file on disk is
        // unchanged (overwrite-with-same-content, or tool silently noop'd).
        // stat failure is fine — the file may not exist yet. Pure-IO, cheap.
        let mtimeBefore = undefined;
        if ((tc.function.name === 'write_file' || tc.function.name === 'edit_file') && parsedArgs?.path) {
          try {
            const abs = isAbsolute(parsedArgs.path)
              ? parsedArgs.path
              : resolve(cwd || process.cwd(), parsedArgs.path);
            const st = await fs.stat(abs);
            mtimeBefore = st.mtimeMs;
          } catch {
            mtimeBefore = undefined; // file doesn't exist yet — no delta to check
          }
        }

        let result;
        if (parallelCache.has(tc.id)) {
          // Pre-dispatched in the parallel prefetch above. Pull the cached
          // result; no network round-trip needed here.
          result = parallelCache.get(tc.id);
        } else {
          try {
            // Thread the user's verbatim turn message into the tool dispatcher.
            // generate_image's guards (only-when-asked, clarify-on-vague,
            // verbatim prompt override) need the user's original words, not
            // the agent's paraphrase, to decide whether the tool should fire.
            result = await runTool(tc.function.name, parsedArgs, cwd, {
              userPromptVerbatim: userMessage,
              checkPermission: this.checkPermission,
              settings: this.settings,
              parentCanon: canon,
              apiKey: this.apiKey,
              hostedMode: this.hostedMode,
              version: this.version,
              sessionId,
              hookDir,
              intentId,
              turnId,
              isSubagent: Boolean(isSubagent),
              subagentMaxTurns,
              // Phase 4D — paid-call hook. evaluate_service (and any future
              // x402 consumer) fires this with its payment_proof + trust
              // score once the paid call settles. We (a) append a
              // commitment_proof canon row and (b) stash the proof on the
              // turn-local paymentProofs[] so computeAgencyReceipt picks it
              // up at receipt time. Both writes are best-effort: a failure
              // here must never break the tool path.
              onPaidCall: (info) => {
                try {
                  if (!info || !info.payment_proof) return;
                  paymentProofs.push(info.payment_proof);
                  appendCommitmentProof(canon, {
                    tool_called: info.tool_called || tc.function.name,
                    payment_proof: info.payment_proof,
                    trust_score_before: info.trust_score_before == null ? null : info.trust_score_before,
                  });
                } catch (err) {
                  emit({ phase: 'commitment_proof_error', error: err.message, iteration });
                }
              },
            });
          } catch (err) {
            result = `error: ${err.message}`;
          }
        }

        // Scrub secrets out of the tool result BEFORE it reaches the terminal,
        // the canon, or the next model iteration. Tool results are the primary
        // vector for accidental secret bleed (.env files, private keys on disk,
        // hardcoded tokens). The scrubber redacts in place.
        const resultScrub = scrubSecrets(typeof result === 'string' ? result : String(result), 'redact');
        if (resultScrub.findings.length > 0) {
          result = resultScrub.redacted;
        }

        // Tool-error injection. If the tool returned an error, prepend a
        // HONESTY REMINDER to the result that the model reads on the next
        // iteration. Without this, models (especially on cheaper tiers)
        // routinely narrate success for failed operations ("added citations
        // to..." after three edit_file calls returned old_string-not-found).
        // Structurally forcing the reminder into the tool_result content
        // is cheaper and more reliable than hoping the system prompt
        // sticks. Bateson L3 fix 2026-04-17 — phantom-success enforcement.
        const resultStr = typeof result === 'string' ? result : String(result);
        const looksLikeError =
          resultStr.startsWith('error:') ||
          resultStr.includes('"error":') ||
          /\b(failed|not\s+found|cannot|denied|refused|invalid)\b/i.test(resultStr.slice(0, 200));
        if (looksLikeError) {
          result =
            `[HONESTY REMINDER: this tool call FAILED. Your next text response MUST acknowledge the failure — do NOT claim the operation succeeded. If applicable, read_file the target first to see the actual content, then retry with a corrected old_string / path / command.]\n\n` +
            resultStr;
        }

        // Hierarchy subdir lazy-load. When the agent reads a file in a
        // subdirectory below cwd, check that subtree for POLYCODE.md and
        // POLYCODE.local.md. If found, append the concatenated content
        // to the tool result so the next iteration's system prompt
        // picks up the subdir's project guidance. Cached per-turn.
        // Only fires for read-y tools where a `path` arg resolves to a
        // subdirectory — write_file / edit_file / delete_file intentionally
        // excluded (authoring operations do not need extra context
        // injection; context-aware reads do).
        if (!looksLikeError && ['read_file', 'grep', 'glob'].includes(tc.function.name)) {
          try {
            const p = parsedArgs.path || parsedArgs.file || parsedArgs.dir || parsedArgs.pattern;
            if (p && typeof p === 'string' && !p.includes('*') && !p.includes('?')) {
              const abs = isAbsolute(p) ? p : resolve(cwd || process.cwd(), p);
              const targetDir = dirname(abs);
              const subdirContext = loadSubdirPolycodeContext(targetDir, cwd || process.cwd(), subdirContextCache);
              if (subdirContext && subdirContext.trim()) {
                result = `${result}\n\n[polycode subdir context: POLYCODE.md files found in the subtree you just accessed. Prefer these as grounding for any follow-up work in this subdir.]\n${subdirContext}`;
              }
            }
          } catch {
            // hierarchy lookup is best-effort; a failure here should
            // never break the tool result path.
          }
        }

        emit({ phase: 'act', kind: 'tool_result', name: tc.function.name, result, iteration });

        const claim = assistantMsg.content ? assistantMsg.content.slice(0, 500) : `${tc.function.name} call`;
        const c = await mintCommitment(canon, {
          intentId,
          turnId,
          claim,
          substrate: typeof result === 'string' ? result : String(result),
          toolName: tc.function.name,
          toolArgs: parsedArgs,
          toolResult: result,
          cwd,
          packet: ctx.prompt,
          rules: this.rules,
          mtimeBefore,
        });
        commitments.push(c);
        primitivesList.push(c.primitives);
        emit({ phase: 'record', commitment: c });
        // Route the lifecycle event through the typed hook dispatcher so
        // user-registered PostToolUse hooks (command/http/prompt) observe the
        // tool call. Built-in witness hooks are data-defined for this event;
        // the mintCommitment path above already executed the witness composer
        // and persisted the canon row, so there is no duplicated state change.
        await firePostToolUseHook(emit, {
          toolName: tc.function.name,
          toolArgs: parsedArgs,
          toolResult: result,
          cwd,
          session_id: intentId,
        }, iteration);

        // Provenance link. For artifact-writing tools (write_file, edit_file,
        // generate_image) append a provenance_link canon row that ties the
        // written file back to the active user requirement. The helper is a
        // no-op for non-artifact tools and for error results, so it's safe
        // to call unconditionally alongside the hook dispatcher above.
        // Hooks and provenance are separate concerns: hooks are observers;
        // provenance is a canon fact. See packages/core/src/canon/provenance.mjs.
        try {
          appendProvenanceLinkForTool(canon, {
            toolName: tc.function.name,
            toolArgs: parsedArgs,
            toolResult: result,
            turnId,
            userMessage,
          });
        } catch (err) {
          // Provenance is advisory — a failure here must never break the loop.
          emit({ phase: 'provenance_error', error: err.message, iteration });
        }

        messages.push({ role: 'tool', tool_call_id: tc.id, content: result });
      }
    }

    // NEVER-SILENCE GUARANTEE. If the agentic loop completed without
    // producing any user-visible text, emit a polycode-voiced fallback with
    // the ACTUAL failure reason captured. Four paths reach here with
    // finalMessage='': (a) every retry + every fallback model failed,
    // (b) empty choices in response, (c) model returned null/empty content
    // with no tool calls, (d) iteration limit exhausted without task_done.
    // Previous versions returned generic copy that told the user nothing.
    // Bateson L2 fix 2026-04-17: surface the real error so the user can act.
    if (!finalMessage) {
      const diag = lastInferenceError
        ? `(${lastInferenceError.message.slice(0, 200)})`
        : `(iteration limit ${limit} reached without task_done — model may be stuck in a tool-call loop)`;
      if (this.hostedMode) {
        finalMessage = `Inference failed. ${diag} Try again, or run /key to set a free GROQ_API_KEY from console.groq.com for direct access (bypasses the hosted proxy).`;
      } else {
        finalMessage = `Inference failed. ${diag} If the error mentions rate limits or a model ID, check your GROQ_API_KEY at console.groq.com.`;
      }
      emit({ phase: 'act', kind: 'message', content: finalMessage, iteration: 0 });
    }

    // Plan-mode closeout. If the agent ran under plan mode and attempted
    // any mutating tool calls, record a plan_waiting canon row so /go can
    // pick the plan up on the next user turn. The plan text is the
    // agent's final message (which the plan-hold tool_result coached it
    // to write as a numbered plan). If the agent attempted zero mutations,
    // nothing is recorded — plan mode with only reads just answers
    // conversationally like default.
    if (planHoldEntries && planHoldEntries.length > 0 && finalMessage) {
      try {
        recordPlanWaiting(canon, {
          plan: finalMessage,
          priorMode: PERMISSION_MODES.DEFAULT,
          turnId,
          intentId,
        });
      } catch (err) {
        emit({ phase: 'error', message: `plan_waiting record failed: ${err.message}` });
      }
    }

    // L1->L2 boundary: extract what this turn learned and record it
    const { extractLearning, shouldRecordLearning } = await import('./learning.mjs');
    if (shouldRecordLearning(commitments)) {
      const learning = extractLearning(commitments, userMessage);
      canon.append('learning', {
        intent_id: intentId,
        turn_id: turnId,
        ...learning,
        ts: new Date().toISOString(),
      });
    }

    const durationMs = Date.now() - start;
    return {
      finalMessage,
      iterations: iteration,
      durationMs,
      commitments,
      primitivesList,
      paymentProofs,
      intentId,
      turnId,
      promptTokensUsed: ctx.estimatedTokens,
      compilerProvider: ctx.compilerProvider,
    };
  }
}
