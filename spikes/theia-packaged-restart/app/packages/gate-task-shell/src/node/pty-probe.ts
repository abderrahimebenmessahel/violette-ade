import { createRequire } from 'node:module';
import * as os from 'node:os';
import { PtyProbeResult, PtyProbeStep } from '../common/protocol';

const nodeRequire = createRequire(__filename);

interface PtyLike {
    onData(listener: (data: string) => void): void;
    onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
    write(data: string): void;
    kill(signal?: string): void;
}

class OutputBuffer {
    text = '';
    protected waiters: Array<{ marker: string; resolve: (found: boolean) => void; timer: NodeJS.Timeout }> = [];

    append(data: string): void {
        this.text += data;
        for (const waiter of [...this.waiters]) {
            if (this.text.includes(waiter.marker)) {
                clearTimeout(waiter.timer);
                this.waiters = this.waiters.filter(candidate => candidate !== waiter);
                waiter.resolve(true);
            }
        }
    }

    waitFor(marker: string, timeoutMs: number): Promise<boolean> {
        if (this.text.includes(marker)) {
            return Promise.resolve(true);
        }
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.waiters = this.waiters.filter(waiter => waiter.timer !== timer);
                resolve(false);
            }, timeoutMs);
            this.waiters.push({ marker, resolve, timer });
        });
    }
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function clean(text: string): string {
    return text
        .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\r/g, '');
}

function ptyEnvironment(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === 'string') {
            env[key] = value;
        }
    }
    env.TERM = 'xterm-256color';
    return env;
}

export async function runPtyProbe(): Promise<PtyProbeResult> {
    const steps: PtyProbeStep[] = [];
    let rawOutput = '';
    let exitCode: number | undefined;
    let nodePtyVersion: string | undefined;
    let ptyModule: any;

    const record = (name: string, ok: boolean, detail?: string): void => {
        steps.push({ name, ok, detail });
    };

    try {
        ptyModule = nodeRequire('node-pty');
        const pkg = nodeRequire('node-pty/package.json');
        nodePtyVersion = pkg.version;
        record('load-node-pty', typeof ptyModule.spawn === 'function', `version ${nodePtyVersion}`);
    } catch (error) {
        record('load-node-pty', false, message(error));
        return finish();
    }

    const shell = process.env.ComSpec || 'cmd.exe';
    const spawnOptions = {
        name: 'xterm-color',
        cols: 100,
        rows: 30,
        cwd: os.tmpdir(),
        env: ptyEnvironment()
    };

    const firstBuffer = new OutputBuffer();
    const first = (() => {
        try {
            const session = ptyModule.spawn(shell, [], spawnOptions) as PtyLike;
            session.onData((data: string) => {
                firstBuffer.append(data);
                rawOutput += data;
            });
            record('spawn-terminal', true, shell);
            return session;
        } catch (error) {
            record('spawn-terminal', false, message(error));
            return undefined;
        }
    })();
    if (!first) {
        return finish();
    }
    const firstExit = new Promise<number>(resolve => {
        first.onExit(event => resolve(event.exitCode));
    });

    await delay(400);
    first.write('echo GATE_READY\r');
    record('run-command-output', await firstBuffer.waitFor('GATE_READY', 8000), 'echo GATE_READY');

    first.write('echo GATE_OUTPUT_123\r');
    record('verify-command-output', await firstBuffer.waitFor('GATE_OUTPUT_123', 8000), 'echo GATE_OUTPUT_123');

    first.write('set /p GATE_INPUT=\r');
    await delay(500);
    first.write('hello-from-gate\r');
    await delay(500);
    first.write('echo GATE_INPUT_WAS:%GATE_INPUT%\r');
    record(
        'send-input',
        await firstBuffer.waitFor('GATE_INPUT_WAS:hello-from-gate', 8000),
        'set /p GATE_INPUT= then hello-from-gate'
    );

    first.write('exit\r');
    exitCode = await Promise.race([firstExit, delay(4000).then(() => -1)]);
    record('terminate-process', exitCode !== -1, exitCode === -1 ? 'exit timeout; killed' : `exit code ${exitCode}`);
    if (exitCode === -1) {
        try {
            first.kill();
        } catch {
            // Ignore.
        }
    }

    const secondBuffer = new OutputBuffer();
    const second = (() => {
        try {
            const session = ptyModule.spawn(shell, [], spawnOptions) as PtyLike;
            session.onData((data: string) => {
                secondBuffer.append(data);
                rawOutput += data;
            });
            return session;
        } catch (error) {
            record('reopen-terminal', false, message(error));
            return undefined;
        }
    })();
    if (second) {
        await delay(400);
        second.write('echo GATE_REOPEN_OK\r');
        record('reopen-terminal', await secondBuffer.waitFor('GATE_REOPEN_OK', 8000), 'second pty after first exit');
        second.write('exit\r');
        await delay(500);
        try {
            second.kill();
        } catch {
            // Ignore.
        }
    }

    return finish();

    function finish(): PtyProbeResult {
        return {
            collectedAt: Date.now(),
            ok: steps.length > 0 && steps.every(step => step.ok),
            steps,
            rawOutput,
            cleanOutput: clean(rawOutput),
            exitCode,
            nodePtyVersion,
            versions: {
                node: process.versions.node,
                electron: process.versions.electron,
                modules: process.versions.modules,
                napi: process.versions.napi,
                platform: process.platform,
                arch: process.arch
            }
        };
    }
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
