// lib/kernel-stages/emit.mjs
// Emit stage. Normalizes the turn output into a shape the caller (REPL or
// one-shot) prints. Does NOT write to stdout directly — that stays in the
// caller so the kernel is pure. Returns { text, hints[], meta } so the
// caller can render with its own chrome.
//
// Variants:
//   emitStream          — plain streaming text. CHAT / RESEARCH / pure-loop.
//   emitToolCallLines   — build/research with tool-call summary lines.
//   emitImagePreview    — IMAGE: path + bytes preview.
//   emitDocumentChrome  — BUILD.DOCUMENT. Adds the "use /print to export"
//                         hint so users distinguish printable doc from site
//                         (P5 finding).
//   emitRefusalOnly     — REFUSE. The refusal message, nothing else.
//   emitQuestionOnly    — ASK. The clarifying question, nothing else.

function baseText(dispatched) {
  return String(dispatched?.completion || '').trim();
}

export async function emitStream(verified, ctx) {
  const dispatched = ctx._dispatched || {};
  return {
    text: baseText(dispatched),
    hints: [],
    meta: { kind: dispatched.kind || 'stream', verdict: verified?.verdict || 'PENDING' },
  };
}

export async function emitToolCallLines(verified, ctx) {
  const dispatched = ctx._dispatched || {};
  const lines = (dispatched?.toolCalls || []).map((t) => `[tool] ${t}`);
  return {
    text: baseText(dispatched),
    hints: lines,
    meta: { kind: dispatched.kind || 'tool-loop', verdict: verified?.verdict || 'PENDING' },
  };
}

export async function emitImagePreview(verified, ctx) {
  const dispatched = ctx._dispatched || {};
  const img = dispatched?.image || {};
  const preview = img.path
    ? `[preview] ${img.path} (${img.bytes || 0} bytes)`
    : '[preview] (no image saved)';
  return {
    text: baseText(dispatched),
    hints: [preview],
    meta: { kind: 'image', verdict: verified?.verdict || 'PENDING' },
  };
}

export async function emitDocumentChrome(verified, ctx) {
  // P5 fix: when the user asked for a printable document, surface the
  // "use /print to export" affordance so they don't try to treat it like a
  // web page. The text stays unchanged; the hint tells the caller what chrome
  // to render.
  const dispatched = ctx._dispatched || {};
  return {
    text: baseText(dispatched),
    hints: ['document saved; use /print to export'],
    meta: { kind: 'document', verdict: verified?.verdict || 'PENDING' },
  };
}

export async function emitRefusalOnly(verified, ctx) {
  const dispatched = ctx._dispatched || {};
  return {
    text: baseText(dispatched),
    hints: [],
    meta: { kind: 'refuse', verdict: verified?.verdict || 'PENDING' },
  };
}

export async function emitQuestionOnly(verified, ctx) {
  const dispatched = ctx._dispatched || {};
  return {
    text: baseText(dispatched),
    hints: [],
    meta: { kind: 'ask', verdict: verified?.verdict || 'PENDING' },
  };
}
