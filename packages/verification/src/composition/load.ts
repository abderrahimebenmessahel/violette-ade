import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { referenceTarget } from "@violette/conformance";
import type { ConformanceTarget } from "@violette/conformance";
import { discoverWorkspaces } from "../workspaces.js";
import type { SkeletonComposition } from "../types.js";

export interface CompositionResolution {
  composition: SkeletonComposition;
  /** Absolute module path, or a package.json path for metadata discovery. */
  source: string;
  discovery: "explicit" | "environment" | "workspace";
}

export interface LoadCompositionOptions {
  workspaceRoot: string;
  explicitPath?: string | null;
  env?: NodeJS.ProcessEnv;
}

/**
 * Load the real integrated composition.
 *
 * Resolution order:
 *   1. explicit path (CLI flag)
 *   2. VIOLETTE_COMPOSITION_MODULE
 *   3. a workspace package whose package.json declares
 *      `violette.walkingSkeletonComposition` (path or {module, export})
 *
 * No A1-A5 package path is hard-coded. A missing composition returns null and
 * the real-implementation entries become NOT_RUN with a stated reason.
 */
export async function loadRealComposition(
  options: LoadCompositionOptions,
): Promise<CompositionResolution | null> {
  const env = options.env ?? process.env;
  const explicit = options.explicitPath ?? null;
  if (explicit !== null && explicit.length > 0) {
    const source = path.isAbsolute(explicit)
      ? explicit
      : path.resolve(options.workspaceRoot, explicit);
    return {
      composition: await importComposition(source, options.workspaceRoot),
      source,
      discovery: "explicit",
    };
  }

  const fromEnv = env["VIOLETTE_COMPOSITION_MODULE"];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const source = path.isAbsolute(fromEnv)
      ? fromEnv
      : path.resolve(options.workspaceRoot, fromEnv);
    return {
      composition: await importComposition(source, options.workspaceRoot),
      source,
      discovery: "environment",
    };
  }

  const declarations: Array<{
    workspace: ReturnType<typeof discoverWorkspaces>[number];
    declaration: Declaration;
  }> = [];
  for (const workspace of discoverWorkspaces(options.workspaceRoot)) {
    // Test/verification packages may declare fixtures; they are not the
    // production composition.
    if (
      workspace.name.endsWith("-tests") ||
      workspace.name === "@violette/verification" ||
      workspace.relativeDir === "tests" ||
      workspace.relativeDir.startsWith("tests/")
    ) {
      continue;
    }
    const declaration = readDeclaration(workspace.manifest);
    if (declaration !== null) declarations.push({ workspace, declaration });
  }
  if (declarations.length > 1) {
    throw new Error(
      `multiple workspaces declare violette.walkingSkeletonComposition: ${declarations
        .map((entry) => entry.workspace.name)
        .join(", ")}; pass --composition explicitly`,
    );
  }
  const selected = declarations[0];
  if (selected === undefined) return null;
  const modulePath = path.resolve(selected.workspace.dir, selected.declaration.module);
  return {
    composition: await importComposition(
      modulePath,
      options.workspaceRoot,
      selected.declaration.exportName,
    ),
    source: selected.workspace.manifestPath,
    discovery: "workspace",
  };
}

interface Declaration {
  module: string;
  exportName: string | null;
}

function readDeclaration(manifest: Record<string, unknown>): Declaration | null {
  const section = manifest["violette"];
  if (typeof section !== "object" || section === null) return null;
  const walking = (section as Record<string, unknown>)["walkingSkeletonComposition"];
  if (typeof walking === "string" && walking.length > 0) {
    return { module: walking, exportName: null };
  }
  if (typeof walking === "object" && walking !== null) {
    const record = walking as Record<string, unknown>;
    if (typeof record["module"] === "string" && record["module"].length > 0) {
      return {
        module: record["module"],
        exportName: typeof record["export"] === "string" ? record["export"] : null,
      };
    }
  }
  return null;
}

async function importComposition(
  target: string,
  workspaceRoot: string,
  exportName: string | null = null,
): Promise<SkeletonComposition> {
  let modulePath = target;
  if (!existsSync(modulePath)) {
    throw new Error(`composition module does not exist: ${modulePath}`);
  }
  if (statSync(modulePath).isDirectory()) {
    const manifestPath = path.join(modulePath, "package.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`composition directory has no package.json: ${modulePath}`);
    }
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    const declaration = readDeclaration(manifest);
    if (declaration === null) {
      throw new Error(
        `composition directory does not declare violette.walkingSkeletonComposition: ${modulePath}`,
      );
    }
    modulePath = path.resolve(modulePath, declaration.module);
    exportName = exportName ?? declaration.exportName;
  }

  const loaded = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
  let value: unknown;
  if (exportName !== null) {
    value = loaded[exportName];
  } else if (typeof loaded["createComposition"] === "function") {
    value = await (loaded["createComposition"] as (input: {
      workspaceRoot: string;
    }) => unknown)({ workspaceRoot });
  } else if (typeof loaded["default"] === "function") {
    value = await (loaded["default"] as (input: { workspaceRoot: string }) => unknown)({
      workspaceRoot,
    });
  } else if (typeof loaded["default"] === "object" && loaded["default"] !== null) {
    value = loaded["default"];
  } else {
    value = loaded;
  }
  assertComposition(value, modulePath);
  if (value.kind !== "real") {
    throw new Error(
      `composition at ${modulePath} declares kind "${value.kind}"; real-composition mode requires kind "real"`,
    );
  }
  return value;
}

/**
 * Refuse the frozen reference target on the real path.
 *
 * Identity and target name catch the accidental wrapper; provenance beyond that
 * cannot be proven by a local harness and is an accepted coordinator
 * responsibility.
 */
export function assertRealTarget(target: ConformanceTarget, source: string): void {
  if (target === referenceTarget || target.name === referenceTarget.name) {
    throw new Error(
      `composition source ${source} returned the frozen reference target "${referenceTarget.name}"; it cannot be used as real implementation evidence`,
    );
  }
}

export function assertComposition(value: unknown, source: string): asserts value is SkeletonComposition {
  if (typeof value !== "object" || value === null) {
    throw new Error(`composition from ${source} is not an object`);
  }
  const record = value as Record<string, unknown>;
  if (record["compositionVersion"] !== "1") {
    throw new Error(`composition from ${source} must declare compositionVersion "1"`);
  }
  if (record["kind"] !== "real" && record["kind"] !== "reference") {
    throw new Error(`composition from ${source} must declare kind "real" or "reference"`);
  }
  if (typeof record["name"] !== "string" || record["name"].length === 0) {
    throw new Error(`composition from ${source} must declare a non-empty name`);
  }
  if (typeof record["createTarget"] !== "function") {
    throw new Error(`composition from ${source} must export createTarget()`);
  }
  if (record["createSidecar"] !== undefined && typeof record["createSidecar"] !== "function") {
    throw new Error(`composition from ${source} createSidecar must be a function when present`);
  }
  const extensions = record["extensions"];
  if (extensions !== undefined) {
    if (typeof extensions !== "object" || extensions === null) {
      throw new Error(`composition from ${source} extensions must be an object`);
    }
    for (const key of ["canonBranchPath", "leasePath", "stealWriterLease"] as const) {
      const method = (extensions as Record<string, unknown>)[key];
      if (method !== undefined && typeof method !== "function") {
        throw new Error(`composition from ${source} extensions.${key} must be a function`);
      }
    }
  }
}
