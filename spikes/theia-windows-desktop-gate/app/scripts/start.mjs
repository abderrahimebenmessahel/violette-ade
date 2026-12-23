/**
 * Start the gate app.
 *
 *   node scripts/start.mjs browser
 *   node scripts/start.mjs electron
 *
 * Browser mode runs `lib/backend/main.js` directly so the reconnect tests can
 * kill and restart a real backend process. Electron mode uses the Theia CLI.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const target = process.argv[2] ?? 'browser';
const port = process.env.VIOLETTE_GATE_PORT ?? '3100';
const journal = process.env.VIOLETTE_GATE_JOURNAL ?? path.join(appRoot, '.gate-data', target, 'events.jsonl');
const env = {
    ...process.env,
    VIOLETTE_GATE_JOURNAL: journal,
    VIOLETTE_GATE_PORT: port,
    VIOLETTE_ADE_SAMPLE_ROOT: process.env.VIOLETTE_ADE_SAMPLE_ROOT ?? path.join(appRoot, 'sample-workspace')
};

let command;
let args;
if (target === 'electron') {
    command = process.execPath;
    args = [path.join(appRoot, 'node_modules', '@theia', 'cli', 'bin', 'theia.js'), 'start', '--target=electron'];
} else {
    command = process.execPath;
    args = [path.join(appRoot, 'lib', 'backend', 'main.js'), '--port', port];
}

console.log(`[gate-start] target=${target} port=${port} journal=${journal}`);
const child = spawn(command, args, { cwd: appRoot, stdio: 'inherit', env });
child.on('exit', code => {
    process.exitCode = code ?? 0;
});
