/**
 * Resolve the packaged real-runtime resources.
 *
 * The production package ships two artifacts of the real A1–A4 composition:
 *
 *   <resources>/runtime/runtime-host/dist/bin/sidecar.js
 *   <resources>/runtime/skeleton-composition/dist/index.js
 *
 * They mirror the repository layout (`packages/runtime-host/dist/bin/sidecar.js`
 * and `packages/skeleton-composition/dist/index.js`). The app fails closed when
 * either is missing; there is no test runtime, stub, or fallback on this path.
 *
 * `VIOLETTE_RUNTIME_SIDECAR` / `VIOLETTE_RUNTIME_COMPOSITION` may point at the
 * same artifacts for integration tests. An override must be absolute and must
 * name an existing file; it does not relax the fail-closed rule.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface RuntimeResourcePaths {
  sidecarPath: string;
  compositionPath: string;
  /** Where the artifact came from, for diagnostics only. */
  sidecarSource: "packaged" | "override";
  compositionSource: "packaged" | "override";
}

export class RuntimeResourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeResourceError";
  }
}

export const SIDECAR_RELATIVE_PATH = path.join(
  "runtime",
  "runtime-host",
  "dist",
  "bin",
  "sidecar.js",
);

export const COMPOSITION_RELATIVE_PATH = path.join(
  "runtime",
  "skeleton-composition",
  "dist",
  "index.js",
);

export interface ResolveRuntimeResourcesOptions {
  /** Electron `process.resourcesPath`; absent in a plain Node process. */
  resourcesPath?: string | undefined;
  /** Absolute override for the sidecar binary. */
  sidecarOverride?: string | undefined;
  /** Absolute override for the composition module. */
  compositionOverride?: string | undefined;
  exists?: (candidate: string) => boolean;
}

export function resolveRuntimeResources(
  options: ResolveRuntimeResourcesOptions,
): RuntimeResourcePaths {
  const exists = options.exists ?? (candidate => fileExists(candidate));

  const sidecarOverride = options.sidecarOverride;
  const compositionOverride = options.compositionOverride;

  let sidecarPath: string;
  let sidecarSource: RuntimeResourcePaths["sidecarSource"];
  if (sidecarOverride !== undefined && sidecarOverride.length > 0) {
    sidecarPath = requireAbsoluteFile(sidecarOverride, "VIOLETTE_RUNTIME_SIDECAR", exists);
    sidecarSource = "override";
  } else {
    const root = packagedResourcesRoot(options.resourcesPath);
    if (root === null) {
      throw new RuntimeResourceError(
        "No packaged runtime resource root. The production package must ship " +
          `resources/${SIDECAR_RELATIVE_PATH}.`,
      );
    }
    sidecarPath = path.join(root, SIDECAR_RELATIVE_PATH);
    if (!exists(sidecarPath)) {
      throw new RuntimeResourceError(
        `Real runtime sidecar is missing at ${sidecarPath}. ` +
          "The application refuses to start without the real A1–A4 composition.",
      );
    }
    sidecarSource = "packaged";
  }

  let compositionPath: string;
  let compositionSource: RuntimeResourcePaths["compositionSource"];
  if (compositionOverride !== undefined && compositionOverride.length > 0) {
    compositionPath = requireAbsoluteFile(
      compositionOverride,
      "VIOLETTE_RUNTIME_COMPOSITION",
      exists,
    );
    compositionSource = "override";
  } else {
    const root = packagedResourcesRoot(options.resourcesPath);
    if (root === null) {
      throw new RuntimeResourceError(
        "No packaged runtime resource root. The production package must ship " +
          `resources/${COMPOSITION_RELATIVE_PATH}.`,
      );
    }
    compositionPath = path.join(root, COMPOSITION_RELATIVE_PATH);
    if (!exists(compositionPath)) {
      throw new RuntimeResourceError(
        `Real composition module is missing at ${compositionPath}. ` +
          "The application refuses to start without the real A1–A4 composition.",
      );
    }
    compositionSource = "packaged";
  }

  return { sidecarPath, compositionPath, sidecarSource, compositionSource };
}

/** Absolute resources root, or null when this process has no packaged root. */
export function packagedResourcesRoot(resourcesPath: string | undefined): string | null {
  if (typeof resourcesPath !== "string" || resourcesPath.length === 0) return null;
  if (!path.isAbsolute(resourcesPath)) return null;
  return path.resolve(resourcesPath);
}

export function readResourceOverrides(env: NodeJS.ProcessEnv = process.env): {
  sidecarOverride?: string;
  compositionOverride?: string;
} {
  const sidecar = env.VIOLETTE_RUNTIME_SIDECAR;
  const composition = env.VIOLETTE_RUNTIME_COMPOSITION;
  return {
    ...(typeof sidecar === "string" && sidecar.length > 0
      ? { sidecarOverride: sidecar }
      : {}),
    ...(typeof composition === "string" && composition.length > 0
      ? { compositionOverride: composition }
      : {}),
  };
}

function requireAbsoluteFile(
  candidate: string,
  label: string,
  exists: (candidate: string) => boolean,
): string {
  if (!path.isAbsolute(candidate)) {
    throw new RuntimeResourceError(`${label} must be an absolute path: ${candidate}`);
  }
  const resolved = path.resolve(candidate);
  if (!exists(resolved)) {
    throw new RuntimeResourceError(`${label} does not exist: ${resolved}`);
  }
  return resolved;
}

function fileExists(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}
