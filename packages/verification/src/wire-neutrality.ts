/**
 * Wire-neutrality gate (MT-17).
 *
 * The multi-task milestone must not change the frozen runtime wire: contract
 * 2.0.0, RPC 2.0, Canon 2.0.0, frozen schemas/catalogs and the conformance
 * packages. This module records a deterministic SHA-256 baseline of every
 * source/schema/doc file in the frozen paths and verifies the working tree
 * against it. It is independent of git history so it also works in a shallow
 * CI checkout.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";

export const WIRE_FROZEN_PATHS = [
  "packages/contracts",
  "packages/conformance",
  "packages/conformance-adversarial",
  "docs/contracts",
] as const;

export const WIRE_NEUTRALITY_BASELINE_RELATIVE =
  "tests/fixtures/wire-neutrality-baseline.json";

export interface WireNeutralityBaseline {
  schemaVersion: 1;
  description: string;
  frozenPaths: string[];
  files: Array<{ path: string; sha256: string; bytes: number }>;
}

export interface WireNeutralityDifference {
  kind: "added" | "removed" | "changed";
  path: string;
}

export interface WireNeutralityResult {
  ok: boolean;
  baselinePath: string;
  checkedFiles: number;
  differences: WireNeutralityDifference[];
  message: string;
}

const SKIP_DIRECTORIES = new Set(["node_modules", "dist", "lib", ".git"]);

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function listFrozenFiles(workspaceRoot: string): string[] {
  const results: string[] = [];
  const walk = (absoluteDir: string, relativeDir: string): void => {
    const entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && SKIP_DIRECTORIES.has(entry.name)) continue;
      const absolute = path.join(absoluteDir, entry.name);
      const relative = `${relativeDir}/${entry.name}`.replace(/\\/g, "/");
      if (entry.isDirectory()) {
        walk(absolute, relative);
      } else if (entry.isFile()) {
        results.push(relative);
      }
    }
  };
  for (const frozen of WIRE_FROZEN_PATHS) {
    const absolute = path.join(workspaceRoot, ...frozen.split("/"));
    if (!fs.existsSync(absolute)) {
      throw new Error(`frozen path is missing from the workspace: ${frozen}`);
    }
    walk(absolute, frozen);
  }
  return results.sort();
}

export function buildWireNeutralityBaseline(workspaceRoot: string): WireNeutralityBaseline {
  const files = listFrozenFiles(workspaceRoot).map(relative => {
    const bytes = fs.readFileSync(path.join(workspaceRoot, ...relative.split("/")));
    return { path: relative, sha256: sha256(bytes), bytes: bytes.length };
  });
  return {
    schemaVersion: 1,
    description:
      "Frozen wire surface baseline for MT-17: packages/contracts (schemas + source catalogs), " +
      "packages/conformance, packages/conformance-adversarial and docs/contracts.",
    frozenPaths: [...WIRE_FROZEN_PATHS],
    files,
  };
}

export function writeWireNeutralityBaseline(
  workspaceRoot: string,
  baselinePath = path.join(workspaceRoot, ...WIRE_NEUTRALITY_BASELINE_RELATIVE.split("/")),
): string {
  const baseline = buildWireNeutralityBaseline(workspaceRoot);
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  return baselinePath;
}

export function checkWireNeutrality(
  workspaceRoot: string,
  baselinePath = path.join(workspaceRoot, ...WIRE_NEUTRALITY_BASELINE_RELATIVE.split("/")),
): WireNeutralityResult {
  if (!fs.existsSync(baselinePath)) {
    return {
      ok: false,
      baselinePath,
      checkedFiles: 0,
      differences: [],
      message: `wire-neutrality baseline is missing at ${baselinePath}`,
    };
  }
  let baseline: WireNeutralityBaseline;
  try {
    baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8")) as WireNeutralityBaseline;
  } catch (error) {
    return {
      ok: false,
      baselinePath,
      checkedFiles: 0,
      differences: [],
      message: `wire-neutrality baseline is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (baseline.schemaVersion !== 1 || !Array.isArray(baseline.files)) {
    return {
      ok: false,
      baselinePath,
      checkedFiles: 0,
      differences: [],
      message: "wire-neutrality baseline has an unsupported shape",
    };
  }
  const expected = new Map(baseline.files.map(file => [file.path, file]));
  const currentFiles = listFrozenFiles(workspaceRoot);
  const differences: WireNeutralityDifference[] = [];
  const seen = new Set<string>();
  for (const relative of currentFiles) {
    seen.add(relative);
    const expectedFile = expected.get(relative);
    if (expectedFile === undefined) {
      differences.push({ kind: "added", path: relative });
      continue;
    }
    const bytes = fs.readFileSync(path.join(workspaceRoot, ...relative.split("/")));
    if (sha256(bytes) !== expectedFile.sha256) {
      differences.push({ kind: "changed", path: relative });
    }
  }
  for (const relative of expected.keys()) {
    if (!seen.has(relative)) differences.push({ kind: "removed", path: relative });
  }
  differences.sort((left, right) => left.path.localeCompare(right.path));
  return {
    ok: differences.length === 0,
    baselinePath,
    checkedFiles: currentFiles.length,
    differences,
    message:
      differences.length === 0
        ? `wire-neutrality: ${currentFiles.length} frozen file(s) unchanged`
        : `wire-neutrality: ${differences.length} frozen file(s) changed: ` +
          differences
            .slice(0, 12)
            .map(item => `${item.kind} ${item.path}`)
            .join(", ") +
          (differences.length > 12 ? ", ..." : ""),
  };
}
