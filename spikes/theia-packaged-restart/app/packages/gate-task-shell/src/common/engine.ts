import { reduceState } from './accumulator';
import { TaskEventJournal } from './journal';
import {
    ApprovalDecision,
    ApprovalRequestedEvent,
    ApprovalResolvedEvent,
    GATE_TASKS,
    MessageEvent,
    RunFinishedEvent,
    RunInterruptedEvent,
    RunStartedEvent,
    RuntimeEvent,
    RunState,
    TaskBacklog,
    TaskId,
    TaskSummary
} from './protocol';

export type GateRuntimeListener = (event: RuntimeEvent) => void;

type RuntimeEventDraft =
    | Omit<RunStartedEvent, 'eventId' | 'seq' | 'taskId' | 'at'>
    | Omit<MessageEvent, 'eventId' | 'seq' | 'taskId' | 'at'>
    | Omit<ApprovalRequestedEvent, 'eventId' | 'seq' | 'taskId' | 'at'>
    | Omit<ApprovalResolvedEvent, 'eventId' | 'seq' | 'taskId' | 'at'>
    | Omit<RunInterruptedEvent, 'eventId' | 'seq' | 'taskId' | 'at'>
    | Omit<RunFinishedEvent, 'eventId' | 'seq' | 'taskId' | 'at'>;

export interface GateRuntimeEngineOptions {
    readonly journal: TaskEventJournal;
    /** Base delay between scripted steps. Tests use a few milliseconds. */
    readonly stepDelayMs?: number;
    /** Emit `run-interrupted` for runs that were active when the process died. */
    readonly reconcileOnLoad?: boolean;
    readonly now?: () => number;
}

interface MessageStep {
    readonly type: 'message';
    readonly text: string;
    readonly delayMs?: number;
}

interface ApprovalStep {
    readonly type: 'approval';
    readonly approvalId: string;
    readonly title: string;
    readonly detail: string;
    readonly delayMs?: number;
}

interface SettleStep {
    readonly type: 'settle';
    readonly state: 'completed';
    readonly delayMs?: number;
}

type ScriptStep = MessageStep | ApprovalStep | SettleStep;

interface TaskRecord {
    readonly taskId: TaskId;
    title: string;
    readonly script: ReadonlyArray<ScriptStep>;
    state: RunState;
    seq: number;
    events: RuntimeEvent[];
    cursor: number;
    timer: ReturnType<typeof setTimeout> | undefined;
    pendingApprovalId: string | undefined;
}

const ALPHA_SCRIPT: ReadonlyArray<ScriptStep> = [
    { type: 'message', text: 'Scanning the sample workspace for greeting code.' },
    { type: 'message', text: 'Found sample-workspace/src/greeter.ts (9 lines).' },
    { type: 'message', text: 'Preparing a safe, single-file refactor proposal.' },
    {
        type: 'approval',
        approvalId: 'alpha-approval-1',
        title: 'Apply refactor to greeter.ts',
        detail: 'Replace string concatenation in greet() with a template literal. No behavior change.',
        delayMs: 250
    },
    { type: 'message', text: 'Approval granted. Applying the staged change.' },
    { type: 'message', text: 'Change staged at sample-workspace/src/greeter.proposed.ts.' },
    { type: 'settle', state: 'completed' }
];

const BETA_SCRIPT: ReadonlyArray<ScriptStep> = [
    { type: 'message', text: 'Collecting recent commits for the release notes.' },
    { type: 'message', text: 'Grouping 4 commits into Features, Fixes and Chores.' },
    { type: 'message', text: 'Drafting release notes for the next milestone.' },
    { type: 'message', text: 'Draft ready: 3 sections, 4 entries.' },
    { type: 'settle', state: 'completed' }
];

/**
 * Deterministic in-memory task runtime backed by a durable JSONL journal.
 *
 * - `seq` is monotonic per task for the journal lifetime.
 * - The journal is appended before an event is pushed or acknowledged.
 * - A backend restart loads the journal; an active run is reconciled with a
 *   `run-interrupted` event instead of being silently resumed.
 */
export class GateRuntimeEngine {

    protected readonly records = new Map<TaskId, TaskRecord>();
    protected readonly journal: TaskEventJournal;
    protected readonly stepDelayMs: number;
    protected readonly now: () => number;
    protected listener: GateRuntimeListener | undefined;
    protected disposed = false;

    constructor(options: GateRuntimeEngineOptions) {
        this.journal = options.journal;
        this.stepDelayMs = Math.max(0, options.stepDelayMs ?? 150);
        this.now = options.now ?? (() => Date.now());

        const scripts: Record<TaskId, ReadonlyArray<ScriptStep>> = {
            alpha: ALPHA_SCRIPT,
            beta: BETA_SCRIPT
        };
        for (const definition of GATE_TASKS) {
            this.records.set(definition.taskId, {
                taskId: definition.taskId,
                title: definition.title,
                script: scripts[definition.taskId] ?? [],
                state: 'idle',
                seq: 0,
                events: [],
                cursor: 0,
                timer: undefined,
                pendingApprovalId: undefined
            });
        }
        this.restoreFromJournal();
        if (options.reconcileOnLoad !== false) {
            this.reconcileInterruptedRuns();
        }
    }

    setListener(listener: GateRuntimeListener | undefined): void {
        this.listener = listener;
    }

    listTasks(): TaskSummary[] {
        return Array.from(this.records.values()).map(record => this.toSummary(record));
    }

    subscribe(taskId: TaskId, afterSeq: number): TaskBacklog {
        const record = this.requireRecord(taskId);
        const from = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0;
        return {
            ...this.toSummary(record),
            events: record.events.filter(event => event.seq > from)
        };
    }

    startRun(taskId: TaskId): TaskBacklog {
        const record = this.requireRecord(taskId);
        if (record.state === 'running' || record.state === 'waiting-approval') {
            throw new Error(`Task '${taskId}' is already running (state: ${record.state}).`);
        }
        this.clearTimer(record);
        record.cursor = 0;
        record.pendingApprovalId = undefined;
        record.state = 'running';
        this.emit(record, { kind: 'run-started', title: record.title });
        this.scheduleNext(record);
        return this.subscribe(taskId, 0);
    }

    cancelRun(taskId: TaskId): void {
        const record = this.requireRecord(taskId);
        if (record.state !== 'running' && record.state !== 'waiting-approval') {
            return;
        }
        this.clearTimer(record);
        record.pendingApprovalId = undefined;
        this.emit(record, { kind: 'run-finished', state: 'cancelled' });
    }

    resolveApproval(taskId: TaskId, approvalId: string, decision: ApprovalDecision): void {
        const record = this.requireRecord(taskId);
        if (record.pendingApprovalId !== approvalId) {
            throw new Error(`No pending approval '${approvalId}' for task '${taskId}'.`);
        }
        record.pendingApprovalId = undefined;
        this.emit(record, { kind: 'approval-resolved', approvalId, decision });
        if (decision === 'deny') {
            this.clearTimer(record);
            this.emit(record, { kind: 'run-finished', state: 'denied' });
            return;
        }
        this.scheduleNext(record);
    }

    dispose(): void {
        this.disposed = true;
        for (const record of this.records.values()) {
            this.clearTimer(record);
        }
    }

    /**
     * Merge events another writer appended to the journal after this engine
     * loaded it. `subscribe()` serves the in-memory record, so without this a
     * runtime-side append that lands after backend boot would be invisible
     * until the next process restart. The journal is authoritative.
     *
     * @returns the number of newly applied events.
     */
    refreshFromJournal(): number {
        if (this.disposed) {
            return 0;
        }
        const loaded = this.journal.load();
        let applied = 0;
        for (const [taskId, events] of loaded.eventsByTask) {
            const record = this.records.get(taskId);
            if (!record) {
                continue;
            }
            for (const event of events) {
                if (event.seq <= record.seq) {
                    continue;
                }
                record.events.push(event);
                record.seq = event.seq;
                if (event.kind === 'run-started') {
                    record.title = event.title;
                }
                record.state = reduceState(record.state, event);
                applied++;
                try {
                    this.listener?.(event);
                } catch (error) {
                    console.error('[gate-runtime] journal refresh listener failed:', error);
                }
            }
        }
        return applied;
    }

    protected restoreFromJournal(): void {
        const loaded = this.journal.load();
        for (const [taskId, events] of loaded.eventsByTask) {
            const record = this.records.get(taskId);
            if (!record) {
                continue;
            }
            record.events = events;
            record.seq = events.length === 0 ? 0 : events[events.length - 1].seq;
            let state: RunState = 'idle';
            for (const event of events) {
                state = reduceState(state, event);
                if (event.kind === 'run-started') {
                    record.title = event.title;
                }
            }
            record.state = state;
        }
    }

    /**
     * A process restart cannot resume a timer, pending model call or tool call.
     * Record that fact durably instead of presenting the run as still active.
     */
    protected reconcileInterruptedRuns(): void {
        for (const record of this.records.values()) {
            if (record.state === 'running' || record.state === 'waiting-approval') {
                const previousState = record.state;
                this.emit(record, {
                    kind: 'run-interrupted',
                    reason: 'backend-restart',
                    previousState
                });
            }
        }
    }

    protected scheduleNext(record: TaskRecord): void {
        if (this.disposed) {
            return;
        }
        this.clearTimer(record);
        const step = record.script[record.cursor];
        if (!step) {
            this.emit(record, { kind: 'run-finished', state: 'completed' });
            return;
        }
        const delay = step.delayMs ?? this.stepDelayMs;
        record.timer = setTimeout(() => {
            record.timer = undefined;
            this.runStep(record);
        }, delay);
    }

    protected runStep(record: TaskRecord): void {
        if (this.disposed) {
            return;
        }
        const step = record.script[record.cursor];
        if (!step) {
            this.emit(record, { kind: 'run-finished', state: 'completed' });
            return;
        }
        record.cursor++;
        switch (step.type) {
            case 'message':
                this.emit(record, { kind: 'message', role: 'agent', text: step.text, origin: 'backend' });
                this.scheduleNext(record);
                return;
            case 'approval':
                record.pendingApprovalId = step.approvalId;
                this.emit(record, {
                    kind: 'approval-requested',
                    approvalId: step.approvalId,
                    title: step.title,
                    detail: step.detail
                });
                return;
            case 'settle':
                this.emit(record, { kind: 'run-finished', state: step.state });
                return;
        }
    }

    protected emit(record: TaskRecord, draft: RuntimeEventDraft): void {
        const seq = record.seq + 1;
        const event = {
            ...draft,
            eventId: `${record.taskId}#${seq}`,
            seq,
            taskId: record.taskId,
            at: this.now()
        } as RuntimeEvent;

        // Durable before visible: a reconnect can always recover this event.
        this.journal.append(event);

        record.events.push(event);
        record.seq = seq;
        record.state = reduceState(record.state, event);
        try {
            this.listener?.(event);
        } catch (error) {
            // Delivery is best-effort; the journal is authoritative.
            console.error('[gate-runtime] event listener failed:', error);
        }
    }

    protected clearTimer(record: TaskRecord): void {
        if (record.timer !== undefined) {
            clearTimeout(record.timer);
            record.timer = undefined;
        }
    }

    protected toSummary(record: TaskRecord): TaskSummary {
        return {
            taskId: record.taskId,
            title: record.title,
            state: record.state,
            lastSeq: record.seq
        };
    }

    protected requireRecord(taskId: TaskId): TaskRecord {
        const record = this.records.get(taskId);
        if (!record) {
            throw new Error(`Unknown task '${taskId}'.`);
        }
        return record;
    }
}
