/**
 * Packaged backend supervisor.
 *
 * Theia's stock Electron main forks the backend exactly once:
 *
 *   @theia/core/lib/electron-main/electron-main-application.ts
 *     startBackend() -> fork(THEIA_BACKEND_MAIN_PATH, argv, env)
 *
 * It resolves the random port from the child's IPC message and never watches
 * the child again. If the backend dies, the renderer windows keep a dead
 * `?port=` and there is no process to restart. This subclass keeps the same
 * fork contract and adds:
 *
 *  - a stable port: the initial child may bind port 0 (Electron default), the
 *    learned port is stored and passed as `--port <port>` on every restart, so
 *    existing windows still address the same origin;
 *  - loss detection and bounded restart with backoff;
 *  - a JSONL lifecycle log for evidence (backend pid, exit, restart, quit);
 *  - `--gate-keep-alive`: keep the process alive when the last window closes,
 *    so a second instance can reopen a window against the same backend;
 *  - `--gate-tasks=<ids>`: open a window whose frontend scopes its RPC
 *    subscriptions to those tasks (packaged multi-window routing test).
 *
 * The Electron security token is intentionally reused. It is a constant of the
 * main process (`ElectronSecurityToken` in electron-main-application-module)
 * passed to the backend through the fork environment. A restarted child gets
 * the same token, and the already-installed localhost header hook keeps adding
 * it. This is the packaged-mode divergence from the browser target, where
 * `theia-connection-token` is regenerated per backend start.
 */
import { injectable } from 'inversify';
import { app, BrowserWindow, Event as ElectronEvent } from 'electron';
import { ChildProcess, ForkOptions, fork, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    ElectronMainApplication,
    ElectronMainCommandOptions
} from '@theia/core/lib/electron-main/electron-main-application';
import { FrontendApplicationConfig } from '@theia/application-package/lib/application-props';
import { DEFAULT_WINDOW_HASH } from '@theia/core/lib/common/window';

interface LifecycleRecord {
    readonly at: string;
    readonly event: string;
    readonly [key: string]: unknown;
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
    protected runDir: string | undefined;

    async start(config: FrontendApplicationConfig): Promise<void> {
        this.prepareRuntimeDirectory();
        app.on('before-quit', () => {
            this.quitting = true;
            this.clearRestartTimer();
        });
        this.logLifecycle('electron-main-start', {
            pid: process.pid,
            electron: process.versions.electron,
            node: process.versions.node,
            execPath: process.execPath,
            argv: process.argv,
            keepAlive: this.isKeepAlive(),
            restartDelayMs: this.restartDelayMs
        });
        await super.start(config);
    }

    /**
     * The only call site is `ElectronMainApplication.start()`. Replacing this
     * method is the supported extension point documented on the base class.
     */
    protected async startBackend(): Promise<number> {
        // Keep the base class's side effect: the forked backend must know it is
        // serving an Electron frontend, otherwise Theia's Electron defaults
        // (including DEFAULT_PORT=0) are not selected.
        process.env.THEIA_ELECTRON_VERSION = process.versions.electron;
        if (process.argv.includes('--no-cluster')) {
            // In-process backends cannot be killed or restarted independently.
            // The gate builds and tests the forked path only.
            this.logLifecycle('backend-in-process-unsupported', { argv: process.argv });
            return super.startBackend();
        }
        let lastError: unknown;
        for (let attempt = 1; attempt <= 5; attempt++) {
            if (this.quitting) {
                throw new Error('Supervisor is shutting down.');
            }
            try {
                const port = await this.spawnBackend(attempt === 1 ? undefined : this.backendPortValue);
                this.backendPortValue = port;
                this.restartAttempt = 0;
                return port;
            } catch (error) {
                lastError = error;
                this.logLifecycle('backend-start-failed', {
                    attempt,
                    error: errorMessage(error)
                });
                if (this.quitting) {
                    throw error;
                }
                await delay(400 * attempt);
            }
        }
        throw lastError ?? new Error('Theia backend did not start.');
    }

    protected spawnBackend(portOverride: number | undefined): Promise<number> {
        const readinessTimeoutMs = Number(process.env.VIOLETTE_GATE_BACKEND_READY_TIMEOUT_MS ?? 60_000);
        return new Promise<number>((resolve, reject) => {
            this.getForkOptions().then((forkOptions: ForkOptions) => {
                if (this.quitting) {
                    reject(new Error('Supervisor is shutting down.'));
                    return;
                }
                const argv = [...this.processArgv.getProcessArgvWithoutBin()];
                if (portOverride !== undefined) {
                    argv.push('--port', String(portOverride));
                }
                const child = fork(this.globals.THEIA_BACKEND_MAIN_PATH, argv, forkOptions);
                this.backendProcess = child;
                this.backendPidValue = child.pid;
                this.logLifecycle('backend-spawn', {
                    pid: child.pid,
                    portOverride: portOverride ?? null,
                    argv
                });

                if (this.quitting) {
                    this.killChild(child, 'quit-race');
                    this.backendProcess = undefined;
                    this.backendPidValue = undefined;
                    reject(new Error('Supervisor is shutting down.'));
                    return;
                }

                let settled = false;
                let ready = false;
                let readinessTimer: ReturnType<typeof setTimeout> | undefined;
                const settle = (): boolean => {
                    if (settled) {
                        return false;
                    }
                    settled = true;
                    if (readinessTimer !== undefined) {
                        clearTimeout(readinessTimer);
                        readinessTimer = undefined;
                    }
                    child.off('message', onMessage);
                    return true;
                };
                const onMessage = (message: unknown): void => {
                    if (settled || !message || typeof message !== 'object') {
                        return;
                    }
                    const port = (message as { port?: unknown }).port;
                    if (typeof port !== 'number') {
                        return;
                    }
                    ready = true;
                    settle();
                    this.logLifecycle('backend-ready', { pid: child.pid, port });
                    resolve(port);
                };
                readinessTimer = setTimeout(() => {
                    if (!settle()) {
                        return;
                    }
                    this.logLifecycle('backend-ready-timeout', {
                        pid: child.pid,
                        timeoutMs: readinessTimeoutMs
                    });
                    this.killChild(child, 'ready-timeout');
                    reject(new Error(`Backend did not report a port within ${readinessTimeoutMs} ms.`));
                }, Math.max(1000, readinessTimeoutMs));
                if (typeof readinessTimer.unref === 'function') {
                    readinessTimer.unref();
                }
                child.on('message', onMessage);
                child.once('error', error => {
                    if (settle()) {
                        reject(error);
                    }
                });
                child.once('exit', (code, signal) => {
                    if (settle()) {
                        reject(new Error(`Backend exited before ready (code=${code}, signal=${signal}).`));
                        return;
                    }
                    if (ready) {
                        this.onBackendExit(child, code, signal);
                    }
                });
            }).catch(reject);
        });
    }

    protected onBackendExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
        if (this.backendProcess !== child) {
            this.logLifecycle('backend-exit-stale', { pid: child.pid, code, signal });
            return;
        }
        this.backendProcess = undefined;
        this.backendPidValue = undefined;
        this.logLifecycle('backend-exit', {
            pid: child.pid,
            code,
            signal,
            quitting: this.quitting,
            willRestart: !this.quitting
        });
        if (this.quitting) {
            return;
        }
        this.restartAttempt++;
        this.scheduleRestart(this.restartDelayMs, this.restartAttempt);
    }

    protected scheduleRestart(delayMs: number, attempt: number): void {
        this.clearRestartTimer();
        this.restartAttempt = attempt;
        this.restartTimer = setTimeout(async () => {
            this.restartTimer = undefined;
            if (this.quitting) {
                return;
            }
            try {
                const port = await this.spawnBackend(this.backendPortValue);
                if (this.quitting) {
                    return;
                }
                this.backendPortValue = port;
                this.logLifecycle('backend-restarted', {
                    pid: this.backendPidValue,
                    port,
                    attempt
                });
                this.restartAttempt = 0;
            } catch (error) {
                const nextDelay = Math.min(5000, Math.max(250, delayMs) * 2);
                this.logLifecycle('backend-restart-failed', {
                    attempt,
                    error: errorMessage(error),
                    nextDelayMs: nextDelay
                });
                if (!this.quitting && attempt < 10) {
                    this.scheduleRestart(nextDelay, attempt + 1);
                }
            }
        }, Math.max(0, delayMs));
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
        const child = this.backendProcess;
        this.killChild(child, 'app-quit');
        super.onWillQuit(event);
    }

    protected killChild(child: ChildProcess | undefined, reason: string): void {
        if (!child?.pid) {
            return;
        }
        this.logLifecycle('backend-kill', { pid: child.pid, reason });
        try {
            if (process.platform === 'win32') {
                const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
                if (result.status !== 0) {
                    // The child may have exited between the check and taskkill.
                    try {
                        process.kill(child.pid);
                    } catch {
                        // Ignore ESRCH.
                    }
                }
            } else {
                process.kill(child.pid);
            }
        } catch (error) {
            this.logLifecycle('app-quit-backend-kill-failed', { pid: child.pid, error: errorMessage(error) });
        }
    }

    protected onWindowAllClosed(event: ElectronEvent): void {
        if (this.isKeepAlive()) {
            this.logLifecycle('all-windows-closed-keep-alive', {
                windowCount: BrowserWindow.getAllWindows().length
            });
            return;
        }
        this.logLifecycle('all-windows-closed-quit', {
            windowCount: BrowserWindow.getAllWindows().length
        });
        super.onWindowAllClosed(event);
    }

    protected async onSecondInstance(
        event: ElectronEvent,
        argv: string[],
        cwd: string,
        originalArgv: string[]
    ): Promise<void> {
        const tasks = readFlag(originalArgv, '--gate-tasks');
        if (tasks) {
            this.logLifecycle('second-instance-open-task-window', { tasks, originalArgv });
            await this.openTaskWindow(tasks);
            return;
        }
        this.logLifecycle('second-instance-default', { originalArgv });
        return super.onSecondInstance(event, argv, cwd, originalArgv);
    }

    protected async handleMainCommand(options: ElectronMainCommandOptions): Promise<void> {
        // A forwarded second-instance launch must keep Theia's normal routing
        // (file/workspace/claimed launch). Only the cold-start path is
        // intercepted for the gate's task-scoped window.
        const tasks = options.secondInstance ? undefined : readFlag(process.argv, '--gate-tasks');
        if (tasks) {
            this.logLifecycle('cold-start-open-task-window', { tasks, argv: process.argv });
            await this.openTaskWindow(tasks);
            return;
        }
        return super.handleMainCommand(options);
    }

    /**
     * Open an additional workbench window scoped to the given task ids. The
     * normal Theia path opens one window per launch; the routing gate needs a
     * second concurrent window that only sees its own task subscriptions.
     */
    async openTaskWindow(tasks: string): Promise<BrowserWindow> {
        const port = this.backendPortValue ?? await this.backendPort;
        const options = await this.getLastWindowOptions();
        const window = await this.createWindow(options);
        const uri = await this.createWindowUri({ port: String(port), gateTasks: tasks });
        await window.loadURL(uri.withFragment(DEFAULT_WINDOW_HASH).toString(true));
        this.logLifecycle('task-window-opened', { tasks, port, webContentsId: window.webContents.id });
        return window;
    }

    getBackendSupervisorState(): Record<string, unknown> {
        return {
            backendPid: this.backendPidValue ?? null,
            backendPort: this.backendPortValue ?? null,
            restartAttempt: this.restartAttempt,
            quitting: this.quitting,
            lifecyclePath: this.lifecyclePath ?? null,
            keepAlive: this.isKeepAlive(),
            restartDelayMs: this.restartDelayMs
        };
    }

    protected get restartDelayMs(): number {
        const raw = Number(process.env.VIOLETTE_GATE_RESTART_DELAY_MS ?? 1500);
        return Number.isFinite(raw) && raw >= 0 ? raw : 1500;
    }

    protected isKeepAlive(): boolean {
        return process.argv.includes('--gate-keep-alive') || process.env.VIOLETTE_GATE_KEEP_ALIVE === '1';
    }

    protected prepareRuntimeDirectory(): void {
        this.runDir = process.env.VIOLETTE_GATE_RUN_DIR
            ?? path.join(app.getPath('userData'), 'gate-runtime');
        fs.mkdirSync(this.runDir, { recursive: true });
        this.lifecyclePath = path.join(this.runDir, 'lifecycle.jsonl');
        if (!process.env.VIOLETTE_GATE_JOURNAL) {
            process.env.VIOLETTE_GATE_JOURNAL = path.join(this.runDir, 'events.jsonl');
        }
        if (!process.env.VIOLETTE_GATE_ARTIFACT_DIR) {
            process.env.VIOLETTE_GATE_ARTIFACT_DIR = this.runDir;
        }
        if (!process.env.VIOLETTE_GATE_BACKEND_LOG) {
            process.env.VIOLETTE_GATE_BACKEND_LOG = path.join(this.runDir, 'backend.log');
        }
    }

    protected logLifecycle(event: string, fields: Record<string, unknown> = {}): void {
        const record: LifecycleRecord = {
            at: new Date().toISOString(),
            event,
            ...fields
        };
        const line = `${JSON.stringify(record)}\n`;
        try {
            if (this.lifecyclePath) {
                fs.appendFileSync(this.lifecyclePath, line, 'utf8');
            }
        } catch {
            // Lifecycle logging must never affect application behavior.
        }
        console.info(`[gate-lifecycle] ${line.trim()}`);
    }
}

function readFlag(argv: ReadonlyArray<string>, name: string): string | undefined {
    for (let index = 0; index < argv.length; index++) {
        const value = argv[index];
        if (value === name) {
            const next = argv[index + 1];
            return next && !next.startsWith('--') ? next : undefined;
        }
        if (value.startsWith(`${name}=`)) {
            return value.slice(name.length + 1);
        }
    }
    return undefined;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}
