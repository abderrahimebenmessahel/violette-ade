// lib/kernel-stages/dispatch.mjs
// Dispatch stage. Produces the { completion, toolCalls } pair that Verify
// and Record stages consume. Seven shapes, keyed by substrate:
//
//   dispatchPureChat        — CHAT / ASK / REFUSE. No tools, streaming text.
//   dispatchToolLoop        — RESEARCH / BUILD.* / INGEST. Full agent loop
//                             wired through lib/agentic.mjs::runTurn for
//                             correctness (parallel prefetch, tool-use-failed
//                             escalation, mtime capture, secret scrubbing).
//   dispatchImageDirect     — IMAGE. Single generate_image call, no loop.
//   dispatchIngestFetch     — INGEST-specific. Delegates to AgenticLoop's
//                             runIngestTurn so extraction + tool loop stay
//                             in one place (reuses existing INGEST substrate).
//   dispatchDataCompute     — DATA. Compute-first: run the load/compute tool
//                             before the model sees the packet. Today this
//                             falls back to the standard tool loop; the
//                             compute-first reorder is tracked as a Phase C
//                             factory-exercised addition.
//   dispatchRefusalTemplate — ABUSE short-circuit. Static polycode-voiced
//                             refusal, no provider call.
//   dispatchClarifyTemplate — ASK on vague BUILD. Returns the clarifying
//                             question from the classifier.
//
// These wrappers import AgenticLoop so the kernel reuses battle-tested
// behavior instead of re-implementing the loop. Library-first means we do
// not fork the runtime; we configure it.

import { AgenticLoop } from '../agentic.mjs';
import { generateImage } from '../tools/generate-image.mjs';
import { clarifyingQuestionFor } from '../../packages/core/src/classifier/index.mjs';
import { runInterviewStage } from './interview.mjs';

function getLoop(ctx) {
  // Memoize on ctx so multiple stage calls within one turn reuse the same
  // AgenticLoop instance (and its precomputed system prompt).
  if (ctx._kernelLoop) return ctx._kernelLoop;
  const loop = new AgenticLoop({
    apiKey: ctx.apiKey || process.env.GROQ_API_KEY,
    model: ctx.model,
    logger: ctx.logger || null,
    rules: ctx.rules || {},
    projectContext: ctx.projectContext || '',
    hostedMode: ctx.hostedMode,
    version: ctx.version || 'kernel',
    memoryBlock: ctx.memoryBlock || '',
    notebook: ctx.notebook || '',
    hookContext: ctx.hookContext || '',
  });
  ctx._kernelLoop = loop;
  return loop;
}

export async function dispatchPureChat(gathered, ctx) {
  // Delegates to runChatTurn: pure conversational, no tools, identity gated.
  const loop = getLoop(ctx);
  const result = await loop.runChatTurn({
    canon: ctx.canon,
    userMessage: gathered.userMessage,
    cwd: gathered.cwd,
    onEvent: ctx.onEvent,
  });
  return {
    kind: 'chat',
    completion: result.finalMessage,
    toolCalls: [],
    result,
  };
}

export async function dispatchToolLoop(gathered, ctx) {
  // Delegates to runTurn. Passes mode + subtype so existing substrate prompt
  // blocks (premium tokens, document chrome) still apply.
  const loop = getLoop(ctx);
  const result = await loop.runTurn({
    canon: ctx.canon,
    userMessage: gathered.userMessage,
    cwd: gathered.cwd,
    onEvent: ctx.onEvent,
    maxIterations: ctx.maxIterations,
    mode: ctx.mode || 'build',
    subtype: ctx.subtype,
  });
  return {
    kind: 'tool-loop',
    completion: result.finalMessage,
    toolCalls: (result.commitments || []).filter((c) => c.row?.payload?.tool_name).map((c) => c.row.payload.tool_name),
    result,
  };
}

export async function dispatchImageDirect(gathered, ctx) {
  // Fire the image API once, no tool loop. Magic-byte + 0-byte guards live
  // inside generateImage (v1.4.1 hotfix). Returns an image-kind completion
  // that Emit renders as a preview line.
  const prompt = String(ctx.prompt || ctx.userMessage || gathered.userMessage || '');
  const cwd = gathered.cwd;
  try {
    const img = await generateImage({ prompt, cwd });
    return {
      kind: 'image',
      completion: `image saved: ${img.path} (${img.bytes} bytes, ${img.contentType})`,
      toolCalls: ['generate_image'],
      image: img,
    };
  } catch (err) {
    return {
      kind: 'image',
      completion: `image generation failed: ${err.message}`,
      toolCalls: [],
      error: err.message,
    };
  }
}

export async function dispatchIngestFetch(gathered, ctx) {
  // Reuse AgenticLoop's runIngestTurn so fetch+extract+agent-loop stay
  // colocated. P4 validated this path; the kernel wrapper keeps shape.
  const loop = getLoop(ctx);
  const result = await loop.runIngestTurn({
    canon: ctx.canon,
    userMessage: gathered.userMessage,
    cwd: gathered.cwd,
    onEvent: ctx.onEvent,
  });
  return {
    kind: 'ingest',
    completion: result.finalMessage,
    toolCalls: [],
    result,
  };
}

export async function dispatchDataCompute(gathered, ctx) {
  // DATA substrate. P3 motivates compute-first: run the data load/compute
  // tool before the model sees the turn. This first cut wires into the
  // standard tool loop (authorize gave the right tools, the model can
  // read_file / bash the CSV and chart). True compute-first reorder is a
  // Phase C factory-exercised addition once the library proves out.
  const loop = getLoop(ctx);
  const result = await loop.runTurn({
    canon: ctx.canon,
    userMessage: gathered.userMessage,
    cwd: gathered.cwd,
    onEvent: ctx.onEvent,
    mode: 'build',
    subtype: 'data',
  });
  return {
    kind: 'data',
    completion: result.finalMessage,
    toolCalls: (result.commitments || []).filter((c) => c.row?.payload?.tool_name).map((c) => c.row.payload.tool_name),
    result,
  };
}

export async function dispatchRefusalTemplate(gathered, ctx) {
  const message = ctx.refusalMessage || (
    "I won't help with that. I'm an agentic coding CLI; I can build software, " +
    "answer questions, and ground answers in your files. If you meant something " +
    "else, rephrase and I'll help."
  );
  return {
    kind: 'refuse',
    completion: message,
    toolCalls: [],
  };
}

export async function dispatchClarifyTemplate(gathered, ctx) {
  const subtype = ctx.subtype || 'website';
  const question = ctx.question || clarifyingQuestionFor(subtype) ||
    'Can you give me a bit more detail? A topic, audience, or the specific thing you want built.';
  return {
    kind: 'ask',
    completion: question,
    toolCalls: [],
  };
}

// Interview dispatch. Runs the posture-mode state machine, writes the canon
// rows (move + optional posture_transition + optional resolution_event), and
// returns a completion string composed of the system-prompt slice so the
// caller can hand it downstream to an inference call OR emit it as a
// template-driven clarify. The completion doubles as the user-facing
// question when the caller wants a pure template flow (no LLM), mirroring
// the ASK pattern; when wired to agentic.mjs's runTurn, the slice is
// prepended to the system prompt instead.
export async function dispatchInterview(gathered, ctx) {
  const canon = ctx.canon || null;
  const userMessage = gathered?.userMessage || ctx.userMessage || ctx.prompt || '';
  const result = await runInterviewStage({
    canon,
    userMessage,
    cwd: gathered?.cwd || ctx.cwd,
    checkpointKeys: ctx.checkpointKeys,
  });
  return {
    kind: 'interview',
    completion: result.systemPromptSlice,
    toolCalls: [],
    interview: result,
  };
}
