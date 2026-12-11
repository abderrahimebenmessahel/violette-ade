import { TaskConsoleWidget } from './task-console-widget';
import { TaskRuntimeClient } from './runtime-client';

export interface SelfTestContext {
    readonly runtime: TaskRuntimeClient;
    readonly widget: TaskConsoleWidget;
    readonly showConsole: () => Promise<void>;
}

export interface SelfTestStep {
    readonly name: string;
    readonly ok: boolean;
    readonly detail?: string;
    readonly error?: string;
}

export interface SelfTestResult {
    readonly startedAt: number;
    readonly durationMs: number;
    readonly passed: boolean;
    readonly checks: Record<string, boolean>;
    readonly steps: SelfTestStep[];
    readonly gateInfo?: unknown;
    readonly native?: unknown;
    readonly pty?: unknown;
    readonly finalSnapshot?: unknown;
    readonly domText?: string;
}

export async function runSelfTest(context: SelfTestContext): Promise<SelfTestResult> {
    const startedAt = Date.now();
    const steps: SelfTestStep[] = [];
    const checks: Record<string, boolean> = {};
    let gateInfo: unknown;
    let native: unknown;
    let pty: unknown;

    const step = async (name: string, action: () => Promise<boolean> | boolean): Promise<boolean> => {
        try {
            const ok = await action();
            steps.push({ name, ok });
            return ok;
        } catch (error) {
            steps.push({ name, ok: false, error: message(error) });
            return false;
        }
    };

    try {
        await step('trust-workspace', async () => {
            const appeared = await waitFor(
                () => Array.from(document.querySelectorAll('button'))
                    .some(button => /Yes, I trust the authors/i.test(button.textContent ?? '')),
                10_000
            );
            const clicked = appeared && clickButtonByText(/Yes, I trust the authors/i);
            if (clicked) {
                await delay(1500);
            }
            return true;
        });

        await step('open-console', async () => {
            await context.showConsole();
            checks['console-opened'] = await waitForSelector('[data-testid="task-console"]', 15_000);
            return checks['console-opened'];
        });

        await step('select-alpha', async () => {
            context.runtime.setActiveTask('alpha');
            return await waitFor(() => stateOf(context.runtime, 'alpha') !== undefined, 5_000);
        });

        await step('start-alpha', async () => {
            const clicked = click('[data-testid="start-run"]');
            const reached = clicked && await waitFor(() => {
                const state = stateOf(context.runtime, 'alpha');
                return state === 'running' || state === 'waiting-approval';
            }, 10_000);
            checks['alpha-run-started'] = reached;
            return reached;
        });

        await step('approval-visible', async () => {
            checks['approval-visible'] = await waitForSelector('[data-testid="approve-request"]', 20_000);
            return checks['approval-visible'];
        });

        await step('approve-alpha', async () => {
            const clicked = click('[data-testid="approve-request"]');
            const completed = clicked && await waitFor(() => stateOf(context.runtime, 'alpha') === 'completed', 25_000);
            checks['alpha-completed'] = completed;
            return completed;
        });

        await step('transcript-rendered', async () => {
            const text = textOf('[data-testid="message-list"]');
            const ok = text.includes('Scanning the sample workspace')
                && text.includes('Change staged at sample-workspace/src/greeter.proposed.ts');
            checks['transcript-rendered'] = ok;
            return ok;
        });

        await step('open-diff', async () => {
            const clicked = click('[data-testid="show-diff"]');
            const rendered = clicked && await waitForSelector(
                '.monaco-diff-editor, .diffEditor, .monaco-editor',
                20_000
            );
            checks['diff-rendered'] = rendered;
            return rendered;
        });

        await step('start-and-cancel-beta', async () => {
            click('[data-testid="task-tab-beta"]');
            const selected = await waitFor(() => context.runtime.activeTaskId === 'beta', 5_000);
            const started = selected && click('[data-testid="start-run"]') && await waitFor(
                () => stateOf(context.runtime, 'beta') === 'running' || stateOf(context.runtime, 'beta') === 'waiting-approval',
                10_000
            );
            const sawMessage = started && await waitFor(() => {
                const beta = context.runtime.snapshot().tasks.find(task => task.taskId === 'beta');
                return Boolean(beta) && beta!.events.some(event => event.kind === 'message');
            }, 10_000);
            const cancelled = sawMessage && click('[data-testid="cancel-run"]') && await waitFor(
                () => stateOf(context.runtime, 'beta') === 'cancelled',
                10_000
            );
            checks['beta-cancelled'] = cancelled;
            return cancelled;
        });

        await step('beta-transcript-isolation', async () => {
            const text = textOf('[data-testid="message-list"]');
            const isolated = text.includes('Collecting recent commits')
                && !text.includes('Scanning the sample workspace');
            checks['beta-transcript-isolated'] = isolated;
            return isolated;
        });

        await step('switch-back-alpha', async () => {
            click('[data-testid="task-tab-alpha"]');
            return await waitFor(() => context.runtime.activeTaskId === 'alpha', 5_000);
        });

        await step('open-terminal-ui', async () => {
            const opened = await context.widget.openTerminal().then(() => true, () => false);
            checks['terminal-opened'] = opened && await waitForSelector('.xterm, .terminal-container', 20_000);
            return checks['terminal-opened'];
        });

        await step('terminal-ui-probe', async () => {
            const probe = await context.widget.runTerminalUiProbe();
            const ok = probe.ok === true;
            checks['terminal-ui-probe'] = ok;
            steps.push({ name: 'terminal-ui-detail', ok, detail: JSON.stringify(probe.steps) });
            return ok;
        });

        await step('node-pty-probe', async () => {
            pty = await context.runtime.runPtyProbe();
            const result = pty as { ok?: boolean };
            checks['pty-probe-ok'] = result?.ok === true;
            return checks['pty-probe-ok'];
        });

        await step('native-module-probe', async () => {
            native = await context.runtime.getNativeInfo();
            const result = native as { modules?: Array<{ name: string; loaded: boolean }> };
            const required = ['node-pty', 'keytar', 'drivelist', 'native-keymap'];
            const modules = result?.modules ?? [];
            checks['native-required-loaded'] = required.every(name =>
                modules.some(module => module.name === name && module.loaded)
            );
            checks['native-ffmpeg-resolved'] = modules.some(module => module.name === '@theia/ffmpeg' && module.loaded);
            return checks['native-required-loaded'] && checks['native-ffmpeg-resolved'];
        });

        await step('gate-info', async () => {
            gateInfo = await context.runtime.getGateInfo();
            const info = gateInfo as { journalPath?: string; bootId?: string };
            checks['gate-info-has-journal'] = typeof info?.journalPath === 'string' && typeof info?.bootId === 'string';
            return checks['gate-info-has-journal'];
        });
    } catch (error) {
        steps.push({ name: 'selftest-fatal', ok: false, error: message(error) });
    }

    const requiredChecks = [
        'console-opened',
        'alpha-run-started',
        'approval-visible',
        'alpha-completed',
        'transcript-rendered',
        'diff-rendered',
        'beta-cancelled',
        'beta-transcript-isolated',
        'terminal-opened',
        'terminal-ui-probe',
        'pty-probe-ok',
        'native-required-loaded',
        'native-ffmpeg-resolved',
        'gate-info-has-journal'
    ];
    const passed = requiredChecks.every(name => checks[name] === true);

    return {
        startedAt,
        durationMs: Date.now() - startedAt,
        passed,
        checks,
        steps,
        gateInfo,
        native,
        pty,
        finalSnapshot: context.runtime.snapshot(),
        domText: truncate(document.body.innerText, 24_000)
    };
}

function stateOf(runtime: TaskRuntimeClient, taskId: string): string | undefined {
    return runtime.snapshot().tasks.find(task => task.taskId === taskId)?.state;
}

function click(selector: string): boolean {
    const element = document.querySelector(selector) as HTMLElement | null;
    if (!element) {
        return false;
    }
    element.click();
    return true;
}

function clickButtonByText(pattern: RegExp): boolean {
    const button = Array.from(document.querySelectorAll('button'))
        .find(candidate => pattern.test(candidate.textContent ?? '')) as HTMLElement | undefined;
    if (!button) {
        return false;
    }
    button.click();
    return true;
}

function textOf(selector: string): string {
    return (document.querySelector(selector) as HTMLElement | null)?.innerText ?? '';
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (condition()) {
                return true;
            }
        } catch {
            // Keep polling.
        }
        await delay(100);
    }
    return false;
}

async function waitForSelector(selector: string, timeoutMs: number): Promise<boolean> {
    return waitFor(() => document.querySelector(selector) !== null, timeoutMs);
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function truncate(value: string, max: number): string {
    return value.length > max ? `${value.slice(0, max)}\n...[truncated]` : value;
}
