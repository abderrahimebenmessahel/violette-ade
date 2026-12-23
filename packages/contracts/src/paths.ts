import { violetteError } from "./errors.ts";

/**
 * Pure path-string rules used by proposals, approvals, rendering, and tests.
 * These rules are necessary but NOT sufficient for confinement: an
 * implementation must still resolve the real path and re-check it against the
 * project root on every execution (see CONTRACTS.md §9).
 */
const WINDOWS_DRIVE = /^[A-Za-z]:/;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

export function normalizeProjectPath(input: string): string {
  if (typeof input !== "string" || input.length === 0) {
    throw violetteError("INVALID_PARAMS", "path must be a non-empty string");
  }
  if (CONTROL_CHAR.test(input)) {
    throw violetteError("INVALID_PARAMS", "path contains control characters");
  }

  // Backslashes are accepted from Windows callers and normalized to POSIX.
  const slashed = input.replace(/\\/g, "/");

  if (slashed.startsWith("/") || slashed.startsWith("//")) {
    throw violetteError("PATH_ESCAPE", "absolute paths are not allowed");
  }
  if (WINDOWS_DRIVE.test(slashed)) {
    throw violetteError("PATH_ESCAPE", "drive-qualified paths are not allowed");
  }

  const parts: string[] = [];
  for (const part of slashed.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      throw violetteError("PATH_ESCAPE", "parent traversal is not allowed");
    }
    parts.push(part);
  }

  if (parts.length === 0) {
    throw violetteError("INVALID_PARAMS", "path does not name a file");
  }

  return parts.join("/");
}

/** True when `candidate` is equal to or below `root` (both normalized). */
export function isWithinProject(candidate: string, root: string): boolean {
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedCandidate = candidate.replace(/\\/g, "/");
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}
