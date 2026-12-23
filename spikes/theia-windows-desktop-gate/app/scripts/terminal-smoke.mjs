/**
 * G5: supported Theia terminal components plus a direct node-pty probe.
 *
 * - Opens the real Theia terminal widget.
 * - Types a command into xterm and verifies the rendered buffer.
 * - Runs the backend pty probe: command output, stdin, terminate, reopen, all
 *   through node-pty in the backend runtime.
 * - Closes and reopens the terminal widget.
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
const runDir = path.join(appRoot, '.gate-data', `terminal-${runId}`);
const journal = path.join(runDir, 'events.jsonl');
const port = Number(process.env.VIOLETTE_GATE_TERMINAL_PORT ?? 3213);
const baseUrl = `http://127.0.0.1:${port}`;
fs.mkdirSync(runDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const result = {
    test: 'G5-terminal-node-pty',
    runId,
    startedAt: new Date().toISOString(),
    port,
    checks: {},
    evidence: {},
    error: undefined
};

let browser;
let backend;

try {
    backend = startBackend({ appRoot, journal, port, logPath: path.join(runDir, 'backend.log') });
    await waitForHttp(baseUrl, 90_000);

    browser = await chromium.launch({
        executablePath: chromeExecutable(),
        headless: true,
        args: ['--no-sandbox', '--disable-gpu']
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/?gateTasks=alpha`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await page.waitForFunction(() => Boolean(window.__violetteGate?.ready), null, { timeout: 120_000 });

    // Drive the real Theia TerminalWidget: create/start, send text, read its
    // xterm buffer, close it, and create a second terminal.
    const ui = await page.evaluate(() => window.__violetteGate.terminalUiProbe());
    result.evidence.terminalUi = ui;
    const uiSteps = new Map((ui?.steps ?? []).map(step => [step.name, step.ok]));
    result.checks.theiaTerminalOpened = uiSteps.get('create-terminal') === true;
    result.checks.theiaTerminalAcceptedInput = uiSteps.get('command-output') === true;
    result.checks.theiaTerminalClosed = uiSteps.get('close-terminal') === true;
    result.checks.theiaTerminalReopened = uiSteps.get('reopen-terminal') === true
        && uiSteps.get('reopened-command-output') === true;

    const pty = await page.evaluate(() => window.__violetteGate.ptyProbe());
    result.evidence.pty = pty;
    result.checks.nodePtyLoaded = pty?.nodePtyVersion === '1.2.0-beta.12';
    result.checks.ptyCommandOutput = pty?.steps?.find(step => step.name === 'verify-command-output')?.ok === true;
    result.checks.ptyInput = pty?.steps?.find(step => step.name === 'send-input')?.ok === true;
    result.checks.ptyTerminate = pty?.steps?.find(step => step.name === 'terminate-process')?.ok === true;
    result.checks.ptyReopen = pty?.steps?.find(step => step.name === 'reopen-terminal')?.ok === true;

    // Leave a terminal open for the screenshot.
    await page.evaluate(() => window.__violetteGate.openTerminal());
    await page.waitForSelector('.xterm, .terminal-container', { state: 'attached', timeout: 30_000 }).catch(() => undefined);

    const native = await page.evaluate(() => window.__violetteGate.nativeInfo());
    result.evidence.native = native;
    const required = ['node-pty', 'keytar', 'drivelist', 'native-keymap'];
    const modules = native?.modules ?? [];
    for (const name of required) {
        result.checks[`native:${name}`] = modules.some(module => module.name === name && module.loaded);
    }
    result.checks.nativeFfmpegResolved = modules.some(module => module.name === '@theia/ffmpeg' && module.loaded);

    const gateInfo = await page.evaluate(() => window.__violetteGate.gateInfo());
    result.evidence.gateInfo = gateInfo;

    await page.screenshot({ path: path.join(evidenceDir, 'terminal.png'), fullPage: false });

    result.passed = Object.values(result.checks).every(Boolean);
    result.finishedAt = new Date().toISOString();
    if (!result.passed) {
        result.error = 'One or more G5 checks failed.';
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
    fs.writeFileSync(path.join(evidenceDir, 'terminal.json'), `${JSON.stringify(result, undefined, 2)}\n`);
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
