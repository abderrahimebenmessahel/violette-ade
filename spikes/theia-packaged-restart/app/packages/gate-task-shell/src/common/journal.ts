import * as fs from 'node:fs';
import * as path from 'node:path';
import { RuntimeEvent, TaskId } from './protocol';

const KNOWN_KINDS = new Set([
    'run-started',
    'message',
    'approval-requested',
    'approval-resolved',
    'run-interrupted',
    'run-finished'
]);

export interface JournalLoadResult {
    readonly eventsByTask: Map<TaskId, RuntimeEvent[]>;
    readonly totalLines: number;
    readonly validEvents: number;
    readonly corruptLines: number;
    readonly duplicateEvents: number;
}

/**
 * Append-only JSONL event journal. One line per event, written with
 * `appendFileSync` so the event is durable before the backend acknowledges or
 * pushes it. The journal is the source of truth for `afterSeq` replay.
 */
export class TaskEventJournal {

    constructor(readonly filePath: string) { }

    append(event: RuntimeEvent): void {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
    }

    load(): JournalLoadResult {
        return readJournal(this.filePath);
    }

    /** Number of valid event lines, used only for diagnostics. */
    count(): number {
        return this.load().validEvents;
    }
}

export function readJournal(filePath: string): JournalLoadResult {
    const eventsByTask = new Map<TaskId, RuntimeEvent[]>();
    if (!fs.existsSync(filePath)) {
        return { eventsByTask, totalLines: 0, validEvents: 0, corruptLines: 0, duplicateEvents: 0 };
    }

    const text = fs.readFileSync(filePath, 'utf8');
    const lines = text.split(/\r?\n/);
    let totalLines = 0;
    let validEvents = 0;
    let corruptLines = 0;
    let duplicateEvents = 0;
    const seenIds = new Set<string>();

    for (const line of lines) {
        if (line.trim().length === 0) {
            continue;
        }
        totalLines++;
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            corruptLines++;
            continue;
        }
        if (!isRuntimeEvent(parsed)) {
            corruptLines++;
            continue;
        }
        if (seenIds.has(parsed.eventId)) {
            duplicateEvents++;
            continue;
        }
        seenIds.add(parsed.eventId);
        const existing = eventsByTask.get(parsed.taskId);
        if (existing) {
            existing.push(parsed);
        } else {
            eventsByTask.set(parsed.taskId, [parsed]);
        }
        validEvents++;
    }

    for (const [taskId, events] of eventsByTask) {
        events.sort((left, right) => left.seq - right.seq);
        // A duplicate seq is a corrupted journal: keep the first occurrence so
        // the client never sees two events for the same position.
        const deduped: RuntimeEvent[] = [];
        let lastSeq = 0;
        for (const event of events) {
            if (event.seq !== lastSeq + 1) {
                // Gaps are legal only if an earlier writer lost data; the client
                // handles them as duplicates/gaps through its accumulator.
            }
            if (event.seq <= lastSeq) {
                duplicateEvents++;
                continue;
            }
            deduped.push(event);
            lastSeq = event.seq;
        }
        eventsByTask.set(taskId, deduped);
    }

    return { eventsByTask, totalLines, validEvents, corruptLines, duplicateEvents };
}

export function appendJournalEvent(filePath: string, event: RuntimeEvent): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`, 'utf8');
}

export function lastSeqForTask(filePath: string, taskId: TaskId): number {
    const loaded = readJournal(filePath);
    const events = loaded.eventsByTask.get(taskId) ?? [];
    return events.length === 0 ? 0 : events[events.length - 1].seq;
}

export function isRuntimeEvent(value: unknown): value is RuntimeEvent {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const candidate = value as Record<string, unknown>;
    return typeof candidate.eventId === 'string'
        && typeof candidate.taskId === 'string'
        && typeof candidate.seq === 'number'
        && Number.isInteger(candidate.seq)
        && candidate.seq > 0
        && typeof candidate.at === 'number'
        && typeof candidate.kind === 'string'
        && KNOWN_KINDS.has(candidate.kind);
}
