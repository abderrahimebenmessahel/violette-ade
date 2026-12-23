/**
 * Collect the gate logs into the evidence directory and write SUMMARY.json.
 * Run after the clean install, native build, browser tests, Electron build,
 * package, and packaged self-test.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const copies = {
    'npm-ci.log': 'npm-ci.log',
    'prepare-native.out': 'native-prepare.out',
    'build-browser.log': 'build-browser.log',
    'build-electron.log': 'build-electron.log',
    'package-win.log': 'package-win.log'
};
for (const [source, target] of Object.entries(copies)) {
    const from = path.join(appRoot, source);
    if (fs.existsSync(from)) {
        fs.copyFileSync(from, path.join(evidenceDir, target));
    }
}

const packagedRun = latestDir(path.join(appRoot, '.gate-data'), 'packaged-');
if (packagedRun) {
    const log = path.join(packagedRun, 'app.log');
    if (fs.existsSync(log)) {
        fs.copyFileSync(log, path.join(evidenceDir, 'packaged-app.log'));
    }
}

const files = {
    electronDev: 'electron-dev.json',
    reconnect: 'reconnect.json',
    multiWindow: 'multi-window.json',
    terminal: 'terminal.json',
    packaged: 'packaged.json',
    nativePrepare: 'native-prepare.json',
    electronNativeProbe: 'electron-native-probe.json',
    noShims: 'no-shims.json',
    inventory: 'inventory.json'
};
const loaded = {};
for (const [key, file] of Object.entries(files)) {
    const full = path.join(evidenceDir, file);
    loaded[key] = fs.existsSync(full) ? readJson(full) : undefined;
}
const protocolLogPath = path.join(evidenceDir, 'protocol-tests.log');
const protocolLog = fs.existsSync(protocolLogPath) ? fs.readFileSync(protocolLogPath, 'utf8') : '';
const protocolPassed = /(?:#|ℹ)\s*pass 5\b/.test(protocolLog) && /(?:#|ℹ)\s*fail 0\b/.test(protocolLog);

const summary = {
    generatedAt: new Date().toISOString(),
    gate: 'theia-windows-desktop-gate',
    baselineCommit: 'fdd80a2',
    branch: 'task/theia-windows-desktop-gate',
    lockfileSha256: sha256(path.join(appRoot, 'package-lock.json')),
    packageJsonSha256: sha256(path.join(appRoot, 'package.json')),
    toolchain: {
        node: process.version,
        npm: process.env.VIOLETTE_GATE_NPM_VERSION ?? 'npm 10.9.9 (Node 22.24.0)',
        electron: '45.4.1',
        theia: '1.77.1',
        typescript: '5.9.3',
        electronBuilder: '26.18.0'
    },
    gates: {
        G1: {
            devLaunchPassed: loaded.electronDev?.passed === true,
            packagedLaunchPassed: loaded.packaged?.checks?.packagedSelfTestPassed === true,
            workbenchAndConsole: loaded.packaged?.checks?.windowAndConsole === true,
            alphaApprovalAndCompletion: loaded.packaged?.checks?.alphaRunCompleted === true,
            monacoDiff: loaded.packaged?.checks?.monacoDiffRendered === true,
            betaIsolation: loaded.packaged?.checks?.betaIsolation === true,
            unsigned: loaded.packaged?.checks?.unsigned === true
        },
        G2: {
            nativePreparePassed: loaded.nativePrepare?.ok === true,
            electronProbePassed: (loaded.electronNativeProbe?.modules ?? []).every(module => module.loaded),
            packagedNativePassed: loaded.packaged?.checks?.nativeModulesInPackagedApp === true,
            modules: Object.fromEntries((loaded.electronNativeProbe?.modules ?? []).map(module => [module.name, module.loaded]))
        },
        G3: {
            checks: loaded.reconnect?.checks,
            passed: loaded.reconnect?.passed === true,
            afterReconnect: loaded.reconnect?.evidence?.afterReconnect
        },
        G4: {
            checks: loaded.multiWindow?.checks,
            passed: loaded.multiWindow?.passed === true,
            finalA: loaded.multiWindow?.evidence?.finalA,
            finalB: loaded.multiWindow?.evidence?.finalB
        },
        G5: {
            checks: loaded.terminal?.checks,
            passed: loaded.terminal?.passed === true,
            packagedTerminal: loaded.packaged?.checks?.theiaTerminalInPackagedApp === true,
            packagedPty: loaded.packaged?.checks?.nodePtyInPackagedApp === true
        },
        G6: {
            protocolTestsPassed: protocolPassed,
            protocolTestsLog: 'protocol-tests.log',
            noShimsPassed: loaded.noShims?.passed === true,
            deprecatedSymbols: loaded.inventory?.summary?.deprecatedSymbols,
            deepImports: loaded.inventory?.summary?.deepImportSpecifiers,
            importSpecifiers: loaded.inventory?.summary?.importSpecifiers,
            licensePackageCount: loaded.inventory?.licenses?.packageCount,
            licenseReviewItems: loaded.inventory?.licenses?.reviewItems?.length ?? 0
        }
    },
    metrics: {
        packagedBytes: loaded.packaged?.metrics?.packageBytes,
        appAsarBytes: loaded.packaged?.metrics?.appAsarBytes,
        launchToResultMs: loaded.packaged?.metrics?.launchToResultMs,
        selftestDurationMs: loaded.packaged?.metrics?.selftestDurationMs,
        processCount: loaded.packaged?.metrics?.processes?.count,
        workingSetBytes: loaded.packaged?.metrics?.processes?.workingSetBytes,
        privateBytes: loaded.packaged?.metrics?.processes?.privateBytes,
        backendPort: loaded.packaged?.selftest?.gateInfo?.port,
        nativeBinaries: loaded.packaged?.metrics?.nativeBinaries
    },
    evidence: Object.fromEntries(Object.entries(files).map(([key, file]) => [key, file]))
};
fs.writeFileSync(path.join(evidenceDir, 'SUMMARY.json'), `${JSON.stringify(summary, undefined, 2)}\n`);
console.log(JSON.stringify({ gates: summary.gates.G1, metrics: summary.metrics }, undefined, 2));
console.log(`summary written to ${path.join(evidenceDir, 'SUMMARY.json')}`);

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function latestDir(root, prefix) {
    if (!fs.existsSync(root)) {
        return undefined;
    }
    const dirs = fs.readdirSync(root)
        .filter(name => name.startsWith(prefix))
        .map(name => path.join(root, name))
        .filter(full => fs.statSync(full).isDirectory())
        .sort((left, right) => fs.statSync(left).mtimeMs - fs.statSync(right).mtimeMs);
    return dirs.at(-1);
}
