/**
 * Host-only Git port for task worktrees (ADR-0004 §2, §6).
 *
 * Every command is spawned with `shell: false` and a fixed argument array; no
 * shell string is ever built. There is deliberately no fetch, pull, push,
 * reset, clean, stash, force, or remote variant. Merge is fast-forward-only
 * against exact confirmed heads.
 */
import { spawn } from "node:child_process";
import * as path from "node:path";
import { GitCommandError } from "./errors";
import { normalizePathForCompare } from "./storage-layout";

export interface GitWorktreeInfo {
  path: string;
  branch: string | null;
  head: string;
  detached: boolean;
}

export interface GitStatusSummary {
  clean: boolean;
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

export interface CreateWorktreeInput {
  projectRoot: string;
  branchName: string;
  worktreePath: string;
  baseCommit: string;
}

export interface FastForwardInput {
  projectRoot: string;
  expectedBaseHead: string;
  expectedTaskHead: string;
}

export type FastForwardResult =
  | { kind: "fast_forwarded"; fromHead: string; toHead: string }
  | { kind: "up_to_date"; head: string }
  | { kind: "manual_merge_required"; reason: "diverged" | "base_not_ancestor" }
  | {
      kind: "blocked";
      reason: "base_head_changed" | "task_head_changed" | "base_dirty" | "base_not_checked_out";
    };

export interface TaskGitPort {
  isGitRepository(projectRoot: string): Promise<boolean>;
  currentBranch(projectRoot: string): Promise<string | null>;
  resolveCommit(projectRoot: string, rev: string): Promise<string>;
  branchExists(projectRoot: string, branchName: string): Promise<boolean>;
  createWorktree(input: CreateWorktreeInput): Promise<void>;
  inspectWorktree(projectRoot: string, worktreePath: string): Promise<GitWorktreeInfo | null>;
  listWorktrees(projectRoot: string): Promise<GitWorktreeInfo[]>;
  status(worktreePath: string): Promise<GitStatusSummary>;
  isAncestor(projectRoot: string, ancestor: string, descendant: string): Promise<boolean>;
  mergeFastForward(input: FastForwardInput): Promise<FastForwardResult>;
  /** Refuses a dirty worktree; no force remove exists. */
  removeWorktree(input: { projectRoot: string; worktreePath: string }): Promise<void>;
}

const COMMIT_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function assertSafeBranchName(branchName: string): void {
  if (
    typeof branchName !== "string" ||
    branchName.length === 0 ||
    !BRANCH_PATTERN.test(branchName) ||
    branchName.includes("..") ||
    branchName.includes("//") ||
    branchName.endsWith("/") ||
    branchName.endsWith(".lock") ||
    branchName.endsWith(".")
  ) {
    throw new GitCommandError(["branch"], null, "", `invalid git branch name: ${String(branchName)}`);
  }
}

function assertCommitOid(value: string, label: string): void {
  if (typeof value !== "string" || !COMMIT_PATTERN.test(value)) {
    throw new GitCommandError(["rev-parse"], null, "", `invalid commit OID for ${label}: ${String(value)}`);
  }
}

function safeCwd(cwd: string): string {
  if (typeof cwd !== "string" || cwd.length === 0 || !path.isAbsolute(cwd)) {
    throw new GitCommandError(["cwd"], null, "", `git cwd must be absolute: ${String(cwd)}`);
  }
  return path.resolve(cwd);
}

export interface NodeGitPortOptions {
  gitExecutable?: string;
  timeoutMs?: number;
}

export class NodeGitPort implements TaskGitPort {
  protected readonly executable: string;
  protected readonly timeoutMs: number;

  constructor(options: NodeGitPortOptions = {}) {
    this.executable = options.gitExecutable ?? process.env["VIOLETTE_GIT_EXECUTABLE"] ?? "git";
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  protected run(
    cwd: string,
    args: readonly string[],
    options: { allowExitCodes?: readonly number[]; timeoutMs?: number } = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const workingDirectory = safeCwd(cwd);
    const allow = options.allowExitCodes ?? [0];
    return new Promise((resolve, reject) => {
      const child = spawn(this.executable, [...args], {
        cwd: workingDirectory,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "echo",
        },
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const maxBytes = 4 * 1024 * 1024;
      const timer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill();
        } catch {
          // Already gone.
        }
        settled = true;
        reject(new GitCommandError(args, null, stderr, `git ${args[0] ?? ""} timed out`));
      }, options.timeoutMs ?? this.timeoutMs);
      timer.unref?.();
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < maxBytes) stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < maxBytes) stderr += chunk.toString("utf8");
      });
      child.once("error", error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new GitCommandError(args, null, stderr, `git spawn failed: ${error.message}`));
      });
      child.once("exit", code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const normalizedCode = code ?? -1;
        if (allow.includes(normalizedCode)) {
          resolve({ code: normalizedCode, stdout, stderr });
        } else {
          reject(new GitCommandError(args, normalizedCode, stderr.trim() || stdout.trim()));
        }
      });
    });
  }

  async isGitRepository(projectRoot: string): Promise<boolean> {
    const result = await this.run(projectRoot, ["rev-parse", "--is-inside-work-tree"], {
      allowExitCodes: [0, 128],
    });
    return result.code === 0 && result.stdout.trim() === "true";
  }

  async currentBranch(projectRoot: string): Promise<string | null> {
    const result = await this.run(projectRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      allowExitCodes: [0, 1],
    });
    if (result.code === 1) return null;
    const value = result.stdout.trim();
    if (value.length === 0 || value === "HEAD") return null;
    return value;
  }

  async resolveCommit(projectRoot: string, rev: string): Promise<string> {
    if (typeof rev !== "string" || rev.length === 0 || /[\0\r\n]/.test(rev) || rev.startsWith("-")) {
      throw new GitCommandError(["rev-parse"], null, "", `invalid git revision: ${String(rev)}`);
    }
    const result = await this.run(projectRoot, ["rev-parse", "--verify", `${rev}^{commit}`]);
    const value = result.stdout.trim();
    return value;
  }

  async branchExists(projectRoot: string, branchName: string): Promise<boolean> {
    assertSafeBranchName(branchName);
    const result = await this.run(
      projectRoot,
      ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
      { allowExitCodes: [0, 1] },
    );
    return result.code === 0;
  }

  async createWorktree(input: CreateWorktreeInput): Promise<void> {
    assertSafeBranchName(input.branchName);
    assertCommitOid(input.baseCommit, "baseCommit");
    if (!path.isAbsolute(input.worktreePath)) {
      throw new GitCommandError(["worktree", "add"], null, "", "worktree path must be absolute");
    }
    await this.run(input.projectRoot, [
      "worktree",
      "add",
      "-b",
      input.branchName,
      path.resolve(input.worktreePath),
      input.baseCommit,
    ]);
  }

  async listWorktrees(projectRoot: string): Promise<GitWorktreeInfo[]> {
    const result = await this.run(projectRoot, ["worktree", "list", "--porcelain"]);
    const entries: GitWorktreeInfo[] = [];
    let current: {
      path: string | null;
      head: string | null;
      branch: string | null;
      detached: boolean;
    } = { path: null, head: null, branch: null, detached: false };
    const flush = (): void => {
      if (current.path !== null) {
        entries.push({
          path: path.resolve(current.path),
          head: current.head ?? "",
          branch: current.detached ? null : current.branch,
          detached: current.detached,
        });
      }
      current = { path: null, head: null, branch: null, detached: false };
    };
    for (const line of result.stdout.split(/\r?\n/)) {
      if (line.length === 0) {
        flush();
        continue;
      }
      if (line.startsWith("worktree ")) {
        current.path = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        current.head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") {
        current.detached = true;
        current.branch = null;
      }
    }
    flush();
    return entries;
  }

  async inspectWorktree(
    projectRoot: string,
    worktreePath: string,
  ): Promise<GitWorktreeInfo | null> {
    const target = normalizePathForCompare(worktreePath);
    const entries = await this.listWorktrees(projectRoot);
    return entries.find(entry => normalizePathForCompare(entry.path) === target) ?? null;
  }

  async status(worktreePath: string): Promise<GitStatusSummary> {
    const result = await this.run(path.resolve(worktreePath), [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    const staged: string[] = [];
    const unstaged: string[] = [];
    const untracked: string[] = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      if (line.length < 3) continue;
      const x = line[0] ?? " ";
      const y = line[1] ?? " ";
      let file = line.slice(3);
      if (file.includes(" -> ")) {
        file = file.slice(file.lastIndexOf(" -> ") + 4);
      }
      if (x === "?" && y === "?") {
        untracked.push(file);
      } else if (x === "!" && y === "!") {
        // Ignored entries are not returned by default, but ignore them too.
      } else {
        if (x !== " ") staged.push(file);
        if (y !== " ") unstaged.push(file);
      }
    }
    return {
      clean: staged.length === 0 && unstaged.length === 0 && untracked.length === 0,
      staged,
      unstaged,
      untracked,
    };
  }

  async isAncestor(projectRoot: string, ancestor: string, descendant: string): Promise<boolean> {
    assertCommitOid(ancestor, "ancestor");
    assertCommitOid(descendant, "descendant");
    const result = await this.run(
      projectRoot,
      ["merge-base", "--is-ancestor", ancestor, descendant],
      { allowExitCodes: [0, 1] },
    );
    return result.code === 0;
  }

  async mergeFastForward(input: FastForwardInput): Promise<FastForwardResult> {
    assertCommitOid(input.expectedBaseHead, "expectedBaseHead");
    assertCommitOid(input.expectedTaskHead, "expectedTaskHead");
    const branch = await this.currentBranch(input.projectRoot);
    if (branch === null) {
      return { kind: "blocked", reason: "base_not_checked_out" };
    }
    const head = await this.resolveCommit(input.projectRoot, "HEAD");
    if (head !== input.expectedBaseHead) {
      return { kind: "blocked", reason: "base_head_changed" };
    }
    if (!(await this.status(input.projectRoot)).clean) {
      return { kind: "blocked", reason: "base_dirty" };
    }
    const taskCommit = await this.resolveCommit(input.projectRoot, input.expectedTaskHead).catch(
      () => null,
    );
    if (taskCommit !== input.expectedTaskHead) {
      return { kind: "blocked", reason: "task_head_changed" };
    }
    if (input.expectedBaseHead === input.expectedTaskHead) {
      return { kind: "up_to_date", head: input.expectedBaseHead };
    }
    if (!(await this.isAncestor(input.projectRoot, input.expectedBaseHead, input.expectedTaskHead))) {
      if (await this.isAncestor(input.projectRoot, input.expectedTaskHead, input.expectedBaseHead)) {
        return { kind: "up_to_date", head: input.expectedBaseHead };
      }
      return { kind: "manual_merge_required", reason: "diverged" };
    }
    // Recheck exact heads/status immediately before the one mutating command.
    if ((await this.currentBranch(input.projectRoot)) === null) {
      return { kind: "blocked", reason: "base_not_checked_out" };
    }
    if ((await this.resolveCommit(input.projectRoot, "HEAD")) !== input.expectedBaseHead) {
      return { kind: "blocked", reason: "base_head_changed" };
    }
    if (!(await this.status(input.projectRoot)).clean) {
      return { kind: "blocked", reason: "base_dirty" };
    }
    try {
      await this.run(input.projectRoot, ["merge", "--ff-only", input.expectedTaskHead]);
    } catch (error) {
      const afterHead = await this.resolveCommit(input.projectRoot, "HEAD").catch(() => null);
      if (afterHead !== input.expectedBaseHead) {
        return { kind: "blocked", reason: "base_head_changed" };
      }
      const afterStatus = await this.status(input.projectRoot).catch(() => null);
      if (afterStatus !== null && !afterStatus.clean) {
        return { kind: "blocked", reason: "base_dirty" };
      }
      throw error;
    }
    const finalHead = await this.resolveCommit(input.projectRoot, "HEAD");
    if (finalHead !== input.expectedTaskHead) {
      throw new GitCommandError(
        ["merge", "--ff-only"],
        0,
        "",
        "fast-forward merge did not result in the confirmed task head",
      );
    }
    return {
      kind: "fast_forwarded",
      fromHead: input.expectedBaseHead,
      toHead: input.expectedTaskHead,
    };
  }

  async removeWorktree(input: { projectRoot: string; worktreePath: string }): Promise<void> {
    if (!path.isAbsolute(input.worktreePath)) {
      throw new GitCommandError(["worktree", "remove"], null, "", "worktree path must be absolute");
    }
    const info = await this.inspectWorktree(input.projectRoot, input.worktreePath);
    if (info === null) {
      throw new GitCommandError(
        ["worktree", "remove"],
        null,
        "",
        `git does not list worktree ${input.worktreePath}`,
      );
    }
    const summary = await this.status(info.path);
    if (!summary.clean) {
      throw new GitCommandError(
        ["worktree", "remove"],
        null,
        "",
        "refusing to remove a dirty worktree (uncommitted/untracked work is never deleted)",
      );
    }
    // No --force: git itself refuses anything unsafe.
    await this.run(input.projectRoot, ["worktree", "remove", info.path]);
  }

}
