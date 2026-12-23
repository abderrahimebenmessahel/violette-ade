/**
 * Production storage layout.
 *
 * Canon and the content-addressed blob store belong to the runtime, not to the
 * opened project. They live under Electron userData with a stable per-project
 * mapping, so the model's tool-confined project root can never reach Canon
 * frames, the writer lease, or content blobs through read/write/edit.
 *
 * `<project>/.violette` is refused by the composition's own validator; this
 * module never produces it.
 */
import * as crypto from "node:crypto";
import * as path from "node:path";

export interface ProductionStorageOptions {
  /** Electron userData-derived state directory (absolute). */
  stateDir: string;
  /** Canonical, absolute project root the user opened. */
  projectRoot: string;
  /** Stable slug for one project root (`deriveProjectId`). */
  projectId: string;
}

export interface ProductionStorage {
  /** Root holding this project's runtime state; outside `projectRoot`. */
  storageRoot: string;
  canonDir: string;
  blobDir: string;
  projectRoot: string;
  projectId: string;
}

export class StorageLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageLayoutError";
  }
}

/**
 * Stable directory name for one project. `projectId` already carries a digest
 * of the canonical root, so two projects with the same basename never share
 * storage. `:` and `.` are legal in a project id but not in a Windows file
 * name, so the name is sanitized and re-keyed only when sanitizing changes it.
 */
export function storageKeyFor(projectId: string): string {
  const sanitized = projectId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[^A-Za-z0-9]+/, "");
  const base = sanitized.length > 0 ? sanitized : "project";
  if (base === projectId) return base;
  const digest = crypto.createHash("sha256").update(projectId, "utf8").digest("hex").slice(0, 8);
  return `${base}-${digest}`.slice(0, 160);
}

export function resolveProductionStorage(
  options: ProductionStorageOptions,
): ProductionStorage {
  const stateDir = requireAbsolute(options.stateDir, "state directory");
  const projectRoot = requireAbsolute(options.projectRoot, "project root");
  if (options.projectId.length === 0) {
    throw new StorageLayoutError("project id is empty");
  }
  const storageRoot = path.resolve(stateDir, "projects", storageKeyFor(options.projectId));
  const canonDir = path.join(storageRoot, "canon");
  const blobDir = path.join(storageRoot, "blobs");
  assertOutside(projectRoot, storageRoot, "runtime storage");
  assertOutside(projectRoot, canonDir, "Canon storage");
  assertOutside(projectRoot, blobDir, "blob storage");
  if (samePath(canonDir, blobDir)) {
    throw new StorageLayoutError("Canon and blob storage must be different directories");
  }
  return { storageRoot, canonDir, blobDir, projectRoot, projectId: options.projectId };
}

/** Canon branch file for one branch id (A2 layout, read-only use). */
export function canonBranchPath(canonDir: string, branchId: string): string {
  return path.join(canonDir, `${encodeURIComponent(branchId)}.branch`);
}

function requireAbsolute(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new StorageLayoutError(`${label} is empty`);
  }
  if (!path.isAbsolute(value)) {
    throw new StorageLayoutError(`${label} must be absolute: ${value}`);
  }
  return path.resolve(value);
}

function assertOutside(projectRoot: string, candidate: string, label: string): void {
  const root = normalizeForCompare(projectRoot);
  const target = normalizeForCompare(candidate);
  const relative = path.relative(root, target);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    throw new StorageLayoutError(
      `${label} must be outside the tool-confined project root: ${candidate}`,
    );
  }
}

function samePath(left: string, right: string): boolean {
  return normalizeForCompare(left) === normalizeForCompare(right);
}

/** Windows paths are case-insensitive; comparisons must be too. */
function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
