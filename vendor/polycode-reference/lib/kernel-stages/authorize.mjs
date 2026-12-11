// lib/kernel-stages/authorize.mjs
// Authorize stage. Returns the authorization envelope for a turn:
//   { tools, modelChain, contextDepth, timeoutMs }
//
// Factory round 3 findings P1/P3/P5/P6 all hit tool-inventory-degrades-across-
// turns bugs. The v2 spec response is STABLE per-session tool manifest: the
// Authorize stage emits one manifest up-front from the substrate config, and
// the downstream provider call consumes that fixed list without re-derivation.
//
// Name aliasing note: edit_file -> write_file resolution happens at the
// polycode layer, never at the provider. These authorize functions expose
// the canonical names Groq/Anthropic see. The alias layer is a separate
// concern in the Dispatch stage.

// Primary + fallback chain. Matches the pattern in lib/agentic.mjs so both
// surfaces behave identically. Default model is the fast llama, fallback is
// Kimi for tool fidelity, secondary fallback is gpt-oss-120b.
const DEFAULT_MODEL = 'llama-3.3-70b-versatile';
const FALLBACK_MODEL = 'moonshotai/kimi-k2-instruct-0905';
const SECONDARY_FALLBACK_MODEL = 'openai/gpt-oss-120b';

const STANDARD_CHAIN = [DEFAULT_MODEL, FALLBACK_MODEL, SECONDARY_FALLBACK_MODEL];

// Tool name manifests. These are string lists; the Dispatch stage converts
// them to full tool schemas (lifted from TOOL_SCHEMAS in agentic.mjs) at the
// moment of the provider call. Keeping manifests as strings here lets the
// Authorize contract stay declarative.
const READ_ONLY_TOOLS = [
  'task_done', 'read_file', 'glob', 'grep', 'web_search', 'fetch_url', 'describe_image',
];

const FULL_BUILD_TOOLS = [
  'task_done', 'bash', 'read_file', 'write_file', 'edit_file', 'glob', 'grep',
  'describe_image', 'preview', 'fetch_url', 'web_search', 'delete_file', 'generate_image',
];

// DATA substrate leans read-heavy plus write so compute result can be
// persisted. No image generation (charts render via HTML/SVG).
const DATA_TOOLS = [
  'task_done', 'bash', 'read_file', 'write_file', 'edit_file', 'glob', 'grep',
  'preview', 'fetch_url',
];

// IMAGE substrate has a single purpose: fire generate_image. The tool loop
// is bypassed (dispatchImageDirect), but task_done is kept so callers that
// route into a degenerate "loop" still close cleanly.
const IMAGE_TOOLS = ['task_done', 'generate_image'];

// INGEST runs extract-first (deterministic fetch) then tool loop. Tools
// here are whatever the agent needs to ACT on the extracted data.
const INGEST_TOOLS = FULL_BUILD_TOOLS;

export async function authorizeNone() {
  return {
    tools: ['task_done'],
    modelChain: STANDARD_CHAIN,
    contextDepth: 'shallow',
    timeoutMs: 30_000,
  };
}

export async function authorizeReadOnly() {
  return {
    tools: READ_ONLY_TOOLS,
    modelChain: STANDARD_CHAIN,
    contextDepth: 'deep',
    timeoutMs: 90_000,
  };
}

export async function authorizeFullSite() {
  return {
    tools: FULL_BUILD_TOOLS,
    modelChain: STANDARD_CHAIN,
    contextDepth: 'deep',
    timeoutMs: 180_000,
  };
}

export async function authorizeFullDoc() {
  // Document substrate. Same tools as build.website; Emit stage adds the
  // "use /print to export" chrome hint (P5 finding).
  return {
    tools: FULL_BUILD_TOOLS,
    modelChain: STANDARD_CHAIN,
    contextDepth: 'deep',
    timeoutMs: 120_000,
  };
}

export async function authorizeFullSlides() {
  return {
    tools: FULL_BUILD_TOOLS,
    modelChain: STANDARD_CHAIN,
    contextDepth: 'deep',
    timeoutMs: 120_000,
  };
}

export async function authorizeFullInteractive() {
  return {
    tools: FULL_BUILD_TOOLS,
    modelChain: STANDARD_CHAIN,
    contextDepth: 'deep',
    timeoutMs: 120_000,
  };
}

export async function authorizeData() {
  // P3 motivated compute-first dispatch. Authorize returns a tool list that
  // can load CSV, run a bash compute pass, and write a chart HTML.
  return {
    tools: DATA_TOOLS,
    modelChain: STANDARD_CHAIN,
    contextDepth: 'deep',
    timeoutMs: 120_000,
  };
}

export async function authorizeImage() {
  return {
    tools: IMAGE_TOOLS,
    modelChain: [DEFAULT_MODEL],
    contextDepth: 'shallow',
    timeoutMs: 60_000,
  };
}

export async function authorizeIngest() {
  return {
    tools: INGEST_TOOLS,
    modelChain: STANDARD_CHAIN,
    contextDepth: 'deep',
    timeoutMs: 180_000,
  };
}

// INTERVIEW substrate. Posture-mode state machine; no disk writes this turn.
// task_done only so the REPL loop can close cleanly; the state machine gates
// whether task_done is allowed at all (via verifyFull's unresolved-ledger
// check, which already blocks task_done when open checkpoint rows exist).
const INTERVIEW_TOOLS = ['task_done'];

export async function authorizeInterview() {
  return {
    tools: INTERVIEW_TOOLS,
    modelChain: STANDARD_CHAIN,
    contextDepth: 'shallow',
    timeoutMs: 45_000,
  };
}
