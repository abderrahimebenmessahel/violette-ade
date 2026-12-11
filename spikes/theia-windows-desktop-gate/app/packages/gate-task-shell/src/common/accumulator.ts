import {
    ApprovalDecision,
    RuntimeEvent,
    RunState,
    TaskId
} from './protocol';

export interface AccumulatorCounters {
    /** Events rendered while the transport was connected. */
    liveApplied: number;
    /** Events fetched via `subscribe(afterSeq)` after a reconnect. */
    replayed: number;
    /** Events dropped because seq/eventId was already known (at-least-once defense). */
    duplicatesIgnored: number;
    /** Replayed events that a runtime writer published while the shell backend was down. */
    offlineRuntimeReplayed: number;
}

export interface PendingApproval {
    readonly approvalId: string;
    readonly title: string;
    readonly detail: string;
}

/**
 * Per-task client-side event reducer.
 *
 * The reconnect/no-duplicate proof is a property of this class. It is
 * deliberately independent of Theia and React so it can be unit-tested against
 * the real journal and a killed/restarted backend.
 */
export class TaskEventAccumulator {

    readonly taskId: TaskId;
    title: string;
    state: RunState = 'idle';
    lastSeq = 0;
    readonly events: RuntimeEvent[] = [];
    pendingApproval: PendingApproval | undefined;
    readonly counters: AccumulatorCounters = {
        liveApplied: 0,
        replayed: 0,
        duplicatesIgnored: 0,
        offlineRuntimeReplayed: 0
    };

    protected readonly eventIds = new Set<string>();
    /** Events that arrived ahead of a gap, keyed by seq. */
    protected readonly pending = new Map<number, { event: RuntimeEvent; source: 'live' | 'replay' }>();

    constructor(taskId: TaskId, title: string) {
        this.taskId = taskId;
        this.title = title;
    }

    /**
     * Buffers one event and materializes the contiguous prefix. This keeps the
     * rendered transcript ordered even when a live push overtakes a reconnect
     * backlog (e.g. seq 7 arrives before replayed seq 4..6).
     *
     * @returns true when at least one event became visible.
     */
    apply(event: RuntimeEvent, source: 'live' | 'replay' = 'live'): boolean {
        if (event.taskId !== this.taskId) {
            // Cross-task events must never leak into this task's transcript.
            return false;
        }
        if (event.seq <= this.lastSeq || this.eventIds.has(event.eventId) || this.pending.has(event.seq)) {
            this.counters.duplicatesIgnored++;
            return false;
        }
        this.pending.set(event.seq, { event, source });
        return this.flushPending();
    }

    protected flushPending(): boolean {
        let applied = false;
        for (; ;) {
            const next = this.pending.get(this.lastSeq + 1);
            if (!next) {
                return applied;
            }
            this.pending.delete(this.lastSeq + 1);
            this.append(next.event, next.source);
            applied = true;
        }
    }

    protected append(event: RuntimeEvent, source: 'live' | 'replay'): void {
        this.eventIds.add(event.eventId);
        this.events.push(event);
        this.lastSeq = event.seq;
        this.state = reduceState(this.state, event);
        if (event.kind === 'approval-requested') {
            this.pendingApproval = {
                approvalId: event.approvalId,
                title: event.title,
                detail: event.detail
            };
        } else if (event.kind === 'approval-resolved' || event.kind === 'run-finished' || event.kind === 'run-interrupted') {
            this.pendingApproval = undefined;
        }
        if (source === 'live') {
            this.counters.liveApplied++;
        } else {
            this.counters.replayed++;
            if (event.kind === 'message' && event.origin === 'offline-runtime') {
                this.counters.offlineRuntimeReplayed++;
            }
        }
    }

    applyAll(events: ReadonlyArray<RuntimeEvent>, source: 'live' | 'replay'): number {
        let applied = 0;
        for (const event of events) {
            if (this.apply(event, source)) {
                applied++;
            }
        }
        return applied;
    }

    resetCounters(): void {
        this.counters.liveApplied = 0;
        this.counters.replayed = 0;
        this.counters.duplicatesIgnored = 0;
        this.counters.offlineRuntimeReplayed = 0;
    }

    reset(title: string): void {
        this.title = title;
        this.state = 'idle';
        this.lastSeq = 0;
        this.events.length = 0;
        this.eventIds.clear();
        this.pending.clear();
        this.pendingApproval = undefined;
        this.resetCounters();
    }
}

export function reduceState(previous: RunState, event: RuntimeEvent): RunState {
    switch (event.kind) {
        case 'run-started':
            return 'running';
        case 'approval-requested':
            return 'waiting-approval';
        case 'approval-resolved':
            return 'running';
        case 'run-interrupted':
            return 'interrupted';
        case 'run-finished':
            return event.state;
        default:
            return previous;
    }
}

export function approvalDecisionLabel(decision: ApprovalDecision): string {
    return decision === 'approve' ? 'Approved' : 'Denied';
}
