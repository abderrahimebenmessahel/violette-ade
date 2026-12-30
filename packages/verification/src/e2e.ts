/**
 * Packaged Windows E2E driver.
 *
 * The driver is deliberately narrow: it launches the packaged executable with
 * Playwright's Electron driver and talks to one documented window control
 * surface. If the application does not publish that surface, an E2E case FAILS
 * with a clear A5 routing reason rather than silently passing.
 *
 * Contract for the window surface (name configurable via e2e.controlSurface):
 *   window.__violetteE2E = {
 *     ready(), runtime(), boot(), startTask(message), proposeWrite(path, content),
 *     decide(toolCallId, proposalHash, "approve"|"deny"), events(), canonHead(),
 *     tools(), openTerminal?(), terminalRun?(command)
 *   }
 * `runtime()` must report the composed runtime kind, the sidecar pid, the
 * backend pid, the Canon path, and the durable events observed by the shell.
 * For E2E-08 the `events()` projection must be the complete durable transcript
 * from seq 0 in order, so it can be compared with the stored Canon rows; it is
 * a test surface, not a product UI window. The surface is test-only; it must
 * not expose an event append or seq allocator.
 *
 * Metadata rule: `writerPid` in `runtime().events` is optional test-delivery
 * metadata. It is not a stored Canon field, and an E2E case must not require
 * it. The authoritative no-shell-write evidence is the stored transcript read
 * by `readStoredCanonRows()` plus the single-writer lease.
 *
 * A packaged application that does not publish this surface makes every E2E
 * case FAIL with a clear A5 reason; it is never skipped.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runPowerShell } from "./powershell.js";
import type { SkeletonComposition } from "./types.js";

export interface E2EEvent {
  seq: number;
  eventId: string;
  type: string;
  runId: string | null;
  /**
   * TEST-DELIVERY METADATA ONLY. This is a projection the shell may attach
   * when it delivers `runtime().events` to the E2E driver; it is never a
   * stored Canon field and no E2E case may require it inside stored rows.
   * The authoritative no-shell-write evidence is the stored Canon transcript
   * read by `readStoredCanonRows()`.
   */
  writerPid?: number | null;
  /** Event payload as observed by the shell (test surface only). */
  payload?: Record<string, unknown> | null;
}

export interface E2EProviderInfo {
  configured: boolean;
  providerId: string | null;
  model: string | null;
  transport: "fake" | "http" | null;
}

export interface E2ERuntimeState {
  kind: "composed" | "reference-fake" | string;
  contractVersion: string;
  sidecarPid: number;
  backendPid: number;
  canonPath: string;
  events: E2EEvent[];
  tools: string[];
  provider?: E2EProviderInfo;
}

export interface E2EBoot {
  timeOrigin: number;
  at: number;
}

export interface E2ECanonHead {
  seq: number;
  sha256: string;
  path: string;
}

export interface E2EReviewDocument {
  toolCallId: string;
  runId: string;
  source: string;
  before: { text: string | null };
  after: { text: string | null };
  diff: { text: string; source: string } | null;
  preImageRef?: string | null;
  verification?: string | null;
  baseContentHash: string | null;
  postContentHash: string | null;
}

export interface E2EComposerState {
  providerStatus: string;
  composerEnabled: boolean;
  sendEnabled: boolean;
  notConfiguredNotice: string | null;
}

export interface E2EMultiTaskSummary {
  record: {
    taskId: string;
    title: string;
    state: "active" | "archived";
    baseCommit: string;
    branchName: string;
    worktreePath: string;
    canonBranchId: string;
    storageDir: string;
    createdAt: string;
    lastActiveAt: string;
    archivedAt: string | null;
  };
  runtime: { slot: string; sidecarPid: number | null; [key: string]: unknown };
  conditions: string[];
  counts: {
    lastSeq: number;
    activeRunId: string | null;
    pendingApprovalCount: number;
    unresolvedOutcomeCount: number;
  };
  metrics?: Record<string, unknown>;
  merge?: { ready: boolean; reason?: string; [key: string]: unknown };
  effectiveState?: string;
  [key: string]: unknown;
}

export interface E2EMultiTaskShellState {
  selectedTaskId: string | null;
  tasks: E2EMultiTaskSummary[];
  [key: string]: unknown;
}

export interface E2ECommandProposal {
  toolCallId: string;
  proposalHash: string;
  state: string;
}

export interface E2ECommandApprovalCard {
  present: boolean;
  integrity: string;
  commandText: string;
  riskNotice: string;
  approveDisabled: boolean;
  denyDisabled: boolean;
  disabledReason: string;
}

export interface E2ECommandTranscript {
  present: boolean;
  phase: string;
  status: string;
  termination: string;
  exitCode: string;
  duration: string;
  badges: string[];
  stdout: string;
  stderr: string;
  live: string | null;
  reconciliation: string | null;
  reconciledResolution: string | null;
}

export interface E2EControl {
  ready(): Promise<{ ready: boolean }>;
  runtime(): Promise<E2ERuntimeState>;
  boot(): Promise<E2EBoot>;
  startTask(message: string): Promise<{ runId: string }>;
  proposeWrite(
    filePath: string,
    content: string,
  ): Promise<{ toolCallId: string; proposalHash: string; state: string }>;
  decide(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
  ): Promise<{ ok: boolean; error?: { code?: string } | null }>;
  approve?(toolCallId: string, proposalHash: string): Promise<{ ok: boolean; status?: string }>;
  approveViaUi?(toolCallId: string): Promise<{ clicked: boolean }>;
  execute(
    toolCallId: string,
    proposalHash: string,
  ): Promise<{ status: string; error?: { code?: string } | null }>;
  review?(toolCallId: string): Promise<E2EReviewDocument>;
  openReview?(toolCallId: string): Promise<{ opened: boolean }>;
  composerState?(): Promise<E2EComposerState>;
  runModelLoop?(mode?: "full" | "provider-cancel"): Promise<Record<string, unknown>>;
  events(): Promise<E2EEvent[]>;
  canonHead(): Promise<E2ECanonHead>;
  tools(): Promise<string[]>;
  openTerminal?(): Promise<{ opened: boolean }>;
  terminalRun?(command: string): Promise<{ output: string; exitCode: number }>;
  /** Multi-task E2E hooks (designated E2E build + multi-task backend wiring). */
  mtState?(): Promise<E2EMultiTaskShellState>;
  mtListTasks?(): Promise<E2EMultiTaskSummary[]>;
  mtCreateTask?(title: string): Promise<E2EMultiTaskSummary>;
  mtCreateTaskViaUi?(title: string): Promise<{
    created: boolean;
    progress: string;
    taskId?: string;
    error?: string;
  }>;
  mtSelectTaskViaUi?(taskId: string): Promise<{ selected: boolean }>;
  mtClick?(testId: string): Promise<{ clicked: boolean }>;
  mtText?(testId: string): string;
  mtHas?(testId: string): boolean;
  mtToggleArchived?(): Promise<{ clicked: boolean }>;
  mtOpenMergeConfirm?(): Promise<{ opened: boolean }>;
  mtConfirmMerge?(): Promise<{ kind: string }>;
  /** E2E-only command approval scenario hooks (designated E2E build only). */
  proposeCommand?(input: {
    taskId?: string;
    command: string;
    cwd?: string | null;
    timeoutMs?: number | null;
  }): Promise<E2ECommandProposal>;
  mtProposeCommand?(
    taskId: string,
    command: string,
    cwd?: string | null,
    timeoutMs?: number | null,
  ): Promise<E2ECommandProposal>;
  mtCommandApprovalCard?(taskId: string, toolCallId: string): Promise<E2ECommandApprovalCard>;
  mtCommandText?(taskId: string, toolCallId: string): Promise<string>;
  mtApproveCommandViaUi?(taskId: string, toolCallId: string): Promise<{ clicked: boolean }>;
  mtDenyCommandViaUi?(taskId: string, toolCallId: string): Promise<{ clicked: boolean }>;
  mtCommandTranscript?(taskId: string, toolCallId: string): Promise<E2ECommandTranscript>;
  mtReconcileCommandViaUi?(
    taskId: string,
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note?: string | null,
  ): Promise<{ clicked: boolean }>;
  /** Product cancel path (selected task / legacy project). */
  cancel?(reason: string): Promise<{ ok: boolean; result?: unknown; error?: unknown }>;
}

interface PageLike {
  evaluate<T, A>(fn: (arg: A) => T | Promise<T>, arg: A): Promise<T>;
  waitForLoadState(state: "domcontentloaded" | "load"): Promise<void>;
  screenshot?(options: { path: string }): Promise<unknown>;
}

interface ElectronAppLike {
  firstWindow(): Promise<PageLike>;
  windows(): PageLike[];
  waitForEvent(event: "window", options?: { timeout?: number }): Promise<PageLike>;
  evaluate?<T, A>(fn: (electron: any, arg: A) => T | Promise<T>, arg: A): Promise<T>;
  close(): Promise<void>;
  process(): { pid?: number };
}

export interface PackagedApp {
  executable: string;
  source: string;
}

export interface PackagedAppDiscovery {
  app: PackagedApp | null;
  reason: string;
}

/** Find a packaged Windows application without hard-coding an app package name. */
export function discoverPackagedApp(input: {
  workspaceRoot: string;
  composition: SkeletonComposition;
  explicitPath?: string | null;
}): PackagedAppDiscovery {
  if (process.platform !== "win32") {
    return {
      app: null,
      reason: `packaged Windows E2E is not applicable on ${process.platform}`,
    };
  }
  const fromEnv = process.env["VIOLETTE_PACKAGED_APP"];
  const declared = [
    input.explicitPath ?? null,
    fromEnv ?? null,
    input.composition.e2e?.executable ?? null,
  ].filter((value): value is string => value !== null && value.length > 0);

  const resolveDeclared = (candidate: string): PackagedApp[] => {
    const resolvedPath = path.isAbsolute(candidate)
      ? candidate
      : path.resolve(input.workspaceRoot, candidate);
    if (!existsSync(resolvedPath)) {
      throw new Error(`declared packaged executable does not exist: ${resolvedPath}`);
    }
    if (statSync(resolvedPath).isDirectory()) {
      return findExecutables(resolvedPath, 0).map((executable) => ({
        executable,
        source: "declared",
      }));
    }
    if (!resolvedPath.toLowerCase().endsWith(".exe")) {
      throw new Error(`declared packaged executable is not a .exe: ${resolvedPath}`);
    }
    return [{ executable: resolvedPath, source: "declared" }];
  };

  let declaredApps: PackagedApp[];
  try {
    declaredApps = declared.flatMap(resolveDeclared);
  } catch (error) {
    return {
      app: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (declared.length > 0) {
    const unique = [...new Map(declaredApps.map((entry) => [entry.executable, entry])).values()];
    if (unique.length !== 1) {
      return {
        app: null,
        reason: `declared packaged path resolved to ${unique.length} executables; make it unambiguous`,
      };
    }
    return { app: unique[0] ?? null, reason: unique[0]?.executable ?? "none" };
  }

  const appsRoot = path.join(input.workspaceRoot, "apps");
  const scanned: PackagedApp[] = [];
  if (existsSync(appsRoot)) {
    for (const appDirectory of readdirSync(appsRoot, { withFileTypes: true })) {
      if (!appDirectory.isDirectory()) continue;
      const root = path.join(appsRoot, appDirectory.name);
      for (const found of findExecutables(root, 0)) {
        scanned.push({ executable: found, source: `apps/${appDirectory.name}` });
      }
    }
  }
  const unique = [...new Map(scanned.map((entry) => [entry.executable, entry])).values()];
  if (unique.length === 0) {
    return {
      app: null,
      reason:
        "no packaged Windows executable found (set VIOLETTE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe)",
    };
  }
  if (unique.length > 1) {
    return {
      app: null,
      reason: `${unique.length} packaged executables found; set VIOLETTE_PACKAGED_APP to choose one`,
    };
  }
  return { app: unique[0] ?? null, reason: unique[0]?.executable ?? "none" };
}

function findExecutables(root: string, depth: number): string[] {
  if (depth > 6 || !existsSync(root)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "resources", "locales"].includes(entry.name)) continue;
      results.push(...findExecutables(absolute, depth + 1));
      continue;
    }
    if (!entry.name.toLowerCase().endsWith(".exe")) continue;
    if (/^(uninstall|unins|elevate|crashpad)/i.test(entry.name)) continue;
    results.push(absolute);
  }
  return results;
}

export class PackagedAppDriver {
  private readonly application: ElectronAppLike;
  private readonly executable: string;
  private readonly userDataDir: string;
  private readonly e2eRoot: string;
  private readonly controlSurface: string;
  private readonly deterministicProvider: boolean;
  private secondInstance: ChildProcess | null = null;

  private constructor(input: {
    application: ElectronAppLike;
    executable: string;
    userDataDir: string;
    e2eRoot: string;
    controlSurface: string;
    deterministicProvider: boolean;
  }) {
    this.application = input.application;
    this.executable = input.executable;
    this.userDataDir = input.userDataDir;
    this.e2eRoot = input.e2eRoot;
    this.controlSurface = input.controlSurface;
    this.deterministicProvider = input.deterministicProvider;
  }

  static async launch(input: {
    executable: string;
    runDir: string;
    controlSurface?: string;
    deterministicProvider?: boolean;
    /** False launches the normal product path without VIOLETTE_E2E gates. */
    e2e?: boolean;
    /** Explicit automation launch gate (`VIOLETTE_AUTOMATION`). */
    automation?: "read-only" | "e2e";
    /** Normal-mode project root restored through last-project.json. */
    projectRoot?: string;
  }): Promise<PackagedAppDriver> {
    const e2e = input.e2e !== false;
    const userDataDir = path.join(input.runDir, "user-data");
    const stateDir = path.join(userDataDir, "violette");
    const e2eRoot = path.join(input.runDir, "e2e-root");
    await mkdir(userDataDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(e2eRoot, { recursive: true });
    if (!e2e && input.projectRoot !== undefined) {
      await mkdir(input.projectRoot, { recursive: true });
      await writeFile(
        path.join(stateDir, "last-project.json"),
        `${JSON.stringify(
          { root: path.resolve(input.projectRoot), openedAt: new Date().toISOString() },
          undefined,
          2,
        )}\n`,
        "utf8",
      );
    }
    const deterministicProvider = e2e && input.deterministicProvider === true;
    const { _electron } = (await import("playwright-core")) as unknown as {
      _electron: {
        launch(options: {
          executablePath: string;
          args: string[];
          env: NodeJS.ProcessEnv;
        }): Promise<ElectronAppLike>;
      };
    };
    const args = [`--user-data-dir=${userDataDir}`];
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.VIOLETTE_E2E;
    delete env.VIOLETTE_E2E_ROOT;
    delete env.VIOLETTE_E2E_PROVIDER;
    delete env.VIOLETTE_AUTOMATION;
    if (e2e) {
      args.push(`--violette-e2e-root=${e2eRoot}`, "--violette-e2e=1");
      env.VIOLETTE_E2E = "1";
      env.VIOLETTE_E2E_ROOT = e2eRoot;
    }
    if (deterministicProvider) {
      args.push("--violette-e2e-provider=deterministic");
      env.VIOLETTE_E2E_PROVIDER = "deterministic";
    }
    if (input.automation !== undefined) {
      env.VIOLETTE_AUTOMATION = input.automation;
    }
    const application = await _electron.launch({
      executablePath: input.executable,
      args,
      env,
    });
    const page = await application.firstWindow();
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    const controlSurface = input.controlSurface ?? "__violetteE2E";
    // The frontend installs the surface after the backend reports E2E mode.
    // Wait for the documented surface instead of racing startup; a missing
    // surface remains a real failure for the first control call. Automation
    // launches do not depend on the window surface.
    if (e2e && input.automation === undefined) {
      await waitForControlSurface(page, controlSurface);
    }
    return new PackagedAppDriver({
      application,
      executable: input.executable,
      userDataDir,
      e2eRoot,
      controlSurface,
      deterministicProvider,
    });
  }

  get executablePath(): string {
    return this.executable;
  }

  /** Electron userData/violette backend state directory used by the app. */
  get stateDirectory(): string {
    return path.join(this.userDataDir, "violette");
  }

  get rootDirectory(): string {
    return this.e2eRoot;
  }

  get runDirectory(): string {
    return path.dirname(this.userDataDir);
  }

  page(): Promise<PageLike> {
    return this.application.firstWindow();
  }

  /** Evaluate a control call on a specific window (multi-window scenarios). */
  async callOn<T>(page: PageLike, method: keyof E2EControl, ...args: unknown[]): Promise<T> {
    return page.evaluate(
      (payload: { surface: string; method: string; args: unknown[] }) => {
        const candidate = (globalThis as Record<string, unknown>)[payload.surface];
        if (candidate === undefined || candidate === null) {
          throw new Error(
            `packaged application does not expose window.${payload.surface}; the A6 E2E control surface is missing`,
          );
        }
        const fn = (candidate as Record<string, unknown>)[payload.method];
        if (typeof fn !== "function") {
          throw new Error(`window.${payload.surface}.${payload.method} is not a function`);
        }
        return (fn as (...values: unknown[]) => Promise<T>).apply(candidate, payload.args);
      },
      { surface: this.controlSurface, method, args },
    );
  }

  windowCount(): number {
    return this.application.windows().length;
  }

  /**
   * Evaluate a function in the packaged application's Electron main process
   * (Playwright ElectronApplication.evaluate). Test-only driver capability:
   * used to inspect WebContentsViews and their isolated pages without adding
   * product hooks.
   */
  async evaluateMain<T, A = undefined>(
    fn: (electron: any, arg: A) => T | Promise<T>,
    arg?: A,
  ): Promise<T> {
    const application = this.application as ElectronAppLike;
    if (typeof application.evaluate !== "function") {
      throw new Error("packaged application driver does not support main-process evaluation");
    }
    return application.evaluate(fn, arg as A);
  }

  async call<T>(method: keyof E2EControl, ...args: unknown[]): Promise<T> {
    const page = await this.page();
    return page.evaluate(
      (payload: { surface: string; method: string; args: unknown[] }) => {
        const candidate = (globalThis as Record<string, unknown>)[payload.surface];
        if (candidate === undefined || candidate === null) {
          throw new Error(
            `packaged application does not expose window.${payload.surface}; the A6 E2E control surface is missing`,
          );
        }
        const fn = (candidate as Record<string, unknown>)[payload.method];
        if (typeof fn !== "function") {
          throw new Error(`window.${payload.surface}.${payload.method} is not a function`);
        }
        return (fn as (...values: unknown[]) => Promise<T>).apply(candidate, payload.args);
      },
      { surface: this.controlSurface, method, args },
    );
  }

  async runtime(): Promise<E2ERuntimeState> {
    return this.call<E2ERuntimeState>("runtime");
  }

  async boot(): Promise<E2EBoot> {
    return this.call<E2EBoot>("boot");
  }

  async events(): Promise<E2EEvent[]> {
    return this.call<E2EEvent[]>("events");
  }

  async canonHead(): Promise<E2ECanonHead> {
    return this.call<E2ECanonHead>("canonHead");
  }

  async tools(): Promise<string[]> {
    return this.call<string[]>("tools");
  }

  async startTask(message: string): Promise<{ runId: string }> {
    return this.call<{ runId: string }>("startTask", message);
  }

  async proposeWrite(
    filePath: string,
    content: string,
  ): Promise<{ toolCallId: string; proposalHash: string; state: string }> {
    return this.call("proposeWrite", filePath, content);
  }

  async decide(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
  ): Promise<{ ok: boolean; error?: { code?: string } | null }> {
    return this.call("decide", toolCallId, proposalHash, decision);
  }

  async execute(
    toolCallId: string,
    proposalHash: string,
  ): Promise<{ status: string; error?: { code?: string } | null }> {
    return this.call("execute", toolCallId, proposalHash);
  }

  async approveViaUi(toolCallId: string): Promise<{ clicked: boolean }> {
    return this.call<{ clicked: boolean }>("approveViaUi", toolCallId);
  }

  async review(toolCallId: string): Promise<E2EReviewDocument> {
    return this.call<E2EReviewDocument>("review", toolCallId);
  }

  async openReview(toolCallId: string): Promise<{ opened: boolean }> {
    return this.call("openReview", toolCallId);
  }

  async composerState(): Promise<E2EComposerState> {
    return this.call<E2EComposerState>("composerState");
  }

  async openTerminal(): Promise<{ opened: boolean }> {
    return this.call("openTerminal");
  }

  async terminalRun(command: string): Promise<{ output: string; exitCode: number }> {
    return this.call("terminalRun", command);
  }

  async mtState(): Promise<E2EMultiTaskShellState> {
    return this.call<E2EMultiTaskShellState>("mtState");
  }

  async mtListTasks(): Promise<E2EMultiTaskSummary[]> {
    return this.call<E2EMultiTaskSummary[]>("mtListTasks");
  }

  async mtCreateTask(title: string): Promise<E2EMultiTaskSummary> {
    return this.call<E2EMultiTaskSummary>("mtCreateTask", title);
  }

  async mtCreateTaskViaUi(title: string): Promise<{
    created: boolean;
    progress: string;
    taskId?: string;
    error?: string;
  }> {
    return this.call("mtCreateTaskViaUi", title);
  }

  async mtSelectTaskViaUi(taskId: string): Promise<{ selected: boolean }> {
    return this.call("mtSelectTaskViaUi", taskId);
  }

  async mtClick(testId: string): Promise<{ clicked: boolean }> {
    return this.call("mtClick", testId);
  }

  async mtText(testId: string): Promise<string> {
    return this.call<string>("mtText", testId);
  }

  async mtHas(testId: string): Promise<boolean> {
    return this.call<boolean>("mtHas", testId);
  }

  async mtOpenMergeConfirm(): Promise<{ opened: boolean }> {
    return this.call("mtOpenMergeConfirm");
  }

  async mtConfirmMerge(): Promise<{ kind: string }> {
    return this.call("mtConfirmMerge");
  }

  async mtProposeCommand(
    taskId: string,
    command: string,
    cwd?: string | null,
    timeoutMs?: number | null,
  ): Promise<E2ECommandProposal> {
    return this.call<E2ECommandProposal>(
      "mtProposeCommand",
      taskId,
      command,
      cwd ?? null,
      timeoutMs ?? null,
    );
  }

  async mtCommandApprovalCard(
    taskId: string,
    toolCallId: string,
  ): Promise<E2ECommandApprovalCard> {
    return this.call<E2ECommandApprovalCard>("mtCommandApprovalCard", taskId, toolCallId);
  }

  async mtCommandText(taskId: string, toolCallId: string): Promise<string> {
    return this.call<string>("mtCommandText", taskId, toolCallId);
  }

  async mtApproveCommandViaUi(
    taskId: string,
    toolCallId: string,
  ): Promise<{ clicked: boolean }> {
    return this.call<{ clicked: boolean }>("mtApproveCommandViaUi", taskId, toolCallId);
  }

  async mtDenyCommandViaUi(
    taskId: string,
    toolCallId: string,
  ): Promise<{ clicked: boolean }> {
    return this.call<{ clicked: boolean }>("mtDenyCommandViaUi", taskId, toolCallId);
  }

  async mtCommandTranscript(
    taskId: string,
    toolCallId: string,
  ): Promise<E2ECommandTranscript> {
    return this.call<E2ECommandTranscript>("mtCommandTranscript", taskId, toolCallId);
  }

  async mtReconcileCommandViaUi(
    taskId: string,
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note?: string | null,
  ): Promise<{ clicked: boolean }> {
    return this.call<{ clicked: boolean }>(
      "mtReconcileCommandViaUi",
      taskId,
      toolCallId,
      resolution,
      note ?? null,
    );
  }

  async cancel(reason: string): Promise<{ ok: boolean; result?: unknown; error?: unknown }> {
    return this.call<{ ok: boolean; result?: unknown; error?: unknown }>("cancel", reason);
  }

  /** Launch the same packaged executable again; the single-instance lock opens a window. */
  async spawnSecondInstance(): Promise<PageLike> {
    const windowPromise = this.application.waitForEvent("window", { timeout: 60_000 });
    const args = [
      `--user-data-dir=${this.userDataDir}`,
      `--violette-e2e-root=${this.e2eRoot}`,
      "--violette-e2e=1",
    ];
    if (this.deterministicProvider) args.push("--violette-e2e-provider=deterministic");
    this.secondInstance = spawn(this.executable, args, {
      stdio: "ignore",
      windowsHide: true,
      shell: false,
      detached: false,
    });
    this.secondInstance.unref();
    const page = await windowPromise;
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    await waitForControlSurface(page, this.controlSurface);
    return page;
  }

  async close(): Promise<void> {
    try {
      await this.application.close();
    } finally {
      if (this.secondInstance !== null && this.secondInstance.exitCode === null) {
        this.secondInstance.kill();
      }
    }
  }
}

export function killPid(pid: number): void {
  process.kill(pid);
}

async function waitForControlSurface(
  page: PageLike,
  controlSurface: string,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const present = await page
      .evaluate(
        (name: string) => {
          const global = globalThis as unknown as Record<string, unknown>;
          return typeof global[name] !== "undefined";
        },
        controlSurface,
      )
      .catch(() => false);
    if (present === true) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitFor<T>(
  probe: () => Promise<T | null>,
  timeoutMs: number,
  intervalMs = 250,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe().catch(() => null);
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

/** Authenticode status of the packaged executable (unsigned is required). */
export function signatureStatus(executable: string): string | null {
  if (process.platform !== "win32") return null;
  const result = runPowerShell(
    `(Get-AuthenticodeSignature -LiteralPath ${JSON.stringify(executable)}).Status`,
    30_000,
  );
  if (result === null || result.status !== 0) return null;
  return String(result.stdout).trim();
}

export async function readCanonBytes(file: string): Promise<{ sha256: string; bytes: number }> {
  const buffer = readFileSync(file);
  return { sha256: createHash("sha256").update(buffer).digest("hex"), bytes: buffer.length };
}

export interface StoredCanonRow {
  seq: number;
  eventId: string;
  type: string;
  runId: string | null;
  /** True when the stored envelope or payload carries a writer-pid field. */
  hasWriterPid: boolean;
}

export interface StoredCanonRead {
  rows: StoredCanonRow[];
  /** JSON frame lines that did not parse (a torn tail after a crash). */
  unparsedLines: number;
}

/**
 * Read the durable Canon transcript straight from the branch file.
 *
 * This is the E2E authority for "the shell never appends runtime events":
 * stored rows are appended only by the single-writer lease holder, and the
 * shell's `runtime().events` projection is compared against them. Frame
 * headers and COMMIT lines are skipped; each JSON frame carries the envelope.
 *
 * `writerPid` is deliberately *not* read as a stored field. The frozen Canon
 * envelope has no writer field; any writer identity a shell exposes is
 * delivery metadata.
 */
export function readStoredCanonRows(file: string): StoredCanonRead {
  const text = readFileSync(file, "utf8");
  const rows: StoredCanonRow[] = [];
  let unparsedLines = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      unparsedLines += 1;
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) {
      unparsedLines += 1;
      continue;
    }
    const envelope = (parsed as Record<string, unknown>)["envelope"];
    if (typeof envelope !== "object" || envelope === null) continue;
    const record = envelope as Record<string, unknown>;
    if (
      typeof record["seq"] !== "number" ||
      typeof record["eventId"] !== "string" ||
      typeof record["type"] !== "string"
    ) {
      unparsedLines += 1;
      continue;
    }
    const payload =
      typeof record["payload"] === "object" && record["payload"] !== null
        ? (record["payload"] as Record<string, unknown>)
        : {};
    rows.push({
      seq: record["seq"],
      eventId: record["eventId"],
      type: record["type"],
      runId: typeof record["runId"] === "string" ? record["runId"] : null,
      hasWriterPid:
        hasWriterPidKey(record) || hasWriterPidKey(payload),
    });
  }
  rows.sort((left, right) => left.seq - right.seq);
  return { rows, unparsedLines };
}

function hasWriterPidKey(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((key) => /^writer_?pid$/i.test(key));
}

export async function measurePackagedStartup(input: {
  workspaceRoot: string;
  composition: SkeletonComposition;
  artifactsDir: string;
}): Promise<{ startupMs: number; executable: string; windowCount: number } | null> {
  const discovery = discoverPackagedApp({
    workspaceRoot: input.workspaceRoot,
    composition: input.composition,
  });
  if (discovery.app === null) return null;
  const runDir = path.join(input.artifactsDir, "tmp", "package-startup");
  await mkdir(runDir, { recursive: true });
  const started = Date.now();
  const driver = await PackagedAppDriver.launch({
    executable: discovery.app.executable,
    runDir,
    ...(input.composition.e2e?.controlSurface === undefined
      ? {}
      : { controlSurface: input.composition.e2e.controlSurface }),
  });
  try {
    await driver.call<{ ready: boolean }>("ready");
    return {
      startupMs: Date.now() - started,
      executable: discovery.app.executable,
      windowCount: driver.windowCount(),
    };
  } finally {
    await driver.close();
  }
}
