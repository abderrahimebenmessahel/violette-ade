import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${result.status}): ${result.stderr ?? ""} ${result.stdout ?? ""}`,
    );
  }
  return (result.stdout ?? "").trim();
}

export function gitAllowFailure(cwd: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export interface GitFixture {
  root: string;
  stateDir: string;
  projectId: string;
  baseCommit: string;
  baseBranch: string;
  cleanup(): void;
}

export function createGitFixture(name = "mt-host"): GitFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `violette-${name}-`));
  const root = path.join(dir, "project");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "test@violette.invalid"]);
  git(root, ["config", "user.name", "Violette Test"]);
  git(root, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(root, "README.md"), "initial\n", "utf8");
  git(root, ["add", "README.md"]);
  git(root, ["commit", "-m", "initial"]);
  const baseCommit = git(root, ["rev-parse", "HEAD"]);
  return {
    root: fs.realpathSync.native(root),
    stateDir,
    projectId: `fixture-${name}`,
    baseCommit,
    baseBranch: "main",
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function commitFile(
  repo: string,
  relativePath: string,
  content: string,
  message: string,
): string {
  const absolute = path.join(repo, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, "utf8");
  git(repo, ["add", relativePath]);
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

export async function waitFor<T>(
  probe: () => Promise<T | null> | T | null,
  timeoutMs = 10_000,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() >= deadline) return null;
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
}
