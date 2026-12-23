/**
 * G3: real transport drop, real backend process restart, journal replay.
 *
 * The page is a real Chromium client. The backend is a real Node process that
 * is killed with taskkill and restarted on the same port. While it is down, a
 * separate runtime-side journal writer appends events. The reconnected client
 * must replay the gap exactly once and must not claim the interrupted run
 * resumed.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { chromeExecutable, delay, killTree, startBackend, waitForHttp } from './backend-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
const require = createRequire(import.meta.url);
const { readJournal } = require(path.join(appRoot, 'packages', 'gate-task-shell', 'lib', 'common', 'journal.js'));

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = path.join(appRoot, '.gate-data', `reconnect-${runId}`);
const journal = path.join(runDir, 'events.jsonl');
const port = Number(process.env.VIOLETTE_GATE_RECONNECT_PORT ?? 3211);
const baseUrl = `http://127.0.0.1:${port}`;
fs.mkdirSync(runDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const result = {
    test: 'G3-real-transport-drop-backend-restart',
    runId,
    startedAt: new Date().toISOString(),
    port,
    journal,
    checks: {},
    evidence: {},
    error: undefined
};

let browser;
let backend;
let backend2;
let context;

try {
    backend = startBackend({
        appRoot,
        journal,
        port,
        logPath: path.join(runDir, 'backend-1.log')
    });
    await waitForHttp(baseUrl, 90_000);
    result.evidence.backend1 = { pid: backend.pid, bootLog: path.join(runDir, 'backend-1.log') };

    browser = await chromium.launch({
        executablePath: chromeExecutable(),
        headless: true,
        args: ['--no-sandbox', '--disable-gpu']
    });
    const contextInstance = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    context = contextInstance;
    const page = await contextInstance.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error)));
    page.on('console', message => {
        if (message.type() === 'error') {
            pageErrors.push(message.text());
        }
    });

    await page.goto(`${baseUrl}/?gateTasks=alpha`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await page.waitForFunction(() => Boolean(window.__violetteGate?.ready), null, { timeout: 120_000 });

    const gateInfoBefore = await page.evaluate(() => window.__violetteGate.gateInfo());
    await page.evaluate(() => window.__violetteGate.start('alpha'));
    await waitSnapshot(page, snapshot => {
        const task = taskOf(snapshot, 'alpha');
        return Boolean(task) && task.lastSeq >= 2;
    }, 30_000, 'alpha events before drop');

    const beforeDrop = await page.evaluate(() => window.__violetteGate.snapshot());
    const journalBeforeDrop = readJournal(journal);
    result.evidence.beforeDrop = {
        state: taskOf(beforeDrop, 'alpha').state,
        lastSeq: taskOf(beforeDrop, 'alpha').lastSeq,
        eventCount: taskOf(beforeDrop, 'alpha').events.length,
        journalEvents: journalBeforeDrop.validEvents,
        gateInfo: gateInfoBefore
    };

    // Real drop: take the browser's network stack offline, then kill the real
    // backend process. This is not a client flag inside the application.
    await context.setOffline(true);
    killTree(backend.pid);
    const offlineObserved = await waitSnapshot(page, snapshot => snapshot.online === false, 30_000, 'transport offline');
    result.checks.transportWentOffline = offlineObserved;
    result.evidence.offlineSnapshot = await page.evaluate(() => window.__violetteGate.snapshot());

    // A real process boundary: the shell backend is gone. The runtime side
    // keeps publishing to the durable journal.
    const publish = spawnSync(process.execPath, [
        path.join(appRoot, 'scripts', 'journal-publish.mjs'),
        '--journal', journal,
        '--task', 'alpha',
        '--count', '3',
        '--prefix', 'runtime-downtime'
    ], { encoding: 'utf8' });
    if (publish.status !== 0) {
        throw new Error(`journal-publish failed: ${publish.stderr || publish.stdout}`);
    }
    result.evidence.publishedWhileDown = JSON.parse(publish.stdout);
    const journalWhileDown = readJournal(journal);
    result.evidence.journalWhileDown = {
        validEvents: journalWhileDown.validEvents,
        corruptLines: journalWhileDown.corruptLines,
        lastSeq: lastSeqOf(journalWhileDown, 'alpha')
    };

    backend2 = startBackend({
        appRoot,
        journal,
        port,
        logPath: path.join(runDir, 'backend-2.log')
    });
    await waitForHttp(baseUrl, 90_000);
    result.evidence.backend2 = { pid: backend2.pid, bootLog: path.join(runDir, 'backend-2.log') };

    await context.setOffline(false);
    const reconnected = await waitSnapshot(page, snapshot =>
        snapshot.online === true && Boolean(snapshot.lastReconnect),
    90_000, 'transport reconnect');
    result.checks.transportReconnected = reconnected;
    if (!reconnected) {
        throw new Error('Client did not observe a transport reconnect with a replay summary.');
    }

    await waitSnapshot(page, snapshot => {
        const task = taskOf(snapshot, 'alpha');
        return Boolean(task) && task.events.some(event => event.origin === 'offline-runtime');
    }, 30_000, 'offline runtime events replayed');

    const after = await page.evaluate(() => window.__violetteGate.snapshot());
    const gateInfoAfter = await page.evaluate(() => window.__violetteGate.gateInfo());
    const alpha = taskOf(after, 'alpha');
    const seqs = alpha.events.map(event => event.seq);
    const uniqueSeqs = new Set(seqs);
    const offlineEvents = alpha.events.filter(event => event.kind === 'message' && event.origin === 'offline-runtime');
    const domText = await page.evaluate(() => document.body.innerText);
    const downtimeRenders = (domText.match(/runtime-downtime #/g) ?? []).length;

    result.checks.bootIdChanged = gateInfoBefore.bootId !== gateInfoAfter.bootId;
    result.checks.serverPidChanged = gateInfoBefore.serverPid !== gateInfoAfter.serverPid;
    result.checks.threeOfflineEventsReplayed = offlineEvents.length === 3;
    result.checks.offlineCounterIsThree = alpha.counters.offlineRuntimeReplayed === 3;
    result.checks.gapReplayReported = (after.lastReconnect?.replayedEvents ?? 0) >= 4;
    result.checks.noDuplicateSeq = uniqueSeqs.size === seqs.length;
    result.checks.transcriptRenderedEachOnce = downtimeRenders === 3;
    result.checks.runMarkedInterrupted = alpha.state === 'interrupted';
    result.checks.interruptedEventPresent = alpha.events.some(event => event.kind === 'run-interrupted');
    result.checks.noDuplicateRendering = alpha.counters.duplicatesIgnored === 0;

    result.evidence.afterReconnect = {
        state: alpha.state,
        lastSeq: alpha.lastSeq,
        eventCount: alpha.events.length,
        counters: alpha.counters,
        lastReconnect: after.lastReconnect,
        gateInfo: gateInfoAfter,
        seqs,
        offlineEventSequences: offlineEvents.map(event => event.seq),
        downtimeRenders,
        pageErrors
    };
    result.evidence.domText = domText.slice(0, 16_000);

    await page.screenshot({ path: path.join(evidenceDir, 'reconnect.png'), fullPage: false });

    result.passed = Object.values(result.checks).every(Boolean);
    result.finishedAt = new Date().toISOString();
    if (!result.passed) {
        result.error = 'One or more G3 checks failed.';
    }
} catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.passed = false;
    result.finishedAt = new Date().toISOString();
} finally {
    try {
        await browser?.close();
    } catch {
        // Ignore.
    }
    killTree(backend?.pid);
    killTree(backend2?.pid);
    fs.writeFileSync(path.join(evidenceDir, 'reconnect.json'), `${JSON.stringify(result, undefined, 2)}\n`);
    if (fs.existsSync(journal)) {
        fs.writeFileSync(path.join(evidenceDir, 'reconnect-journal.sha256'), crypto.createHash('sha256').update(fs.readFileSync(journal)).digest('hex') + '\n');
    }
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, error: result.error }, undefined, 2));
    process.exitCode = result.passed ? 0 : 1;
}

async function waitSnapshot(page, predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        try {
            last = await page.evaluate(() => window.__violetteGate.snapshot());
            if (predicate(last)) {
                return true;
            }
        } catch {
            // The page or RPC may be reconnecting.
        }
        await delay(200);
    }
    console.error(`[reconnect] timeout waiting for ${label}; last snapshot: ${JSON.stringify(last)?.slice(0, 1200)}`);
    return false;
}

function taskOf(snapshot, taskId) {
    return snapshot.tasks.find(task => task.taskId === taskId);
}

function lastSeqOf(loaded, taskId) {
    const events = loaded.eventsByTask.get(taskId) ?? [];
    return events.length === 0 ? 0 : events[events.length - 1].seq;
}
