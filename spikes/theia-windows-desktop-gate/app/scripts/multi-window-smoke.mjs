/**
 * G4: two independent clients, per-connection routing, and one client
 * reconnecting without disturbing the other.
 *
 * The two pages use real RPC connections. Page A subscribes only to alpha;
 * page B subscribes to alpha and beta. A is taken offline with Chromium
 * network emulation (a real transport drop for that client only), then
 * reconnects while B stays online.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { chromeExecutable, delay, killTree, startBackend, waitForHttp } from './backend-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = path.join(appRoot, '.gate-data', `multi-window-${runId}`);
const journal = path.join(runDir, 'events.jsonl');
const port = Number(process.env.VIOLETTE_GATE_MULTI_PORT ?? 3212);
const baseUrl = `http://127.0.0.1:${port}`;
fs.mkdirSync(runDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const result = {
    test: 'G4-multi-window-routing-and-single-client-reconnect',
    runId,
    startedAt: new Date().toISOString(),
    port,
    journal,
    checks: {},
    evidence: {},
    error: undefined
};

let browser;
let a;
let b;
let backend;

try {
    backend = startBackend({
        appRoot,
        journal,
        port,
        logPath: path.join(runDir, 'backend.log')
    });
    await waitForHttp(baseUrl, 90_000);
    result.evidence.backend = { pid: backend.pid };

    browser = await chromium.launch({
        executablePath: chromeExecutable(),
        headless: true,
        args: ['--no-sandbox', '--disable-gpu']
    });
    const contextA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const contextB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    a = await contextA.newPage();
    b = await contextB.newPage();
    await a.goto(`${baseUrl}/?gateTasks=alpha`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await b.goto(`${baseUrl}/?gateTasks=alpha,beta`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await a.waitForFunction(() => Boolean(window.__violetteGate?.ready), null, { timeout: 120_000 });
    await b.waitForFunction(() => Boolean(window.__violetteGate?.ready), null, { timeout: 120_000 });

    // A only has alpha; B has alpha and beta.
    const initialA = await snapshot(a);
    const initialB = await snapshot(b);
    result.checks.clientASubsetOnlyAlpha = initialA.tasks.length === 1 && initialA.tasks[0].taskId === 'alpha';
    result.checks.clientBHasBothTasks = initialB.tasks.length === 2;

    // Alpha events reach both subscribed clients.
    await a.evaluate(() => window.__violetteGate.start('alpha'));
    const bothGotAlpha = await waitFor(async () => {
        const sa = await snapshot(a);
        const sb = await snapshot(b);
        return taskOf(sa, 'alpha').lastSeq >= 2 && taskOf(sb, 'alpha').lastSeq >= 2;
    }, 30_000, 'alpha delivered to both clients');
    result.checks.alphaDeliveredToBoth = bothGotAlpha;

    const reachedApproval = await waitFor(async () => {
        return taskOf(await snapshot(a), 'alpha').state === 'waiting-approval';
    }, 30_000, 'alpha reached approval');
    result.checks.approvalVisibleToA = reachedApproval;
    const approval = taskOf(await snapshot(a), 'alpha').pendingApproval;
    if (approval) {
        await a.evaluate(({ approvalId }) => window.__violetteGate.approve('alpha', approvalId), { approvalId: approval.approvalId });
        await waitFor(async () => taskOf(await snapshot(a), 'alpha').state === 'completed', 30_000, 'alpha completed');
    }
    result.checks.alphaCompletedForBoth = await waitFor(async () => {
        return taskOf(await snapshot(a), 'alpha').state === 'completed'
            && taskOf(await snapshot(b), 'alpha').state === 'completed';
    }, 15_000, 'both clients completed');

    // Beta-only events must not create a beta model or transcript in A.
    await b.evaluate(() => window.__violetteGate.start('beta'));
    await waitFor(async () => taskOf(await snapshot(b), 'beta').lastSeq >= 2, 30_000, 'beta delivered to B');
    const afterBetaA = await snapshot(a);
    const afterBetaB = await snapshot(b);
    result.checks.betaRoutedOnlyToB = !taskOf(afterBetaA, 'beta') && taskOf(afterBetaB, 'beta').lastSeq >= 2;
    result.checks.clientAStillOnlyAlpha = afterBetaA.tasks.length === 1;

    const alphaSeqBeforeOutage = taskOf(afterBetaB, 'alpha').lastSeq;
    await b.evaluate(() => window.__violetteGate.cancel('beta'));
    await waitFor(async () => taskOf(await snapshot(b), 'beta').state === 'cancelled', 15_000, 'beta cancelled');

    // Take only client A offline.
    await contextA.setOffline(true);
    result.checks.clientAWentOffline = await waitFor(async () => (await snapshot(a)).online === false, 60_000, 'A offline');
    result.checks.clientBStayedOnlineDuringAOutage = (await snapshot(b)).online === true;

    // B starts a new alpha run while A is offline. B must receive it; A must miss it.
    await b.evaluate(() => window.__violetteGate.start('alpha'));
    const bSawOfflineAlpha = await waitFor(async () => {
        const sb = await snapshot(b);
        return taskOf(sb, 'alpha').lastSeq > alphaSeqBeforeOutage
            && (taskOf(sb, 'alpha').state === 'running' || taskOf(sb, 'alpha').state === 'waiting-approval');
    }, 30_000, 'B receives alpha during A outage');
    const aWhileOffline = await snapshot(a);
    result.checks.clientBMissedNothing = bSawOfflineAlpha;
    result.checks.clientAWasFrozen = taskOf(aWhileOffline, 'alpha').lastSeq === alphaSeqBeforeOutage;
    result.checks.clientBOnlineThroughout = (await snapshot(b)).online === true;

    // Reconnect only A.
    await contextA.setOffline(false);
    const aReconnected = await waitFor(async () => {
        const sa = await snapshot(a);
        return sa.online === true && Boolean(sa.lastReconnect);
    }, 90_000, 'A transport reconnect');
    result.checks.clientAReconnected = aReconnected;

    const caughtUp = await waitFor(async () => {
        const sa = await snapshot(a);
        const sb = await snapshot(b);
        return taskOf(sa, 'alpha').lastSeq >= taskOf(sb, 'alpha').lastSeq;
    }, 30_000, 'A caught up to B');
    result.checks.clientAReplayedGap = caughtUp;

    const finalA = await snapshot(a);
    const finalB = await snapshot(b);
    result.checks.clientBUnaffected = finalB.online === true
        && taskOf(finalB, 'alpha').lastSeq === taskOf(finalA, 'alpha').lastSeq;
    result.checks.clientBStillHasBeta = Boolean(taskOf(finalB, 'beta'));
    result.checks.clientAStillLacksBeta = !taskOf(finalA, 'beta');
    result.checks.clientAReconnectSummary = (finalA.lastReconnect?.replayedEvents ?? 0) > 0;

    result.evidence.initialA = { tasks: initialA.tasks.map(task => task.taskId) };
    result.evidence.initialB = { tasks: initialB.tasks.map(task => task.taskId) };
    result.evidence.alphaSeqBeforeOutage = alphaSeqBeforeOutage;
    result.evidence.aReconnect = finalA.lastReconnect;
    result.evidence.finalA = summarize(finalA);
    result.evidence.finalB = summarize(finalB);

    await a.screenshot({ path: path.join(evidenceDir, 'multi-window-a.png') });
    await b.screenshot({ path: path.join(evidenceDir, 'multi-window-b.png') });

    result.passed = Object.values(result.checks).every(Boolean);
    result.finishedAt = new Date().toISOString();
    if (!result.passed) {
        result.error = 'One or more G4 checks failed.';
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
    fs.writeFileSync(path.join(evidenceDir, 'multi-window.json'), `${JSON.stringify(result, undefined, 2)}\n`);
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, error: result.error }, undefined, 2));
    process.exitCode = result.passed ? 0 : 1;
}

async function snapshot(page) {
    return page.evaluate(() => window.__violetteGate.snapshot());
}

async function waitFor(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await predicate()) {
                return true;
            }
        } catch {
            // Reconnecting.
        }
        await delay(250);
    }
    console.error(`[multi-window] timeout waiting for ${label}`);
    return false;
}

function taskOf(snapshotValue, taskId) {
    return snapshotValue.tasks.find(task => task.taskId === taskId);
}

function summarize(snapshotValue) {
    return {
        online: snapshotValue.online,
        lastReconnect: snapshotValue.lastReconnect,
        tasks: snapshotValue.tasks.map(task => ({
            taskId: task.taskId,
            state: task.state,
            lastSeq: task.lastSeq,
            counters: task.counters
        }))
    };
}
