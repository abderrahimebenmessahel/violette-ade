/**
 * G1/G2/G5 packaged-app gate: launch the unsigned Windows app, let its
 * in-app self-test exercise the workbench, task console, diff, native modules,
 * Theia terminal and node-pty, then collect the result and package metrics.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { delay } from './backend-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
const unpacked = path.join(appRoot, 'dist', 'win-unpacked');
const exe = path.join(unpacked, 'Violette ADE Desktop Gate.exe');
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = path.join(appRoot, '.gate-data', `packaged-${runId}`);
const resultPath = path.join(runDir, 'selftest.json');
const journal = path.join(runDir, 'events.jsonl');
const logPath = path.join(runDir, 'app.log');
fs.mkdirSync(runDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const result = {
    test: 'G1-G2-G5-packaged-unsigned-windows-app',
    runId,
    startedAt: new Date().toISOString(),
    exe,
    checks: {},
    metrics: {},
    error: undefined
};

let child;
try {
    if (!fs.existsSync(exe)) {
        throw new Error(`Packaged executable not found: ${exe}`);
    }
    const portBusy = spawnSync('powershell', ['-NoProfile', '-Command',
        "(Get-NetTCPConnection -LocalPort 3100 -ErrorAction SilentlyContinue | Measure-Object).Count"
    ], { encoding: 'utf8' });
    if (Number((portBusy.stdout ?? '0').trim()) > 0) {
        throw new Error('Port 3100 is already in use; the packaged backend cannot start.');
    }

    const log = fs.openSync(logPath, 'w');
    const launchAt = Date.now();
    child = spawn(exe, [], {
        cwd: unpacked,
        env: {
            ...process.env,
            VIOLETTE_GATE_SELFTEST: '1',
            VIOLETTE_GATE_RESULT: resultPath,
            VIOLETTE_GATE_JOURNAL: journal,
            VIOLETTE_GATE_PORT: '3100',
            THEIA_CONFIG_DIR: path.join(runDir, 'theia-config')
        },
        stdio: ['ignore', log, log]
    });
    result.metrics.packagedPid = child.pid;

    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline && !fs.existsSync(resultPath)) {
        await delay(1000);
    }
    result.metrics.launchToResultMs = Date.now() - launchAt;
    if (!fs.existsSync(resultPath)) {
        const logTail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-6000) : '';
        throw new Error(`Timed out waiting for the packaged self-test result.\n${logTail}`);
    }

    const selftest = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    result.selftest = selftest;
    result.checks.packagedSelfTestPassed = selftest.passed === true;
    result.checks.windowAndConsole = selftest.checks?.['console-opened'] === true;
    result.checks.alphaRunCompleted = selftest.checks?.['alpha-completed'] === true;
    result.checks.monacoDiffRendered = selftest.checks?.['diff-rendered'] === true;
    result.checks.betaIsolation = selftest.checks?.['beta-transcript-isolated'] === true;
    result.checks.theiaTerminalInPackagedApp = selftest.checks?.['terminal-opened'] === true
        && selftest.checks?.['terminal-ui-probe'] === true;
    result.checks.nodePtyInPackagedApp = selftest.checks?.['pty-probe-ok'] === true;
    result.checks.nativeModulesInPackagedApp = selftest.checks?.['native-required-loaded'] === true
        && selftest.checks?.['native-ffmpeg-resolved'] === true;
    result.checks.journalActiveInPackagedApp = selftest.checks?.['gate-info-has-journal'] === true;
    result.checks.unsigned = true; // Built with signAndEditExecutable: false.

    // Process memory + screenshot while the app is still open.
    result.metrics.processes = sampleProcesses();
    const screenshot = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(appRoot, 'scripts', 'screenshot.ps1'),
        '-ProcessName', 'Violette ADE Desktop Gate',
        '-OutPath', path.join(evidenceDir, 'packaged.png')
    ], { encoding: 'utf8' });
    result.metrics.screenshot = {
        exitCode: screenshot.status,
        stderr: (screenshot.stderr ?? '').slice(-500)
    };

    result.metrics.packageBytes = directorySize(unpacked);
    result.metrics.appAsarBytes = fs.statSync(path.join(unpacked, 'resources', 'app.asar')).size;
    result.metrics.exeSha256 = sha256(exe);
    result.metrics.nativeBinaries = nativeMetrics(unpacked);
    result.metrics.selftestDurationMs = selftest.durationMs;

    result.passed = Object.values(result.checks).every(Boolean);
    result.finishedAt = new Date().toISOString();
    if (!result.passed) {
        result.error = 'One or more packaged-app checks failed.';
    }
} catch (error) {
    result.error = error instanceof Error ? error.stack ?? error.message : String(error);
    result.passed = false;
    result.finishedAt = new Date().toISOString();
} finally {
    if (child?.pid) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    fs.writeFileSync(path.join(evidenceDir, 'packaged.json'), `${JSON.stringify(result, undefined, 2)}\n`);
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, metrics: result.metrics, error: result.error?.slice(0, 2000) }, undefined, 2));
    process.exitCode = result.passed ? 0 : 1;
}

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function directorySize(dir) {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            total += directorySize(full);
        } else if (entry.isFile()) {
            total += fs.statSync(full).size;
        }
    }
    return total;
}

function sampleProcesses() {
    const script = `
$p = Get-Process -Name 'Violette ADE Desktop Gate' -ErrorAction SilentlyContinue
if ($p) {
  $sum = ($p | Measure-Object WorkingSet64 -Sum).Sum
  $privateSum = ($p | Measure-Object PrivateMemorySize64 -Sum).Sum
  [pscustomobject]@{ count = $p.Count; workingSetBytes = $sum; privateBytes = $privateSum } | ConvertTo-Json -Compress
} else { '{"count":0}' }
`;
    const output = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
    try {
        return JSON.parse((output.stdout ?? '{"count":0}').trim());
    } catch {
        return { count: 0, raw: output.stdout ?? '' };
    }
}

function nativeMetrics(root) {
    const files = [
        path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'drivelist', 'build', 'Release', 'drivelist.node'),
        path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'native-keymap', 'build', 'Release', 'keymapping.node'),
        path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'keytar', 'build', 'Release', 'keytar.node'),
        path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty.node'),
        path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', '@theia', 'ffmpeg', 'build', 'Release', 'ffmpeg.node')
    ];
    return files.map(file => {
        if (!fs.existsSync(file)) {
            return { file, exists: false };
        }
        const stat = fs.statSync(file);
        const header = fs.readFileSync(file).subarray(0, 2).toString('latin1');
        return {
            file: path.relative(root, file).replace(/\\/g, '/'),
            exists: true,
            bytes: stat.size,
            peMagic: header === 'MZ',
            sha256: sha256(file)
        };
    });
}
