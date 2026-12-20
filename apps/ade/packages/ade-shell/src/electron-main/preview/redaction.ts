/**
 * Local-only text redaction and UTF-8-safe bounding for picker results.
 *
 * Every captured page string is normalized, redacted, and truncated at UTF-8
 * code-point boundaries before it is hashed or returned to the renderer.
 * Hashes are computed over the exact redacted/truncated bytes shown locally.
 */
import * as crypto from "node:crypto";
import type { ElementRedaction } from "../../common/preview";

export interface RedactionResult {
  value: string;
  redactions: ElementRedaction[];
}

type RedactionField = ElementRedaction["field"];

const CONTROL_AND_BIDI =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

export function normalizeCapturedText(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(CONTROL_AND_BIDI, "");
}

export function collapseWhitespace(value: string): string {
  return value.replace(/[ \t\f\v]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n").trim();
}

export function collapseSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function truncateUtf8(value: string, maxBytes: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { value, truncated: false };
  }
  let used = 0;
  let out = "";
  for (const char of value) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (used + bytes > maxBytes) break;
    used += bytes;
    out += char;
  }
  return { value: out, truncated: true };
}

export function truncateChars(value: string, maxChars: number): string {
  const points = Array.from(value);
  if (points.length <= maxChars) return value;
  return points.slice(0, maxChars).join("");
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function redactText(
  field: RedactionField,
  input: string,
  extraSecrets: readonly string[] = [],
): RedactionResult {
  let value = input;
  const counts = new Map<string, number>();
  const bump = (kind: string, count = 1): void => {
    counts.set(kind, (counts.get(kind) ?? 0) + count);
  };

  for (const secret of extraSecrets) {
    if (typeof secret !== "string" || secret.length === 0) continue;
    const parts = value.split(secret);
    if (parts.length > 1) {
      bump("secret", parts.length - 1);
      value = parts.join("[REDACTED:secret]");
    }
  }

  value = replaceCount(value, /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, () => "[REDACTED:pem-private-key]", () => bump("pem-private-key"));

  // URL userinfo/query/fragment anywhere in a captured field.
  value = value.replace(/https?:\/\/[^\s"'<>]+/gi, match => {
    let candidate = match;
    let trailing = "";
    const trailingMatch = /[.,;:)\]}]+$/.exec(candidate);
    if (trailingMatch) {
      trailing = trailingMatch[0];
      candidate = candidate.slice(0, -trailing.length);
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

  value = value.replace(
    /\b(authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|[^\s&;,"'<>]+)/gi,
    (_match, key: string, sep: string) => {
      bump("authorization");
      return `${key}${sep}[REDACTED:authorization]`;
    },
  );

  value = value.replace(
    /\b(api[_-]?key|access[_-]?token|token|secret|password)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,"'<>]+)/gi,
    (_match, key: string, sep: string) => {
      const normalizedKey = key.toLowerCase().replace(/[_-]/g, "-");
      const kind =
        normalizedKey === "api-key"
          ? "api-key"
          : normalizedKey === "access-token" || normalizedKey === "token"
            ? "token"
            : normalizedKey;
      bump(kind);
      return `${key}${sep}[REDACTED:${kind}]`;
    },
  );

  value = replaceCount(
    value,
    /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
    () => "[REDACTED:bearer]",
    () => bump("bearer"),
  );

  value = value.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, () => {
    bump("api-key");
    return "[REDACTED:api-key]";
  });

  const redactions: ElementRedaction[] = [];
  for (const [kind, count] of counts) {
    if (count > 0) redactions.push({ field, kind, count });
  }
  return { value, redactions };
}

function replaceCount(
  value: string,
  pattern: RegExp,
  replace: (match: string) => string,
  onMatch: () => void,
): string {
  return value.replace(pattern, match => {
    onMatch();
    return replace(match);
  });
}

export function mergeRedactions(
  ...groups: readonly (readonly ElementRedaction[])[]
): ElementRedaction[] {
  const merged = new Map<string, ElementRedaction>();
  for (const group of groups) {
    for (const entry of group) {
      if (!entry || typeof entry.kind !== "string" || entry.kind.length === 0) continue;
      const kind = truncateChars(entry.kind.replace(CONTROL_AND_BIDI, ""), 64);
      const key = `${entry.field}\u0000${kind}`;
      const existing = merged.get(key);
      if (existing) {
        existing.count += Math.max(0, Math.floor(entry.count));
      } else {
        merged.set(key, {
          field: entry.field,
          kind,
          count: Math.max(0, Math.floor(entry.count)),
        });
      }
    }
  }
  return [...merged.values()].filter(entry => entry.count > 0);
}
