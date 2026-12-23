/**
 * CI-only guard for the standard Windows toolchain gate.
 *
 * The gate must prove the packaged application was compiled from source with
 * the installed Visual Studio Build Tools. This script is the explicit
 * rejection of every shortcut the local evidence once used:
 *
 *   - VIOLETTE_GATE_ALLOW_PREBUILT / VIOLETTE_GATE_NATIVE_PREBUILT (prebuilt fallback)
 *   - native-prepare.json reporting mode=prebuilt-fallback or copy-prebuilt
 *   - native addons that are not real x64 PE files (stubs, text, ARM/x86 PE)
 *   - packaged addons that do not match the freshly compiled hashes
 *   - Module._load patches and drivelist shims (evidence/no-shims.json)
 *
 *   node scripts/ci-assert-standard-toolchain.mjs --preflight
 *   node scripts/ci-assert-standard-toolchain.mjs --post
 *
 * --preflight runs before npm ci: it records the runner toolchain inventory and
 * refuses a prebuilt/fallback configuration. --post runs after packaging and
 * reads the recorded evidence plus the packaged output.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
const unpacked = path.join(appRoot, 'dist', 'win-unpacked');
ffs(evidenceDir);

const mode = process.argv.includes('--preflight') ? 'preflight'
    : process.argv.includes('--post') ? 'post'
    : undefined;
if (!mode) {
    console.error('Usage: node scripts/ci-assert-standard-toolchain.mjs --preflight|--post');
    process.exit(2);
}

const vswhere = 'C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe';
const sdkRoot = process.env.VIOLETTE_WINDOWS_SDK_ROOT ?? 'C:/Program Files (x86)/Windows Kits/10';

const report = {
    checkedAt: new Date().toISOString(),
    mode,
    runner: {
        platform: process.platform,
        arch: process.arch,
        os: process.env.OS ?? null,
        imageOS: process.env.ImageOS ?? null,
        imageVersion: process.env.ImageVersion ?? null,
        runnerName: process.env.RUNNER_NAME ?? null,
        workflowRunId: process.env.GITHUB_RUN_ID ?? null,
        workflowAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
        gitSha: process.env.GITHUB_SHA ?? null,
        ref: process.env.GITHUB_REF ?? null,
        repository: process.env.GITHUB_REPOSITORY ?? null
    },
    inventory: toolchainInventory(),
    checks: {},
    failures: []
};

check('noPrebuiltAllowFlag', !process.env.VIOLETTE_GATE_ALLOW_PREBUILT);
check('noPrebuiltSource', !process.env.VIOLETTE_GATE_NATIVE_PREBUILT);
const fallbackMarkers = grepFallbackSessionFiles();
check('noPrebuiltFallbackFiles', fallbackMarkers.length === 0, fallbackMarkers.join(', '));

if (mode === 'post') {
    const native = readJson(path.join(evidenceDir, 'native-prepare.json'));
    const prereqs = readJson(path.join(evidenceDir, 'prerequisites.json'));
    const noShims = readJson(path.join(evidenceDir, 'no-shims.json'));

    check('nativePrepareSucceeded', native?.ok === true, native?.error);
    check('nativePrepareStandardMode', native?.mode === 'standard-vs-build-tools', `mode=${native?.mode}`);
    check('nativePrepareReproducible', native?.reproducible === true);
    check('nativePrepareNoPrebuiltCopy', !(native?.actions ?? []).some(action => action.action === 'copy-prebuilt'));
    check('nativePrepareUsedVisualStudio', Boolean(native?.toolchain?.visualStudio), native?.toolchain?.visualStudio ?? 'null');
    check('nativePreparePinnedMsvc', Boolean(native?.toolchain?.msvcVersion) && native?.toolchain?.msvcVersion !== 'unknown');
    check('nativePreparePinnedSdk', Boolean(native?.toolchain?.sdkVersion) && native?.toolchain?.sdkVersion !== 'unknown');

    const compiled = ['drivelist', 'keymapping', 'ffmpeg'];
    for (const name of compiled) {
        const action = (native?.actions ?? []).find(entry => entry.name === name);
        check(`nativeCompiled:${name}`, action?.action === 'build', action ? `action=${action.action}` : 'missing');
        check(`nativeCompiledBinarySize:${name}`, action?.action === 'build' && (action?.size ?? 0) > 4096,
            action ? `${action.size} bytes` : 'missing');
    }

    check('prerequisitesOk', prereqs?.ok === true);
    check('prerequisitesReproducible', prereqs?.reproducible === true);
    check('prerequisitesStandardToolchain', prereqs?.checks?.visualStudioBuildTools === true);
    check('prerequisitesMsvcPinned', prereqs?.checks?.msvcPinned === true,
        `observed ${prereqs?.observed?.msvcVersion} pinned ${prereqs?.pinned?.msvc}`);
    check('prerequisitesSdkPinned', prereqs?.checks?.windowsSdkPinned === true,
        `observed ${prereqs?.observed?.windowsSdkVersion} pinned ${prereqs?.pinned?.windowsSdk}`);
    check('prerequisitesNoPrebuiltFallback', !prereqs?.observed?.prebuiltFallback);

    check('noShimsEvidencePassed', noShims?.passed === true);
    check('noGlobalModuleLoadPatch', noShims?.checks?.noForbiddenPatterns === true);
    check('packagedBinariesReal', noShims?.checks?.allNativeBinariesReal === true);

    // The packaged addons must be byte-identical to what this run compiled.
    const packaged = packagedNativeFiles();
    report.packagedNative = packaged;
    for (const name of compiled) {
        const action = (native?.actions ?? []).find(entry => entry.name === name);
        const file = packaged.find(entry => entry.name === name);
        check(`packagedMatchesCompiled:${name}`,
            Boolean(action?.sha256) && file?.sha256 === action.sha256,
            `${file?.sha256 ?? 'missing'} vs ${action?.sha256 ?? 'missing'}`);
    }
    for (const entry of packaged) {
        check(`packagedRealX64Pe:${entry.name}`,
            entry.pe === true && entry.machine === 0x8664 && entry.bytes > 4096,
            `magic=${entry.magic} machine=${entry.machine === null ? 'null' : `0x${entry.machine.toString(16)}`} bytes=${entry.bytes}`);
    }
}

report.passed = report.failures.length === 0;
const evidenceName = mode === 'preflight' ? 'ci-preflight.json' : 'ci-standard-toolchain.json';
fs.writeFileSync(path.join(evidenceDir, evidenceName), `${JSON.stringify(report, undefined, 2)}\n`);
console.log(JSON.stringify({
    passed: report.passed,
    mode,
    checks: report.checks,
    failures: report.failures,
    inventory: report.inventory
}, undefined, 2));
if (!report.passed) {
    console.error(`\n[ci-standard-toolchain] ${report.failures.length} rejection(s); the build is not a standard-toolchain build.`);
    process.exitCode = 1;
}

function check(id, ok, detail) {
    report.checks[id] = ok === true;
    if (ok !== true) {
        report.failures.push({ id, detail: detail ?? null });
    }
}

function readJson(file) {
    if (!fs.existsSync(file)) {
        report.failures.push({ id: `missingEvidence:${path.basename(file)}`, detail: file });
        return undefined;
    }
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        report.failures.push({ id: `unreadableEvidence:${path.basename(file)}`, detail: String(error) });
        return undefined;
    }
}

function grepFallbackSessionFiles() {
    // A checked-in/leftover fallback marker would mean the run was configured
    // for prebuilt addons even if the environment no longer says so.
    const markers = [
        path.join(appRoot, '.gate-data', 'prebuilt'),
        path.join(appRoot, 'scripts', 'native', 'prebuilt')
    ];
    return markers.filter(marker => fs.existsSync(marker));
}

function toolchainInventory() {
    return {
        node: process.version,
        npm: npmVersion(),
        vswhere: fs.existsSync(vswhere) ? vswhere : null,
        visualStudioInstalls: vsWhereAll(),
        msvcVersions: msvcVersions(),
        windowsSdkVersions: sdkVersions(),
        pinned: {
            msvc: process.env.VIOLETTE_MSVC_VERSION ?? null,
            windowsSdk: process.env.VIOLETTE_WINDOWS_SDK_VERSION ?? null
        }
    };
}

function npmVersion() {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    return spawnSync(npm, ['-v'], { encoding: 'utf8', shell: true }).stdout?.trim() || 'unknown';
}

function vsWhereAll() {
    if (!fs.existsSync(vswhere)) {
        return [];
    }
    const result = spawnSync(vswhere, [
        '-all', '-products', '*',
        '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
        '-format', 'json', '-utf8'
    ], { encoding: 'utf8' });
    try {
        return (JSON.parse(result.stdout ?? '[]') ?? []).map(install => ({
            installationPath: install.installationPath,
            displayName: install.displayName,
            installationVersion: install.installationVersion
        }));
    } catch {
        return [];
    }
}

function msvcVersions() {
    return vsWhereAll().flatMap(install => {
        const root = path.join(install.installationPath, 'VC', 'Tools', 'MSVC');
        return fs.existsSync(root)
            ? fs.readdirSync(root, { withFileTypes: true })
                .filter(entry => entry.isDirectory())
                .map(entry => ({ install: install.installationPath, version: entry.name }))
            : [];
    });
}

function sdkVersions() {
    const root = path.join(sdkRoot, 'Include');
    return fs.existsSync(root)
        ? fs.readdirSync(root, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && /^10\.0\.\d+\.\d+$/.test(entry.name))
            .map(entry => entry.name)
        : [];
}

function packagedNativeFiles() {
    const files = [
        ['drivelist', 'drivelist/build/Release/drivelist.node'],
        ['keymapping', 'native-keymap/build/Release/keymapping.node'],
        ['keytar', 'keytar/build/Release/keytar.node'],
        ['node-pty:conpty', 'node-pty/prebuilds/win32-x64/conpty.node'],
        ['node-pty:conpty_console_list', 'node-pty/prebuilds/win32-x64/conpty_console_list.node'],
        ['ffmpeg', '@theia/ffmpeg/build/Release/ffmpeg.node']
    ];
    return files.map(([name, relative]) => {
        const file = path.join(unpacked, 'resources', 'app.asar.unpacked', 'node_modules', relative);
        if (!fs.existsSync(file)) {
            return { name, file: relative, exists: false, pe: false, machine: null, magic: null, bytes: 0, sha256: null };
        }
        const buffer = fs.readFileSync(file);
        const machine = peMachine(buffer);
        return {
            name,
            file: relative,
            exists: true,
            pe: machine !== null,
            magic: buffer.subarray(0, 2).toString('latin1'),
            machine,
            bytes: buffer.length,
            sha256: crypto.createHash('sha256').update(buffer).digest('hex')
        };
    });
}

/** Read the PE COFF machine type, or undefined when the file is not a PE image. */
function peMachine(buffer) {
    if (buffer.length < 0x40) {
        return null;
    }
    if (buffer.subarray(0, 2).toString('latin1') !== 'MZ') {
        return null;
    }
    const peOffset = buffer.readUInt32LE(0x3c);
    if (peOffset + 6 > buffer.length) {
        return null;
    }
    if (buffer.subarray(peOffset, peOffset + 4).toString('latin1') !== 'PE\0\0') {
        return null;
    }
    return buffer.readUInt16LE(peOffset + 4);
}

function ffs(dir) {
    fs.mkdirSync(dir, { recursive: true });
}
