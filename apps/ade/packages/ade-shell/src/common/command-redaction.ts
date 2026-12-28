/**
 * Heuristic redaction for locally displayed command output excerpts.
 *
 * Mirrors the shared runtime/provider redaction shapes (ADR-0006 §5, SEC-11):
 * provider keys, cloud keys, GitHub/Slack tokens, PEM keys, bearer/basic auth,
 * common api_key/token/secret/password assignments, and URL credentials. It is
 * deliberately heuristic and is not a guarantee: unknown shapes or secrets
 * split across streaming boundaries can leak. Raw blobs stay exact/unredacted;
 * this filter only runs on bounded, ephemeral display excerpts.
 */

export interface CommandRedactionResult {
  text: string;
  redactions: string[];
}

interface RedactionRule {
  kind: string;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const RULES: readonly RedactionRule[] = [
  {
    kind: "openai",
    pattern: /sk-[A-Za-z0-9_-]{16,}/g,
    replace: () => "[REDACTED:openai]",
  },
  {
    kind: "aws",
    pattern: /AKIA[0-9A-Z]{16}/g,
    replace: () => "[REDACTED:aws]",
  },
  {
    kind: "github",
    pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g,
    replace: () => "[REDACTED:github]",
  },
  {
    kind: "slack",
    pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
    replace: () => "[REDACTED:slack]",
  },
  {
    kind: "private-key",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replace: () => "[REDACTED:private-key]",
  },
  {
    kind: "authorization",
    pattern:
      /\b(authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|[^\s&;,"'<>]+)/gi,
    replace: (_match, key, sep) => `${key}${sep}[REDACTED:authorization]`,
  },
  {
    kind: "bearer",
    pattern: /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: () => "[REDACTED:bearer]",
  },
  {
    kind: "basic",
    pattern: /\bbasic\s+[A-Za-z0-9+/=]{8,}/gi,
    replace: () => "[REDACTED:basic]",
  },
  {
    kind: "api-key",
    pattern:
      /\b(api[_-]?key|access[_-]?token|token|secret|password)\b(\s*[:=]\s*)((?:"[^"]*"|'[^']*'|[^\s&;,"'<>]+))/gi,
    replace: (match, key, sep, value) => {
      // An earlier shape (e.g. a provider key) already redacted this value.
      if (typeof value === "string" && value.startsWith("[REDACTED:")) return match;
      const normalized = key.toLowerCase().replace(/[_-]/g, "-");
      const kind =
        normalized === "api-key"
          ? "api-key"
          : normalized === "access-token" || normalized === "token"
            ? "token"
            : normalized;
      return `${key}${sep}[REDACTED:${kind}]`;
    },
  },
];

// URL credentials and sensitive query/fragment parts anywhere in the text.
const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;

export function redactCommandText(input: string): CommandRedactionResult {
  let value = input;
  const redactions: string[] = [];
  const seen = new Set<string>();
  const bump = (kind: string): void => {
    if (!seen.has(kind)) {
      seen.add(kind);
      redactions.push(kind);
    }
  };

  value = value.replace(URL_PATTERN, match => {
    let candidate = match;
    let trailing = "";
    const trailingMatch = /[.,;:)\]}]+$/.exec(candidate);
    if (trailingMatch !== null) {
      trailing = trailingMatch[0];
      candidate = candidate.slice(0, candidate.length - trailing.length);
    }
    try {
      const url = new URL(candidate);
      const sensitive =
        url.username !== "" ||
        url.password !== "" ||
        url.search !== "" ||
        url.hash !== "";
      if (!sensitive) return match;
      bump("url");
      return `${url.protocol}//${url.host}${url.pathname}[REDACTED:url]${trailing}`;
    } catch {
      bump("url");
      return `[REDACTED:url]${trailing}`;
    }
  });

  for (const rule of RULES) {
    value = value.replace(
      new RegExp(rule.pattern.source, rule.pattern.flags),
      (match: string, ...args: unknown[]) => {
        const groups: string[] = [];
        for (const item of args) {
          if (typeof item === "string") groups.push(item);
          else break;
        }
        const replaced = rule.replace(match, ...groups);
        if (replaced !== match) bump(rule.kind);
        return replaced;
      },
    );
  }

  return { text: value, redactions };
}

/**
 * Bound text to a UTF-8 byte budget without splitting a code point.
 */
export function sliceUtf8Text(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = Math.max(0, maxBytes);
  // Retreat to a UTF-8 code-point boundary (continuation bytes are 10xxxxxx).
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
  // The byte at `end` (if any) starts the next code point; decode the prefix.
  const slice = bytes.subarray(0, end);
  return { text: new TextDecoder().decode(slice), truncated: true };
}
