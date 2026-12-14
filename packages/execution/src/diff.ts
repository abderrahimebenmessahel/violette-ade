/**
 * Deterministic display diff.
 *
 * This trims a common prefix and suffix of lines; it is not a minimal patch and
 * is not used for recovery. Recovery depends only on exact hashes and blobs.
 * The output is a stored display artifact, never Canon content.
 */
export interface DiffStats {
  addedLines: number;
  removedLines: number;
}

export function simpleDisplayDiff(oldText: string, newText: string, path: string): string {
  const oldLines = oldText.length === 0 ? [] : oldText.split("\n");
  const newLines = newText.length === 0 ? [] : newText.split("\n");

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const lines = [`--- a/${path}`, `+++ b/${path}`, `@@ -${prefix + 1} +${prefix + 1} @@`];
  for (const line of removed) lines.push(`-${line}`);
  for (const line of added) lines.push(`+${line}`);
  return `${lines.join("\n")}\n`;
}

export function countDiffLines(patch: string): DiffStats {
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { addedLines: added, removedLines: removed };
}

/** True when the bytes look binary (contain a NUL byte). */
export function looksBinary(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) return true;
  }
  return false;
}
