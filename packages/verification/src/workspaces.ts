import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

export interface WorkspacePackage {
  name: string;
  version: string;
  dir: string;
  relativeDir: string;
  manifestPath: string;
  manifest: Record<string, unknown>;
  scripts: Record<string, string>;
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

function expandPatterns(root: string, patterns: readonly string[]): string[] {
  const directories = new Set<string>();
  for (const pattern of patterns) {
    if (!pattern.includes("*")) {
      directories.add(path.resolve(root, pattern));
      continue;
    }
    const star = pattern.indexOf("*");
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1).replace(/^\//, "");
    const base = path.resolve(root, prefix);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (suffix.length > 0 && !entry.name.endsWith(suffix)) continue;
      directories.add(path.join(base, entry.name));
    }
  }
  return [...directories];
}

/** Find the workspace root by walking up to the nearest package.json with `workspaces`. */
export function findWorkspaceRoot(start: string): string {
  let current = path.resolve(start);
  for (;;) {
    const manifest = path.join(current, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed = readJson(manifest);
        if (parsed["workspaces"] !== undefined) return current;
      } catch {
        // keep walking
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`no npm-workspaces root found above ${start}`);
    }
    current = parent;
  }
}

/**
 * Discover workspace packages from the root manifest's `workspaces` field.
 * A missing glob root or an absent A1-A5 package is simply not discovered.
 */
export function discoverWorkspaces(root: string): WorkspacePackage[] {
  const rootManifest = readJson(path.join(root, "package.json"));
  const field = rootManifest["workspaces"];
  let patterns: string[] = [];
  if (Array.isArray(field)) {
    patterns = field.filter((value): value is string => typeof value === "string");
  } else if (
    typeof field === "object" &&
    field !== null &&
    Array.isArray((field as { packages?: unknown }).packages)
  ) {
    patterns = ((field as { packages: unknown[] }).packages).filter(
      (value): value is string => typeof value === "string",
    );
  }
  const packages: WorkspacePackage[] = [];
  for (const directory of expandPatterns(root, patterns)) {
    const manifestPath = path.join(directory, "package.json");
    if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) continue;
    const manifest = readJson(manifestPath);
    const name = manifest["name"];
    const version = manifest["version"];
    if (typeof name !== "string" || typeof version !== "string") continue;
    const scripts = manifest["scripts"];
    packages.push({
      name,
      version,
      dir: directory,
      relativeDir: path.relative(root, directory).split(path.sep).join("/"),
      manifestPath,
      manifest,
      scripts:
        typeof scripts === "object" && scripts !== null
          ? Object.fromEntries(
              Object.entries(scripts as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            )
          : {},
    });
  }
  return packages.sort((left, right) => left.name.localeCompare(right.name));
}

export function findWorkspace(
  workspaces: readonly WorkspacePackage[],
  name: string,
): WorkspacePackage | null {
  return workspaces.find((workspace) => workspace.name === name) ?? null;
}

/** Names that are clearly the frozen pack; used to keep scans honest. */
export const FROZEN_PACKAGE_NAMES = new Set([
  "@violette/contracts",
  "@violette/conformance",
  "@violette/conformance-adversarial",
]);
