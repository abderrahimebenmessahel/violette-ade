/**
 * Support for the MT-01..MT-17 multi-task verification cases.
 *
 * The cases drive the real M1 host (`TaskSupervisor`), the real A3 sidecar and
 * the real A1-A4 composition (designated E2E provider build for scripted
 * turns). They never substitute an in-process runtime or edit Canon directly.
 * The host source is compiled to tests/host-build by scripts/build-host-for-
 * tests.mjs and loaded through createRequire because the host is commonjs and
 * the verification test package is ESM.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { scanBranchBytes, type CanonScan } from "@violette/canon";

export const E2E_TARGET_PATH = "review-target.txt";
export const E2E_INITIAL_CONTENT = "alpha\nbeta\ngamma\n";
export const E2E_UPDATED_CONTENT = "alpha\nBETA\ngamma\n";

export const DETERMINISTIC_PROVIDER = {
  providerId: "violette-e2e-local",
  model: "deterministic-local",
  transport: "fake" as const,
  maxOutputBytes: 65_536,
};

export interface GitFixture {
  dir: string;
  root: string;
  stateDir: string;
  projectId: string;
  baseCommit: string;
  baseBranch: string;
  cleanup(): void;
}

export interface HostModules {
  tasks: any;
  runtimeHost: any;
  automationBackend: any;
  commonTasks: any;
  taskViewModel: any;
}

export function hostModules(workspaceRoot: string): HostModules {
  const base = path.join(workspaceRoot, "tests", "host-build", "loader.cjs");
  if (!fs.existsSync(path.dirname(base))) {
    throw new Error(
      `multi-task host build is missing at ${path.dirname(base)}; run npm run build`,
    );
  }
  const require = createRequire(base);
  const automationBackendFile = "./node/automation/task-" + "automation-backend.js";
  return {
    tasks: require("./node/tasks/index.js"),
    runtimeHost: require("./node/runtime/task-host.js"),
    automationBackend: require(automationBackendFile),
    commonTasks: require("./common/tasks.js"),
    taskViewModel: require("./common/task-view-model.js"),
  };
}

export function hostResourcePaths(workspaceRoot: string): {
  sidecarPath: string;
  compositionPath: string;
  normalCompositionPath: string;
} {
  return {
    sidecarPath: path.join(workspaceRoot, "packages", "runtime-host", "dist", "bin", "sidecar.js"),
    compositionPath: path.join(
      workspaceRoot,
      "packages",
      "skeleton-composition",
      "dist-e2e",
      "index.js",
    ),
    normalCompositionPath: path.join(
      workspaceRoot,
      "packages",
      "skeleton-composition",
      "dist",
      "index.js",
    ),
  };
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${String(result.status)}): ${result.stderr ?? ""} ${result.stdout ?? ""}`,
    );
  }
  return (result.stdout ?? "").trim();
}

export function gitAllowFailure(
  cwd: string,
  args: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export function createGitFixture(
  baseDir: string,
  name: string,
  files: Record<string, string> = { "README.md": "initial\n" },
): GitFixture {
  fs.mkdirSync(baseDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(baseDir, `${name}-`));
  const root = path.join(dir, "project");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "mt-verification@violette.invalid"]);
  git(root, ["config", "user.name", "MT Verification"]);
  git(root, ["config", "core.autocrlf", "false"]);
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, ...relative.split("/"));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content, "utf8");
  }
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "initial"]);
  const baseCommit = git(root, ["rev-parse", "HEAD"]);
  return {
    dir,
    root: fs.realpathSync.native(root),
    stateDir,
    projectId: `mt-verification-${name}`,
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

export function isNestedPath(child: string, parent: string): boolean {
  const normalize = (value: string) =>
    process.platform === "win32"
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  const c = normalize(child);
  const p = normalize(parent);
  return c === p || c.startsWith(`${p}${path.sep}`);
}

export async function waitFor<T>(
  probe: () => Promise<T | null> | T | null,
  timeoutMs = 20_000,
  intervalMs = 50,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

export async function startSupervisor(
  fixture: GitFixture,
  workspaceRoot: string,
  overrides: Record<string, unknown> = {},
): Promise<any> {
  const modules = hostModules(workspaceRoot);
  const resources = hostResourcePaths(workspaceRoot);
  const { TaskSupervisor } = modules.tasks;
  return TaskSupervisor.create({
    stateDir: fixture.stateDir,
    projectId: fixture.projectId,
    projectRoot: fixture.root,
    baseBranch: fixture.baseBranch,
    sidecarPath: resources.sidecarPath,
    compositionPath: resources.compositionPath,
    provider: DETERMINISTIC_PROVIDER,
    maxLiveSidecars: 2,
    maxActiveTasks: 20,
    maxTotalTasks: 100,
    restartDelayMs: 50,
    maxRestartDelayMs: 250,
    maxRestartAttempts: 3,
    ...overrides,
  });
}

export function snapshotOf(sup: any, taskId: string): any {
  const snapshot = sup.getTaskSnapshot(taskId);
  if (snapshot === null) throw new Error(`task ${taskId} has no snapshot`);
  // TaskStore.snapshot() exposes its live events array; copy it so a captured
  // "before" snapshot stays frozen when later events are committed.
  return { ...snapshot, events: [...snapshot.events] };
}

export function describeEvents(sup: any, taskId: string): string {
  return JSON.stringify(
    (sup.getTaskSnapshot(taskId)?.events ?? []).map((item: any) => `${item.type}#${item.seq}`),
  );
}

export async function waitForEvent(
  sup: any,
  taskId: string,
  predicate: (event: any) => boolean,
  timeoutMs = 30_000,
): Promise<any> {
  const event = await waitFor(() => {
    const snapshot = sup.getTaskSnapshot(taskId);
    if (snapshot === null) return null;
    return snapshot.events.find(predicate) ?? null;
  }, timeoutMs);
  assert.notEqual(event, null, `timed out waiting for event on ${taskId}; events=${describeEvents(sup, taskId)}`);
  return event;
}

export async function waitForEventCount(
  sup: any,
  taskId: string,
  predicate: (event: any) => boolean,
  count: number,
  timeoutMs = 30_000,
): Promise<any[]> {
  const events = await waitFor(() => {
    const snapshot = sup.getTaskSnapshot(taskId);
    if (snapshot === null) return null;
    const matched = snapshot.events.filter(predicate);
    return matched.length >= count ? matched : null;
  }, timeoutMs);
  assert.notEqual(
    events,
    null,
    `timed out waiting for ${count} events on ${taskId}; events=${describeEvents(sup, taskId)}`,
  );
  return events as any[];
}

export async function waitForPendingApproval(
  sup: any,
  taskId: string,
  timeoutMs = 30_000,
): Promise<any> {
  const approval = await waitFor(() => {
    const snapshot = sup.getTaskSnapshot(taskId);
    if (snapshot === null) return null;
    return snapshot.pendingApprovals[0] ?? null;
  }, timeoutMs);
  assert.notEqual(
    approval,
    null,
    `timed out waiting for pending approval on ${taskId}; events=${describeEvents(sup, taskId)}`,
  );
  return approval;
}

export async function waitForRunPhase(
  sup: any,
  taskId: string,
  phases: readonly string[],
  timeoutMs = 30_000,
): Promise<any> {
  const run = await waitFor(() => {
    const snapshot = sup.getTaskSnapshot(taskId);
    if (snapshot === null) return null;
    const current = snapshot.currentRun;
    if (current === null) return null;
    return phases.includes(current.phase) ? current : null;
  }, timeoutMs);
  assert.notEqual(
    run,
    null,
    `timed out waiting for run phase ${phases.join("/")} on ${taskId}; current=${JSON.stringify(
      sup.getTaskSnapshot(taskId)?.currentRun ?? null,
    )}`,
  );
  return run;
}

export async function completeDeterministicRun(
  sup: any,
  taskId: string,
  timeoutMs = 30_000,
): Promise<{ runId: string; approval: any; events: any[] }> {
  const started = await sup.startRun(
    taskId,
    "Update review-target.txt from its current content",
    "Update review-target.txt",
  );
  assert.equal(started.ok, true, `startRun failed: ${JSON.stringify(started)}`);
  const runId = String(started.result?.runId ?? "");
  assert.ok(runId.length > 0, "startRun returned a runId");
  const approval = await waitForPendingApproval(sup, taskId, timeoutMs);
  const decision = await sup.decideTool(
    taskId,
    {
      taskId,
      toolCallId: approval.toolCallId,
      proposalHash: approval.proposalHash,
      baseContentHash: approval.baseContentHash ?? null,
      decision: "approve",
      reason: null,
    },
    { executeAfterApproval: false },
  );
  assert.equal(decision.ok, true, `decideTool failed: ${JSON.stringify(decision)}`);
  const executed = await sup.executeTool(taskId, approval.toolCallId, approval.proposalHash);
  assert.equal(executed.ok, true, `executeTool failed: ${JSON.stringify(executed)}`);
  await waitForEvent(
    sup,
    taskId,
    (event: any) => event.type === "run.completed" && event.runId === runId,
    timeoutMs,
  );
  return { runId, approval, events: snapshotOf(sup, taskId).events };
}

export function assertSeqContiguous(events: readonly any[], label: string): void {
  const ids = new Set<string>();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    assert.equal(event.seq, index, `${label}: seq ${String(event.seq)} at index ${index}`);
    assert.equal(ids.has(event.eventId), false, `${label}: duplicate eventId ${event.eventId}`);
    ids.add(event.eventId);
  }
}

export function assertEventsScoped(events: readonly any[], taskId: string, label: string): void {
  for (const event of events) {
    assert.ok(
      event.taskId === null || event.taskId === taskId,
      `${label}: event ${event.eventId} carries foreign taskId ${String(event.taskId)}`,
    );
    assert.equal(event.canonRef?.branchId, taskId, `${label}: canonRef branch mismatch`);
  }
}

export function readCanonScan(canonPath: string, branchId: string): CanonScan {
  const bytes = fs.readFileSync(canonPath);
  return scanBranchBytes(bytes, branchId);
}

export function assertCanonValid(canonPath: string, branchId: string): any {
  assert.equal(fs.existsSync(canonPath), true, `missing Canon branch file ${canonPath}`);
  const scan = readCanonScan(canonPath, branchId);
  assert.equal(
    scan.ok,
    true,
    `Canon scan failed for ${branchId}: ${scan.ok ? "" : JSON.stringify(scan.result.failures)}`,
  );
  assert.ok(scan.rows.length > 0, `Canon branch ${branchId} has rows`);
  for (const row of scan.rows) {
    assert.equal(row.canonVersion, "2.0.0", "Canon format version stays 2.0.0");
    assert.equal(row.branchId, branchId, "Canon row branchId equals taskId");
    // The app negotiates LATEST_CONTRACT_VERSION (2.1.0) and creates 2.1.0
    // runs; runtime-scoped rows (runtime.*/canon.*) remain 2.0.0-schema rows.
    const runtimeScoped =
      row.envelope.type.startsWith("runtime.") || row.envelope.type.startsWith("canon.");
    assert.equal(
      row.envelope.schemaVersion,
      runtimeScoped ? "2.0.0" : "2.1.0",
      runtimeScoped
        ? "runtime-scoped event schemaVersion stays 2.0.0"
        : "run-scoped event carries the negotiated 2.1.0 run version",
    );
    assert.equal(row.envelope.canonRef.branchId, branchId);
  }
  return scan;
}

export function leasePid(canonDir: string, branchId: string): number | null {
  const lock = path.join(canonDir, `${encodeURIComponent(branchId)}.lock`);
  if (!fs.existsSync(lock)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" ? parsed.pid : null;
  } catch {
    return null;
  }
}

export async function expectTaskError(
  action: Promise<unknown> | (() => Promise<unknown> | unknown),
  code: string,
): Promise<Error & { code?: string }> {
  let produced: unknown;
  try {
    produced = typeof action === "function" ? await action() : await action;
  } catch (error) {
    const candidate = error as { code?: unknown; message?: unknown };
    assert.equal(
      candidate.code,
      code,
      `expected TaskHostError ${code}, got ${String(candidate.code)}: ${String(candidate.message)}`,
    );
    return error as Error & { code?: string };
  }
  assert.fail(`expected error ${code} but the call succeeded: ${JSON.stringify(produced)}`);
}

/**
 * A second opener for a live task scope must be refused by the Canon lease.
 * The sidecar reports CANON_LOCKED (stderr when startup fails); the host
 * wrapper may surface INTERNAL_ERROR while retaining the sidecar stderr, so
 * this helper accepts either the typed code or the retained CANON_LOCKED
 * stderr while still proving the opener never became a writer.
 */
export async function expectLeaseRefusal(host: any): Promise<string> {
  try {
    await host.start();
  } catch (error) {
    const candidate = error as { code?: unknown; message?: unknown };
    const stderr = JSON.stringify(host.connectionInfo?.stderrTail ?? []);
    const accepted =
      candidate.code === "CANON_LOCKED" ||
      (typeof candidate.message === "string" && candidate.message.includes("CANON_LOCKED")) ||
      stderr.includes("CANON_LOCKED");
    assert.equal(
      accepted,
      true,
      `expected CANON_LOCKED lease refusal, got ${String(candidate.code)}: ${String(candidate.message)} stderr=${stderr}`,
    );
    assert.ok(
      host.connectionInfo?.status !== "ready",
      "a refused second opener must not report a ready connection",
    );
    return candidate.code === "CANON_LOCKED" ? "CANON_LOCKED" : "CANON_LOCKED(stderr)";
  }
  assert.fail("second opener unexpectedly acquired the Canon lease");
}

export function countLiveSidecars(views: readonly any[]): number {
  let count = 0;
  for (const view of views) {
    const pid = view?.runtime?.sidecarPid;
    if (typeof pid === "number" && pid > 0 && isProcessAlive(pid)) count += 1;
  }
  return count;
}

export function osTempBase(): string {
  return path.join(os.tmpdir(), "violette-mt-verification");
}

/**
 * Create a short-path fixture under the OS temp directory. Verification's
 * per-case temp dir lives under artifacts/... and on Windows can push the
 * nested task storage worktree path beyond git's legacy MAX_PATH, so MT
 * fixtures use a short temp root that is cleaned up by the case.
 */
export function createShortGitFixture(
  name: string,
  files: Record<string, string> = { "README.md": "initial\n" },
): GitFixture {
  return createGitFixture(os.tmpdir(), `nvmt-${name}`, files);
}
