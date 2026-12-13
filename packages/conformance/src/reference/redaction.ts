/**
 * Provider-bound redaction for tool-result projections (SEC-8).
 *
 * Canonical blobs keep exact pre-images; this function is applied only to the
 * copy that leaves the runtime toward a provider. Redaction is intentionally
 * conservative and heuristic: it catches common credential shapes and does not
 * claim that arbitrary user content is secret-free.
 */
const PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "openai", pattern: /sk-[A-Za-z0-9_-]{16,}/g },
  { kind: "aws", pattern: /AKIA[0-9A-Z]{16}/g },
  { kind: "github", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { kind: "slack", pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { kind: "bearer", pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/g },
];

export function redactProjection(text: string): { text: string; redactions: string[] } {
  let result = text;
  const redactions: string[] = [];
  for (const entry of PATTERNS) {
    const pattern = new RegExp(entry.pattern.source, entry.pattern.flags);
    if (pattern.test(result)) {
      redactions.push(entry.kind);
      result = result.replace(
        new RegExp(entry.pattern.source, entry.pattern.flags),
        `[REDACTED:${entry.kind}]`,
      );
    }
  }
  return { text: result, redactions };
}
