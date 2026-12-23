import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Storage layout contract.
 *
 * The product composition takes one external absolute storage root and three
 * explicit directories. Canon and blobs must sit outside the project root that
 * the tool surface is confined to: a `read`/`write` path that resolves inside
 * `projectRoot` must never be able to reach Canon frames, the writer lease, or
 * content-addressed blobs.
 *
 * The A6 conformance target intentionally uses the frozen kit's
 * `<dir>/.violette` fixture layout. It is a test fixture, not the product
 * composition; production paths are enforced here.
 */
export interface CompositionPaths {
  readonly storageRoot: string;
  readonly canonDir: string;
  readonly blobDir: string;
  readonly projectRoot: string;
}

export class StorageLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageLayoutError";
  }
}

function contains(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  if (rel.length === 0) return true;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function assertAbsolute(name: string, value: string): void {
  if (typeof value !== "string" || value.length === 0 || !isAbsolute(value)) {
    throw new StorageLayoutError(`${name} must be an explicit absolute path`);
  }
}

/**
 * Validate the production layout. This is deliberately strict:
 *
 * - every path is absolute;
 * - Canon and blobs are outside the project root (never `<project>/.violette`);
 * - Canon and blobs are separate directories, so a tool cannot confuse a
 *   branch file with a content blob even if confinement were bypassed.
 */
export function assertProductionStorage(paths: CompositionPaths): void {
  assertAbsolute("storageRoot", paths.storageRoot);
  assertAbsolute("canonDir", paths.canonDir);
  assertAbsolute("blobDir", paths.blobDir);
  assertAbsolute("projectRoot", paths.projectRoot);

  if (contains(paths.projectRoot, paths.canonDir)) {
    throw new StorageLayoutError(
      "canonDir must be outside projectRoot; <project>/.violette is not a production layout",
    );
  }
  if (contains(paths.projectRoot, paths.blobDir)) {
    throw new StorageLayoutError(
      "blobDir must be outside projectRoot; <project>/.violette is not a production layout",
    );
  }
  if (contains(paths.projectRoot, paths.storageRoot)) {
    throw new StorageLayoutError(
      "storageRoot must be outside projectRoot; Canon and blob storage must not be tool-reachable",
    );
  }
  if (resolve(paths.canonDir) === resolve(paths.blobDir)) {
    throw new StorageLayoutError("canonDir and blobDir must be different directories");
  }
}

/** The A6 fixture layout, matching the frozen kit's `.violette` expectation. */
export function fixturePaths(dir: string): CompositionPaths {
  return {
    storageRoot: dir,
    canonDir: resolve(dir, ".violette", "canon"),
    blobDir: resolve(dir, ".violette", "blobs"),
    projectRoot: dir,
  };
}
