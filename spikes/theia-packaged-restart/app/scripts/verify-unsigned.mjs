/**
 * Assert that the packaged executable is unsigned. The CI artifact is never
 * signed; this turns "we think it is unsigned" into an observed status.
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
const exe = path.join(unpacked, 'Nova ADE Packaged Restart Gate.exe');

const result = {
    checkedAt: new Date().toISOString(),
    exe,
    exists: fs.existsSync(exe),
    authenticodeStatus: null,
    sha256: null,
    unsigned: false,
    error: undefined
};

try {
    if (!result.exists) {
        throw new Error(`Packaged executable not found: ${exe}`);
    }
    result.sha256 = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
    const ps = `$sig = Get-AuthenticodeSignature -FilePath '${exe.replace(/'/g, "''")}'; $sig.Status.ToString()`;
    const signature = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
    result.authenticodeStatus = (signature.stdout ?? '').trim();
    if (signature.status !== 0) {
        throw new Error(`Get-AuthenticodeSignature failed: ${signature.stderr || signature.stdout}`);
    }
    result.unsigned = result.authenticodeStatus === 'NotSigned';
    if (!result.unsigned) {
        throw new Error(`Expected NotSigned, got '${result.authenticodeStatus}'.`);
    }
    const signingFiles = fs.existsSync(unpacked) ? findSigningMaterial(unpacked) : [];
    if (signingFiles.length > 0) {
        throw new Error(`Signing material found in the package: ${signingFiles.join(', ')}`);
    }
} catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
} finally {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'unsigned.json'), `${JSON.stringify(result, undefined, 2)}\n`);
    console.log(JSON.stringify(result, undefined, 2));
    if (!result.unsigned) {
        process.exitCode = 1;
    }
}

function findSigningMaterial(dir, found = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            findSigningMaterial(full, found);
        } else if (/\.(pfx|p12|cer|crt|key)$/i.test(entry.name)) {
            found.push(full);
        }
    }
    return found;
}
