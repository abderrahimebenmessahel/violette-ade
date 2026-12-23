import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { chromeExecutable, delay, killTree, startBackend, waitForHttp } from './backend-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const runDir = path.join(appRoot, '.gate-data', `transport-${Date.now()}`);
const journal = path.join(runDir, 'events.jsonl');
const port = 3215;
fs.mkdirSync(runDir, { recursive: true });

let backend = startBackend({ appRoot, journal, port, logPath: path.join(runDir, 'backend-1.log') });
let backend2;
let browser;
try {
    await waitForHttp(`http://127.0.0.1:${port}`, 60_000);
    browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true, args: ['--no-sandbox'] });
    const context = await browser.newContext();
    const page = await context.newPage();
    const logs = [];
    page.on('console', message => logs.push(`${message.type()}: ${message.text()}`));
    await page.goto(`http://127.0.0.1:${port}/?gateTasks=alpha`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForFunction(() => Boolean(window.__violetteGate?.ready), null, { timeout: 120_000 });
    const state = async label => {
        const value = await page.evaluate(() => ({
            transport: window.__violetteGate.transport(),
            snapshotOnline: window.__violetteGate.snapshot().online,
            fetchStatus: null
        }));
        console.log(label, JSON.stringify(value));
        return value;
    };
    await state('before-kill');
    killTree(backend.pid);
    await delay(5000);
    const probe = await fetch(`http://127.0.0.1:${port}/`).then(r => `HTTP ${r.status}`, e => `ERR ${e.message}`);
    console.log('port-after-kill', probe);
    await state('5s-after-kill');
    await delay(25000);
    await state('30s-after-kill');
    backend2 = startBackend({ appRoot, journal, port, logPath: path.join(runDir, 'backend-2.log') });
    await waitForHttp(`http://127.0.0.1:${port}`, 60_000);
    console.log('backend2-up');
    await delay(5000);
    await state('5s-after-restart');
    await delay(15000);
    await state('20s-after-restart');
    console.log('logs', JSON.stringify(logs.slice(-30), null, 2));
} finally {
    await browser?.close().catch(() => undefined);
    killTree(backend?.pid);
    killTree(backend2?.pid);
}
