/**
 * Prepare the real native modules the gate needs, without fakes, shims or a
 * global Module._load patch.
 *
 * Two Theia dependencies have no usable win32-x64 prebuild for Electron 45:
 *   drivelist@12.0.2     (node-addon-api / N-API, source only)
 *   native-keymap@2.5.0  (raw V8 addon, must match Electron's V8 ABI)
 * plus @theia/ffmpeg, a small N-API addon used by Theia's CLI.
 *
 * Standard path (what CI runs):
 *   Visual Studio 2022 Build Tools with the "Desktop development with C++"
 *   workload + Windows SDK 10.0.26100.0. The script finds the installation
 *   through vswhere, downloads the Electron 45.4.1 headers/import library, and
 *   invokes the installed cl.exe/link.exe. This is the same toolchain
 *   node-gyp would use; the direct invocation is required because
 *   native-keymap needs NOMINMAX and the Windows delay-load hook.
 *
 * Local lifecycle-evidence path (what this machine can run):
 *   No Visual Studio and no administrator rights, so the script refuses to
 *   pretend it compiled anything. Set VIOLETTE_GATE_NATIVE_PREBUILT to a directory
 *   containing real PE addons named drivelist.node, keymapping.node and
 *   ffmpeg.node. The manifest records mode=prebuilt-fallback and
 *   reproducible=false; the packaged lifecycle evidence remains valid, but the
 *   native toolchain gate is INCONCLUSIVE locally.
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

const ELECTRON_VERSION = '45.4.1';
const vswhere = 'C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe';
const detectedVs = fs.existsSync(vswhere)
    ? spawnSync(vswhere, [
        '-latest', '-products', '*',
        '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
        '-property', 'installationPath'
    ], { encoding: 'utf8' }).stdout?.trim()
    : undefined;
const prebuiltSource = process.env.VIOLETTE_GATE_NATIVE_PREBUILT;
const allowPrebuilt = process.env.VIOLETTE_GATE_ALLOW_PREBUILT === '1';
const usePrebuilt = !detectedVs && Boolean(prebuiltSource) && allowPrebuilt;

const msvcRoot = detectedVs;
const sdkRoot = process.env.VIOLETTE_WINDOWS_SDK_ROOT ?? 'C:/Program Files (x86)/Windows Kits/10';
const msvcVersion = process.env.VIOLETTE_MSVC_VERSION
    ?? (msvcRoot ? latestDirectory(path.join(msvcRoot, 'VC', 'Tools', 'MSVC')) : undefined)
    ?? 'unknown';
const sdkVersion = process.env.VIOLETTE_WINDOWS_SDK_VERSION
    ?? latestDirectory(path.join(sdkRoot, 'Include'), value => /^10\.0\.\d+\.\d+$/.test(value))
    ?? 'unknown';
const electronHeadersRoot = process.env.VIOLETTE_ELECTRON_HEADERS
    ?? path.join(appRoot, '.gate-data', 'toolchain', `electron-headers-${ELECTRON_VERSION}`);
const msvc = msvcRoot ? path.join(msvcRoot, 'VC', 'Tools', 'MSVC', msvcVersion) : undefined;
const nodeHeaders = path.join(electronHeadersRoot, 'node_headers', 'include', 'node');
const nodeLib = path.join(electronHeadersRoot, 'node.lib');
const delayLoadHook = path.join(appRoot, 'scripts', 'native', 'win_delay_load_hook.cc');
const objRoot = path.join(appRoot, '.gate-data', 'native-build');
const cl = msvc ? path.join(msvc, 'bin', 'Hostx64', 'x64', 'cl.exe') : undefined;
const link = msvc ? path.join(msvc, 'bin', 'Hostx64', 'x64', 'link.exe') : undefined;

const manifest = {
    startedAt: new Date().toISOString(),
    mode: usePrebuilt ? 'prebuilt-fallback' : 'standard-vs-build-tools',
    reproducible: !usePrebuilt,
    electronVersion: ELECTRON_VERSION,
    toolchain: {
        vswhere: fs.existsSync(vswhere) ? vswhere : null,
        visualStudio: msvcRoot ?? null,
        msvcVersion,
        sdkRoot,
        sdkVersion,
        electronHeadersRoot,
        cl: cl ?? null,
        link: link ?? null,
        nodeHeaders,
        nodeLib,
        prebuiltSource: prebuiltSource ?? null
    },
    actions: []
};

let env = { ...process.env };

function log(line) {
    process.stdout.write(`${line}\n`);
    logStream.write(`${line}\n`);
}

function requireFile(file, hint) {
    if (!file || !fs.existsSync(file)) {
        throw new Error(`Missing prerequisite: ${file ?? '<unknown>'}\n${hint ?? ''}`);
    }
}

function latestDirectory(root, predicate = () => true) {
    if (!root || !fs.existsSync(root)) {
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
        env: options.env ?? env,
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

function copyPrebuilt(name, out) {
    const source = path.join(prebuiltSource, name);
    requireFile(source, 'VIOLETTE_GATE_NATIVE_PREBUILT must contain drivelist.node, keymapping.node and ffmpeg.node.');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(source, out);
    ensurePe(out, name);
    const stat = fs.statSync(out);
    log(`\n[prebuilt] ${name}: ${out} (${stat.size} bytes, sha256 ${hash(out)})`);
    manifest.actions.push({ name, action: 'copy-prebuilt', out, size: stat.size, sha256: hash(out), source });
}

async function download(url, destination) {
    log(`\n> download ${url}`);
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Download failed (${response.status}): ${url}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes);
    log(`saved ${destination} (${bytes.length} bytes)`);
}

async function ensureElectronHeaders() {
    if (fs.existsSync(path.join(nodeHeaders, 'node_api.h')) && fs.existsSync(nodeLib)) {
        log(`\n[skip] Electron ${ELECTRON_VERSION} headers present: ${electronHeadersRoot}`);
        return;
    }
    fs.mkdirSync(electronHeadersRoot, { recursive: true });
    const tarPath = path.join(appRoot, '.gate-data', 'toolchain', `node-v${ELECTRON_VERSION}-headers.tar.gz`);
    if (!fs.existsSync(tarPath)) {
        await download(`https://electronjs.org/headers/v${ELECTRON_VERSION}/node-v${ELECTRON_VERSION}-headers.tar.gz`, tarPath);
    }
    run('tar', ['-xzf', tarPath, '-C', electronHeadersRoot]);
    if (!fs.existsSync(nodeLib)) {
        await download(`https://electronjs.org/headers/v${ELECTRON_VERSION}/win-x64/node.lib`, nodeLib);
    }
    requireFile(path.join(nodeHeaders, 'node_api.h'), 'Electron headers archive did not contain node_headers/include/node.');
    requireFile(nodeLib, 'Electron win-x64 import library is missing.');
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
    const stat = fs.statSync(out);
    log(`\n[built] ${name}: ${out} (${stat.size} bytes, sha256 ${hash(out)})`);
    manifest.actions.push({
        name,
        action: 'build',
        out,
        size: stat.size,
        sha256: hash(out),
        sources,
        defines,
        libraries
    });
}

try {
    if (!msvcRoot && !usePrebuilt) {
        if (prebuiltSource) {
            throw new Error(
                'VIOLETTE_GATE_NATIVE_PREBUILT is set, but VIOLETTE_GATE_ALLOW_PREBUILT is not 1.\n'
                + 'The prebuilt fallback is local lifecycle evidence only, never the reproducible build path.'
            );
        }
        throw new Error(
            'Visual Studio 2022 Build Tools with the Desktop development with C++ workload was not found.\n'
            + 'Install it (with Windows SDK 10.0.26100.0) and rerun, or set VIOLETTE_GATE_ALLOW_PREBUILT=1 and VIOLETTE_GATE_NATIVE_PREBUILT to a directory of real PE addons for local lifecycle evidence only.'
        );
    }

    if (msvcRoot) {
        env = {
            ...process.env,
            INCLUDE: [
                path.join(msvc, 'include'),
                path.join(sdkRoot, 'Include', sdkVersion, 'ucrt'),
                path.join(sdkRoot, 'Include', sdkVersion, 'um'),
                path.join(sdkRoot, 'Include', sdkVersion, 'shared'),
                path.join(sdkRoot, 'Include', sdkVersion, 'winrt'),
                nodeHeaders
            ].join(';'),
            LIB: [
                path.join(msvc, 'lib', 'x64'),
                path.join(sdkRoot, 'Lib', sdkVersion, 'ucrt', 'x64'),
                path.join(sdkRoot, 'Lib', sdkVersion, 'um', 'x64')
            ].join(';'),
            PATH: `${path.join(msvc, 'bin', 'Hostx64', 'x64')};${process.env.PATH ?? ''}`
        };
        await ensureElectronHeaders();
        requireFile(cl, 'Install Visual Studio 2022 Build Tools (Desktop development with C++).');
        requireFile(link);
        requireFile(nodeLib, 'Electron 45 win-x64 node.lib is missing.');
        requireFile(path.join(nodeHeaders, 'node_api.h'));
    } else {
        log('\n[native-prepare] Visual Studio Build Tools not found; using VIOLETTE_GATE_NATIVE_PREBUILT.');
        log('[native-prepare] This is NOT the reproducible toolchain path; the native gate is INCONCLUSIVE locally.');
    }

    // Electron binary (needed by the build and the packaged launch).
    const electronDir = path.join(appRoot, 'node_modules', 'electron');
    const electronVersionFile = path.join(electronDir, 'dist', 'version');
    if (!fs.existsSync(electronVersionFile)) {
        log('\n[electron] downloading Electron 45.4.1 binary');
        run(process.execPath, [path.join(electronDir, 'install.js')], { cwd: electronDir });
        manifest.actions.push({ name: 'electron', action: 'download', version: ELECTRON_VERSION });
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

    const drivelistOut = path.join(appRoot, 'node_modules', 'drivelist', 'build', 'Release', 'drivelist.node');
    const keymappingOut = path.join(appRoot, 'node_modules', 'native-keymap', 'build', 'Release', 'keymapping.node');
    const ffmpegOut = path.join(appRoot, 'node_modules', '@theia', 'ffmpeg', 'build', 'Release', 'ffmpeg.node');

    if (usePrebuilt) {
        copyPrebuilt('drivelist.node', drivelistOut);
        copyPrebuilt('keymapping.node', keymappingOut);
        copyPrebuilt('ffmpeg.node', ffmpegOut);
    } else {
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
            out: drivelistOut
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
            out: keymappingOut
        });

        // @theia/ffmpeg: small N-API addon used by the CLI to inspect Electron's ffmpeg.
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
            out: ffmpegOut
        });
    }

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
