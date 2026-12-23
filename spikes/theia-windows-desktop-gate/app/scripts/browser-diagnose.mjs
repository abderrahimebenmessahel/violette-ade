import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { chromeExecutable, delay, killTree, startBackend, waitForHttp } from './backend-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const runDir = path.join(appRoot, '.gate-data', `diagnose-${Date.now()}`);
const journal = path.join(runDir, 'events.jsonl');
const port = 3214;
fs.mkdirSync(runDir, { recursive: true });

const backend = startBackend({ appRoot, journal, port, logPath: path.join(runDir, 'backend.log') });
let browser;
try {
    await waitForHttp(`http://127.0.0.1:${port}`, 60_000);
    browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true, args: ['--no-sandbox'] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const messages = [];
    page.on('console', message => messages.push(`console.${message.type()}: ${message.text()}`));
    page.on('pageerror', error => messages.push(`pageerror: ${error.stack || error}`));
    page.on('requestfailed', request => messages.push(`requestfailed: ${request.url()} ${request.failure()?.errorText}`));
    const response = await page.goto(`http://127.0.0.1:${port}/?gateTasks=alpha`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await delay(15_000);
    const state = await page.evaluate(() => ({
        title: document.title,
        ready: Boolean(window.__violetteGate?.ready),
        body: document.body.innerText.slice(0, 4000),
        html: document.body.innerHTML.slice(0, 2000),
        url: location.href
    }));
    console.log(JSON.stringify({ status: response?.status(), state, messages: messages.slice(0, 80) }, undefined, 2));
    await page.screenshot({ path: path.join(runDir, 'diagnose.png') });
} finally {
    await browser?.close().catch(() => undefined);
    killTree(backend.pid);
}
