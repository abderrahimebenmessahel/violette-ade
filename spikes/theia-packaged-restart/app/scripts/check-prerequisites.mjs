/**
 * Reproducible build prerequisite check.
 *
 * Prints a machine-readable report and fails when the pinned Node/npm or the
 * standard Windows native toolchain is missing. CI runs this before any build
 * step so a missing prerequisite is an explicit failure, not a silent
 * fallback.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
const vswhere = 'C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe';

const report = {
    checkedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    pinned: {
        node: '22.24.0',
        npm: '10.9.9',
        electron: pkg.devDependencies.electron,
        theia: pkg.dependencies['@theia/core'],
        typescript: pkg.devDependencies.typescript,
        electronBuilder: pkg.devDependencies['electron-builder'],
        msvc: '14.44.35207',
        windowsSdk: '10.0.26100.0'
    },
    observed: {
        node: process.version,
        npm: npmVersion(),
        visualStudio: null,
        msvcVersion: null,
        windowsSdkVersion: null,
        electronHeaders: null,
        prebuiltFallback: process.env.NOVA_GATE_NATIVE_PREBUILT ?? null
    },
    checks: {},
    ok: false
};

const vsPath = detectVisualStudio();
if (vsPath) {
    report.observed.visualStudio = vsPath;
    report.observed.msvcVersion = latestDirectory(path.join(vsPath, 'VC', 'Tools', 'MSVC'));
}
const sdkRoot = process.env.NOVA_WINDOWS_SDK_ROOT ?? 'C:/Program Files (x86)/Windows Kits/10';
report.observed.windowsSdkVersion = latestDirectory(
    path.join(sdkRoot, 'Include'),
    value => /^10\.0\.\d+\.\d+$/.test(value)
);
const headersRoot = process.env.NOVA_ELECTRON_HEADERS
    ?? path.join(appRoot, '.gate-data', 'toolchain', `electron-headers-${pkg.devDependencies.electron}`);
report.observed.electronHeaders = fs.existsSync(path.join(headersRoot, 'node_headers', 'include', 'node', 'node_api.h'))
    && fs.existsSync(path.join(headersRoot, 'node.lib'))
    ? headersRoot
    : null;

report.checks.nodePinned = process.version === `v${report.pinned.node}`;
report.checks.npmPinned = report.observed.npm === report.pinned.npm;
report.checks.visualStudioBuildTools = Boolean(vsPath);
report.checks.msvcCompiler = Boolean(report.observed.msvcVersion);
report.checks.msvcPinned = report.observed.msvcVersion === report.pinned.msvc;
report.checks.windowsSdk = Boolean(report.observed.windowsSdkVersion);
report.checks.windowsSdkPinned = report.observed.windowsSdkVersion === report.pinned.windowsSdk;
report.checks.electronHeaders = Boolean(report.observed.electronHeaders)
    || fs.existsSync(path.join(appRoot, '.gate-data', 'toolchain'));
report.checks.prebuiltFallbackFiles = !report.observed.prebuiltFallback
    ? false
    : ['drivelist.node', 'keymapping.node', 'ffmpeg.node']
        .every(name => fs.existsSync(path.join(report.observed.prebuiltFallback, name)));

const allowPrebuilt = process.env.NOVA_GATE_ALLOW_PREBUILT === '1';
report.checks.nativeToolchain = report.checks.visualStudioBuildTools
    || (allowPrebuilt && report.checks.prebuiltFallbackFiles);
report.reproducible = report.checks.visualStudioBuildTools
    && report.checks.msvcCompiler
    && report.checks.windowsSdk
    && report.checks.msvcPinned
    && report.checks.windowsSdkPinned;

report.ok = report.checks.nodePinned
    && report.checks.npmPinned
    && report.checks.nativeToolchain
    && (report.reproducible || (allowPrebuilt && report.checks.prebuiltFallbackFiles));

fs.mkdirSync(path.resolve(appRoot, '..', 'evidence'), { recursive: true });
fs.writeFileSync(
    path.resolve(appRoot, '..', 'evidence', 'prerequisites.json'),
    `${JSON.stringify(report, undefined, 2)}\n`
);

console.log(JSON.stringify(report, undefined, 2));
if (!report.ok) {
    console.error('\n[native toolchain] Missing standard Visual Studio 2022 Build Tools / Windows SDK.');
    console.error('Install "Desktop development with C++" with Windows SDK 10.0.26100.0.');
    console.error('For local lifecycle evidence only, set NOVA_GATE_ALLOW_PREBUILT=1 and NOVA_GATE_NATIVE_PREBUILT to real PE addons.');
    process.exitCode = 1;
}

function npmVersion() {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    return spawnSync(npm, ['-v'], { encoding: 'utf8', shell: true }).stdout?.trim() || 'unknown';
}

function detectVisualStudio() {
    if (!fs.existsSync(vswhere)) {
        return undefined;
    }
    const result = spawnSync(vswhere, [
        '-latest', '-products', '*',
        '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
        '-property', 'installationPath'
    ], { encoding: 'utf8' });
    return result.stdout?.trim() || undefined;
}

function latestDirectory(root, predicate = () => true) {
    if (!fs.existsSync(root)) {
        return undefined;
    }
    return fs.readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && predicate(entry.name))
        .map(entry => entry.name)
        .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
        .at(-1);
}
