/**
 * Package size/content metrics for the lifecycle budget.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
const unpacked = path.join(appRoot, 'dist', 'win-unpacked');
const asar = path.join(unpacked, 'resources', 'app.asar');
const exe = path.join(unpacked, 'Violette ADE Packaged Restart Gate.exe');

const report = {
    measuredAt: new Date().toISOString(),
    unpackedBytes: directorySize(unpacked),
    appAsarBytes: fs.existsSync(asar) ? fs.statSync(asar).size : null,
    executable: fs.existsSync(exe)
        ? { bytes: fs.statSync(exe).size, sha256: sha256(exe) }
        : null,
    nativeAddons: nativeAddons(unpacked),
    fileCount: countFiles(unpacked)
};
fs.mkdirSync(evidenceDir, { recursive: true });
fs.writeFileSync(path.join(evidenceDir, 'package-metrics.json'), `${JSON.stringify(report, undefined, 2)}\n`);
console.log(JSON.stringify(report, undefined, 2));

function nativeAddons(root) {
    const candidates = [
        ['drivelist', path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'drivelist', 'build', 'Release', 'drivelist.node')],
        ['native-keymap', path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'native-keymap', 'build', 'Release', 'keymapping.node')],
        ['keytar', path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'keytar', 'build', 'Release', 'keytar.node')],
        ['node-pty', path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty.node')],
        ['@theia/ffmpeg', path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', '@theia', 'ffmpeg', 'build', 'Release', 'ffmpeg.node')]
    ];
    return candidates.map(([name, file]) => ({
        name,
        file: path.relative(root, file).replace(/\\/g, '/'),
        exists: fs.existsSync(file),
        bytes: fs.existsSync(file) ? fs.statSync(file).size : null,
        sha256: fs.existsSync(file) ? sha256(file) : null,
        peMagic: fs.existsSync(file) ? fs.readFileSync(file).subarray(0, 2).toString('latin1') === 'MZ' : false
    }));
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

function countFiles(dir) {
    if (!fs.existsSync(dir)) {
        return 0;
    }
    let count = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            count += countFiles(full);
        } else if (entry.isFile()) {
            count++;
        }
    }
    return count;
}
