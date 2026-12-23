/**
 * G1 development launch: start the real Electron app, verify the workbench and
 * task console, then run the native and node-pty probes inside Electron.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { delay } from './backend-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = path.join(appRoot, '.gate-data', `electron-dev-${runId}`);
const journal = path.join(runDir, 'events.jsonl');
fs.mkdirSync(runDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const result = {
    test: 'G1-electron-development-launch',
    runId,
    startedAt: new Date().toISOString(),
    checks: {},
    evidence: {},
    error: undefined
};

let app;
try {
    app = await electron.launch({
        executablePath: path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe'),
        args: [appRoot, '--no-sandbox'],
        cwd: appRoot,
        env: {
            ...process.env,
            VIOLETTE_GATE_JOURNAL: journal,
            VIOLETTE_GATE_PORT: '3100',
            VIOLETTE_GATE_SELFTEST: '0',
            THEIA_CONFIG_DIR: path.join(runDir, 'theia-config'),
            VIOLETTE_ADE_SAMPLE_ROOT: path.join(appRoot, 'sample-workspace')
        },
        timeout: 120_000
    });
    const page = await app.firstWindow({ timeout: 120_000 });
    const consoleErrors = [];
    page.on('console', message => {
        if (message.type() === 'error') {
            consoleErrors.push(message.text());
        }
    });
    page.on('pageerror', error => consoleErrors.push(String(error)));
    await page.waitForFunction(() => Boolean(window.__violetteGate?.ready), null, { timeout: 120_000 });
    await page.evaluate(() => window.__violetteGate.acceptWorkspaceTrust());
    await delay(2000);
    await page.evaluate(() => window.__violetteGate.openConsole());
    await delay(1000);

    result.checks.workbenchWindowOpened = true;
    result.checks.taskConsoleRendered = await page.waitForSelector('[data-testid="task-console"]', { state: 'visible', timeout: 30_000 })
        .then(() => true, () => false);
    result.evidence.taskConsoleText = await page.evaluate(() =>
        (document.querySelector('[data-testid="task-console"]')?.innerText ?? '').slice(0, 1500));
    result.checks.customCommandContributionLoaded = await page.evaluate(() =>
        Boolean(window.__violetteGate) && typeof window.__violetteGate.openConsole === 'function');

    const gateInfo = await page.evaluate(() => window.__violetteGate.gateInfo());
    result.evidence.gateInfo = gateInfo;
    result.checks.backendForkedUnderElectron = gateInfo?.versions?.electron === '45.4.1';

    await page.evaluate(() => window.__violetteGate.start('alpha'));
    const reachedApproval = await waitFor(async () => {
        const snapshot = await page.evaluate(() => window.__violetteGate.snapshot());
        return snapshot.tasks.find(task => task.taskId === 'alpha')?.state === 'waiting-approval';
    }, 30_000);
    result.checks.alphaRunReachedApproval = reachedApproval;
    const approval = await page.evaluate(() => {
        const snapshot = window.__violetteGate.snapshot();
        return snapshot.tasks.find(task => task.taskId === 'alpha')?.pendingApproval;
    });
    if (approval) {
        await page.evaluate(({ approvalId }) => window.__violetteGate.approve('alpha', approvalId), { approvalId: approval.approvalId });
    }
    result.checks.alphaRunCompleted = await waitFor(async () => {
        const snapshot = await page.evaluate(() => window.__violetteGate.snapshot());
        return snapshot.tasks.find(task => task.taskId === 'alpha')?.state === 'completed';
    }, 30_000);

    const native = await page.evaluate(() => window.__violetteGate.nativeInfo());
    result.evidence.native = native;
    result.checks.nativeModulesLoadedInElectron = ['node-pty', 'keytar', 'drivelist', 'native-keymap']
        .every(name => (native?.modules ?? []).some(module => module.name === name && module.loaded));

    const pty = await page.evaluate(() => window.__violetteGate.ptyProbe());
    result.evidence.pty = pty;
    result.checks.nodePtyInElectron = pty?.ok === true;

    await page.evaluate(() => window.__violetteGate.openTerminal());
    await delay(1200);
    result.checks.theiaTerminalRenderedInElectron = await page.waitForSelector('.xterm', { state: 'attached', timeout: 30_000 })
        .then(() => true, () => false);
    result.evidence.terminalDom = await page.evaluate(() => ({
        xterm: document.querySelectorAll('.xterm').length,
        terminalContainer: document.querySelectorAll('.terminal-container').length,
        text: (document.querySelector('.xterm-rows')?.textContent ?? '').slice(0, 500)
    }));

    await page.screenshot({ path: path.join(evidenceDir, 'electron-dev.png'), fullPage: false });
    result.evidence.bodyText = (await page.evaluate(() => document.body.innerText)).slice(0, 16_000);
    result.evidence.consoleErrors = consoleErrors.slice(0, 50);

    result.passed = Object.values(result.checks).every(Boolean);
    result.finishedAt = new Date().toISOString();
    if (!result.passed) {
        result.error = 'One or more development Electron checks failed.';
    }
} catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.passed = false;
    result.finishedAt = new Date().toISOString();
} finally {
    try {
        await app?.close();
    } catch {
        // Ignore.
    }
    fs.writeFileSync(path.join(evidenceDir, 'electron-dev.json'), `${JSON.stringify(result, undefined, 2)}\n`);
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, error: result.error }, undefined, 2));
    process.exitCode = result.passed ? 0 : 1;
}

async function waitFor(predicate, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await predicate()) {
                return true;
            }
        } catch {
            // Ignore.
        }
        await delay(200);
    }
    return false;
}
