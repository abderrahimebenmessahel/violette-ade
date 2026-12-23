/**
 * Prepare the real native modules the gate needs, without fakes or a global
 * Module._load patch.
 *
 * Why this script exists:
 *  - npm 12 blocks dependency install scripts unless allowlisted, and the two
 *    hard Theia dependencies below have no usable prebuilt binary for
 *    win32-x64 + Electron 45:
 *        drivelist@12.0.2      (empty GitHub release; node-gyp only)
 *        native-keymap@2.5.0    (source only; V8 ABI)
 *  - The standard prerequisite is Visual Studio 2022 Build Tools + Windows SDK.
 *    This script can also use a user-local extracted toolchain via:
 *        VIOLETTE_MSVC_ROOT        e.g. D:/violette-tools/msvc
 *        VIOLETTE_MSVC_VERSION     default 14.44.35207
 *        VIOLETTE_ELECTRON_HEADERS e.g. D:/violette-tools/electron-headers
 *    The extracted tree must contain:
 *        <root>/VC/Tools/MSVC/<version>/{bin,include,lib}
 *        <root>/Windows Kits/10/{Include,Lib}/10.0.26100.0
 *        <headers>/node_headers/include/node
 *        <headers>/node.lib                (Electron 45 import library)
 *
 * The script compiles against Electron 45 headers, not the system Node
 * headers, so `native-keymap` matches Electron's V8 ABI. The resulting
 * binaries are real PE addons and are recorded with SHA-256 hashes.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
const logPath = path.join(evidenceDir, 'native-build.log');
fs.mkdirSync(evidenceDir, { recursive: true });
const logStream = fs.createWriteStream(logPath, { flags: 'a' });

const msvcOverride = process.env.VIOLETTE_MSVC_ROOT;
const vswhere = 'C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe';
const detectedVs = !msvcOverride && fs.existsSync(vswhere)
    ? spawnSync(vswhere, [
        '-latest', '-products', '*',
        '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
        '-property', 'installationPath'
    ], { encoding: 'utf8' }).stdout?.trim()
    : undefined;
const msvcRoot = msvcOverride ?? detectedVs ?? 'D:/violette-tools/msvc';
const sdkRoot = process.env.VIOLETTE_WINDOWS_SDK_ROOT
    ?? (detectedVs ? 'C:/Program Files (x86)/Windows Kits/10' : path.join(msvcRoot, 'Windows Kits', '10'));
const msvcVersion = process.env.VIOLETTE_MSVC_VERSION
    ?? latestDirectory(path.join(msvcRoot, 'VC', 'Tools', 'MSVC'))
    ?? '14.44.35207';
const electronHeadersRoot = process.env.VIOLETTE_ELECTRON_HEADERS ?? 'D:/violette-tools/electron-headers';
const msvc = path.join(msvcRoot, 'VC', 'Tools', 'MSVC', msvcVersion);
const sdk = sdkRoot;
const sdkVersion = process.env.VIOLETTE_WINDOWS_SDK_VERSION
    ?? latestDirectory(path.join(sdk, 'Include'), value => /^10\.0\.\d+\.\d+$/.test(value))
    ?? '10.0.26100.0';
const nodeHeaders = path.join(electronHeadersRoot, 'node_headers', 'include', 'node');
const nodeLib = path.join(electronHeadersRoot, 'node.lib');

const cl = path.join(msvc, 'bin', 'Hostx64', 'x64', 'cl.exe');
const link = path.join(msvc, 'bin', 'Hostx64', 'x64', 'link.exe');
const delayLoadHook = path.join(appRoot, 'scripts', 'native', 'win_delay_load_hook.cc');
const objRoot = path.join(appRoot, '.gate-data', 'native-build');
const manifest = {
    startedAt: new Date().toISOString(),
    toolchain: {
        msvcRoot,
        msvcVersion,
        sdk,
        sdkVersion,
        electronHeadersRoot,
        cl,
        link,
        nodeHeaders,
        nodeLib,
        detectedVisualStudio: detectedVs ?? null
    },
    actions: []
};

const env = {
    ...process.env,
    INCLUDE: [
        path.join(msvc, 'include'),
        path.join(sdk, 'Include', sdkVersion, 'ucrt'),
        path.join(sdk, 'Include', sdkVersion, 'um'),
        path.join(sdk, 'Include', sdkVersion, 'shared'),
        path.join(sdk, 'Include', sdkVersion, 'winrt'),
        nodeHeaders
    ].join(';'),
    LIB: [
        path.join(msvc, 'lib', 'x64'),
        path.join(sdk, 'Lib', sdkVersion, 'ucrt', 'x64'),
        path.join(sdk, 'Lib', sdkVersion, 'um', 'x64')
    ].join(';'),
    PATH: `${path.join(msvc, 'bin', 'Hostx64', 'x64')};${process.env.PATH ?? ''}`
};

function log(line) {
    process.stdout.write(`${line}\n`);
    logStream.write(`${line}\n`);
}

function requireFile(file, hint) {
    if (!fs.existsSync(file)) {
        throw new Error(`Missing prerequisite: ${file}\n${hint ?? ''}`);
    }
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

function run(command, args, options = {}) {
    log(`\n> ${command} ${args.map(quote).join(' ')}`);
    const result = spawnSync(command, args, {
        cwd: options.cwd ?? appRoot,
        env,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024
    });
    if (result.stdout) {
        log(result.stdout.trimEnd());
    }
    if (result.stderr) {
        log(result.stderr.trimEnd());
    }
    if (result.status !== 0) {
        throw new Error(`Command failed (${result.status}): ${command} ${args.join(' ')}`);
    }
    return result;
}

function quote(value) {
    return /\s/.test(value) ? `"${value}"` : value;
}

function hash(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isPe(file) {
    if (!fs.existsSync(file) || fs.statSync(file).size < 4096) {
        return false;
    }
    const header = fs.readFileSync(file).subarray(0, 2).toString('latin1');
    return header === 'MZ';
}

function ensurePe(file, label) {
    if (!isPe(file)) {
        throw new Error(`${label} is not a real PE binary: ${file}`);
    }
}

function compileAddon({ name, sources, includes, defines, libraries, out }) {
    if (fs.existsSync(out) && !process.argv.includes('--force')) {
        ensurePe(out, name);
        log(`\n[skip] ${name}: ${out} (${fs.statSync(out).size} bytes, sha256 ${hash(out)})`);
        manifest.actions.push({ name, action: 'skip', out, size: fs.statSync(out).size, sha256: hash(out) });
        return;
    }
    const objDir = path.join(objRoot, name);
    fs.mkdirSync(objDir, { recursive: true });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const objects = [];
    for (const source of [...sources, delayLoadHook]) {
        const object = path.join(objDir, `${path.basename(source).replace(/[^A-Za-z0-9_.-]/g, '_')}.obj`);
        const cxx = /\.(cc|cpp|cxx)$/i.test(source);
        run(cl, [
            '/nologo', '/c', '/EHsc', '/MD', '/O2', '/DNDEBUG',
            ...(cxx ? ['/std:c++20', '/Zc:__cplusplus'] : []),
            `/DNODE_GYP_MODULE_NAME=${name}`,
            ...defines.map(define => `/D${define}`),
            ...includes.map(include => `/I${include}`),
            `/Fo${object}`,
            source
        ]);
        objects.push(object);
    }
    const implib = path.join(objDir, `${name}.lib`);
    run(link, [
        '/nologo', '/DLL',
        '/DELAYLOAD:node.exe',
        `/OUT:${out}`,
        `/IMPLIB:${implib}`,
        ...objects,
        nodeLib,
        'Delayimp.lib',
        ...libraries
    ]);
    ensurePe(out, name);
    log(`\n[built] ${name}: ${out} (${fs.statSync(out).size} bytes, sha256 ${hash(out)})`);
    manifest.actions.push({
        name,
        action: 'build',
        out,
        size: fs.statSync(out).size,
        sha256: hash(out),
        sources,
        defines,
        libraries
    });
}

try {
    requireFile(cl, 'Install Visual Studio 2022 Build Tools (Desktop development with C++) or set VIOLETTE_MSVC_ROOT to an extracted toolchain.');
    requireFile(link);
    requireFile(nodeLib, 'Set VIOLETTE_ELECTRON_HEADERS to a directory containing node_headers/ and the Electron 45 node.lib.');
    requireFile(path.join(nodeHeaders, 'node_api.h'));

    // Electron binary (dev launch). Theia's prepareElectron also checks this.
    const electronDir = path.join(appRoot, 'node_modules', 'electron');
    const electronVersionFile = path.join(electronDir, 'dist', 'version');
    if (!fs.existsSync(electronVersionFile)) {
        log('\n[electron] downloading Electron 45.4.1 binary');
        run(process.execPath, [path.join(electronDir, 'install.js')], { cwd: electronDir });
        manifest.actions.push({ name: 'electron', action: 'download', version: '45.4.1' });
    } else {
        log(`\n[skip] electron dist present: ${fs.readFileSync(electronVersionFile, 'utf8').trim()}`);
        manifest.actions.push({ name: 'electron', action: 'skip', version: fs.readFileSync(electronVersionFile, 'utf8').trim() });
    }

    // keytar: real N-API prebuild from the package's own release.
    const keytarDir = path.join(appRoot, 'node_modules', 'keytar');
    const keytarOut = path.join(keytarDir, 'build', 'Release', 'keytar.node');
    if (!fs.existsSync(keytarOut) || process.argv.includes('--force')) {
        const prebuildInstall = path.join(appRoot, 'node_modules', 'prebuild-install', 'bin.js');
        requireFile(prebuildInstall, 'prebuild-install is expected as a hoisted dependency of the Theia CLI.');
        run(process.execPath, [prebuildInstall, '--runtime', 'napi'], { cwd: keytarDir });
        ensurePe(keytarOut, 'keytar');
        manifest.actions.push({ name: 'keytar', action: 'prebuild', out: keytarOut, size: fs.statSync(keytarOut).size, sha256: hash(keytarOut) });
    } else {
        ensurePe(keytarOut, 'keytar');
        log(`\n[skip] keytar: ${keytarOut}`);
        manifest.actions.push({ name: 'keytar', action: 'skip', out: keytarOut, size: fs.statSync(keytarOut).size, sha256: hash(keytarOut) });
    }

    // node-pty: real win32-x64 prebuilds are shipped in the package.
    const nodePtyDir = path.join(appRoot, 'node_modules', 'node-pty');
    for (const file of ['conpty.node', 'conpty_console_list.node']) {
        ensurePe(path.join(nodePtyDir, 'prebuilds', 'win32-x64', file), `node-pty/${file}`);
    }
    manifest.actions.push({
        name: 'node-pty',
        action: 'verify-prebuild',
        prebuilds: path.join(nodePtyDir, 'prebuilds', 'win32-x64'),
        files: ['conpty.node', 'conpty_console_list.node']
    });

    // drivelist: node-addon-api / N-API, compiled against Electron 45 headers.
    const drivelistDir = path.join(appRoot, 'node_modules', 'drivelist');
    compileAddon({
        name: 'drivelist',
        sources: [
            path.join(drivelistDir, 'src', 'drivelist.cpp'),
            path.join(drivelistDir, 'src', 'device-descriptor.cpp'),
            path.join(drivelistDir, 'src', 'windows', 'list.cpp')
        ],
        includes: [
            drivelistDir,
            path.join(appRoot, 'node_modules', 'node-addon-api'),
            nodeHeaders
        ],
        defines: ['NAPI_VERSION=8'],
        libraries: ['Kernel32.lib', 'Shell32.lib', 'SetupAPI.lib', 'Ole32.lib'],
        out: path.join(drivelistDir, 'build', 'Release', 'drivelist.node')
    });

    // native-keymap: raw V8 addon, so it must match Electron's V8 ABI.
    const nativeKeymapDir = path.join(appRoot, 'node_modules', 'native-keymap');
    compileAddon({
        name: 'keymapping',
        sources: [
            path.join(nativeKeymapDir, 'src', 'keymapping.cc'),
            path.join(nativeKeymapDir, 'src', 'keyboard_win.cc'),
            path.join(nativeKeymapDir, 'src', 'string_conversion.cc')
        ],
        includes: [
            nativeKeymapDir,
            path.join(nativeKeymapDir, 'src'),
            nodeHeaders
        ],
        defines: [
            'NAPI_VERSION=8',
            'USING_V8_SHARED',
            'USING_UV_SHARED=1',
            'V8_DEPRECATION_WARNINGS',
            'NOMINMAX',
            'WIN32_LEAN_AND_MEAN',
            '_WIN32',
            'NDEBUG'
        ],
        libraries: ['User32.lib', 'Imm32.lib', 'Advapi32.lib', 'Ole32.lib', 'OleAut32.lib'],
        out: path.join(nativeKeymapDir, 'build', 'Release', 'keymapping.node')
    });

    // @theia/ffmpeg: small N-API addon used by the CLI to inspect the Electron
    // ffmpeg shared library at build time.
    const ffmpegDir = path.join(appRoot, 'node_modules', '@theia', 'ffmpeg');
    compileAddon({
        name: 'ffmpeg',
        sources: [
            path.join(ffmpegDir, 'native', 'ffmpeg.c'),
            path.join(ffmpegDir, 'native', 'win-ffmpeg.c')
        ],
        includes: [path.join(ffmpegDir, 'native'), nodeHeaders],
        defines: ['NAPI_VERSION=2'],
        libraries: ['Version.lib'],
        out: path.join(ffmpegDir, 'build', 'Release', 'ffmpeg.node')
    });

    manifest.finishedAt = new Date().toISOString();
    manifest.ok = true;
    fs.writeFileSync(path.join(evidenceDir, 'native-prepare.json'), `${JSON.stringify(manifest, undefined, 2)}\n`);
    log('\n[native-prepare] OK');
    logStream.end();
} catch (error) {
    manifest.finishedAt = new Date().toISOString();
    manifest.ok = false;
    manifest.error = error instanceof Error ? error.message : String(error);
    fs.writeFileSync(path.join(evidenceDir, 'native-prepare.json'), `${JSON.stringify(manifest, undefined, 2)}\n`);
    log(`\n[native-prepare] FAILED: ${manifest.error}`);
    logStream.end();
    process.exitCode = 1;
}
