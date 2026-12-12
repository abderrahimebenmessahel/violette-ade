/**
 * Build the Theia Electron target from the same source.
 *
 *   node scripts/build-target.mjs electron production
 *   node scripts/build-target.mjs electron development
 *
 * The CLI's `--app-target` did not change the generated frontend in this
 * environment (the Electron frontend was still emitted for a browser build),
 * so the gate switches `theia.target` explicitly, cleans, and restores the
 * manifest. The lockfile is unaffected by this single-field change.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const target = process.argv[2] ?? 'electron';
const mode = process.argv[3] ?? 'production';
if (target !== 'electron') {
    console.error('Usage: node scripts/build-target.mjs electron [development|production]');
    process.exit(2);
}
if (!['development', 'production'].includes(mode)) {
    console.error('Usage: node scripts/build-target.mjs electron [development|production]');
    process.exit(2);
}

const packagePath = path.join(appRoot, 'package.json');
const original = fs.readFileSync(packagePath, 'utf8');
const pkg = JSON.parse(original);
pkg.theia = pkg.theia ?? {};
pkg.theia.target = target;
fs.writeFileSync(packagePath, `${JSON.stringify(pkg, undefined, 2)}\n`);

const theia = path.join(appRoot, 'node_modules', '@theia', 'cli', 'bin', 'theia.js');
const logPath = path.join(appRoot, `build-${target}-${mode}.log`);
const log = fs.createWriteStream(logPath, { flags: 'w' });
const nodeBinDir = path.dirname(process.execPath);

function run(args) {
    log.write(`\n> theia ${args.join(' ')}\n`);
    const result = spawnSync(process.execPath, [theia, ...args], {
        cwd: appRoot,
        env: {
            ...process.env,
            // Theia spawns esbuild through `node`; keep the build on the pinned
            // toolchain rather than a newer system Node.
            PATH: `${nodeBinDir}${path.delimiter}${process.env.PATH ?? ''}`
        },
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024
    });
    log.write(result.stdout ?? '');
    log.write(result.stderr ?? '');
    if (result.status !== 0) {
        throw new Error(`theia ${args.join(' ')} failed with code ${result.status}`);
    }
}

try {
    console.log(`[build-target] clean + build ${target} (${mode})`);
    const tsc = path.join(appRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    const compiled = spawnSync(process.execPath, [tsc, '-p', path.join('packages', 'gate-task-shell', 'tsconfig.json')], {
        cwd: appRoot,
        encoding: 'utf8'
    });
    if (compiled.status !== 0) {
        throw new Error(`extension tsc failed:\n${compiled.stdout}\n${compiled.stderr}`);
    }
    run(['clean']);
    // A generated esbuild.mjs is target-specific; stale imports break a target switch.
    fs.rmSync(path.join(appRoot, 'esbuild.mjs'), { force: true });
    for (const name of ['browser', 'node', 'electron']) {
        fs.rmSync(path.join(appRoot, `gen-esbuild.${name}.mjs`), { force: true });
    }
    run(['build', '--mode', mode]);
    const generated = fs.readFileSync(path.join(appRoot, 'src-gen', 'frontend', 'index.js'), 'utf8');
    const hasElectron = generated.includes('electron-browser');
    if (!hasElectron) {
        throw new Error('electron build did not generate electron-browser frontend modules');
    }
    console.log(`[build-target] ${target} ${mode} OK (electron frontend modules: ${hasElectron})`);
} finally {
    fs.writeFileSync(packagePath, original);
    log.end();
}
