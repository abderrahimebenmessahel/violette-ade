/**
 * Assert that the packaged executable is unsigned. The CI artifact is never
 * signed; this turns "we think it is unsigned" into two independent
 * observations:
 *
 *   1. the PE security directory (IMAGE_DIRECTORY_ENTRY_SECURITY) is empty,
 *      i.e. no Authenticode signature is embedded in the file;
 *   2. Get-AuthenticodeSignature reports NotSigned.
 *
 * PowerShell is invoked through pwsh first. Windows PowerShell 5.1 inherits
 * PSModulePath from the hosting shell on some CI images and then fails to
 * autoload Microsoft.PowerShell.Security, so the 5.1 fallback resets it.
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
const exe = path.join(unpacked, 'Violette ADE Packaged Restart Gate.exe');

const result = {
    checkedAt: new Date().toISOString(),
    exe,
    exists: fs.existsSync(exe),
    authenticodeTool: null,
    authenticodeStatus: null,
    authenticodeError: undefined,
    embeddedSignature: null,
    sha256: null,
    unsigned: false,
    error: undefined
};

try {
    if (!result.exists) {
        throw new Error(`Packaged executable not found: ${exe}`);
    }
    result.sha256 = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
    result.embeddedSignature = readSecurityDirectory(exe);
    const authenticode = readAuthenticodeStatus(exe);
    result.authenticodeTool = authenticode.tool;
    result.authenticodeStatus = authenticode.status;
    result.authenticodeError = authenticode.error;

    if (result.embeddedSignature.present) {
        throw new Error(`PE security directory is not empty (offset ${result.embeddedSignature.offset}, ${result.embeddedSignature.size} bytes).`);
    }
    if (result.authenticodeStatus !== 'NotSigned') {
        throw new Error(`Expected NotSigned, got '${result.authenticodeStatus ?? '<unavailable>'}'.`);
    }
    const signingFiles = fs.existsSync(unpacked) ? findSigningMaterial(unpacked) : [];
    if (signingFiles.length > 0) {
        throw new Error(`Signing material found in the package: ${signingFiles.join(', ')}`);
    }
    result.unsigned = true;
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

/**
 * Read the PE certificate table entry. `size`/`offset` are zero for a file
 * without an embedded Authenticode signature.
 */
function readSecurityDirectory(file) {
    const buffer = fs.readFileSync(file);
    if (buffer.length < 0x40 || buffer.subarray(0, 2).toString('latin1') !== 'MZ') {
        throw new Error(`Not a PE image: ${file}`);
    }
    const peOffset = buffer.readUInt32LE(0x3c);
    if (peOffset + 24 > buffer.length || buffer.subarray(peOffset, peOffset + 4).toString('latin1') !== 'PE\0\0') {
        throw new Error(`Invalid PE header: ${file}`);
    }
    const optionalHeader = peOffset + 24;
    const magic = buffer.readUInt16LE(optionalHeader);
    const directoryBase = magic === 0x20b ? optionalHeader + 112 // PE32+
        : magic === 0x10b ? optionalHeader + 96 // PE32
        : undefined;
    if (directoryBase === undefined) {
        throw new Error(`Unsupported PE optional header magic 0x${magic.toString(16)}: ${file}`);
    }
    const entry = directoryBase + (4 * 8); // IMAGE_DIRECTORY_ENTRY_SECURITY
    if (entry + 8 > buffer.length) {
        throw new Error(`PE data directories are truncated: ${file}`);
    }
    const offset = buffer.readUInt32LE(entry);
    const size = buffer.readUInt32LE(entry + 4);
    return { present: size !== 0 || offset !== 0, offset, size, optionalHeaderMagic: `0x${magic.toString(16)}` };
}

function readAuthenticodeStatus(file) {
    const script = `$sig = Get-AuthenticodeSignature -FilePath '${file.replace(/'/g, "''")}'; $sig.Status.ToString()`;
    const windowsPowerShellModules = path.join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'system32',
        'WindowsPowerShell',
        'v1.0',
        'Modules'
    );
    const candidates = [
        { tool: 'pwsh', command: 'pwsh', env: {} },
        {
            tool: 'powershell-5.1',
            command: 'powershell',
            // A parent pwsh can leak its PSModulePath into 5.1; reset it so
            // Microsoft.PowerShell.Security autoloads.
            env: { PSModulePath: windowsPowerShellModules }
        }
    ];
    const errors = [];
    for (const candidate of candidates) {
        const run = spawnSync(candidate.command, ['-NoProfile', '-NonInteractive', '-Command', script], {
            encoding: 'utf8',
            env: { ...process.env, ...candidate.env }
        });
        if (run.error) {
            errors.push(`${candidate.tool}: ${run.error.message}`);
            continue;
        }
        const status = (run.stdout ?? '').trim();
        if (run.status === 0 && status) {
            return { tool: candidate.tool, status, error: undefined };
        }
        errors.push(`${candidate.tool}: exit ${run.status}: ${(run.stderr ?? run.stdout ?? '').trim().slice(0, 500)}`);
    }
    return { tool: null, status: null, error: `No Authenticode-capable PowerShell: ${errors.join(' | ')}` };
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
