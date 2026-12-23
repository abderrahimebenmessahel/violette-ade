import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { GateRuntimeEngine } = require('../lib/common/engine.js');
const { TaskEventJournal, readJournal, appendJournalEvent } = require('../lib/common/journal.js');
const { TaskEventAccumulator } = require('../lib/common/accumulator.js');

function tempJournal() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'violette-gate-test-'));
    return path.join(dir, 'events.jsonl');
}

async function waitFor(predicate, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) {
            return true;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    return false;
}

test('run pauses at approval, resumes on approve, and journals contiguous seq', async () => {
    const journalPath = tempJournal();
    const engine = new GateRuntimeEngine({
        journal: new TaskEventJournal(journalPath),
        stepDelayMs: 5
    });

    engine.startRun('alpha');
    assert.ok(await waitFor(() => engine.subscribe('alpha', 0).state === 'waiting-approval'));
    const pending = engine.subscribe('alpha', 0).events.find(event => event.kind === 'approval-requested');
    assert.ok(pending, 'approval-requested event is present');

    engine.resolveApproval('alpha', pending.approvalId, 'approve');
    assert.ok(await waitFor(() => engine.subscribe('alpha', 0).state === 'completed'));

    const backlog = engine.subscribe('alpha', 0);
    assert.equal(backlog.state, 'completed');
    assert.ok(backlog.events.length >= 8, `expected at least 8 events, got ${backlog.events.length}`);
    assert.deepEqual(
        backlog.events.map(event => event.seq),
        Array.from({ length: backlog.events.length }, (_, index) => index + 1)
    );

    const loaded = readJournal(journalPath);
    assert.equal(loaded.corruptLines, 0);
    assert.equal(loaded.duplicateEvents, 0);
    assert.equal(loaded.validEvents, backlog.events.length);

    engine.dispose();
});

test('restart loads the journal and preserves completed state', async () => {
    const journalPath = tempJournal();
    const first = new GateRuntimeEngine({ journal: new TaskEventJournal(journalPath), stepDelayMs: 1 });
    first.startRun('beta');
    assert.ok(await waitFor(() => first.subscribe('beta', 0).state === 'completed'));
    const before = first.subscribe('beta', 0);
    first.dispose();

    const second = new GateRuntimeEngine({
        journal: new TaskEventJournal(journalPath),
        stepDelayMs: 1,
        reconcileOnLoad: false
    });
    const after = second.subscribe('beta', 0);
    assert.equal(after.state, 'completed');
    assert.equal(after.lastSeq, before.lastSeq);
    assert.deepEqual(after.events.map(event => event.eventId), before.events.map(event => event.eventId));
    second.dispose();
});

test('restart during an active run appends run-interrupted instead of resuming', async () => {
    const journalPath = tempJournal();
    const first = new GateRuntimeEngine({ journal: new TaskEventJournal(journalPath), stepDelayMs: 20 });
    first.startRun('alpha');
    assert.ok(await waitFor(() => first.subscribe('alpha', 0).events.length >= 3));
    const beforeRestart = first.subscribe('alpha', 0).lastSeq;
    first.dispose();

    const second = new GateRuntimeEngine({ journal: new TaskEventJournal(journalPath), stepDelayMs: 20 });
    const afterRestart = second.subscribe('alpha', 0);
    assert.equal(afterRestart.state, 'interrupted');
    assert.equal(afterRestart.lastSeq, beforeRestart + 1);
    const last = afterRestart.events[afterRestart.events.length - 1];
    assert.equal(last.kind, 'run-interrupted');
    assert.equal(last.reason, 'backend-restart');
    assert.equal(last.previousState, 'running');
    second.dispose();
});

test('offline-runtime events replay after restart without duplicate rendering', async () => {
    const journalPath = tempJournal();
    const first = new GateRuntimeEngine({ journal: new TaskEventJournal(journalPath), stepDelayMs: 5 });
    first.startRun('alpha');
    assert.ok(await waitFor(() => first.subscribe('alpha', 0).events.length >= 2));
    first.dispose();

    // Model the runtime sidecar writing while the shell backend is down.
    const journal = new TaskEventJournal(journalPath);
    let seq = readJournal(journalPath).eventsByTask.get('alpha').at(-1).seq;
    const offline = [];
    for (let index = 1; index <= 3; index++) {
        seq++;
        const event = {
            kind: 'message',
            role: 'agent',
            text: `downtime #${index}`,
            origin: 'offline-runtime',
            eventId: `alpha#${seq}`,
            seq,
            taskId: 'alpha',
            at: Date.now()
        };
        journal.append(event);
        offline.push(event);
    }

    const second = new GateRuntimeEngine({ journal: new TaskEventJournal(journalPath), stepDelayMs: 5 });
    const model = new TaskEventAccumulator('alpha', 'Task Alpha');
    const backlog = second.subscribe('alpha', 0);
    model.applyAll(backlog.events, 'replay');
    model.applyAll(backlog.events, 'replay'); // at-least-once redelivery

    assert.equal(model.counters.offlineRuntimeReplayed, 3);
    assert.equal(model.counters.duplicatesIgnored, backlog.events.length);
    assert.equal(model.events.filter(event => event.kind === 'message' && event.origin === 'offline-runtime').length, 3);
    assert.deepEqual(
        model.events.map(event => event.seq),
        Array.from({ length: model.events.length }, (_, index) => index + 1)
    );
    assert.equal(second.subscribe('alpha', 0).state, 'interrupted');
    second.dispose();
});

test('refreshFromJournal merges a late external append exactly once', async () => {
    const journalPath = tempJournal();
    const engine = new GateRuntimeEngine({ journal: new TaskEventJournal(journalPath), stepDelayMs: 1 });
    engine.startRun('beta');
    assert.ok(await waitFor(() => engine.subscribe('beta', 0).state === 'completed'));
    const before = engine.subscribe('beta', 0);
    const seq = before.lastSeq + 1;
    appendJournalEvent(journalPath, {
        kind: 'message',
        role: 'agent',
        text: 'late runtime append',
        origin: 'offline-runtime',
        eventId: `beta#${seq}`,
        seq,
        taskId: 'beta',
        at: Date.now()
    });

    assert.equal(engine.refreshFromJournal(), 1);
    const after = engine.subscribe('beta', 0);
    assert.equal(after.lastSeq, seq);
    assert.ok(after.events.some(event => event.text === 'late runtime append'));
    assert.equal(engine.refreshFromJournal(), 0, 'a second refresh does not duplicate the event');
    assert.equal(engine.subscribe('beta', 0).events.filter(event => event.seq === seq).length, 1);
    engine.dispose();
});

test('accumulator buffers out-of-order events and ignores cross-task events', () => {
    const model = new TaskEventAccumulator('alpha', 'Task Alpha');
    const event = (seq) => ({
        kind: 'message',
        role: 'agent',
        text: `message ${seq}`,
        eventId: `alpha#${seq}`,
        seq,
        taskId: 'alpha',
        at: seq
    });

    assert.equal(model.apply(event(3)), false, 'seq 3 is buffered');
    assert.equal(model.apply({ ...event(9), taskId: 'beta', eventId: 'beta#9' }), false);
    assert.equal(model.apply(event(1)), true);
    assert.equal(model.lastSeq, 1);
    assert.equal(model.apply(event(2)), true);
    assert.equal(model.lastSeq, 3, 'buffered seq 3 flushes after seq 2');
    assert.deepEqual(model.events.map(item => item.seq), [1, 2, 3]);
    assert.equal(model.apply(event(3)), false, 'duplicate seq ignored');
    assert.equal(model.events.length, 3);
});
