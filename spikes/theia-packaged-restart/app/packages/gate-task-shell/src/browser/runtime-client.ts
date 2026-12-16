import { inject, injectable } from 'inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { RpcProxy } from '@theia/core/lib/common/messaging/proxy-factory';
import {
    RemoteConnectionProvider,
    ServiceConnectionProvider
} from '@theia/core/lib/browser/messaging/service-connection-provider';
import { WebSocketConnectionSource } from '@theia/core/lib/browser/messaging/ws-connection-source';
import { TaskEventAccumulator } from '../common/accumulator';
import { ConnectionTokenRefreshAdapter, TokenRefreshResult } from './token-refresh-adapter';
import {
    GATE_RUNTIME_PATH,
    GATE_TASKS,
    GateInfo,
    GateRuntimeClient,
    GateRuntimeService,
    NativeProbeResult,
    PtyProbeResult,
    RuntimeEvent,
    TaskId,
    TaskSummary
} from '../common/protocol';

export interface ReconnectSummary {
    readonly reason: 'transport';
    readonly at: number;
    readonly tasks: number;
    readonly replayedEvents: number;
    readonly duplicatesIgnored: number;
    readonly offlineRuntimeEvents: number;
    readonly fromSeqByTask: Record<string, number>;
}

export interface GateSnapshot {
    readonly online: boolean;
    readonly initialized: boolean;
    readonly activeTaskId: TaskId;
    readonly authMode: ConnectionTokenRefreshAdapter['mode'];
    readonly lastTokenRefresh: TokenRefreshResult | undefined;
    readonly lastError: string | undefined;
    readonly lastReconnect: ReconnectSummary | undefined;
    readonly tasks: ReadonlyArray<{
        readonly taskId: TaskId;
        readonly title: string;
        readonly state: string;
        readonly lastSeq: number;
        readonly events: ReadonlyArray<RuntimeEvent>;
        readonly counters: TaskEventAccumulator['counters'];
        readonly pendingApproval: TaskEventAccumulator['pendingApproval'];
    }>;
}

/**
 * Frontend runtime client.
 *
 * Uses the supported `RemoteConnectionProvider` / `ServiceConnectionProvider`
 * pair (the former `WebSocketConnectionProvider` is deprecated in 1.77.1).
 * There is no client-side "simulate disconnect": reconnection is driven only by
 * the real socket closing and reopening.
 */
@injectable()
export class TaskRuntimeClient implements GateRuntimeClient {

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    protected readonly accumulators = new Map<TaskId, TaskEventAccumulator>();
    protected readonly selectedTaskIds: TaskId[];
    protected readonly service: RpcProxy<GateRuntimeService>;
    protected readonly socketSource: WebSocketConnectionSource;
    protected readonly tokenRefresh: ConnectionTokenRefreshAdapter;

    protected activeTaskIdInternal: TaskId;
    protected initialized = false;
    protected initializePromise: Promise<void> | undefined;
    protected onlineInternal = false;
    protected lastErrorInternal: string | undefined;
    protected lastReconnectInternal: ReconnectSummary | undefined;
    protected lastTokenRefreshInternal: TokenRefreshResult | undefined;
    protected transportEverOpened = false;
    protected socketClosed = false;
    protected recoveryTimer: ReturnType<typeof setInterval> | undefined;
    /** Gate test control: hold the transport down after an explicit socket close. */
    protected transportHoldForTest = false;

    constructor(
        @inject(RemoteConnectionProvider) connection: ServiceConnectionProvider,
        @inject(WebSocketConnectionSource) socketSource: WebSocketConnectionSource,
        @inject(ConnectionTokenRefreshAdapter) tokenRefresh: ConnectionTokenRefreshAdapter
    ) {
        this.tokenRefresh = tokenRefresh;
        this.selectedTaskIds = readSelectedTaskIds();
        this.activeTaskIdInternal = this.selectedTaskIds[0] ?? GATE_TASKS[0].taskId;
        for (const task of GATE_TASKS) {
            if (this.selectedTaskIds.includes(task.taskId)) {
                this.accumulators.set(task.taskId, new TaskEventAccumulator(task.taskId, task.title));
            }
        }

        this.service = connection.createProxy<GateRuntimeService>(GATE_RUNTIME_PATH, this);
        this.socketSource = socketSource;

        // The proxy close event arrives after reconnect negotiation; the socket
        // close is the earliest reliable transport signal. It is a real network
        // event, not a client-side simulation.
        socketSource.onSocketDidClose(() => {
            this.socketClosed = true;
            if (this.onlineInternal) {
                this.onlineInternal = false;
                this.fireChange();
            }
            this.startTransportRecovery();
        });

        this.service.onDidOpenConnection(() => {
            const reconnected = this.transportEverOpened;
            this.transportEverOpened = true;
            this.socketClosed = false;
            this.onlineInternal = true;
            this.stopTransportRecovery();
            if (!this.initialized) {
                // A previous initialization may have failed while the backend
                // was still starting. Do not latch that failure for the page
                // lifetime: retry on this connection.
                void this.initialize().catch(error => {
                    console.error('[gate-runtime] initialization retry failed', error);
                });
            } else if (reconnected) {
                void this.resyncAll();
            }
            this.fireChange();
        });
        this.service.onDidCloseConnection(() => {
            this.onlineInternal = false;
            this.fireChange();
        });
    }

    get activeTaskId(): TaskId {
        return this.activeTaskIdInternal;
    }

    get tasks(): ReadonlyArray<{ taskId: TaskId; title: string }> {
        return GATE_TASKS.filter(task => this.accumulators.has(task.taskId));
    }

    get online(): boolean {
        return this.onlineInternal;
    }

    get lastError(): string | undefined {
        return this.lastErrorInternal;
    }

    get lastReconnect(): ReconnectSummary | undefined {
        return this.lastReconnectInternal;
    }

    getModel(taskId: string): TaskEventAccumulator | undefined {
        return this.accumulators.get(taskId);
    }

    setActiveTask(taskId: TaskId): void {
        if (this.accumulators.has(taskId)) {
            this.activeTaskIdInternal = taskId;
            this.fireChange();
        }
    }

    /** Backend push entry point. Called over RPC by the gate server. */
    readonly deliverEvent = (event: RuntimeEvent): void => {
        const model = this.accumulators.get(event.taskId);
        if (!model) {
            return;
        }
        if (model.apply(event, 'live') && event.kind === 'run-started') {
            model.title = event.title;
        }
        this.fireChange();
    };

    async initialize(): Promise<void> {
        if (this.initialized) {
            return;
        }
        if (this.initializePromise) {
            return this.initializePromise;
        }
        this.initializePromise = this.doInitialize();
        return this.initializePromise;
    }

    protected async doInitialize(): Promise<void> {
        try {
            const summaries = await this.withRetry(() => this.service.listTasks());
            for (const summary of summaries) {
                if (!this.accumulators.has(summary.taskId)) {
                    continue;
                }
                const model = this.ensureModel(summary);
                const backlog = await this.withRetry(() => this.service.subscribe(summary.taskId, 0));
                model.applyAll(backlog.events, 'replay');
                model.title = backlog.title;
                if (backlog.events.length === 0) {
                    model.state = backlog.state;
                }
            }
            // Initial load is not reconnect evidence: start counters at zero.
            for (const model of this.accumulators.values()) {
                model.resetCounters();
            }
            this.initialized = true;
            // A socket close can race the last RPC response. Do not report
            // online over a dead socket; the close handler already set false.
            this.onlineInternal = !this.socketClosed;
            this.lastErrorInternal = undefined;
        } catch (error) {
            // Allow a later connection to retry instead of returning a
            // permanently rejected promise.
            this.initializePromise = undefined;
            this.lastErrorInternal = `Initialization failed: ${errorMessage(error)}`;
            throw error;
        } finally {
            this.fireChange();
        }
    }

    async start(taskId: TaskId): Promise<void> {
        const model = this.accumulators.get(taskId);
        if (!model) {
            return;
        }
        try {
            const backlog = await this.service.startRun(taskId);
            model.title = backlog.title;
            // Live pushes may have arrived before the RPC response.
            const unseen = backlog.events.filter(event => event.seq > model.lastSeq);
            model.applyAll(unseen, 'replay');
            this.lastErrorInternal = undefined;
        } catch (error) {
            this.lastErrorInternal = `Start failed: ${errorMessage(error)}`;
            await this.refresh(taskId);
        } finally {
            this.fireChange();
        }
    }

    async cancel(taskId: TaskId): Promise<void> {
        try {
            await this.service.cancelRun(taskId);
            this.lastErrorInternal = undefined;
        } catch (error) {
            this.lastErrorInternal = `Cancel failed: ${errorMessage(error)}`;
        } finally {
            await this.refresh(taskId);
            this.fireChange();
        }
    }

    async resolveApproval(taskId: TaskId, approvalId: string, decision: 'approve' | 'deny'): Promise<void> {
        try {
            await this.service.resolveApproval(taskId, approvalId, decision);
            this.lastErrorInternal = undefined;
        } catch (error) {
            this.lastErrorInternal = `Approval failed: ${errorMessage(error)}`;
        } finally {
            await this.refresh(taskId);
            this.fireChange();
        }
    }

    async getSampleFiles(): Promise<{ original: string; proposed: string }> {
        return this.service.getSampleFiles();
    }

    async getGateInfo(): Promise<GateInfo> {
        return this.service.getGateInfo();
    }

    async getNativeInfo(): Promise<NativeProbeResult> {
        return this.service.getNativeInfo();
    }

    async runPtyProbe(): Promise<PtyProbeResult> {
        return this.service.runPtyProbe();
    }

    async writeGateResult(result: unknown): Promise<string> {
        return this.service.writeGateResult(result);
    }

    /**
     * Reconnect supervisor. Stock browser Theia rotates
     * `theia-connection-token` on every backend start, so a restarted backend
     * rejects the stale cookie with 403 until the page makes an HTTP request.
     * A full reload would recover but destroy the transcript and make
     * `afterSeq` replay meaningless.
     *
     * The token-specific work lives in the isolated
     * `ConnectionTokenRefreshAdapter`; this method only drives it while the
     * transport is down and never fakes a connection. In the packaged Electron
     * target the adapter is a no-op because the security token belongs to the
     * unchanged main process.
     */
    protected startTransportRecovery(): void {
        if (this.recoveryTimer !== undefined || typeof window === 'undefined') {
            return;
        }
        this.recoveryTimer = setInterval(() => {
            if (this.onlineInternal) {
                this.stopTransportRecovery();
                return;
            }
            void this.tokenRefresh.refresh().then(result => {
                this.lastTokenRefreshInternal = result;
                if (!result.refreshed || this.transportHoldForTest) {
                    return;
                }
                const socket = this.socketSource.socket;
                if (socket && !socket.connected) {
                    console.info(`[gate-runtime] token refresh (${result.reason}); asking socket.io to reconnect`);
                    socket.connect();
                }
            });
        }, 750);
    }

    protected stopTransportRecovery(): void {
        if (this.recoveryTimer !== undefined) {
            clearInterval(this.recoveryTimer);
            this.recoveryTimer = undefined;
        }
    }

    /** Gate diagnostics: the real socket state, not the application flag. */
    transportState(): Record<string, unknown> {        const socket = this.socketSource.socket as unknown as {
            connected?: boolean;
            disconnected?: boolean;
            id?: string;
            io?: { engine?: { readyState?: string } };
        } | undefined;
        return {
            online: this.onlineInternal,
            authMode: this.tokenRefresh.mode,
            lastTokenRefresh: this.lastTokenRefreshInternal,
            connected: socket?.connected,
            disconnected: socket?.disconnected,
            id: socket?.id,
            readyState: socket?.io?.engine?.readyState
        };
    }

    /**
     * Gate test control for packaged multi-window routing. This closes the
     * real socket (the backend observes the disconnect); it does not fake the
     * online flag. The automatic recovery loop is held until `restoreTransport`.
     */
    dropTransportForTest(): boolean {
        const socket = this.socketSource.socket;
        if (!socket) {
            return false;
        }
        this.transportHoldForTest = true;
        socket.disconnect();
        return true;
    }

    restoreTransportForTest(): void {
        this.transportHoldForTest = false;
        const socket = this.socketSource.socket;
        if (socket && !socket.connected) {
            socket.connect();
        }
    }

    snapshot(): GateSnapshot {
        return {
            online: this.onlineInternal,
            initialized: this.initialized,
            activeTaskId: this.activeTaskIdInternal,
            authMode: this.tokenRefresh.mode,
            lastTokenRefresh: this.lastTokenRefreshInternal,
            lastError: this.lastErrorInternal,
            lastReconnect: this.lastReconnectInternal,
            tasks: Array.from(this.accumulators.values()).map(model => ({
                taskId: model.taskId,
                title: model.title,
                state: model.state,
                lastSeq: model.lastSeq,
                events: [...model.events],
                counters: { ...model.counters },
                pendingApproval: model.pendingApproval
            }))
        };
    }

    protected async resyncAll(): Promise<void> {
        let replayed = 0;
        let duplicates = 0;
        let offlineRuntimeEvents = 0;
        const fromSeqByTask: Record<string, number> = {};
        try {
            for (const [taskId, model] of this.accumulators) {
                const before = model.lastSeq;
                fromSeqByTask[taskId] = before;
                const replayedBefore = model.counters.replayed;
                const duplicatesBefore = model.counters.duplicatesIgnored;
                const offlineBefore = model.counters.offlineRuntimeReplayed;
                const backlog = await this.withRetry(
                    () => this.service.subscribe(taskId, before),
                    3
                );
                model.applyAll(backlog.events, 'replay');
                replayed += model.counters.replayed - replayedBefore;
                duplicates += model.counters.duplicatesIgnored - duplicatesBefore;
                offlineRuntimeEvents += model.counters.offlineRuntimeReplayed - offlineBefore;
                model.title = backlog.title;
            }
            this.lastReconnectInternal = {
                reason: 'transport',
                at: Date.now(),
                tasks: this.accumulators.size,
                replayedEvents: replayed,
                duplicatesIgnored: duplicates,
                offlineRuntimeEvents,
                fromSeqByTask
            };
            this.lastErrorInternal = undefined;
        } catch (error) {
            this.lastErrorInternal = `Reconnect failed: ${errorMessage(error)}`;
        } finally {
            this.fireChange();
        }
    }

    protected async refresh(taskId: TaskId): Promise<void> {
        const model = this.accumulators.get(taskId);
        if (!model) {
            return;
        }
        try {
            const backlog = await this.service.subscribe(taskId, model.lastSeq);
            model.applyAll(backlog.events, 'replay');
            model.title = backlog.title;
        } catch {
            // A live push is usually sufficient; reconnect resync handles the rest.
        }
    }

    protected ensureModel(summary: TaskSummary): TaskEventAccumulator {
        let model = this.accumulators.get(summary.taskId);
        if (!model) {
            model = new TaskEventAccumulator(summary.taskId, summary.title);
            this.accumulators.set(summary.taskId, model);
        }
        model.title = summary.title;
        return model;
    }

    protected async withRetry<T>(operation: () => Promise<T>, attempts = 20): Promise<T> {
        let lastError: unknown;
        for (let i = 0; i < attempts; i++) {
            try {
                return await operation();
            } catch (error) {
                lastError = error;
                await delay(150);
            }
        }
        throw lastError ?? new Error('Theia backend did not become available.');
    }

    protected fireChange(): void {
        this.onDidChangeEmitter.fire(undefined);
    }

    dispose(): void {
        this.stopTransportRecovery();
        this.initializePromise = undefined;
    }
}

function readSelectedTaskIds(): TaskId[] {
    const fallback = GATE_TASKS.map(task => task.taskId);
    if (typeof window === 'undefined') {
        return fallback;
    }
    const requested = new URLSearchParams(window.location.search).get('gateTasks');
    if (!requested) {
        return fallback;
    }
    const known = new Set(fallback);
    const selected = requested.split(',')
        .map(value => value.trim())
        .filter(value => known.has(value));
    return selected.length === 0 ? fallback : selected;
}

function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}
