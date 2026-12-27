/**
 * Heuristic redaction for command progress chunks (ADR-0006 §5, SEC-11).
 *
 * Raw output blobs remain exact and unredacted by design; this function is
 * applied only to the ephemeral redacted text handed to progress consumers.
 * It is a heuristic, not a guarantee: unknown secret shapes or secrets split
 * across streaming boundaries can leak.
 */
export interface CommandRedactionResult {
  text: string;
  redactions: string[];
}

export const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
export const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;

interface RedactionRule {
  kind: string;
  pattern: RegExp;
  replacement: (args: unknown[]) => string;
}

function marker(kind: string): string {
  return `[REDACTED:${kind}]`;
}

const RULES: readonly RedactionRule[] = [
  {
    // Redact the whole PEM block, including its body, through END or to the
    // end of the text for an unclosed (truncated) key.
    kind: "private-key",
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replacement: () => marker("private-key"),
  },
  {
    kind: "openai",
    pattern: /sk-[A-Za-z0-9_-]{16,}/g,
    replacement: () => marker("openai"),
  },
  {
    kind: "aws",
    pattern: /AKIA[0-9A-Z]{16}/g,
    replacement: () => marker("aws"),
  },
  {
    kind: "google",
    pattern: /AIza[0-9A-Za-z_-]{35}/g,
    replacement: () => marker("google"),
  },
  {
    kind: "github",
    pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g,
    replacement: () => marker("github"),
  },
  {
    kind: "slack",
    pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
    replacement: () => marker("slack"),
  },
  {
    kind: "huggingface",
    pattern: /hf_[A-Za-z0-9]{20,}/g,
    replacement: () => marker("huggingface"),
  },
  {
    kind: "bearer",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: () => marker("bearer"),
  },
  {
    kind: "basic",
    pattern: /\bBasic\s+[A-Za-z0-9+/=]{12,}/gi,
    replacement: () => marker("basic"),
  },
  {
    // Preserve the scheme and host; replace the userinfo (`user:pass`) part.
    kind: "url-credentials",
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g,
    replacement: (args) => `${String(args[1] ?? "")}${marker("url-credentials")}@`,
  },
  {
    // Common `api_key=...`, `token: ...`, `password = ...` assignments.
    kind: "assignment",
    pattern:
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|secret|password|passwd|pwd)\b("?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/gi,
    replacement: (args) =>
      `${String(args[1] ?? "")}${String(args[2] ?? "")}${marker("assignment")}`,
  },
];

/** Apply the shared heuristic redaction table to `text`. */
export function redactCommandText(text: string): CommandRedactionResult {
  let result = text;
  const redactions: string[] = [];
  for (const rule of RULES) {
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
    let matched = false;
    result = result.replace(pattern, (...args: unknown[]) => {
      matched = true;
      return rule.replacement(args);
    });
    if (matched) redactions.push(rule.kind);
  }
  return { text: result, redactions };
}
