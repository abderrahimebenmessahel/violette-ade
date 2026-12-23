/**
 * Clean-room reproducible build for the packaged gate.
 *
 *   node scripts/clean-build.mjs
 *   node scripts/clean-build.mjs --with-smoke
 *
 * Removes node_modules/lib/src-gen/dist, reinstalls from the committed
 * lockfile with npm 10 / Node 22.24.0, prepares native addons, builds the
 * production Electron target, packages the unsigned application, checks the
 * signature is absent, and records every phase duration.
 *
 * Native compilation needs Visual Studio 2022 Build Tools. On a machine
 * without it, set VIOLETTE_GATE_ALLOW_PREBUILT=1 and VIOLETTE_GATE_NATIVE_PREBUILT to
 * real PE addons; the report then records mode=prebuilt-fallback and
 * nativeToolchainReproducible=false. That is local lifecycle evidence, not a
 * pass of the standard-toolchain gate.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultAppRoot = path.resolve(here, '..');
const appRoot = process.env.VIOLETTE_GATE_BUILD_ROOT
    ? path.resolve(process.env.VIOLETTE_GATE_BUILD_ROOT)
    : defaultAppRoot;
const sourceRoot = process.env.VIOLETTE_GATE_SOURCE_ROOT
    ? path.resolve(process.env.VIOLETTE_GATE_SOURCE_ROOT)
    : appRoot;
const evidenceDir = process.env.VIOLETTE_GATE_EVIDENCE_DIR
    ? path.resolve(process.env.VIOLETTE_GATE_EVIDENCE_DIR)
    : path.resolve(appRoot, '..', 'evidence');
const withSmoke = process.argv.includes('--with-smoke');
if (process.argv.includes('--allow-prebuilt')) {
    process.env.VIOLETTE_GATE_ALLOW_PREBUILT = '1';
}
const allowPrebuilt = process.env.VIOLETTE_GATE_ALLOW_PREBUILT === '1';
const report = {
    startedAt: new Date().toISOString(),
    withSmoke,
    allowPrebuilt,
    buildRoot: appRoot,
    sourceRoot,
    cleanRoomCopy: appRoot !== defaultAppRoot,
    phases: {},
    versions: {},
    package: {},
    reproducible: false,
    gate: 'FAIL',
    ok: false,
    error: undefined
};

const started = Date.now();

try {
    fs.mkdirSync(evidenceDir, { recursive: true });
    killPackagedProcesses();
    report.versions = toolVersions();

    phase('clean', () => {
        for (const name of ['node_modules', 'lib', 'src-gen', 'dist']) {
            fs.rmSync(path.join(appRoot, name), { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
        }
        fs.rmSync(path.join(appRoot, 'packages', 'gate-task-shell', 'lib'), { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
        for (const name of ['esbuild.mjs', 'gen-esbuild.browser.mjs', 'gen-esbuild.node.mjs', 'gen-esbuild.electron.mjs']) {
            fs.rmSync(path.join(appRoot, name), { force: true });
        }
    });

    phase('npm-ci', () => runNpm(['ci', '--ignore-scripts']));
    phase('prerequisites', () => runNode(['scripts/check-prerequisites.mjs']));
    phase('native', () => runNpm(['run', 'prepare:native']));
    phase('build', () => runNpm(['run', 'build:electron:prod']));
    phase('package', () => runNpm(['run', 'package:win']));
    phase('unsigned', () => runNode(['scripts/verify-unsigned.mjs']));

    if (withSmoke) {
        phase('packaged-lifecycle-smoke', () => runNode(['scripts/packaged-lifecycle-smoke.mjs', '--scenario', 'all']));
    }

    phase('package-metrics', () => runNode(['scripts/package-metrics.mjs']));

    const unpacked = path.join(appRoot, 'dist', 'win-unpacked');
    const exe = path.join(unpacked, 'Violette ADE Packaged Restart Gate.exe');
    const asar = path.join(unpacked, 'resources', 'app.asar');
    report.package = {
        unpackedBytes: directorySize(unpacked),
        appAsarBytes: fs.existsSync(asar) ? fs.statSync(asar).size : null,
        exeSha256: fs.existsSync(exe) ? sha256(exe) : null,
        exeBytes: fs.existsSync(exe) ? fs.statSync(exe).size : null
    };
    const nativeManifest = path.join(evidenceDir, 'native-prepare.json');
    if (fs.existsSync(nativeManifest)) {
        const native = JSON.parse(fs.readFileSync(nativeManifest, 'utf8'));
        report.native = {
            mode: native.mode,
            reproducible: native.reproducible,
            msvcVersion: native.toolchain?.msvcVersion,
            windowsSdkVersion: native.toolchain?.sdkVersion
        };
        report.reproducible = native.reproducible === true;
    }
    report.gate = report.reproducible ? 'PASS' : 'INCONCLUSIVE';
    report.ok = true;
} catch (error) {
    report.gate = 'FAIL';
    report.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

report.finishedAt = new Date().toISOString();
report.totalMs = Date.now() - started;
fs.writeFileSync(path.join(evidenceDir, 'clean-build.json'), `${JSON.stringify(report, undefined, 2)}\n`);
console.log(JSON.stringify({ ok: report.ok, gate: report.gate, reproducible: report.reproducible, totalMs: report.totalMs, phases: report.phases, package: report.package, native: report.native, error: report.error?.slice(0, 2000) }, undefined, 2));
process.exitCode = report.ok ? 0 : 1;

function phase(name, action) {
    const started = Date.now();
    console.log(`\n[clean-build] ${name}`);
    try {
        action();
        report.phases[name] = { ok: true, ms: Date.now() - started };
    } catch (error) {
        report.phases[name] = {
            ok: false,
            ms: Date.now() - started,
            error: error instanceof Error ? error.message : String(error)
        };
        throw error;
    }
}

function runNpm(args) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const result = spawnSync(npm, args, {
        cwd: appRoot,
        env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` },
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
        shell: true
    });
    process.stdout.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    if (result.status !== 0) {
        throw new Error(`npm ${args.join(' ')} failed with ${result.status}`);
    }
}

function runNode(args) {
    const result = spawnSync(process.execPath, args, {
        cwd: appRoot,
        env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` },
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024
    });
    process.stdout.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    if (result.status !== 0) {
        throw new Error(`node ${args.join(' ')} failed with ${result.status}`);
    }
}

function toolVersions() {
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    return {
        node: process.version,
        npm: spawnSync(npm, ['-v'], { encoding: 'utf8', shell: true }).stdout?.trim() ?? 'unknown',
        electron: pkg.devDependencies.electron,
        theia: pkg.dependencies['@theia/core'],
        typescript: pkg.devDependencies.typescript,
        electronBuilder: pkg.devDependencies['electron-builder'],
        gitCommit: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8' }).stdout?.trim() ?? null
    };
}

function killPackagedProcesses() {
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/IM', 'Violette ADE Packaged Restart Gate.exe', '/T', '/F'], { stdio: 'ignore' });
    }
}

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function directorySize(dir) {
    if (!fs.existsSync(dir)) {
        return 0;
    }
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
