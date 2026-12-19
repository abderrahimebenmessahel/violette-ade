/**
 * Sidecar startup-failure diagnostics.
 *
 * A3 writes exactly one typed JSON line to stderr when startup fails before
 * the sidecar can serve RPC:
 *
 *   {"error":{"code":"CANON_LOCKED","message":"...","retryable":false}}
 *
 * The host parses only that bounded diagnostic shape; arbitrary stderr text is
 * never trusted or surfaced. Codes and messages are sanitized before they
 * become typed host errors or `TaskSummaryView.lastError`.
 */
import { sanitizeErrorCode, sanitizeErrorMessage } from "../tasks/errors";

export interface StartupDiagnostic {
  code: string;
  message: string;
  retryable: boolean;
}

const MAX_DIAGNOSTIC_LINE_LENGTH = 16_384;

/**
 * Find and validate the single typed diagnostic line in stderr text lines.
 * Returns null when no line matches the A3 diagnostic shape.
 */
export function parseStartupDiagnostic(lines: readonly string[]): StartupDiagnostic | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (typeof line !== "string") continue;
    const trimmed = line.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_DIAGNOSTIC_LINE_LENGTH ||
      !trimmed.startsWith("{") ||
      !trimmed.endsWith("}")
    ) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const error = (parsed as { error?: unknown }).error;
    if (typeof error !== "object" || error === null || Array.isArray(error)) continue;
    const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown };
    const code = sanitizeErrorCode(candidate.code);
    if (code === null || typeof candidate.message !== "string") continue;
    return {
      code,
      message: sanitizeErrorMessage(candidate.message),
      retryable: candidate.retryable === true,
    };
  }
  return null;
}
