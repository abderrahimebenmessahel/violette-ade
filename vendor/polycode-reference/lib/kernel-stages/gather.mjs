// lib/kernel-stages/gather.mjs
// Gather stage. Produces the compiled turn packet + recent-conversation block
// that downstream Dispatch feeds to the provider. Thin wrapper over
// compilePacket in lib/compiler.mjs; the depth parameter selects how much
// canon history to pull in.
//
// "shallow" skips compile entirely and uses a minimal packet: identity only,
// suited for pure chat reflex where a prior-session contamination could
// derail a greeting into a build loop.
//
// "deep" runs the full compiler (LLM-selected rows + fallback pure-Node tail)
// because the model needs packet-level grounding to act on tools.

import { compilePacket } from '../compiler.mjs';

async function buildPacket(ctx, depth) {
  const canon = ctx.canon;
  const cwd = ctx.cwd || process.cwd();
  const userMessage = String(ctx.prompt || ctx.userMessage || '');
  const groq = ctx.groq || null;
  const packet = await compilePacket(canon, userMessage, cwd, groq);
  return {
    depth,
    packet: packet.prompt,
    estimatedTokens: packet.estimatedTokens,
    selectedRows: packet.selectedRows,
    compilerProvider: packet.compilerProvider,
    fallback: packet.fallback,
    userMessage,
    cwd,
  };
}

export async function gatherShallow(authorized, ctx) {
  // CHAT / ASK / REFUSE path. Skip heavy compile: the Dispatch stage for
  // these substrates builds its own minimal prompt from identity +
  // recent-canon transcript. The gather envelope just carries the raw
  // user message forward so Dispatch has a stable shape.
  const userMessage = String(ctx.prompt || ctx.userMessage || '');
  return {
    depth: 'shallow',
    packet: '',
    estimatedTokens: 0,
    selectedRows: [],
    compilerProvider: 'shallow-skip',
    fallback: true,
    userMessage,
    cwd: ctx.cwd || process.cwd(),
  };
}

export async function gatherDeep(authorized, ctx) {
  return buildPacket(ctx, 'deep');
}

export async function gatherIngest(authorized, ctx) {
  // INGEST gather runs the deep compile so the model has project context,
  // but Dispatch will pre-fetch the URL + append an extraction block to
  // the system prompt before the tool loop starts. That extraction side-
  // effect lives in Dispatch, not Gather — Gather's job stays pure.
  return buildPacket(ctx, 'deep');
}
