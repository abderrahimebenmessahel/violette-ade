import { injectable } from 'inversify';
import { backendGlobal } from '@theia/core/lib/node/backend-global';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GateRuntimeEngine } from '../common/engine';
import { TaskEventJournal } from '../common/journal';
import {
    ApprovalDecision,
    GateInfo,
    GateRuntimeClient,
    GateRuntimeService,
    NativeProbeResult,
    PtyProbeResult,
    RuntimeEvent,
    TaskBacklog,
    TaskId,
    TaskSummary
} from '../common/protocol';
import { collectNativeProbe } from './native-probe';
import { runPtyProbe } from './pty-probe';

/**
 * Backend singleton. It owns the journal-backed engine and a set of
 * per-connection sessions. There is deliberately no single mutable "client"
 * field: every RPC connection gets its own subscription set and delivery
 * target, so two windows cannot overwrite each other.
 */
@injectable()
export class GateRuntimeServer {

    readonly engine: GateRuntimeEngine;
    readonly journalPath: string;
    readonly bootId = randomUUID();
    readonly startedAt = Date.now();
    readonly selftest: boolean;
    readonly port: number;

    protected readonly sessions = new Set<GateConnectionSession>();
    protected readonly sampleRoot: string;
    protected journalPoll: ReturnType<typeof setInterval> | undefined;

    constructor() {
        this.journalPath = resolveJournalPath();
        this.selftest = process.env.VIOLETTE_GATE_SELFTEST === '1';
        this.port = Number(process.env.VIOLETTE_GATE_PORT ?? process.env.PORT ?? 0);
        this.sampleRoot = resolveSampleRoot();
        this.engine = new GateRuntimeEngine({
            journal: new TaskEventJournal(this.journalPath)
        });
        this.engine.setListener(event => this.deliver(event));
        // A runtime-side writer may append while this backend is alive (not
        // only while it is down). Merge those events into the in-memory
        // records so `subscribe()` never hides durable journal rows.
        this.journalPoll = setInterval(() => {
            try {
                const applied = this.engine.refreshFromJournal();
                if (applied > 0) {
                    logBackend(`[gate-runtime] journal-refresh applied=${applied} pid=${process.pid}`);
                }
            } catch (error) {
                logBackend(`[gate-runtime] journal-refresh failed: ${errorMessage(error)}`);
            }
        }, 750);
        this.journalPoll.unref?.();
        const addressPromise = backendGlobal.serverAddress;
        if (addressPromise) {
            void addressPromise.then(address => {
                logBackend(`[gate-runtime] backend-ready pid=${process.pid} port=${address?.port ?? 'unknown'} bootId=${this.bootId} journal=${this.journalPath} sessions=${this.sessions.size}`);
            }).catch(() => {
                logBackend(`[gate-runtime] backend-ready pid=${process.pid} port=unknown bootId=${this.bootId} journal=${this.journalPath}`);
            });
        } else {
            logBackend(`[gate-runtime] backend-ready pid=${process.pid} port=unknown bootId=${this.bootId} journal=${this.journalPath}`);
        }
    }

    createSession(client: GateRuntimeClient): GateConnectionSession {
        const session = new GateConnectionSession(this, client);
        this.sessions.add(session);
        logBackend(`[gate-runtime] session-open sessions=${this.sessions.size} pid=${process.pid}`);
        try {
            const closeEvent = (client as GateRuntimeClient & {
                onDidCloseConnection?: (listener: () => void) => { dispose(): void };
            }).onDidCloseConnection;
            const disposable = closeEvent?.(() => this.removeSession(session));
            if (disposable) {
                session.setCloseDisposable(disposable);
            }
        } catch (error) {
            console.warn('[gate-runtime] could not attach close listener:', error);
        }
        return session;
    }

    removeSession(session: GateConnectionSession): void {
        this.sessions.delete(session);
        session.close();
        logBackend(`[gate-runtime] session-close sessions=${this.sessions.size} pid=${process.pid}`);
    }

    get sessionCount(): number {
        return this.sessions.size;
    }

    getSampleFiles(): { original: string; proposed: string } {
        const original = path.join(this.sampleRoot, 'src', 'greeter.ts');
        const proposed = path.join(this.sampleRoot, 'src', 'greeter.proposed.ts');
        for (const file of [original, proposed]) {
            if (!fs.existsSync(file)) {
                throw new Error(`Sample workspace file is missing: ${file}`);
            }
        }
        return {
            original: pathToFileURL(original).toString(),
            proposed: pathToFileURL(proposed).toString()
        };
    }

    async getGateInfo(): Promise<GateInfo> {
        let port = this.port;
        try {
            const address = await backendGlobal.serverAddress;
            if (address?.port) {
                port = address.port;
            }
        } catch {
            // Fall back to the configured/env port.
        }
        return {
            serverPid: process.pid,
            bootId: this.bootId,
            startedAt: this.startedAt,
            journalPath: this.journalPath,
            journalEvents: new TaskEventJournal(this.journalPath).count(),
            port,
            selftest: this.selftest,
            versions: {
                node: process.versions.node,
                electron: process.versions.electron,
                modules: process.versions.modules,
                napi: process.versions.napi,
                v8: process.versions.v8,
                platform: process.platform,
                arch: process.arch
            }
        };
    }

    getNativeInfo(): Promise<NativeProbeResult> {
        return collectNativeProbe();
    }

    runPtyProbe(): Promise<PtyProbeResult> {
        return runPtyProbe();
    }

    writeGateResult(result: unknown): string {
        const target = process.env.VIOLETTE_GATE_RESULT;
        if (!target) {
            throw new Error('VIOLETTE_GATE_RESULT is not set; this hook is test-only.');
        }
        const absolute = path.resolve(target);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, `${JSON.stringify(result, undefined, 2)}\n`, 'utf8');
        return absolute;
    }

    writeGateArtifact(name: string, result: unknown): string {
        const directory = process.env.VIOLETTE_GATE_ARTIFACT_DIR;
        if (!directory) {
            throw new Error('VIOLETTE_GATE_ARTIFACT_DIR is not set; this hook is test-only.');
        }
        const safe = name.replace(/[^A-Za-z0-9._-]/g, '_');
        const absolute = path.join(path.resolve(directory), safe.endsWith('.json') ? safe : `${safe}.json`);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, `${JSON.stringify(result, undefined, 2)}\n`, 'utf8');
        return absolute;
    }

    dispose(): void {
        if (this.journalPoll !== undefined) {
            clearInterval(this.journalPoll);
            this.journalPoll = undefined;
        }
        this.engine.dispose();
        this.sessions.clear();
    }

    protected deliver(event: RuntimeEvent): void {
        for (const session of [...this.sessions]) {
            if (session.wants(event.taskId)) {
                session.deliver(event);
            }
        }
    }
}

/**
 * One RPC connection. Subscription state is per-connection, so window A can
 * subscribe to alpha while window B subscribes to alpha and beta.
 */
export class GateConnectionSession implements GateRuntimeService {

    protected readonly subscriptions = new Set<TaskId>();
    protected closed = false;
    protected closeDisposable: { dispose(): void } | undefined;

    constructor(
        protected readonly server: GateRuntimeServer,
        protected readonly client: GateRuntimeClient
    ) { }

    setCloseDisposable(disposable: { dispose(): void }): void {
        this.closeDisposable = disposable;
    }

    async listTasks(): Promise<TaskSummary[]> {
        return this.server.engine.listTasks();
    }

    async subscribe(taskId: TaskId, afterSeq: number): Promise<TaskBacklog> {
        this.subscriptions.add(taskId);
        const backlog = this.server.engine.subscribe(taskId, afterSeq);
        logBackend(`[gate-runtime] subscribe task=${taskId} afterSeq=${afterSeq} replayed=${backlog.events.length} state=${backlog.state} lastSeq=${backlog.lastSeq} sessions=${this.server.sessionCount} pid=${process.pid}`);
        return backlog;
    }

    async startRun(taskId: TaskId): Promise<TaskBacklog> {
        this.subscriptions.add(taskId);
        return this.server.engine.startRun(taskId);
    }

    async cancelRun(taskId: TaskId): Promise<void> {
        this.subscriptions.add(taskId);
        this.server.engine.cancelRun(taskId);
    }

    async resolveApproval(taskId: TaskId, approvalId: string, decision: ApprovalDecision): Promise<void> {
        this.subscriptions.add(taskId);
        this.server.engine.resolveApproval(taskId, approvalId, decision);
    }

    async getSampleFiles(): Promise<{ original: string; proposed: string }> {
        return this.server.getSampleFiles();
    }

    async getGateInfo(): Promise<GateInfo> {
        return this.server.getGateInfo();
    }

    async getNativeInfo(): Promise<NativeProbeResult> {
        return this.server.getNativeInfo();
    }

    async runPtyProbe(): Promise<PtyProbeResult> {
        return this.server.runPtyProbe();
    }

    async writeGateResult(result: unknown): Promise<string> {
        return this.server.writeGateResult(result);
    }

    async writeGateArtifact(name: string, result: unknown): Promise<string> {
        return this.server.writeGateArtifact(name, result);
    }

    wants(taskId: TaskId): boolean {
        return !this.closed && this.subscriptions.has(taskId);
    }

    deliver(event: RuntimeEvent): void {
        if (this.closed) {
            return;
        }
        try {
            this.client.deliverEvent(event);
        } catch (error) {
            // A socket can drop between the RPC call and delivery. The event is
            // already durable in the journal; the next subscribe(afterSeq)
            // replays it.
            console.warn('[gate-runtime] session delivery failed:', error);
            this.server.removeSession(this);
        }
    }

    close(): void {
        this.closed = true;
        this.subscriptions.clear();
        try {
            this.closeDisposable?.dispose();
        } catch {
            // The connection may already have been closed by the channel.
        }
        this.closeDisposable = undefined;
    }
}

function resolveJournalPath(): string {
    const override = process.env.VIOLETTE_GATE_JOURNAL;
    if (override) {
        return path.resolve(override);
    }
    return path.resolve(process.cwd(), '.gate-data', 'events.jsonl');
}

/**
 * Dev/browser runs use the project cwd. The packaged app puts the sample
 * workspace in `resources/` so Monaco can read it through a real file URI.
 */
function resolveSampleRoot(): string {
    const override = process.env.VIOLETTE_ADE_SAMPLE_ROOT;
    if (override) {
        return path.resolve(override);
    }
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resources) {
        const packaged = path.join(resources, 'sample-workspace');
        if (fs.existsSync(packaged)) {
            return packaged;
        }
    }
    // The forked backend may not expose process.resourcesPath; the executable
    // still sits next to the resources directory in the packaged app.
    const besideExecutable = path.join(path.dirname(process.execPath), 'resources', 'sample-workspace');
    if (fs.existsSync(besideExecutable)) {
        return besideExecutable;
    }
    return path.resolve(process.cwd(), 'sample-workspace');
}

/**
 * Backend evidence log. Playwright owns the packaged app's stdout, so the
 * forked backend tees its own startup/subscription lines to a file the test
 * harness can read after the fact.
 */
function logBackend(message: string): void {
    console.info(message);
    const target = process.env.VIOLETTE_GATE_BACKEND_LOG;
    if (!target) {
        return;
    }
    try {
        fs.appendFileSync(path.resolve(target), `${new Date().toISOString()} ${message}\n`, 'utf8');
    } catch {
        // Evidence logging must not affect the runtime.
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
