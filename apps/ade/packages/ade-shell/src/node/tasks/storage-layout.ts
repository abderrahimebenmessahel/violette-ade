/**
 * Per-task storage layout (ADR-0004 §3, MULTITASK_INTERFACE §1.3).
 *
 * Each task owns `<stateDir>/projects/<projectKey>/tasks/<taskId>/{worktree,
 * canon,blobs}`. The worktree is the sidecar's tool-confined project root;
 * Canon and blobs are siblings outside that root and never shared between
 * tasks.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { StorageLayoutError, canonBranchPath, storageKeyFor } from "../runtime/storage";
import {
  TASK_BRANCH_PATTERN,
  TASK_ID_PATTERN,
  TASK_SLUG_PATTERN,
  type TaskRecord,
  type TaskRuntimePaths,
  type TaskStorageLayoutApi,
} from "./types";

/** Resolve the real path of the nearest existing ancestor + remaining suffix. */
export function realpathOrAncestor(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function normalizePathForCompare(target: string): string {
  const resolved = realpathOrAncestor(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when `candidate` equals or is inside `parent` (canonical compare). */
export function isPathInsideOrEqual(parent: string, candidate: string): boolean {
  const relative = path.relative(
    normalizePathForCompare(parent),
    normalizePathForCompare(candidate),
  );
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function pathsOverlap(left: string, right: string): boolean {
  return isPathInsideOrEqual(left, right) || isPathInsideOrEqual(right, left);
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

function assertOutsideProjectRoot(projectRoot: string, candidate: string, label: string): void {
  if (isPathInsideOrEqual(projectRoot, candidate)) {
    throw new StorageLayoutError(
      `${label} must be outside the tool-confined project root: ${candidate}`,
    );
  }
}

export interface TaskStorageLayoutOptions {
  stateDir: string;
  projectId: string;
  projectRoot: string;
}

export class TaskStorageLayout implements TaskStorageLayoutApi {
  readonly stateDir: string;
  readonly projectStorageRoot: string;
  readonly projectId: string;
  readonly projectRoot: string;

  constructor(options: TaskStorageLayoutOptions) {
    this.stateDir = requireAbsolute(options.stateDir, "state directory");
    const rootInput = requireAbsolute(options.projectRoot, "project root");
    this.projectRoot = fs.existsSync(rootInput) ? fs.realpathSync.native(rootInput) : rootInput;
    if (typeof options.projectId !== "string" || options.projectId.length === 0) {
      throw new StorageLayoutError("project id is empty");
    }
    this.projectId = options.projectId;
    this.projectStorageRoot = path.join(
      this.stateDir,
      "projects",
      storageKeyFor(options.projectId),
    );
    assertOutsideProjectRoot(
      this.projectRoot,
      this.projectStorageRoot,
      "project task storage",
    );
    if (isPathInsideOrEqual(this.projectStorageRoot, this.projectRoot)) {
      throw new StorageLayoutError(
        `project root must not be inside task storage: ${this.projectRoot}`,
      );
    }
  }

  taskRoot(taskId: string): string {
    if (
      typeof taskId !== "string" ||
      !TASK_ID_PATTERN.test(taskId) ||
      !TASK_SLUG_PATTERN.test(taskId)
    ) {
      throw new StorageLayoutError(`invalid task id: ${String(taskId)}`);
    }
    return path.join(this.projectStorageRoot, "tasks", taskId);
  }

  pathsFor(
    task: Pick<TaskRecord, "taskId" | "storageDir" | "worktreePath" | "canonBranchId">,
  ): TaskRuntimePaths {
    const storageRoot = requireAbsolute(task.storageDir, "task storage root");
    const canonDir = path.join(storageRoot, "canon");
    const blobDir = path.join(storageRoot, "blobs");
    const worktreePath = requireAbsolute(task.worktreePath, "task worktree path");
    if (typeof task.canonBranchId !== "string" || task.canonBranchId.length === 0) {
      throw new StorageLayoutError("task Canon branch id is empty");
    }
    return {
      storageRoot,
      canonDir,
      blobDir,
      projectRoot: worktreePath,
      worktreePath,
      canonPath: canonBranchPath(canonDir, task.canonBranchId),
    };
  }

  assertValid(task: TaskRecord, otherTasks: readonly TaskRecord[] = []): void {
    if (
      typeof task.taskId !== "string" ||
      !TASK_ID_PATTERN.test(task.taskId) ||
      !TASK_SLUG_PATTERN.test(task.taskId)
    ) {
      throw new StorageLayoutError(`invalid task id: ${String(task.taskId)}`);
    }
    if (typeof task.branchName !== "string" || !TASK_BRANCH_PATTERN.test(task.branchName)) {
      throw new StorageLayoutError(`invalid task branch name: ${String(task.branchName)}`);
    }
    if (task.branchName !== `violette/${task.taskId}`) {
      throw new StorageLayoutError(
        `task branch '${task.branchName}' does not match task id '${task.taskId}'`,
      );
    }
    if (task.canonBranchId !== task.taskId) {
      throw new StorageLayoutError(
        `v1 Canon branch id '${task.canonBranchId}' must equal task id '${task.taskId}'`,
      );
    }
    if (typeof task.baseCommit !== "string" || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(task.baseCommit)) {
      throw new StorageLayoutError(`invalid task base commit: ${String(task.baseCommit)}`);
    }
    if (task.state !== "active" && task.state !== "archived") {
      throw new StorageLayoutError(`invalid task state: ${String(task.state)}`);
    }
    if ((task.state === "archived") !== (task.archivedAt !== null)) {
      throw new StorageLayoutError(
        "task state and archivedAt must agree (archived iff archivedAt is set)",
      );
    }
    const storageRoot = requireAbsolute(task.storageDir, "task storage root");
    const expectedRoot = this.taskRoot(task.taskId);
    if (normalizePathForCompare(storageRoot) !== normalizePathForCompare(expectedRoot)) {
      throw new StorageLayoutError(
        `task storage root must be ${expectedRoot}, got ${storageRoot}`,
      );
    }
    const worktreePath = requireAbsolute(task.worktreePath, "task worktree path");
    const expectedWorktree = path.join(storageRoot, "worktree");
    if (normalizePathForCompare(worktreePath) !== normalizePathForCompare(expectedWorktree)) {
      throw new StorageLayoutError(
        `task worktree path must be ${expectedWorktree}, got ${worktreePath}`,
      );
    }
    const canonDir = path.join(storageRoot, "canon");
    const blobDir = path.join(storageRoot, "blobs");
    assertOutsideProjectRoot(this.projectRoot, storageRoot, "task storage");
    assertOutsideProjectRoot(this.projectRoot, canonDir, "task Canon storage");
    assertOutsideProjectRoot(this.projectRoot, blobDir, "task blob storage");
    assertOutsideProjectRoot(this.projectRoot, worktreePath, "task worktree");
    if (isPathInsideOrEqual(storageRoot, this.projectRoot)) {
      throw new StorageLayoutError(
        `project root must not be inside task storage: ${this.projectRoot}`,
      );
    }
    if (pathsOverlap(canonDir, blobDir)) {
      throw new StorageLayoutError("task Canon and blob storage must not overlap");
    }
    if (
      pathsOverlap(worktreePath, canonDir) ||
      pathsOverlap(worktreePath, blobDir)
    ) {
      throw new StorageLayoutError("task worktree must not overlap Canon or blob storage");
    }
    // Canonical (realpath/ancestor) checks catch symlink/reparse escapes even
    // when the configured lexical path looks outside the project root.
    assertOutsideProjectRoot(this.projectRoot, storageRoot, "task storage (canonical)");
    assertOutsideProjectRoot(this.projectRoot, worktreePath, "task worktree (canonical)");
    assertOutsideProjectRoot(this.projectRoot, canonDir, "task Canon storage (canonical)");
    assertOutsideProjectRoot(this.projectRoot, blobDir, "task blob storage (canonical)");
    if (isPathInsideOrEqual(storageRoot, this.projectRoot)) {
      throw new StorageLayoutError(
        `project root resolves inside task storage (symlink/reparse escape): ${this.projectRoot}`,
      );
    }
    for (const other of otherTasks) {
      if (other.taskId === task.taskId) continue;
      if (other.storageDir === task.storageDir || other.worktreePath === task.worktreePath) {
        throw new StorageLayoutError(
          `task ${task.taskId} shares storage or worktree with task ${other.taskId}`,
        );
      }
      if (other.branchName === task.branchName || other.canonBranchId === task.canonBranchId) {
        throw new StorageLayoutError(
          `task ${task.taskId} shares branch/Canon id with task ${other.taskId}`,
        );
      }
      if (
        pathsOverlap(task.storageDir, other.storageDir) ||
        pathsOverlap(task.worktreePath, other.worktreePath) ||
        pathsOverlap(task.worktreePath, other.storageDir) ||
        pathsOverlap(task.storageDir, other.worktreePath)
      ) {
        throw new StorageLayoutError(
          `task ${task.taskId} path overlaps task ${other.taskId}`,
        );
      }
    }
  }
}

/** Validate task storage paths outside the tool-confined root (sidecar argv). */
export function assertRuntimeStorageOutsideProjectRoot(
  projectRoot: string,
  storageRoot: string,
  canonDir: string,
  blobDir: string,
): void {
  const root = requireAbsolute(projectRoot, "project root");
  for (const [label, value, isToolRootSibling] of [
    ["storage root", storageRoot, false],
    ["Canon directory", canonDir, true],
    ["blob directory", blobDir, true],
  ] as const) {
    const resolved = requireAbsolute(value, label);
    assertOutsideProjectRoot(root, resolved, label);
    if (isToolRootSibling && isPathInsideOrEqual(resolved, root)) {
      throw new StorageLayoutError(`project root must not be inside ${label}: ${root}`);
    }
  }
  if (normalizePathForCompare(canonDir) === normalizePathForCompare(blobDir)) {
    throw new StorageLayoutError("Canon and blob storage must be different directories");
  }
}
