/**
 * Electron main supervisor (isolated Theia internal-API adapter).
 *
 * Stock Theia forks the backend once and never watches it. A backend crash
 * therefore leaves every renderer with a dead `?port=` and no recovery. This
 * subclass keeps Theia's fork contract and adds:
 *
 *  - a learned, stable port passed to every restart so existing windows keep
 *    the same origin;
 *  - bounded backoff and a JSONL lifecycle log;
 *  - single-instance routing: a second launch for the same task opens another
 *    window scoped to that task, instead of starting a second backend;
 *  - test-only `--violette-test` windows (query flag) for the packaged harness.
 *
 * The Electron security token is deliberately reused: it is created once in
 * the main process and passed to each forked backend, so a restarted child sees
 * the same token. No token is exposed to the renderer or written to disk.
 */
import { injectable } from "inversify";
import { app, BrowserWindow, type Event as ElectronEvent } from "electron";
import { fork, spawnSync, type ChildProcess, type ForkOptions } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ElectronMainApplication,
  type ElectronMainCommandOptions,
} from "@theia/core/lib/electron-main/electron-main-application";
import type { FrontendApplicationConfig } from "@theia/application-package/lib/application-props";
import { DEFAULT_WINDOW_HASH } from "@theia/core/lib/common/window";

interface LifecycleRecord {
  at: string;
  event: string;
  [key: string]: unknown;
}

@injectable()
export class SupervisedElectronMainApplication extends ElectronMainApplication {
  protected backendProcess: ChildProcess | undefined;
  protected backendPortValue: number | undefined;
  protected backendPidValue: number | undefined;
  protected restartTimer: ReturnType<typeof setTimeout> | undefined;
  protected restartAttempt = 0;
  protected quitting = false;
  protected lifecyclePath: string | undefined;

  async start(config: FrontendApplicationConfig): Promise<void> {
    this.prepareLifecycle();
    app.on("before-quit", () => {
      this.quitting = true;
      this.clearRestartTimer();
    });
    this.logLifecycle("electron-main-start", {
      pid: process.pid,
      electron: process.versions.electron,
      node: process.versions.node,
      execPath: process.execPath,
      argv: process.argv,
      testHooks: process.env.VIOLETTE_TEST_HOOKS === "1",
      restartDelayMs: this.restartDelayMs,
    });
    await super.start(config);
  }

  protected async startBackend(): Promise<number> {
    process.env.THEIA_ELECTRON_VERSION = process.versions.electron;
    if (process.argv.includes("--no-cluster")) {
      this.logLifecycle("backend-in-process-unsupported", { argv: process.argv });
      return super.startBackend();
    }
    let lastError: unknown;
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (this.quitting) throw new Error("Supervisor is shutting down.");
      try {
        const port = await this.spawnBackend(attempt === 1 ? undefined : this.backendPortValue);
        this.backendPortValue = port;
        this.restartAttempt = 0;
        return port;
      } catch (error) {
        lastError = error;
        this.logLifecycle("backend-start-failed", { attempt, error: errorMessage(error) });
        if (this.quitting) throw error;
        await delay(400 * attempt);
      }
    }
    throw lastError ?? new Error("Theia backend did not start.");
  }

  protected spawnBackend(portOverride: number | undefined): Promise<number> {
    const readinessTimeoutMs = Number(process.env.VIOLETTE_BACKEND_READY_TIMEOUT_MS ?? 60_000);
    return new Promise<number>((resolve, reject) => {
      this.getForkOptions()
        .then((forkOptions: ForkOptions) => {
          if (this.quitting) {
            reject(new Error("Supervisor is shutting down."));
            return;
          }
          const argv = [...this.processArgv.getProcessArgvWithoutBin()];
          if (portOverride !== undefined) argv.push("--port", String(portOverride));
          const child = fork(this.globals.THEIA_BACKEND_MAIN_PATH, argv, forkOptions);
          this.backendProcess = child;
          this.backendPidValue = child.pid;
          this.logLifecycle("backend-spawn", {
            pid: child.pid,
            portOverride: portOverride ?? null,
            argv,
          });

          if (this.quitting) {
            this.killChild(child, "quit-race");
            this.backendProcess = undefined;
            this.backendPidValue = undefined;
            reject(new Error("Supervisor is shutting down."));
            return;
          }

          let settled = false;
          let ready = false;
          let readinessTimer: ReturnType<typeof setTimeout> | undefined;
          const settle = (): boolean => {
            if (settled) return false;
            settled = true;
            if (readinessTimer !== undefined) {
              clearTimeout(readinessTimer);
              readinessTimer = undefined;
            }
            child.off("message", onMessage);
            return true;
          };
          const onMessage = (message: unknown): void => {
            if (settled || !message || typeof message !== "object") return;
            const port = (message as { port?: unknown }).port;
            if (typeof port !== "number") return;
            if (portOverride !== undefined && port !== portOverride) {
              // Existing windows still address the learned port. A backend
              // that silently binds another port would break them without a
              // reload, so fail this restart instead of accepting it.
              if (!settle()) return;
              this.logLifecycle("backend-port-mismatch", {
                pid: child.pid,
                expected: portOverride,
                reported: port,
              });
              this.killChild(child, "port-mismatch");
              reject(
                new Error(
                  `Backend reported port ${port}, expected the learned port ${portOverride}.`,
                ),
              );
              return;
            }
            ready = true;
            settle();
            this.logLifecycle("backend-ready", { pid: child.pid, port });
            resolve(port);
          };
          readinessTimer = setTimeout(() => {
            if (!settle()) return;
            this.logLifecycle("backend-ready-timeout", {
              pid: child.pid,
              timeoutMs: readinessTimeoutMs,
            });
            this.killChild(child, "ready-timeout");
            reject(new Error(`Backend did not report a port within ${readinessTimeoutMs} ms.`));
          }, Math.max(1000, readinessTimeoutMs));
          readinessTimer.unref?.();
          child.on("message", onMessage);
          child.once("error", error => {
            if (settle()) reject(error);
          });
          child.once("exit", (code, signal) => {
            if (settle()) {
              reject(new Error(`Backend exited before ready (code=${code}, signal=${signal}).`));
              return;
            }
            if (ready) this.onBackendExit(child, code, signal);
          });
        })
        .catch(reject);
    });
  }

  protected onBackendExit(
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.backendProcess !== child) {
      this.logLifecycle("backend-exit-stale", { pid: child.pid, code, signal });
      return;
    }
    this.backendProcess = undefined;
    this.backendPidValue = undefined;
    this.logLifecycle("backend-exit", {
      pid: child.pid,
      code,
      signal,
      quitting: this.quitting,
      willRestart: !this.quitting,
    });
    if (this.quitting) return;
    this.restartAttempt += 1;
    this.scheduleRestart(this.restartDelayMs, this.restartAttempt);
  }

  protected scheduleRestart(delayMs: number, attempt: number): void {
    this.clearRestartTimer();
    this.restartAttempt = attempt;
    this.restartTimer = setTimeout(async () => {
      this.restartTimer = undefined;
      if (this.quitting) return;
      try {
        const port = await this.spawnBackend(this.backendPortValue);
        if (this.quitting) return;
        this.backendPortValue = port;
        this.logLifecycle("backend-restarted", {
          pid: this.backendPidValue,
          port,
          attempt,
        });
        this.restartAttempt = 0;
      } catch (error) {
        const nextDelay = Math.min(5000, Math.max(250, delayMs) * 2);
        this.logLifecycle("backend-restart-failed", {
          attempt,
          error: errorMessage(error),
          nextDelayMs: nextDelay,
        });
        if (!this.quitting && attempt < 10) this.scheduleRestart(nextDelay, attempt + 1);
      }
    }, Math.max(0, delayMs));
    this.restartTimer.unref?.();
  }

  protected clearRestartTimer(): void {
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
  }

  protected onWillQuit(event: ElectronEvent): void {
    this.quitting = true;
    this.clearRestartTimer();
    this.killChild(this.backendProcess, "app-quit");
    super.onWillQuit(event);
  }

  protected killChild(child: ChildProcess | undefined, reason: string): void {
    if (!child?.pid) return;
    this.logLifecycle("backend-kill", { pid: child.pid, reason });
    try {
      if (process.platform === "win32") {
        const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        if (result.status !== 0) {
          try {
            process.kill(child.pid);
          } catch {
            // Already gone.
          }
        }
      } else {
        process.kill(child.pid);
      }
    } catch (error) {
      this.logLifecycle("backend-kill-failed", {
        pid: child.pid,
        error: errorMessage(error),
      });
    }
  }

  protected onWindowAllClosed(event: ElectronEvent): void {
    this.logLifecycle("all-windows-closed", {
      windowCount: BrowserWindow.getAllWindows().length,
    });
    super.onWindowAllClosed(event);
  }

  protected async onSecondInstance(
    event: ElectronEvent,
    argv: string[],
    cwd: string,
    originalArgv: string[],
  ): Promise<void> {
    const task = readFlag(originalArgv, "--violette-task");
    if (task) {
      this.logLifecycle("second-instance-task-window", { task, originalArgv });
      await this.openTaskWindow(task);
      return;
    }
    this.logLifecycle("second-instance-default", { originalArgv });
    return super.onSecondInstance(event, argv, cwd, originalArgv);
  }

  protected async handleMainCommand(options: ElectronMainCommandOptions): Promise<void> {
    const task = options.secondInstance ? undefined : readFlag(process.argv, "--violette-task");
    if (task) {
      this.logLifecycle("cold-start-task-window", { task, argv: process.argv });
      await this.openTaskWindow(task);
      return;
    }
    return super.handleMainCommand(options);
  }

  async openTaskWindow(taskId: string): Promise<BrowserWindow> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(taskId)) {
      throw new Error(`Invalid task id for a window route: ${taskId}`);
    }
    const port = this.backendPortValue ?? (await this.backendPort);
    const options = await this.getLastWindowOptions();
    const window = await this.createWindow(options);
    const test = process.env.VIOLETTE_TEST_HOOKS === "1" ? "1" : undefined;
    const uri = await this.createWindowUri({
      port: encodeURIComponent(String(port)),
      violetteTask: encodeURIComponent(taskId),
      ...(test === undefined ? {} : { violetteTest: encodeURIComponent(test) }),
    });
    await window.loadURL(uri.withFragment(DEFAULT_WINDOW_HASH).toString(true));
    this.logLifecycle("task-window-opened", {
      taskId,
      port,
      webContentsId: window.webContents.id,
    });
    return window;
  }

  getSupervisorState(): Record<string, unknown> {
    return {
      backendPid: this.backendPidValue ?? null,
      backendPort: this.backendPortValue ?? null,
      restartAttempt: this.restartAttempt,
      quitting: this.quitting,
      lifecyclePath: this.lifecyclePath ?? null,
      testHooks: process.env.VIOLETTE_TEST_HOOKS === "1",
    };
  }

  protected get restartDelayMs(): number {
    const raw = Number(process.env.VIOLETTE_RESTART_DELAY_MS ?? 1200);
    return Number.isFinite(raw) && raw >= 0 ? raw : 1200;
  }

  protected prepareLifecycle(): void {
    const dir = process.env.VIOLETTE_STATE_DIR ?? path.join(app.getPath("userData"), "violette");
    fs.mkdirSync(dir, { recursive: true });
    this.lifecyclePath =
      process.env.VIOLETTE_LIFECYCLE_LOG ?? path.join(dir, "lifecycle.jsonl");
    if (!process.env.VIOLETTE_STATE_DIR) process.env.VIOLETTE_STATE_DIR = dir;
    if (!process.env.VIOLETTE_LIFECYCLE_LOG) process.env.VIOLETTE_LIFECYCLE_LOG = this.lifecyclePath;
    if (!process.env.VIOLETTE_BACKEND_LOG) {
      process.env.VIOLETTE_BACKEND_LOG = path.join(dir, "backend.log");
    }
  }

  protected logLifecycle(event: string, fields: Record<string, unknown> = {}): void {
    const record: LifecycleRecord = { at: new Date().toISOString(), event, ...fields };
    const line = `${JSON.stringify(record)}\n`;
    try {
      if (this.lifecyclePath) fs.appendFileSync(this.lifecyclePath, line, "utf8");
    } catch {
      // Lifecycle logging must never affect application behavior.
    }
    console.info(`[violette-lifecycle] ${line.trim()}`);
  }
}

function readFlag(argv: ReadonlyArray<string>, name: string): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === name) {
      const next = argv[index + 1];
      return next && !next.startsWith("--") ? next : undefined;
    }
    if (value.startsWith(`${name}=`)) return value.slice(name.length + 1);
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
