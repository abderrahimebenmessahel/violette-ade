// lib/kernel-stages/perceive.mjs
// Perceive stage wrappers for the Cognition Kernel. Each exported function
// classifies the user prompt, tags the perception with an explicit substrate
// name, and returns a normalized shape downstream stages can consume.
//
// Thin layer over classifyPrompt from prompt-classifier.mjs. The kernel is a
// configuration of stages per substrate; Perceive is the same primitive with
// a different substrate label so the downstream stages (Authorize, Verify)
// can key off substrate without re-classifying.
//
// Factory round 3 / P5 motivated the per-subtype variants: BUILD fractured
// into website/document/slides/interactive. Each config uses its own
// perceive so subtype is locked in before Authorize.

import { classifyPrompt } from '../../packages/core/src/classifier/index.mjs';

function base(ctx, substrate) {
  const prompt = String(ctx?.prompt || ctx?.userMessage || '');
  const cls = classifyPrompt(prompt);
  return {
    substrate,
    intent: cls.intent,
    confidence: cls.confidence,
    subtype: cls.subtype || null,
    reason: cls.reason || null,
    classification: cls,
    prompt,
  };
}

export async function perceiveChat(ctx) { return base(ctx, 'chat'); }
export async function perceiveResearch(ctx) { return base(ctx, 'research'); }
export async function perceiveIngest(ctx) { return base(ctx, 'ingest'); }
export async function perceiveInterview(ctx) { return base(ctx, 'interview'); }
export async function perceiveImage(ctx) { return base(ctx, 'image'); }
export async function perceiveData(ctx) { return base(ctx, 'data'); }
export async function perceiveAsk(ctx) { return base(ctx, 'ask'); }
export async function perceiveRefuse(ctx) { return base(ctx, 'refuse'); }
export async function perceiveBuild(ctx) {
  const b = base(ctx, 'build');
  // Preserve subtype so the dispatcher picks the right tool manifest.
  return { ...b, substrate: b.subtype ? `build.${b.subtype}` : 'build.website' };
}
