/**
 * Task worktree lifecycle: creation, read-only preflight, and safe rollback.
 *
 * Read-only preflight runs on startup and before every activation. Abnormal
 * states (missing, moved, detached/branch mismatch, dirty, diverged) are
 * reported as conditions; nothing is reset, cleaned, stashed, recreated, or
 * deleted automatically. A dirty worktree is informational for normal work
 * and blocks only merge/removal.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { TaskHostError } from "./errors";
import type { FastForwardInput, FastForwardResult, GitStatusSummary, GitWorktreeInfo, TaskGitPort } from "./git-port";
import { normalizePathForCompare } from "./storage-layout";
import type { ProjectRecord, TaskCondition, TaskRecord } from "./types";

export interface WorktreePreflight {
  conditions: TaskCondition[];
  unavailable: boolean;
  dirty: boolean;
  worktreeExists: boolean;
  info: GitWorktreeInfo | null;
  observedWorktreePath: string | null;
  status: GitStatusSummary | null;
  branchHead: string | null;
  baseCommit: string;
  projectBaseHead: string | null;
  baseAncestor: boolean | null;
  diverged: boolean;
  detail: string | null;
}

export interface WorktreeManagerOptions {
  git: TaskGitPort;
}

const UNAVAILABLE: ReadonlySet<TaskCondition> = new Set([
  "worktree_missing",
  "worktree_moved",
  "branch_missing",
  "branch_mismatch",
  "storage_invalid",
]);

export class WorktreeManager {
  readonly git: TaskGitPort;
  protected readonly preflightCache = new Map<string, WorktreePreflight>();

  constructor(options: WorktreeManagerOptions) {
    this.git = options.git;
  }

  /** Cached condition list for read-only view construction. */
  cachedConditions(taskId: string): TaskCondition[] {
    return [...(this.preflightCache.get(taskId)?.conditions ?? [])];
  }

  async resolveBaseBranchHead(projectRoot: string, baseBranch: string): Promise<string> {
    const head = await this.git.resolveCommit(
      projectRoot,
      `refs/heads/${baseBranch}^{commit}`,
    );
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        `base branch '${baseBranch}' did not resolve to a commit OID`,
      );
    }
    return head;
  }

  async createTaskWorktree(input: {
    projectRoot: string;
    baseBranch: string;
    baseCommit: string;
    record: TaskRecord;
  }): Promise<void> {
    const { projectRoot, baseBranch, baseCommit, record } = input;
    if (!(await this.git.isGitRepository(projectRoot))) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        "the opened project is not a Git repository; refusing to create a task",
      );
    }
    const expectedBranch = `violette/${record.taskId}`;
    if (record.branchName !== expectedBranch) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        `task branch must be ${expectedBranch}, got ${record.branchName}`,
      );
    }
    if (fs.existsSync(record.worktreePath)) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        `worktree path already exists; refusing to overwrite: ${record.worktreePath}`,
      );
    }
    if (await this.git.branchExists(projectRoot, record.branchName)) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        `task branch already exists: ${record.branchName}`,
      );
    }
    const resolvedBase = await this.resolveBaseBranchHead(projectRoot, baseBranch);
    if (resolvedBase !== baseCommit) {
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        "project base branch moved while creating the task; retry creation",
      );
    }
    await fs.promises.mkdir(path.dirname(record.worktreePath), { recursive: true });
    try {
      await this.git.createWorktree({
        projectRoot,
        branchName: record.branchName,
        worktreePath: record.worktreePath,
        baseCommit,
      });
      const info = await this.git.inspectWorktree(projectRoot, record.worktreePath);
      if (info === null) {
        throw new TaskHostError(
          "TASK_WORKTREE_INVALID",
          "git did not list the newly created worktree",
        );
      }
      if (info.detached || info.branch !== record.branchName) {
        throw new TaskHostError(
          "TASK_WORKTREE_INVALID",
          `new worktree is not attached to ${record.branchName}`,
        );
      }
      if (info.head !== baseCommit) {
        throw new TaskHostError(
          "TASK_WORKTREE_INVALID",
          `new worktree HEAD ${info.head} is not the base commit ${baseCommit}`,
        );
      }
      const status = await this.git.status(record.worktreePath);
      if (!status.clean) {
        throw new TaskHostError(
          "TASK_WORKTREE_INVALID",
          "new worktree is unexpectedly dirty",
        );
      }
      this.preflightCache.delete(record.taskId);
    } catch (error) {
      await this.rollbackCreation(projectRoot, record).catch(() => undefined);
      if (error instanceof TaskHostError) throw error;
      throw new TaskHostError(
        "TASK_WORKTREE_INVALID",
        `could not create task worktree: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Remove only a just-created clean worktree after record persistence failed.
   * No force and no branch deletion: the branch, if present, is left as
   * recovery material for the human (v0.3.0 has no automatic branch deletion).
   */
  async rollbackCreation(projectRoot: string, record: TaskRecord): Promise<void> {
    const info = await this.git.inspectWorktree(projectRoot, record.worktreePath).catch(() => null);
    if (info === null) return;
    if (info.detached || info.branch !== record.branchName) return;
    if (info.head !== record.baseCommit) return;
    const status = await this.git.status(record.worktreePath).catch(() => null);
    if (status === null || !status.clean) return;
    await this.git.removeWorktree({ projectRoot, worktreePath: record.worktreePath });
  }

  async preflight(task: TaskRecord, project: ProjectRecord): Promise<WorktreePreflight> {
    const conditions = new Set<TaskCondition>();
    const notes: string[] = [];
    const result: WorktreePreflight = {
      conditions: [],
      unavailable: false,
      dirty: false,
      worktreeExists: false,
      info: null,
      observedWorktreePath: null,
      status: null,
      branchHead: null,
      baseCommit: task.baseCommit,
      projectBaseHead: null,
      baseAncestor: null,
      diverged: false,
      detail: null,
    };
    const finish = (): WorktreePreflight => {
      result.conditions = [...conditions];
      result.unavailable = result.conditions.some(condition => UNAVAILABLE.has(condition));
      result.detail = notes.length === 0 ? null : notes.join("; ");
      this.preflightCache.set(task.taskId, result);
      return result;
    };

    if (!path.isAbsolute(task.worktreePath) || !path.isAbsolute(task.storageDir)) {
      conditions.add("storage_invalid");
      notes.push("task paths must be absolute");
      return finish();
    }
    if (!(await this.git.isGitRepository(project.root).catch(() => false))) {
      conditions.add("storage_invalid");
      notes.push("project root is not a Git repository");
      return finish();
    }
    let entries: GitWorktreeInfo[];
    try {
      entries = await this.git.listWorktrees(project.root);
    } catch (error) {
      conditions.add("storage_invalid");
      notes.push(`cannot list git worktrees: ${error instanceof Error ? error.message : String(error)}`);
      return finish();
    }

    let pathStat: fs.Stats | null = null;
    try {
      pathStat = fs.lstatSync(task.worktreePath);
    } catch {
      pathStat = null;
    }
    const pathIsDirectory = pathStat !== null && pathStat.isDirectory() && !pathStat.isSymbolicLink();
    if (pathStat !== null && pathStat.isSymbolicLink()) {
      conditions.add("storage_invalid");
      notes.push("task worktree path is a symlink/reparse point");
      return finish();
    }
    result.worktreeExists = pathIsDirectory;
    const entryAtPath =
      entries.find(
        entry =>
          normalizePathForCompare(entry.path) === normalizePathForCompare(task.worktreePath),
      ) ?? null;
    const branchEntry = entries.find(entry => entry.branch === task.branchName) ?? null;

    let branchExists = false;
    try {
      branchExists = await this.git.branchExists(project.root, task.branchName);
    } catch {
      branchExists = false;
    }
    let branchHead: string | null = null;
    if (branchExists) {
      branchHead = await this.git
        .resolveCommit(project.root, `refs/heads/${task.branchName}`)
        .catch(() => null);
      if (branchHead === null) branchExists = false;
    }
    result.branchHead = branchHead;
    if (!branchExists) {
      conditions.add("branch_missing");
      notes.push(`task branch ${task.branchName} is missing`);
    }

    if (!pathIsDirectory) {
      if (branchEntry !== null && normalizePathForCompare(branchEntry.path) !== normalizePathForCompare(task.worktreePath)) {
        conditions.add("worktree_moved");
        result.observedWorktreePath = branchEntry.path;
        notes.push(`worktree moved to ${branchEntry.path}`);
      } else {
        conditions.add("worktree_missing");
        notes.push("worktree path is missing or not a directory");
      }
    } else if (entryAtPath === null) {
      if (branchEntry !== null && normalizePathForCompare(branchEntry.path) !== normalizePathForCompare(task.worktreePath)) {
        conditions.add("worktree_moved");
        result.observedWorktreePath = branchEntry.path;
        notes.push(`worktree moved to ${branchEntry.path}`);
      } else {
        conditions.add("worktree_missing");
        notes.push("git no longer lists the recorded worktree path");
      }
    } else {
      result.info = entryAtPath;
      if (entryAtPath.detached || entryAtPath.branch !== task.branchName) {
        conditions.add("branch_mismatch");
        notes.push(
          entryAtPath.detached
            ? "worktree HEAD is detached"
            : `worktree is on branch ${String(entryAtPath.branch)}, expected ${task.branchName}`,
        );
      } else if (branchHead !== null && entryAtPath.head !== branchHead) {
        conditions.add("branch_mismatch");
        notes.push("worktree HEAD does not match the task branch ref");
      }
      try {
        const status = await this.git.status(task.worktreePath);
        result.status = status;
        result.dirty = !status.clean;
        if (result.dirty) {
          conditions.add("worktree_dirty");
          notes.push(
            `worktree has changes (${status.staged.length} staged, ${status.unstaged.length} unstaged, ${status.untracked.length} untracked)`,
          );
        }
      } catch (error) {
        conditions.add("storage_invalid");
        notes.push(
          `cannot inspect worktree status: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (branchHead !== null && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(task.baseCommit)) {
      try {
        const ancestor = await this.git.isAncestor(project.root, task.baseCommit, branchHead);
        result.baseAncestor = ancestor;
        if (!ancestor) {
          conditions.add("branch_mismatch");
          notes.push("task branch history does not descend from its recorded baseCommit");
        }
      } catch {
        result.baseAncestor = null;
      }
    }

    try {
      const baseHead = await this.resolveBaseBranchHead(project.root, project.baseBranch);
      result.projectBaseHead = baseHead;
      if (branchHead !== null && branchHead !== baseHead) {
        const baseIsAncestor = await this.git.isAncestor(project.root, baseHead, branchHead);
        if (!baseIsAncestor) {
          const taskIsAncestor = await this.git.isAncestor(
            project.root,
            branchHead,
            baseHead,
          );
          if (!taskIsAncestor) {
            result.diverged = true;
            conditions.add("manual_merge_required");
            notes.push("task branch and project base branch have diverged; manual merge required");
          }
        }
      }
    } catch {
      // Base branch resolution failure is reported by merge readiness; it is
      // not a worktree corruption condition.
    }
    return finish();
  }

  async mergeFastForward(input: FastForwardInput): Promise<FastForwardResult> {
    return this.git.mergeFastForward(input);
  }
}
