/**
 * Preview navigation policy (ADR-0005 §2.2).
 *
 * Fail-closed: only exact loopback hosts over http(s) are allowed by default.
 * External https requires an exact-origin, per-task, session-only opt-in.
 * Non-loopback http, every non-http(s) scheme, credentials in URLs, and
 * invalid inputs are blocked before any loadURL call.
 */
import {
  PREVIEW_LIMITS,
  previewError,
  type PreviewBlockedReason,
  type PreviewUrlDecision,
  type PreviewUrlPolicy,
  type TaskId,
} from "../../common/preview";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

const MAX_URL_CHARS = 2048;

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function previewLoopbackHosts(): readonly string[] {
  return ["localhost", "127.0.0.1", "[::1]"];
}

/**
 * Accepts a bare 1..65535 port and normalizes it to
 * `http://127.0.0.1:<port>/`. Returns null for anything else.
 */
export function normalizePortInput(input: string): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!/^[0-9]{1,5}$/.test(trimmed)) return null;
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://127.0.0.1:${port}/`;
}

export function normalizePreviewInput(input: string): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  const portUrl = normalizePortInput(trimmed);
  return portUrl ?? trimmed;
}

export class DefaultPreviewUrlPolicy implements PreviewUrlPolicy {
  evaluate(
    input: string,
    context: { taskId: TaskId; externalAllowedOrigins: ReadonlySet<string> },
  ): PreviewUrlDecision {
    const raw = typeof input === "string" ? input.trim() : "";
    if (raw.length === 0 || raw.length > MAX_URL_CHARS) {
      return blocked("invalid_url", null, raw.length === 0 ? null : safeDisplay(raw));
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return blocked("invalid_url", null, safeDisplay(raw));
    }
    const sanitized = this.sanitizeForDisplayAndState(raw);
    if (url.username !== "" || url.password !== "") {
      return blocked("credentials_not_allowed", null, sanitized.length > 0 ? sanitized : null);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return blocked("scheme_not_allowed", null, sanitized.length > 0 ? sanitized : null);
    }
    if (url.hostname.length === 0) {
      return blocked("invalid_url", null, sanitized.length > 0 ? sanitized : null);
    }
    const origin = url.origin;
    if (isLoopbackHostname(url.hostname)) {
      return {
        allowed: true,
        kind: "loopback",
        normalizedUrl: url.toString(),
        origin,
      };
    }
    if (url.protocol === "http:") {
      return blocked("external_http_not_allowed", origin, sanitized);
    }
    if (context.externalAllowedOrigins.has(origin)) {
      return {
        allowed: true,
        kind: "external-https-opted-in",
        normalizedUrl: url.toString(),
        origin,
      };
    }
    return blocked("external_https_requires_opt_in", origin, sanitized);
  }

  sanitizeForDisplayAndState(input: string): string {
    if (typeof input !== "string") return "";
    const trimmed = input.trim();
    if (trimmed.length === 0) return "";
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return "";
    }
    let result: string;
    if (url.protocol === "http:" || url.protocol === "https:") {
      result = `${url.protocol}//${url.host}${url.pathname}`;
    } else {
      // Never echo opaque payloads (data:, javascript:, blob:…) or queries.
      result = url.protocol;
    }
    return result.length > PREVIEW_LIMITS.maxUrlChars
      ? result.slice(0, PREVIEW_LIMITS.maxUrlChars)
      : result;
  }

  parseExternalOrigin(origin: string): string {
    if (typeof origin !== "string") {
      throw previewError("PREVIEW_INVALID_URL", "External origin must be a string.");
    }
    const raw = origin.trim();
    if (raw.length === 0 || raw.length > MAX_URL_CHARS) {
      throw previewError("PREVIEW_INVALID_URL", "External origin is empty or too long.");
    }
    if (!/^https:\/\//i.test(raw)) {
      throw previewError("PREVIEW_INVALID_URL", "External origin must be an https origin.");
    }
    if (/[\s?#@\\]/.test(raw)) {
      throw previewError(
        "PREVIEW_INVALID_URL",
        "External origin must be an exact https://host[:port] origin without path, query, fragment, or credentials.",
      );
    }
    let hostPart = raw.slice("https://".length);
    if (hostPart.endsWith("/")) hostPart = hostPart.slice(0, -1);
    if (hostPart.length === 0 || hostPart.includes("/")) {
      throw previewError(
        "PREVIEW_INVALID_URL",
        "External origin must not include a path.",
      );
    }
    let url: URL;
    try {
      url = new URL(`https://${hostPart}`);
    } catch {
      throw previewError("PREVIEW_INVALID_URL", "External origin is not a valid URL.");
    }
    if (
      url.protocol !== "https:" ||
      url.hostname.length === 0 ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      throw previewError(
        "PREVIEW_INVALID_URL",
        "External origin must be an exact https://host[:port] origin.",
      );
    }
    return url.origin;
  }
}

export const defaultPreviewUrlPolicy = new DefaultPreviewUrlPolicy();

function blocked(
  reason: PreviewBlockedReason,
  origin: string | null,
  sanitizedUrl: string | null,
): PreviewUrlDecision {
  return { allowed: false, reason, origin, sanitizedUrl };
}

function safeDisplay(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  // Never echo credentials or opaque payloads for an unparsable URL.
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*:)/.exec(trimmed);
  if (scheme) return scheme[1].toLowerCase();
  return trimmed.slice(0, 64);
}
