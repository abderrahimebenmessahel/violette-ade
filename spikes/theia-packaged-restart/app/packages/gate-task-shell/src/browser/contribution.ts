import { inject, injectable } from 'inversify';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { FrontendApplication } from '@theia/core/lib/browser/frontend-application';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { TaskConsoleWidget } from './task-console-widget';
import { TaskRuntimeClient } from './runtime-client';
import { runSelfTest, SelfTestResult } from './selftest';

export const GATE_CONSOLE_COMMAND = 'violette-ade-gate:task-console.open';
export const GATE_TERMINAL_COMMAND = 'violette-ade-gate:terminal.open';
export const GATE_SELFTEST_COMMAND = 'violette-ade-gate:selftest.run';

@injectable()
export class GateConsoleContribution implements FrontendApplicationContribution, CommandContribution {

    constructor(
        @inject(TaskConsoleWidget) protected readonly widget: TaskConsoleWidget,
        @inject(ApplicationShell) protected readonly shell: ApplicationShell,
        @inject(TaskRuntimeClient) protected readonly runtime: TaskRuntimeClient
    ) { }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(
            { id: GATE_CONSOLE_COMMAND, label: 'Violette ADE: Open Task Console' },
            { execute: () => this.showWidget() }
        );
        commands.registerCommand(
            { id: GATE_TERMINAL_COMMAND, label: 'Violette ADE: Open Gate Terminal' },
            { execute: () => this.widget.openTerminal() }
        );
        commands.registerCommand(
            { id: GATE_SELFTEST_COMMAND, label: 'Violette ADE: Run Desktop Gate Self-Test' },
            { execute: () => this.runSelfTest() }
        );
    }

    async initializeLayout(app: FrontendApplication): Promise<void> {
        await app.shell.addWidget(this.widget, { area: 'right', rank: 500 });
        app.shell.resize(420, 'right');
    }

    async onStart(app: FrontendApplication): Promise<void> {        // A page reload would replace this marker and reset performance.timeOrigin.
        // The packaged restart evidence uses both to prove recovery without reload.
        (window as unknown as { __gateBoot?: unknown }).__gateBoot = {
            at: Date.now(),
            timeOrigin: performance.timeOrigin,
            href: window.location.href,
            tasks: new URLSearchParams(window.location.search).get('gateTasks') ?? 'all'
        };
        try {
            await this.runtime.initialize();
        } catch (error) {
            console.error('[gate-task-console] startup failed', error);
        }
        try {
            await this.showWidget();
        } catch (error) {
            console.error('[gate-task-console] failed to reveal task console', error);
        }
        this.installTestHooks();

        try {
            const info = await this.runtime.getGateInfo();
            if (info.selftest) {
                // The self-test clicks Workspace Trust itself once the dialog
                // exists, avoiding a race with a reload here.
                void this.runSelfTest();
            }
        } catch (error) {
            console.error('[gate-task-console] could not read gate info', error);
        }
    }

    onStop(): void {
        this.runtime.dispose();
    }

    /** Gate-only helper: click Theia's Workspace Trust confirmation if shown. */
    acceptWorkspaceTrust(): boolean {
        const buttons = Array.from(document.querySelectorAll('button'));
        const yes = buttons.find(button => /Yes, I trust the authors/i.test(button.textContent ?? ''));
        if (yes) {
            (yes as HTMLElement).click();
            return true;
        }
        return false;
    }

    protected async showWidget(): Promise<void> {
        if (!this.widget.isAttached) {
            await this.shell.addWidget(this.widget, { area: 'right', rank: 500 });
        }
        await this.shell.activateWidget(this.widget.id);
        this.shell.resize(420, 'right');
    }

    protected async runSelfTest(): Promise<SelfTestResult> {
        const result = await runSelfTest({
            runtime: this.runtime,
            widget: this.widget,
            showConsole: () => this.showWidget()
        });
        try {
            const path = await this.runtime.writeGateResult(result);
            console.info(`[gate-selftest] wrote ${path}`);
        } catch (error) {
            console.error('[gate-selftest] failed to write result', error);
        }
        return result;
    }

    protected installTestHooks(): void {
        const hooks = {
            ready: true,
            snapshot: () => this.runtime.snapshot(),
            transport: () => this.runtime.transportState(),
            dropTransport: () => this.runtime.dropTransportForTest(),
            restoreTransport: () => this.runtime.restoreTransportForTest(),
            start: (taskId: string) => this.runtime.start(taskId),
            cancel: (taskId: string) => this.runtime.cancel(taskId),
            approve: (taskId: string, approvalId: string) => this.runtime.resolveApproval(taskId, approvalId, 'approve'),
            deny: (taskId: string, approvalId: string) => this.runtime.resolveApproval(taskId, approvalId, 'deny'),
            setActiveTask: (taskId: string) => this.runtime.setActiveTask(taskId),
            openConsole: () => this.showWidget(),
            openDiff: () => this.widget.openDiff(),
            openTerminal: () => this.widget.openTerminal(),
            terminalUiProbe: () => this.widget.runTerminalUiProbe(),
            acceptWorkspaceTrust: () => this.acceptWorkspaceTrust(),
            gateInfo: () => this.runtime.getGateInfo(),
            nativeInfo: () => this.runtime.getNativeInfo(),
            ptyProbe: () => this.runtime.runPtyProbe(),
            writeResult: (value: unknown) => this.runtime.writeGateResult(value),
            runSelfTest: () => this.runSelfTest(),
            bodyText: () => document.body.innerText,
            bootMarker: () => (window as unknown as { __gateBoot?: unknown }).__gateBoot,
            renderedEventCount: () => document.querySelectorAll('[data-testid="message-list"] [data-event-kind]').length,
            renderedMessageSeqs: () => Array.from(
                document.querySelectorAll('[data-testid="message-list"] [data-message-seq]')
            ).map(element => Number(element.getAttribute('data-message-seq'))),
            renderedInterruptedCount: () => document.querySelectorAll('[data-testid="message-list"] [data-event-kind="run-interrupted"]').length,
            wait: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
        };
        (window as unknown as { __violetteGate?: unknown }).__violetteGate = hooks;
    }
}
