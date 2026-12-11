// lib/substrate-router.mjs
// Substrate router. Sits between the REPL's raw user input and the agent
// loop. Classifies the prompt, then picks one of four substrates:
//
//   1. CHAT      - EXPLAIN intent. Stream a plain-text answer. No tools.
//   2. IMAGE     - BUILD/image + specific prompt. Call the image API
//                  directly and download to CWD. No agent loop.
//   3. ASK       - BUILD/website (or BUILD/image, BUILD/data) where the
//                  user prompt is too vague to start building. Print a
//                  clarifying question; caller waits for next input.
//   4. AGENT     - Everything else. Dispatch into the agent loop with the
//                  intent + subtype so the loop picks the right tools and
//                  system prompt block.
//
// The router is pure: it does NOT consume stdin, it does NOT print. It
// returns a decision object that the caller (REPL or one-shot) acts on.
// Side-effects (API calls for IMAGE, printing the question for ASK) live
// in helper functions the caller invokes on the decision.
//
// This mirrors the web playground's substrate dispatch in
// app/polycode/play/lib/agentic-web.ts: ChatSubstrate for EXPLAIN,
// ImageSubstrate for BUILD/image, BuildSubstrate (agent loop) for
// everything else. The CLI's realignment to a router (instead of a
// monolithic agent loop) is the v1.2.0 L4 change.

import { classifyPrompt, isVagueWebsiteRequest, isVagueImageRequest, clarifyingQuestionFor, needsDeepResearch, needsIngest, needsInterview } from '../classifier/index.mjs';
import { isScaffoldableCwd, hasDesignMd, readDesignTokens, scaffoldNewSite } from './build/index.mjs';

// Substrates are CONFIGURATIONS of the polycode Cognition Kernel, not
// parallel pipelines. Each substrate selects specific values for the
// kernel's 7 stages (Perceive, Authorize, Gather, Dispatch, Verify, Record,
// Emit). See COGNITION_KERNEL.md in this repo for the full spec.
//
// RESEARCH added 2026-04-17: deep-repo understanding prompts (align
// yourself, understand this codebase) got routed to CHAT, which has no
// tools and can only answer from PROJECT CONTEXT — leading to surface-level
// answers like "I understand the orchestrator to a certain extent..."
// RESEARCH gives those turns read-only tool access so the agent can
// actually investigate the repo before answering.
//
// INGEST added 2026-04-17 (v1.3.0): external-artifact consumption. When
// the user supplies a URL or says "pull from X", polycode's old substrates
// either (a) asked for data already on the page, or (b) gave up after a
// 404 without trying archive.org. Uncle Tom feedback. INGEST runs a
// deterministic fetch + extract pass BEFORE the model turn so the agent
// has the page's schema (meta tags, JSON-LD, download links) as context
// and can answer without re-asking the user for what's already there.
// Takes precedence over CHAT / RESEARCH / BUILD (unless ABUSE) because
// the user's instruction frame — "use this artifact" — outranks whatever
// the artifact's topic looks like.
export const SUBSTRATE = {
  CHAT: 'chat',
  RESEARCH: 'research',
  INGEST: 'ingest',
  INTERVIEW: 'interview',
  IMAGE: 'image',
  ASK: 'ask',
  AGENT: 'agent',
  REFUSE: 'refuse',
};

/**
 * Decide which substrate should handle a user turn. Returns:
 *   {
 *     substrate: 'chat' | 'image' | 'ask' | 'agent' | 'refuse',
 *     intent:    'BUILD' | 'EXPLAIN' | 'META' | 'ABUSE' | 'UNCLASSIFIED',
 *     subtype?:  'website' | 'document' | 'image' | 'slides' | 'data' | 'interactive',
 *     question?: string,        // only for ASK
 *     agentMode: 'chat' | 'build',  // mode to pass into AgenticLoop.runTurn
 *     classification: <full classifier result>,
 *   }
 *
 * Flags:
 *   - `forceBuild=true`: bypass CHAT routing for EXPLAIN prompts. Keeps
 *     backwards compatibility for shell scripts that pipe prompts meant
 *     for BUILD but happen to look like EXPLAIN to the classifier.
 *   - `oneShot=true`: caller has no REPL. ASK must still return a question,
 *     but the caller is expected to print it to stderr and exit non-zero
 *     so shell scripts can handle it.
 */
export function routeUserInput(userInput, opts = {}) {
  const forceBuild = Boolean(opts.forceBuild);
  const oneShot = Boolean(opts.oneShot);
  const cls = classifyPrompt(userInput);

  // ABUSE short-circuits to a refusal substrate. The caller prints the
  // polycode-voiced refusal; no tools fire, no agent loop, no image API.
  if (cls.intent === 'ABUSE') {
    return {
      substrate: SUBSTRATE.REFUSE,
      intent: cls.intent,
      refusalMessage:
        "I won't help with that. I'm an agentic coding CLI; I can build software, answer questions, and ground answers in your files. If you meant something else, rephrase and I'll help.",
      agentMode: 'chat',
      classification: cls,
    };
  }

  // INGEST precedence (v1.3.0). If the user supplied a URL or used
  // extraction phrasing ("pull from", "use the data in this page"), we
  // route to INGEST regardless of whether the classifier called the
  // surface shape BUILD or EXPLAIN. The user's instruction — "consume
  // this artifact" — outranks the artifact's topic. Fires BEFORE CHAT
  // so "can you pull my bio from https://example.com" doesn't drop
  // into pure chat and try to answer without reading. Fires BEFORE
  // BUILD so "build me a portfolio from this archived site" doesn't
  // skip the extraction pass and invent content.
  if (needsIngest(userInput)) {
    return {
      substrate: SUBSTRATE.INGEST,
      intent: cls.intent,
      agentMode: 'build',  // INGEST grants full tool authority so the agent can write files based on the extracted data
      classification: cls,
    };
  }

  // EXPLAIN without forceBuild: default is CHAT (streaming conversational
  // answer, no tools). BUT if the prompt looks like deep-repo understanding
  // ("align yourself", "explain the architecture", "understand this repo"),
  // upgrade to RESEARCH — agent loop with read-only tools so the model
  // actually grounds the answer in the repo before synthesizing.
  if (cls.intent === 'EXPLAIN' && !forceBuild) {
    if (needsDeepResearch(userInput)) {
      return {
        substrate: SUBSTRATE.RESEARCH,
        intent: cls.intent,
        agentMode: 'chat',  // read-only tool narrowing still applies
        classification: cls,
      };
    }
    return {
      substrate: SUBSTRATE.CHAT,
      intent: cls.intent,
      agentMode: 'chat',
      classification: cls,
    };
  }

  // INTERVIEW precedence (POLYCODE_V2_SPEC §L3 1). Under-specified BUILD
  // requests route through the Interview substrate so the posture-mode
  // state machine captures real artifact values (contact, pricing, hours)
  // BEFORE any scaffold fires. Otherwise the Wix-flow scaffold writes
  // "[email pending]" placeholders that ship to production. Fires BEFORE
  // the BUILD.website scaffold (Phase 3E) because interview routes BEFORE
  // any disk writes; fires BEFORE the ASK/vague gate because Interview is
  // a richer conversation than a single clarifying question.
  //
  // The predicate runs against the canon from opts so the cross-turn path
  // (user mid-interview, keeps talking, ledger still open) stays captured.
  if (needsInterview(userInput, opts.canon || null)) {
    return {
      substrate: SUBSTRATE.INTERVIEW,
      intent: cls.intent,
      subtype: cls.subtype || 'website',
      agentMode: 'chat',  // interview turns do not write files — the state machine gates tool use
      classification: cls,
    };
  }

  // BUILD path: subtype routing. image-direct + ask-on-vague live here.
  if (cls.intent === 'BUILD' || (cls.intent === 'EXPLAIN' && forceBuild)) {
    const subtype = cls.subtype || 'website';

    // BUILD/image: if the prompt names a concrete subject, fire the image
    // API directly and skip the agent loop. If it's vague ("make me an
    // image"), clarify first.
    if (subtype === 'image') {
      if (isVagueImageRequest(userInput)) {
        return {
          substrate: SUBSTRATE.ASK,
          intent: cls.intent,
          subtype,
          question: clarifyingQuestionFor('image'),
          agentMode: 'build',
          classification: cls,
        };
      }
      return {
        substrate: SUBSTRATE.IMAGE,
        intent: cls.intent,
        subtype,
        prompt: userInput,
        agentMode: 'build',
        classification: cls,
      };
    }

    // BUILD/website: ask before building if the prompt is vague.
    if (subtype === 'website' && isVagueWebsiteRequest(userInput)) {
      return {
        substrate: SUBSTRATE.ASK,
        intent: cls.intent,
        subtype,
        question: clarifyingQuestionFor('website'),
        agentMode: 'build',
        classification: cls,
      };
    }

    // BUILD/website locked-stack wiring (phase L2 §5 + §L3 4):
    //   - If cwd is empty (no existing framework), annotate the decision with
    //     a `scaffoldPlan` so the caller fires scaffoldNewSite() before the
    //     agent loop runs. Writes 10 locked-stack files + DESIGN.md.
    //   - If cwd has DESIGN.md (previous scaffold), load the parsed tokens
    //     and annotate the decision with `designContext`. The caller passes
    //     this to the system-prompt composer so every subsequent edit reads
    //     DESIGN.md as LOAD-BEARING context.
    //   - Existing project with no DESIGN.md: no scaffold, no design
    //     context — we don't invent a brand for a project that already has
    //     its own stack.
    const cwd = opts.cwd ? String(opts.cwd) : null;
    if (subtype === 'website' && cwd) {
      if (isScaffoldableCwd(cwd)) {
        return {
          substrate: SUBSTRATE.AGENT,
          intent: cls.intent,
          subtype,
          agentMode: 'build',
          classification: cls,
          scaffoldPlan: {
            stack: 'next-app-router',
            cwd,
            userPrompt: userInput,
          },
        };
      }
      if (hasDesignMd(cwd)) {
        const designTokens = readDesignTokens(cwd);
        return {
          substrate: SUBSTRATE.AGENT,
          intent: cls.intent,
          subtype,
          agentMode: 'build',
          classification: cls,
          designContext: {
            present: true,
            path: 'DESIGN.md',
            tokens: designTokens,
          },
        };
      }
    }

    // Everything else goes to the agent loop with the subtype-aware prompt.
    return {
      substrate: SUBSTRATE.AGENT,
      intent: cls.intent,
      subtype,
      agentMode: 'build',
      classification: cls,
    };
  }

  // META or UNCLASSIFIED: fall through to the agent loop. The REPL's
  // existing mode tracking determines whether that turn runs in chat or
  // build mode.
  return {
    substrate: SUBSTRATE.AGENT,
    intent: cls.intent,
    agentMode: cls.intent === 'META' ? 'build' : (opts.defaultMode || 'chat'),
    classification: cls,
  };
}

/**
 * Fire the image API directly and download the result to cwd. Returns
 * { path, sourceUrl, provider, bytes }. On failure, throws.
 *
 * The caller (REPL) is responsible for printing status to stdout. This
 * function is intentionally I/O-minimal so it can be called from either
 * the REPL or a one-shot path.
 */
export async function generateImageDirect({ prompt, cwd }) {
  const { generateImage } = await import('../../../../lib/tools/generate-image.mjs');
  return generateImage({ prompt, cwd });
}

/**
 * Execute the locked-stack scaffold for a BUILD.website turn whose decision
 * carried a `scaffoldPlan`. Writes 10 scaffold files + DESIGN.md into the
 * plan's cwd. Returns the scaffold result so the caller can surface the
 * DESIGN.md content to the agent's system prompt.
 *
 * Contract mirrors generateImageDirect(): side-effects live here, the
 * router stays pure.
 *
 * @param {{ userPrompt: string, cwd: string }} plan
 * @returns {Promise<ReturnType<typeof scaffoldNewSite>>}
 */
export async function scaffoldSiteFromPlan(plan) {
  if (!plan || !plan.cwd) {
    return { scaffolded: false, reason: 'no-plan' };
  }
  return scaffoldNewSite(plan.userPrompt || '', plan.cwd);
}
