/**
 * Offline runtime publisher.
 *
 * While the shell backend is down, this appends events to the same JSONL
 * journal the backend reads. It models the runtime sidecar publishing events
 * that the shell must replay after a restart. It is test scaffolding, not an
 * agent tool.
 *
 *   node scripts/journal-publish.mjs --journal <path> --task alpha --count 3 --prefix runtime-downtime
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const { lastSeqForTask, appendJournalEvent } = require(
    path.join(appRoot, 'packages', 'gate-task-shell', 'lib', 'common', 'journal.js')
);

function arg(name, fallback) {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? fallback : process.argv[index + 1];
}

const journal = arg('journal');
const taskId = arg('task', 'alpha');
const count = Number(arg('count', '3'));
const prefix = arg('prefix', 'runtime-downtime');
if (!journal) {
    console.error('Usage: node scripts/journal-publish.mjs --journal <path> [--task alpha] [--count 3] [--prefix text]');
    process.exit(2);
}

let seq = lastSeqForTask(journal, taskId);
const appended = [];
for (let index = 1; index <= count; index++) {
    seq++;
    const event = {
        kind: 'message',
        role: 'agent',
        text: `${prefix} #${index}`,
        origin: 'offline-runtime',
        eventId: `${taskId}#${seq}`,
        seq,
        taskId,
        at: Date.now()
    };
    appendJournalEvent(journal, event);
    appended.push(event);
}

console.log(JSON.stringify({ journal, taskId, appended }, undefined, 2));
