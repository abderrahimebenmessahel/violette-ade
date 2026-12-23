import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function startBackend({ appRoot, journal, port, logPath, extraEnv = {} }) {
    const env = {
        ...process.env,
        VIOLETTE_GATE_JOURNAL: journal,
        VIOLETTE_GATE_PORT: String(port),
        VIOLETTE_ADE_SAMPLE_ROOT: path.join(appRoot, 'sample-workspace'),
        THEIA_CONFIG_DIR: path.join(path.dirname(logPath), 'theia-config'),
        ...extraEnv
    };
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const log = fs.openSync(logPath, 'a');
    const child = spawn(process.execPath, [path.join(appRoot, 'lib', 'backend', 'main.js'), '--port', String(port)], {
        cwd: appRoot,
        env,
        stdio: ['ignore', log, log]
    });
    child.on('exit', code => {
        fs.appendFileSync(logPath, `\n[gate-harness] backend pid=${child.pid} exited code=${code}\n`);
        fs.closeSync(log);
    });
    return { child, pid: child.pid, logPath };
}

export async function waitForHttp(url, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(url, { redirect: 'manual' });
            if (response.status >= 200 && response.status < 500) {
                return true;
            }
            lastError = new Error(`HTTP ${response.status}`);
        } catch (error) {
            lastError = error;
        }
        await delay(250);
    }
    throw new Error(`Timed out waiting for ${url}: ${lastError?.message ?? 'unknown'}`);
}

export function killTree(pid) {
    if (!pid) {
        return;
    }
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
}

export function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function chromeExecutable() {
    const candidates = [
        process.env.VIOLETTE_GATE_CHROME,
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
    ].filter(Boolean);
    const found = candidates.find(candidate => fs.existsSync(candidate));
    if (!found) {
        throw new Error(`No Chromium-family browser found. Tried: ${candidates.join(', ')}`);
    }
    return found;
}
