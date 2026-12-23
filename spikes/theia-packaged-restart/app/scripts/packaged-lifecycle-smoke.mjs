/**
 * Packaged lifecycle gate.
 *
 * Launches the *packaged* unsigned Windows application through Playwright's
 * Electron driver. Every scenario kills the forked backend as a real OS
 * process and observes the real renderer transport. There is no in-page
 * "disconnect" flag and no browser target.
 *
 *   node scripts/packaged-lifecycle-smoke.mjs --scenario restart
 *   node scripts/packaged-lifecycle-smoke.mjs --scenario multi-window
 *   node scripts/packaged-lifecycle-smoke.mjs --scenario reopen
 *   node scripts/packaged-lifecycle-smoke.mjs --scenario all
 *
 * Evidence is written to ../../evidence (JSON, screenshots, journal copies).
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
const unpacked = path.join(appRoot, 'dist', 'win-unpacked');
const exe = path.join(unpacked, 'Violette ADE Packaged Restart Gate.exe');
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright-core');
const { readJournal } = require(path.join(appRoot, 'packages', 'gate-task-shell', 'lib', 'common', 'journal.js'));

const scenarioArg = valueOf('--scenario') ?? 'all';
const scenarios = scenarioArg === 'all' ? ['restart', 'multi-window', 'reopen'] : [scenarioArg];
for (const scenario of scenarios) {
    if (!['restart', 'multi-window', 'reopen'].includes(scenario)) {
        console.error(`Unknown scenario '${scenario}'.`);
        process.exit(2);
    }
}
fs.mkdirSync(evidenceDir, { recursive: true });

if (!fs.existsSync(exe)) {
    console.error(`Packaged executable not found: ${exe}\nRun npm run build:electron:prod && npm run package:win first.`);
    process.exit(2);
}

const summary = {
    test: 'packaged-lifecycle',
    startedAt: new Date().toISOString(),
    exe,
    exeSha256: sha256(exe),
    scenarios: {},
    passed: false
};

for (const scenario of scenarios) {
    const runId = `${scenario}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const runDir = path.join(appRoot, '.gate-data', `lifecycle-${runId}`);
    fs.mkdirSync(runDir, { recursive: true });
    console.log(`\n=== ${scenario} ===`);
    const watchdog = setTimeout(() => {
        console.error(`[${scenario}] watchdog expired after 240s`);
        process.exit(3);
    }, 240_000);
    watchdog.unref?.();
    try {
        const result = await runScenario(scenario, runDir);
        summary.scenarios[scenario] = result;
        console.log(JSON.stringify({ scenario, passed: result.passed, checks: result.checks, metrics: result.metrics, error: result.error }, undefined, 2));
    } catch (error) {
        summary.scenarios[scenario] = {
            passed: false,
            error: error instanceof Error ? error.stack ?? error.message : String(error),
            checks: {}
        };
        console.error(`[${scenario}] failed`, error);
    } finally {
        clearTimeout(watchdog);
    }
}

summary.passed = Object.values(summary.scenarios).every(result => result.passed === true);
summary.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(evidenceDir, 'packaged-lifecycle.json'), `${JSON.stringify(summary, undefined, 2)}\n`);
console.log(`\n[packaged-lifecycle] ${summary.passed ? 'PASS' : 'FAIL'}`);
process.exitCode = summary.passed ? 0 : 1;

// ---------------------------------------------------------------------------

async function runScenario(scenario, runDir) {
    const result = {
        scenario,
        startedAt: new Date().toISOString(),
        runDir,
        journal: path.join(runDir, 'events.jsonl'),
        lifecycle: path.join(runDir, 'lifecycle.jsonl'),
        backendLog: path.join(runDir, 'backend.log'),
        checks: {},
        metrics: {},
        evidence: {},
        error: undefined
    };
    if (scenario === 'restart') {
        await restartScenario(result);
    } else if (scenario === 'multi-window') {
        await multiWindowScenario(result);
    } else {
        await reopenScenario(result);
    }
    result.passed = Object.values(result.checks).every(Boolean);
    result.finishedAt = new Date().toISOString();
    if (!result.passed) {
        result.error = 'One or more packaged lifecycle checks failed.';
    }
    persistEvidence(result);
    return result;
}

async function restartScenario(result) {
    const launchAt = Date.now();
    const { app, page } = await launch(result, ['--gate-tasks=alpha', '--gate-keep-alive']);
    const pageErrors = capturePageErrors(page);
    try {
        await waitReady(page, result, launchAt);
        await prepareConsole(page);
        await page.evaluate(() => window.__violetteGate.start('alpha'));
        const armed = await waitFor(page, snapshot => task(snapshot, 'alpha')?.state === 'waiting-approval', 45_000, 'alpha waiting-approval');
        if (!armed) {
            throw new Error('alpha never reached waiting-approval before the kill');
        }
        await page.waitForTimeout(400);

        const pre = await snapshot(page);
        const preInfo = await info(page);
        const preBoot = await boot(page);
        const preAlpha = task(pre, 'alpha');
        const preDomEvents = await page.evaluate(() => window.__violetteGate.renderedEventCount());
        result.evidence.pre = {
            gateInfo: preInfo,
            boot: preBoot,
            state: preAlpha.state,
            lastSeq: preAlpha.lastSeq,
            events: preAlpha.events.length,
            renderedEvents: preDomEvents,
            counters: preAlpha.counters
        };
        result.checks.onlyOneWindow = app.windows().length === 1;
        result.checks.preTranscriptRendered = preDomEvents === preAlpha.events.length;

        const killAt = Date.now();
        killPid(preInfo.serverPid);
        const wentOffline = await waitFor(page, snapshot => snapshot.online === false, 30_000, 'transport offline');
        result.checks.transportDropped = wentOffline;
        if (!wentOffline) {
            throw new Error('renderer never observed the socket close');
        }

        // While the shell backend is dead, the runtime side keeps writing to
        // the same durable journal. The restarted backend must replay these.
        const publish = publishDowntime(result.journal, 'alpha', 3, 'runtime-downtime');
        result.evidence.publishedWhileDown = publish;
        const journalWhileDown = readJournal(result.journal);
        result.evidence.journalWhileDown = {
            validEvents: journalWhileDown.validEvents,
            corruptLines: journalWhileDown.corruptLines,
            alphaLastSeq: lastSeqOf(journalWhileDown, 'alpha')
        };

        const recovered = await waitFor(page, snapshot => {
            const alpha = task(snapshot, 'alpha');
            return snapshot.online === true
                && Boolean(snapshot.lastReconnect)
                && alpha?.state === 'interrupted'
                && alpha.events.some(event => event.origin === 'offline-runtime')
                && alpha.counters.offlineRuntimeReplayed === 3;
        }, 75_000, 'packaged restart recovery');
        result.metrics.restartRecoveryMs = Date.now() - killAt;
        result.checks.recoveredWithoutReload = recovered;
        if (!recovered) {
            throw new Error('packaged app did not recover after the backend restart');
        }
        await page.waitForTimeout(400);

        const post = await snapshot(page);
        const postInfo = await info(page);
        const postBoot = await boot(page);
        const postAlpha = task(post, 'alpha');
        const postDomEvents = await page.evaluate(() => window.__violetteGate.renderedEventCount());
        const postSeqs = await page.evaluate(() => window.__violetteGate.renderedMessageSeqs());
        const postInterruptedDom = await page.evaluate(() => window.__violetteGate.renderedInterruptedCount());
        const bodyText = await page.evaluate(() => window.__violetteGate.bodyText());
        const journal = readJournal(result.journal);
        const lifecycle = readJsonl(result.lifecycle);
        const backendLines = readLines(result.backendLog);
        const unexpectedPageErrors = pageErrors.filter(isUnexpectedPageError);

        result.evidence.post = {
            gateInfo: postInfo,
            boot: postBoot,
            state: postAlpha.state,
            lastSeq: postAlpha.lastSeq,
            events: postAlpha.events.length,
            renderedEvents: postDomEvents,
            renderedMessageSeqs: postSeqs,
            renderedInterrupted: postInterruptedDom,
            counters: postAlpha.counters,
            reconnect: post.lastReconnect,
            authMode: post.authMode,
            lastTokenRefresh: post.lastTokenRefresh,
            transport: await page.evaluate(() => window.__violetteGate.transport()),
            journalValidEvents: journal.validEvents,
            journalCorruptLines: journal.corruptLines,
            pageErrors,
            unexpectedPageErrors
        };
        result.evidence.lifecycle = lifecycle;
        result.evidence.backendLogTail = backendLines.slice(-120);

        const seqs = postAlpha.events.map(event => event.seq);
        const uniqueSeqs = new Set(seqs);
        const offlineEvents = postAlpha.events.filter(event => event.kind === 'message' && event.origin === 'offline-runtime');
        const interrupted = postAlpha.events.find(event => event.kind === 'run-interrupted');
        const preEventIds = new Set(preAlpha.events.map(event => event.eventId));
        const postEventIds = new Set(postAlpha.events.map(event => event.eventId));
        const backendRestart = lifecycle.find(entry => entry.event === 'backend-restarted');

        result.checks.backendPidChanged = preInfo.serverPid !== postInfo.serverPid;
        result.checks.backendBootIdChanged = preInfo.bootId !== postInfo.bootId;
        result.checks.reconnectUsedAfterSeq = post.lastReconnect?.fromSeqByTask?.alpha === preAlpha.lastSeq
            && preAlpha.lastSeq > 0;
        result.checks.gapReplayReported = (post.lastReconnect?.replayedEvents ?? 0) >= 4;
        result.checks.threeDowntimeEventsReplayed = offlineEvents.length === 3;
        result.checks.offlineCounterIsThree = postAlpha.counters.offlineRuntimeReplayed === 3;
        result.checks.runMarkedInterrupted = postAlpha.state === 'interrupted';
        result.checks.interruptedEventPresent = Boolean(interrupted) && interrupted.previousState === 'waiting-approval';
        result.checks.transcriptSurvived = [...preEventIds].every(id => postEventIds.has(id));
        result.checks.noDuplicateSeq = uniqueSeqs.size === seqs.length;
        result.checks.noDuplicateRendering = postDomEvents === postAlpha.events.length
            && new Set(postSeqs).size === postSeqs.length;
        result.checks.downtimeRenderedOnce = (bodyText.match(/runtime-downtime #/g) ?? []).length === 3
            && postSeqs.filter(seqValue => offlineEvents.some(event => event.seq === seqValue)).length === 3;
        const bootsPresent = Boolean(preBoot?.at && postBoot?.at && preBoot?.timeOrigin && postBoot?.timeOrigin);
        result.checks.noManualReload = bootsPresent
            && preBoot.at === postBoot.at
            && preBoot.timeOrigin === postBoot.timeOrigin;
        result.checks.electronTokenMode = post.authMode === 'electron-security-token';
        result.checks.electronTokenRefreshIsNoOp = post.lastTokenRefresh?.fetched === false
            && post.lastTokenRefresh?.reason === 'electron-token-is-main-process-scoped';
        result.checks.supervisorRestartedSamePort = backendRestart?.port === preInfo.port
            && backendRestart?.pid === postInfo.serverPid;
        result.checks.supervisorDetectedExit = lifecycle.some(entry => entry.event === 'backend-exit' && entry.pid === preInfo.serverPid);
        result.checks.resubscribeAfterSeqLogged = backendLines.some(line =>
            line.includes('subscribe task=alpha')
            && line.includes(`afterSeq=${preAlpha.lastSeq}`)
            && line.includes(`pid=${postInfo.serverPid}`)
        );
        result.checks.journalClean = journal.corruptLines === 0 && journal.duplicateEvents === 0;
        result.checks.noUnexpectedRendererErrors = unexpectedPageErrors.length === 0;

        result.metrics.idleProcesses = sampleProcesses();
        await page.screenshot({ path: path.join(evidenceDir, 'packaged-restart.png') });
        result.evidence.bodyText = bodyText.slice(0, 12_000);
    } finally {
        await closeApp(app);
    }
}

async function multiWindowScenario(result) {
    const launchAt = Date.now();
    const { app: electronApp, page: pageA } = await launch(result, ['--gate-tasks=alpha', '--gate-keep-alive']);
    const pageErrorsA = capturePageErrors(pageA);
    let pageB;
    const pageErrorsB = [];
    try {
        await waitReady(pageA, result, launchAt);
        await prepareConsole(pageA);
        await pageA.evaluate(() => window.__violetteGate.start('alpha'));
        if (!await waitFor(pageA, snapshot => task(snapshot, 'alpha')?.state === 'waiting-approval', 45_000, 'alpha waiting-approval')) {
            throw new Error('alpha never reached waiting-approval');
        }
        const preA = await snapshot(pageA);
        const preAInfo = await info(pageA);
        const preABoot = await boot(pageA);

        const windowPromise = electronApp.waitForEvent('window', { timeout: 60_000 });
        const second = spawn(exe, ['--gate-tasks=alpha,beta', '--gate-keep-alive', `--user-data-dir=${electronUserData(result.runDir)}`], {
            cwd: unpacked,
            env: appEnv(result.runDir),
            stdio: 'ignore',
            windowsHide: true
        });
        second.unref();
        pageB = await windowPromise;
        pageB.on('console', message => {
            if (message.type() === 'error') {
                pageErrorsB.push(message.text());
            }
        });
        pageB.on('pageerror', error => pageErrorsB.push(String(error)));
        await waitReady(pageB, result, Date.now());
        await prepareConsole(pageB);

        const preB = await snapshot(pageB);
        const preBBoot = await boot(pageB);
        result.checks.twoPackagedWindows = electronApp.windows().length === 2;
        result.checks.windowAScopedToAlpha = preA.tasks.length === 1 && preA.tasks[0].taskId === 'alpha';
        result.checks.windowBScopedToAlphaAndBeta = preB.tasks.length === 2
            && preB.tasks.some(entry => entry.taskId === 'alpha')
            && preB.tasks.some(entry => entry.taskId === 'beta');
        result.checks.windowBSeesAlphaJournal = (task(preB, 'alpha')?.lastSeq ?? 0) === preA.tasks[0].lastSeq;


        await pageB.evaluate(() => window.__violetteGate.start('beta'));
        const betaCompleted = await waitFor(pageB, snapshot => task(snapshot, 'beta')?.state === 'completed', 45_000, 'beta completed');
        result.checks.betaCompletedInWindowB = betaCompleted;
        const afterBetaB = await snapshot(pageB);
        result.checks.betaDeliveredToWindowB = task(afterBetaB, 'beta')?.state === 'completed';

        // Per-window transport drop: emulate network loss in window A's
        // Chromium target and close its real socket. The backend observes the
        // disconnect. Window B keeps its socket and must stay live while a new
        // beta run streams.
        const cdp = await pageA.context().newCDPSession(pageA);
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', {
            offline: true,
            latency: 0,
            downloadThroughput: 0,
            uploadThroughput: 0
        });
        const socketClosed = await pageA.evaluate(() => window.__violetteGate.dropTransport());
        result.checks.windowAClosedItsSocket = socketClosed === true;
        const aWentOffline = await waitFor(pageA, snapshot => snapshot.online === false, 30_000, 'window A offline');
        result.checks.windowADroppedTransport = aWentOffline;
        result.checks.windowBStayedOnline = (await snapshot(pageB)).online === true;

        const betaSeqBeforeIsolation = task(await snapshot(pageB), 'beta')?.lastSeq ?? 0;
        await pageB.evaluate(() => window.__violetteGate.start('beta'));
        const betaLiveWhileAOffline = await waitFor(pageB, snapshot => {
            const beta = task(snapshot, 'beta');
            return snapshot.online === true
                && (beta?.lastSeq ?? 0) > betaSeqBeforeIsolation
                && beta?.state === 'completed';
        }, 30_000, 'beta streamed while window A offline');
        result.checks.windowBReceivedLiveBetaWhileAOffline = betaLiveWhileAOffline;

        await cdp.send('Network.emulateNetworkConditions', {
            offline: false,
            latency: 0,
            downloadThroughput: -1,
            uploadThroughput: -1
        });
        await pageA.evaluate(() => window.__violetteGate.restoreTransport());
        const aReconnected = await waitFor(pageA, snapshot => snapshot.online === true && Boolean(snapshot.lastReconnect), 60_000, 'window A reconnect');
        const bStillLive = await snapshot(pageB);
        result.checks.windowAReconnected = aReconnected;
        result.checks.windowBWasNotDropped = bStillLive.online === true && !bStillLive.lastReconnect;
        result.checks.windowAReconnectUsedAfterSeq = (await snapshot(pageA)).lastReconnect?.fromSeqByTask?.alpha === preA.tasks[0].lastSeq;

        // Kill the shared backend with both windows open. Both must detect the
        // loss, replay the same downtime events into their own task scopes, and
        // render them once.
        const killAt = Date.now();
        const preKillB = await snapshot(pageB);
        killPid(preAInfo.serverPid);
        const publish = publishDowntime(result.journal, 'alpha', 3, 'runtime-downtime');
        result.evidence.publishedWhileDown = publish;
        const bothRecovered = await waitForCondition(async () => {
            const a = await snapshot(pageA);
            const b = await snapshot(pageB);
            return a.online && b.online
                && task(a, 'alpha')?.state === 'interrupted'
                && task(b, 'alpha')?.state === 'interrupted'
                && task(a, 'alpha')?.counters.offlineRuntimeReplayed === 3
                && task(b, 'alpha')?.counters.offlineRuntimeReplayed === 3;
        }, 75_000, 'both windows recovered');
        result.metrics.restartRecoveryMs = Date.now() - killAt;
        result.checks.bothWindowsRecovered = bothRecovered;

        const finalA = await snapshot(pageA);
        const finalB = await snapshot(pageB);
        const finalBootA = await boot(pageA);
        const finalBootB = await boot(pageB);
        const bodyA = await pageA.evaluate(() => window.__violetteGate.bodyText());
        const domA = await pageA.evaluate(() => window.__violetteGate.renderedEventCount());
        await pageB.evaluate(() => window.__violetteGate.setActiveTask('alpha'));
        await pageB.evaluate(() => window.__violetteGate.wait(500));
        const bodyBAlpha = await pageB.evaluate(() => window.__violetteGate.bodyText());
        const domBAlpha = await pageB.evaluate(() => window.__violetteGate.renderedEventCount());
        await pageB.evaluate(() => window.__violetteGate.setActiveTask('beta'));
        await pageB.evaluate(() => window.__violetteGate.wait(500));
        const bodyBBeta = await pageB.evaluate(() => window.__violetteGate.bodyText());

        result.checks.noCrossTaskLeakageIntoA = finalA.tasks.length === 1
            && finalA.tasks[0].taskId === 'alpha'
            && finalA.tasks[0].events.every(event => event.taskId === 'alpha')
            && !bodyA.includes('Collecting recent commits');
        result.checks.noCrossTaskLeakageIntoB = finalB.tasks.every(entry => entry.events.every(event => event.taskId === entry.taskId))
            && bodyBAlpha.includes('runtime-downtime #')
            && !bodyBAlpha.includes('Collecting recent commits')
            && bodyBBeta.includes('Collecting recent commits')
            && !bodyBBeta.includes('runtime-downtime #');
        result.checks.downtimeRenderedOnceInA = (bodyA.match(/runtime-downtime #/g) ?? []).length === 3
            && domA === (task(finalA, 'alpha')?.events.length ?? -1);
        result.checks.downtimeRenderedOnceInB = (bodyBAlpha.match(/runtime-downtime #/g) ?? []).length === 3
            && domBAlpha === (task(finalB, 'alpha')?.events.length ?? -1);
        result.checks.windowsRecoveredWithoutReload = Boolean(preABoot?.at && finalBootA?.at && preBBoot?.at && finalBootB?.at)
            && preABoot.at === finalBootA.at
            && preBBoot.at === finalBootB.at;
        result.checks.windowAAuthModeElectron = finalA.authMode === 'electron-security-token';
        result.checks.windowBAuthModeElectron = finalB.authMode === 'electron-security-token';

        result.evidence.windowA = summarizeWindow(finalA, finalBootA, bodyA, pageErrorsA);
        result.evidence.windowB = summarizeWindow(finalB, finalBootB, bodyBBeta, pageErrorsB);
        result.evidence.preKillB = { lastSeq: task(preKillB, 'beta')?.lastSeq, state: task(preKillB, 'beta')?.state };
        result.evidence.lifecycle = readJsonl(result.lifecycle);
        result.evidence.backendLogTail = readLines(result.backendLog).slice(-160);
        result.metrics.idleProcesses = sampleProcesses();

        await pageA.screenshot({ path: path.join(evidenceDir, 'packaged-multi-window-a.png') });
        await pageB.screenshot({ path: path.join(evidenceDir, 'packaged-multi-window-b.png') });
    } finally {
        await closeApp(electronApp);
    }
}

async function reopenScenario(result) {
    const launchAt = Date.now();
    const { app, page } = await launch(result, ['--gate-tasks=alpha', '--gate-keep-alive']);
    const firstErrors = capturePageErrors(page);
    try {
        await waitReady(page, result, launchAt);
        await prepareConsole(page);
        await page.evaluate(() => window.__violetteGate.start('alpha'));
        if (!await waitFor(page, snapshot => task(snapshot, 'alpha')?.state === 'waiting-approval', 45_000, 'alpha waiting-approval')) {
            throw new Error('alpha never reached waiting-approval');
        }
        const pre = await snapshot(page);
        const preInfo = await info(page);
        const preAlpha = task(pre, 'alpha');

        // Close every window. The gate's keep-alive mode must keep the process
        // and supervisor alive.
        await app.evaluate(({ BrowserWindow }) => {
            for (const window of BrowserWindow.getAllWindows()) {
                window.close();
            }
        });
        const allClosed = await waitForCondition(async () => app.windows().length === 0
            && readJsonl(result.lifecycle).some(entry => entry.event === 'all-windows-closed-keep-alive'), 30_000, 'all windows closed');
        result.checks.allWindowsClosedAppStayedAlive = allClosed;
        result.checks.processAliveWithoutWindows = app.process().exitCode === null;
        if (!allClosed) {
            throw new Error('windows did not close or the process quit');
        }

        const killAt = Date.now();
        killPid(preInfo.serverPid);
        const publish = publishDowntime(result.journal, 'alpha', 2, 'runtime-downtime');
        result.evidence.publishedWhileDown = publish;
        const restartedWhileHeadless = await waitForCondition(async () =>
            readJsonl(result.lifecycle).some(entry => entry.event === 'backend-restarted' && entry.port === preInfo.port),
        30_000, 'backend restarted with no windows');
        result.checks.backendRestartedWithNoWindows = restartedWhileHeadless
            && readJsonl(result.lifecycle).some(entry => entry.event === 'backend-restarted'
                && entry.port === preInfo.port
                && entry.pid !== preInfo.serverPid);
        result.metrics.headlessRestartMs = Date.now() - killAt;

        // Reopen by launching the packaged executable again. The single
        // instance lock forwards to the running process, which opens a window
        // against the same backend and journal.
        const reopenedAt = Date.now();
        const windowPromise = app.waitForEvent('window', { timeout: 60_000 });
        const second = spawn(exe, ['--gate-tasks=alpha', '--gate-keep-alive', `--user-data-dir=${electronUserData(result.runDir)}`], {
            cwd: unpacked,
            env: appEnv(result.runDir),
            stdio: 'ignore',
            windowsHide: true
        });
        second.unref();
        const reopened = await windowPromise;
        const reopenedErrors = capturePageErrors(reopened);
        await waitReady(reopened, result, reopenedAt);
        result.metrics.reopenToReadyMs = Date.now() - reopenedAt;
        await prepareConsole(reopened);
        const recovered = await waitFor(reopened, snapshot => {
            const alpha = task(snapshot, 'alpha');
            return alpha?.state === 'interrupted'
                && alpha.events.some(event => event.origin === 'offline-runtime')
                && snapshot.online === true;
        }, 60_000, 'reopened window replay');
        result.checks.reopenedWindowRecovered = recovered;
        const post = await snapshot(reopened);
        const postInfo = await info(reopened);
        const postAlpha = task(post, 'alpha');
        const body = await reopened.evaluate(() => window.__violetteGate.bodyText());
        const domEvents = await reopened.evaluate(() => window.__violetteGate.renderedEventCount());
        const journal = readJournal(result.journal);
        const lifecycle = readJsonl(result.lifecycle);
        const backendLines = readLines(result.backendLog);

        const preIds = new Set(preAlpha.events.map(event => event.eventId));
        const postIds = new Set(postAlpha.events.map(event => event.eventId));
        result.checks.reopenedWindowReplayedFullTranscript = [...preIds].every(id => postIds.has(id))
            && postAlpha.events.length === preAlpha.events.length + 1 + 2;
        result.checks.reopenedWindowStateInterrupted = postAlpha.state === 'interrupted';
        result.checks.reopenedWindowRenderedEachEventOnce = domEvents === postAlpha.events.length
            && (body.match(/runtime-downtime #/g) ?? []).length === 2;
        result.checks.reopenedWindowUsedAfterSeqZero = backendLines.some(line =>
            line.includes(`subscribe task=alpha afterSeq=0`)
            && line.includes(`pid=${postInfo.serverPid}`)
        );
        result.checks.backendRestartedDuringReopen = postInfo.serverPid !== preInfo.serverPid;
        result.checks.journalClean = journal.corruptLines === 0 && journal.duplicateEvents === 0;
        result.checks.keepAliveLogged = lifecycle.some(entry => entry.event === 'all-windows-closed-keep-alive');
        result.checks.noPageErrorsBeforeClose = firstErrors.filter(isSeriousPageError).length === 0;
        result.checks.noPageErrorsAfterReopen = reopenedErrors.filter(isSeriousPageError).length === 0;

        result.evidence.pre = { gateInfo: preInfo, alpha: { state: preAlpha.state, lastSeq: preAlpha.lastSeq, events: preAlpha.events.length } };
        result.evidence.post = {
            gateInfo: postInfo,
            alpha: {
                state: postAlpha.state,
                lastSeq: postAlpha.lastSeq,
                events: postAlpha.events.length,
                counters: postAlpha.counters
            },
            domEvents,
            bodyText: body.slice(0, 12_000)
        };
        result.evidence.lifecycle = lifecycle;
        result.evidence.backendLogTail = backendLines.slice(-120);
        result.metrics.idleProcesses = sampleProcesses();
        await reopened.screenshot({ path: path.join(evidenceDir, 'packaged-reopen.png') });
    } finally {
        await closeApp(app);
    }
}

// ---------------------------------------------------------------------------

function appEnv(runDir) {
    return {
        ...process.env,
        VIOLETTE_GATE_RUN_DIR: runDir,
        VIOLETTE_GATE_JOURNAL: path.join(runDir, 'events.jsonl'),
        VIOLETTE_GATE_BACKEND_LOG: path.join(runDir, 'backend.log'),
        VIOLETTE_GATE_ARTIFACT_DIR: runDir,
        VIOLETTE_GATE_RESTART_DELAY_MS: '1500',
        VIOLETTE_GATE_KEEP_ALIVE: '1',
        THEIA_CONFIG_DIR: path.join(runDir, 'theia-config')
    };
}

async function launch(result, args) {
    const launchAt = Date.now();
    const app = await electron.launch({
        executablePath: exe,
        args: [...args, `--user-data-dir=${electronUserData(result.runDir)}`],
        cwd: unpacked,
        env: appEnv(result.runDir),
        timeout: 120_000
    });
    const page = await app.firstWindow({ timeout: 120_000 });
    result.metrics.launchCommandMs = Date.now() - launchAt;
    return { app, page };
}

function electronUserData(runDir) {
    return path.join(runDir, 'electron-user-data');
}

async function waitReady(page, result, launchAt) {
    await page.waitForFunction(() => Boolean(window.__violetteGate?.ready), null, { timeout: 120_000 });
    result.metrics.launchToReadyMs = Date.now() - launchAt;
    const lifecycle = readJsonl(result.lifecycle);
    const spawnEntry = lifecycle.find(entry => entry.event === 'backend-spawn');
    const readyEntry = lifecycle.find(entry => entry.event === 'backend-ready');
    if (spawnEntry && readyEntry) {
        result.metrics.backendReadyMs = Date.parse(readyEntry.at) - Date.parse(spawnEntry.at);
    }
}

async function prepareConsole(page) {
    await page.evaluate(() => window.__violetteGate.acceptWorkspaceTrust());
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.__violetteGate.openConsole());
    await page.waitForTimeout(600);
}

async function snapshot(page) {
    return page.evaluate(() => window.__violetteGate.snapshot());
}

async function info(page) {
    return page.evaluate(() => window.__violetteGate.gateInfo());
}

async function boot(page) {
    return page.evaluate(() => window.__violetteGate.bootMarker());
}

function task(snapshotValue, taskId) {
    return snapshotValue.tasks.find(candidate => candidate.taskId === taskId);
}

async function waitFor(page, predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        try {
            last = await snapshot(page);
            if (predicate(last)) {
                return true;
            }
        } catch {
            // The renderer or its RPC channel may be reconnecting.
        }
        await delay(200);
    }
    console.error(`[waitFor] timeout: ${label}; last=${JSON.stringify(last)?.slice(0, 1200)}`);
    return false;
}

async function waitForCondition(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await predicate()) {
                return true;
            }
        } catch {
            // Retry.
        }
        await delay(200);
    }
    console.error(`[waitForCondition] timeout: ${label}`);
    return false;
}

function killPid(pid) {
    if (!pid) {
        throw new Error('No backend pid to kill.');
    }
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(`taskkill failed for ${pid}: ${result.stderr || result.stdout}`);
    }
}

function publishDowntime(journal, taskId, count, prefix) {
    const result = spawnSync(process.execPath, [
        path.join(appRoot, 'scripts', 'journal-publish.mjs'),
        '--journal', journal,
        '--task', taskId,
        '--count', String(count),
        '--prefix', prefix
    ], { encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(`journal-publish failed: ${result.stderr || result.stdout}`);
    }
    return JSON.parse(result.stdout);
}

function readJsonl(file) {
    if (!fs.existsSync(file)) {
        return [];
    }
    return fs.readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter(line => line.trim().length > 0)
        .map(line => {
            try {
                return JSON.parse(line);
            } catch {
                return { event: 'unparsable', line };
            }
        });
}

function readLines(file) {
    if (!fs.existsSync(file)) {
        return [];
    }
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.length > 0);
}

function capturePageErrors(page) {
    const errors = [];
    page.on('console', message => {
        if (message.type() === 'error') {
            errors.push(message.text());
        }
    });
    page.on('pageerror', error => errors.push(String(error)));
    return errors;
}

function isSeriousPageError(message) {
    return !/favicon|ERR_FILE_NOT_FOUND|Failed to load resource/i.test(message);
}

function isUnexpectedPageError(message) {
    // During the deliberate outage the renderer logs connection-refused and
    // channel-reconnect errors. Anything else is unexpected.
    return !/ERR_CONNECTION_REFUSED|reconnecting channel|WebSocket|socket\.io|Failed to load resource/i.test(message);
}

function summarizeWindow(snapshotValue, bootValue, body, errors) {
    return {
        boot: bootValue,
        authMode: snapshotValue.authMode,
        lastReconnect: snapshotValue.lastReconnect,
        tasks: snapshotValue.tasks.map(entry => ({
            taskId: entry.taskId,
            state: entry.state,
            lastSeq: entry.lastSeq,
            events: entry.events.length,
            counters: entry.counters
        })),
        bodyText: body.slice(0, 8000),
        errors: errors.slice(0, 20)
    };
}

function sampleProcesses() {
    const script = `
$p = Get-Process -Name 'Violette ADE Packaged Restart Gate' -ErrorAction SilentlyContinue
if ($p) {
  $sum = ($p | Measure-Object WorkingSet64 -Sum).Sum
  $privateSum = ($p | Measure-Object PrivateMemorySize64 -Sum).Sum
  [pscustomobject]@{ count = $p.Count; workingSetBytes = $sum; privateBytes = $privateSum; pids = @($p.Id) } | ConvertTo-Json -Compress
} else { '{"count":0}' }
`;
    const output = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
    try {
        return JSON.parse((output.stdout ?? '{"count":0}').trim());
    } catch {
        return { count: 0, raw: output.stdout ?? '' };
    }
}

function persistEvidence(result) {
    const target = path.join(evidenceDir, `${result.scenario}.json`);
    fs.writeFileSync(target, `${JSON.stringify(result, undefined, 2)}\n`);
    for (const [name, source] of [
        ['journal', result.journal],
        ['lifecycle', result.lifecycle],
        ['backend-log', result.backendLog]
    ]) {
        if (fs.existsSync(source)) {
            fs.copyFileSync(source, path.join(evidenceDir, `${result.scenario}.${name}${path.extname(source)}`));
        }
    }
    if (fs.existsSync(result.journal)) {
        fs.writeFileSync(
            path.join(evidenceDir, `${result.scenario}.journal.sha256`),
            `${crypto.createHash('sha256').update(fs.readFileSync(result.journal)).digest('hex')}\n`
        );
    }
}

async function closeApp(app) {
    if (!app) {
        return;
    }
    // Keep-alive intentionally stops Playwright's default close flow (it closes
    // the windows and waits for the process to exit on its own). Ask the main
    // process to quit, then force the child if it does not.
    try {
        await Promise.race([
            app.evaluate(({ app: electronApp }) => electronApp.quit()),
            delay(1500)
        ]);
    } catch {
        // The process may already be gone.
    }
    try {
        await Promise.race([app.close(), delay(4000)]);
    } catch {
        // The process may already be gone.
    }
    try {
        const child = app.process();
        if (child.exitCode === null && child.signalCode === null) {
            child.kill();
        }
    } catch {
        // Ignore.
    }
    // A keep-alive process can leave Chromium children behind. They would
    // hold the next scenario's cache/lock, so terminate the whole image.
    spawnSync('taskkill', ['/IM', 'Violette ADE Packaged Restart Gate.exe', '/T', '/F'], { stdio: 'ignore' });
    await delay(500);
}

function lastSeqOf(loaded, taskId) {
    const events = loaded.eventsByTask.get(taskId) ?? [];
    return events.length === 0 ? 0 : events[events.length - 1].seq;
}

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function valueOf(flag) {
    const index = process.argv.indexOf(flag);
    return index === -1 ? undefined : process.argv[index + 1];
}
