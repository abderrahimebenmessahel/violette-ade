import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NativeModuleProbe, NativeProbeResult } from '../common/protocol';

const nodeRequire = createRequire(__filename);

function versions(): Record<string, string | undefined> {
    return {
        node: process.versions.node,
        electron: process.versions.electron,
        modules: process.versions.modules,
        napi: process.versions.napi,
        v8: process.versions.v8,
        chrome: process.versions.chrome,
        platform: process.platform,
        arch: process.arch
    };
}

function findPackageJson(start: string): string | undefined {
    let current = path.dirname(start);
    for (let depth = 0; depth < 8; depth++) {
        const candidate = path.join(current, 'package.json');
        if (fs.existsSync(candidate)) {
            return candidate;
        }
        const parent = path.dirname(current);
        if (parent === current) {
            return undefined;
        }
        current = parent;
    }
    return undefined;
}

function packageVersion(resolved: string | undefined): string | undefined {
    if (!resolved) {
        return undefined;
    }
    const pkgJson = findPackageJson(resolved);
    if (!pkgJson) {
        return undefined;
    }
    try {
        return JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version;
    } catch {
        return undefined;
    }
}

async function probeModule(
    name: string,
    exercise: (module: any) => Promise<string | undefined> | string | undefined
): Promise<NativeModuleProbe> {
    let resolvedPath: string | undefined;
    try {
        resolvedPath = nodeRequire.resolve(name);
    } catch (error) {
        return {
            name,
            loaded: false,
            error: `resolve failed: ${message(error)}`
        };
    }
    try {
        const loaded = nodeRequire(name);
        const detail = await exercise(loaded);
        return {
            name,
            resolvedVersion: packageVersion(resolvedPath),
            resolvedPath,
            loaded: true,
            detail
        };
    } catch (error) {
        return {
            name,
            resolvedVersion: packageVersion(resolvedPath),
            resolvedPath,
            loaded: false,
            error: message(error)
        };
    }
}

export async function collectNativeProbe(): Promise<NativeProbeResult> {
    const modules: NativeModuleProbe[] = [];

    modules.push(await probeModule('node-pty', module => {
        if (typeof module.createTerminal !== 'function') {
            throw new Error('node-pty has no createTerminal export');
        }
        return 'createTerminal export present';
    }));

    modules.push(await probeModule('keytar', async module => {
        const service = 'violette-ade-desktop-gate';
        const account = `probe-${process.pid}`;
        try {
            await module.setPassword(service, account, 'gate-ok');
            const value = await module.getPassword(service, account);
            if (value !== 'gate-ok') {
                throw new Error(`keytar round-trip mismatch: ${String(value)}`);
            }
            return 'Windows Credential Manager set/get round-trip ok';
        } finally {
            try {
                await module.deletePassword(service, account);
            } catch {
                // Best-effort cleanup.
            }
        }
    }));

    modules.push(await probeModule('drivelist', async module => {
        const list = module.list;
        if (typeof list !== 'function') {
            throw new Error('drivelist has no list export');
        }
        const drives = await new Promise<any[]>((resolve, reject) => {
            let settled = false;
            const finish = (error: unknown, value?: any[]) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (error) {
                    reject(error);
                } else {
                    resolve(value ?? []);
                }
            };
            try {
                const result = list((error: unknown, value: any[]) => finish(error, value));
                if (result && typeof result.then === 'function') {
                    result.then((value: any[]) => finish(undefined, value), (error: unknown) => finish(error));
                }
            } catch (error) {
                finish(error);
            }
        });
        return `enumerated ${drives.length} drive(s)`;
    }));

    modules.push(await probeModule('native-keymap', module => {
        if (typeof module.getKeyMap !== 'function') {
            throw new Error('native-keymap has no getKeyMap export');
        }
        const keymap = module.getKeyMap();
        if (!keymap || typeof keymap !== 'object') {
            throw new Error('native-keymap returned no key map');
        }
        return 'getKeyMap() returned a key map';
    }));

    modules.push(await probeModule('@theia/ffmpeg', module => {
        const exports = Object.keys(module);
        if (!exports.includes('ffmpegNameAndLocation') || !exports.includes('getFfmpegCodecs')) {
            throw new Error(`unexpected @theia/ffmpeg exports: ${exports.join(', ')}`);
        }
        let pathDetail = '';
        try {
            const absolute = module.ffmpegAbsolutePath();
            pathDetail = `; resolved ${absolute}`;
        } catch (error) {
            pathDetail = `; path resolution unavailable: ${message(error)}`;
        }
        return `exports present${pathDetail}`;
    }));

    modules.push(await probeModule('@theia/terminal', module => {
        return `exports: ${Object.keys(module).slice(0, 6).join(', ')}`;
    }));

    modules.push(await probeModule('@theia/process', module => {
        return `exports: ${Object.keys(module).slice(0, 6).join(', ')}`;
    }));

    return {
        collectedAt: Date.now(),
        platform: process.platform,
        arch: process.arch,
        versions: versions(),
        modules
    };
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
