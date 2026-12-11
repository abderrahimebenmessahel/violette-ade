/**
 * Run with Electron's embedded Node so ABI failures are visible:
 *   ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe scripts/electron-native-probe.cjs
 */
const path = require('node:path');

async function main() {
    const result = {
        versions: {
            node: process.versions.node,
            electron: process.versions.electron,
            modules: process.versions.modules,
            napi: process.versions.napi,
            v8: process.versions.v8
        },
        modules: []
    };

    function probe(name, fn) {
        try {
            const resolved = require.resolve(name);
            const loaded = require(name);
            return Promise.resolve(fn(loaded)).then(detail => {
                result.modules.push({ name, resolved, loaded: true, detail });
            }, error => {
                result.modules.push({ name, resolved, loaded: false, error: String(error && error.message || error) });
            });
        } catch (error) {
            result.modules.push({ name, loaded: false, error: String(error && error.message || error) });
            return Promise.resolve();
        }
    }

    await probe('node-pty', pty => typeof pty.createTerminal === 'function' ? 'createTerminal present' : 'missing createTerminal');
    await probe('keytar', keytar => typeof keytar.getPassword === 'function' ? 'getPassword present' : 'missing getPassword');
    await probe('drivelist', async drivelist => {
        const drives = await drivelist.list();
        return `enumerated ${drives.length} drive(s)`;
    });
    await probe('native-keymap', keymap => {
        const map = keymap.getKeyMap();
        return `key map entries: ${Object.keys(map).length}`;
    });
    await probe('@theia/ffmpeg', ffmpeg => {
        const absolute = ffmpeg.ffmpegAbsolutePath({
            electronDist: path.resolve(__dirname, '..', 'node_modules', 'electron', 'dist')
        });
        return `ffmpeg path: ${absolute}`;
    });

    console.log(JSON.stringify(result, undefined, 2));
    process.exitCode = result.modules.every(module => module.loaded) ? 0 : 1;
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
