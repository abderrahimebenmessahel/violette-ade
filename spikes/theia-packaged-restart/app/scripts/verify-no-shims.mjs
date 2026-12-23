/**
 * G6 enforcement: the packaged result must not contain a global Module._load
 * patch, a fake drivelist binary, the old spike stub, or a text placeholder.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const forbidden = [
    { id: 'global-module-load-patch', pattern: /Module\s*\.\s*_load\s*=/ },
    { id: 'drivelist-shim-env', pattern: /VIOLETTE_ADE_DRIVELIST_SHIM/ },
    { id: 'drivelist-shim-file', pattern: /drivelist-shim/ },
    { id: 'prepare-native-stub', pattern: /prepare-native-stub/ },
    { id: 'spike-placeholder-text', pattern: /Violette ADE spike placeholder/ }
];

const roots = [
    path.join(appRoot, 'packages', 'gate-task-shell', 'src'),
    path.join(appRoot, 'scripts'),
    path.join(appRoot, 'lib'),
    path.join(appRoot, 'src-gen'),
    path.join(appRoot, 'dist', 'win-unpacked', 'resources')
];

const findings = [];
for (const root of roots) {
    if (!fs.existsSync(root)) {
        continue;
    }
    for (const file of walk(root)) {
        if (path.resolve(file) === path.resolve(fileURLToPath(import.meta.url))) {
            continue;
        }
        let buffer;
        try {
            buffer = fs.readFileSync(file);
        } catch {
            continue;
        }
        const text = buffer.toString('latin1');
        for (const rule of forbidden) {
            if (rule.pattern.test(text)) {
                findings.push({ rule: rule.id, file: path.relative(appRoot, file).replace(/\\/g, '/') });
            }
        }
    }
}

const nativeFiles = [
    'dist/win-unpacked/resources/app.asar.unpacked/node_modules/drivelist/build/Release/drivelist.node',
    'dist/win-unpacked/resources/app.asar.unpacked/node_modules/native-keymap/build/Release/keymapping.node',
    'dist/win-unpacked/resources/app.asar.unpacked/node_modules/keytar/build/Release/keytar.node',
    'dist/win-unpacked/resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/conpty.node',
    'dist/win-unpacked/resources/app.asar.unpacked/node_modules/@theia/ffmpeg/build/Release/ffmpeg.node'
].map(relative => {
    const file = path.join(appRoot, relative);
    if (!fs.existsSync(file)) {
        return { file: relative, exists: false, real: false };
    }
    const buffer = fs.readFileSync(file);
    const magic = buffer.subarray(0, 2).toString('latin1');
    return {
        file: relative,
        exists: true,
        bytes: buffer.length,
        peMagic: magic === 'MZ',
        real: magic === 'MZ' && buffer.length > 4096,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex')
    };
});

const result = {
    generatedAt: new Date().toISOString(),
    checks: {
        noForbiddenPatterns: findings.length === 0,
        allNativeBinariesReal: nativeFiles.every(file => file.real)
    },
    findings,
    nativeFiles
};
result.passed = Object.values(result.checks).every(Boolean);
fs.writeFileSync(path.join(evidenceDir, 'no-shims.json'), `${JSON.stringify(result, undefined, 2)}\n`);
console.log(JSON.stringify({ passed: result.passed, checks: result.checks, findings: findings.slice(0, 20) }, undefined, 2));
process.exitCode = result.passed ? 0 : 1;

function* walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' && dir.endsWith(path.join('gate-task-shell', 'src'))) {
            continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            yield* walk(full);
        } else if (entry.isFile()) {
            yield full;
        }
    }
}
