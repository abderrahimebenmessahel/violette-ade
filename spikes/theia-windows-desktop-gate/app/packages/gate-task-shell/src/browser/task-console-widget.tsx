import * as React from 'react';
import { inject, injectable } from 'inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { OpenerService, open } from '@theia/core/lib/browser/opener-service';
import URI from '@theia/core/lib/common/uri';
import { DiffUris } from '@theia/core/lib/browser/diff-uris';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { TaskEventAccumulator } from '../common/accumulator';
import { RuntimeEvent, TaskId } from '../common/protocol';
import { TaskRuntimeClient } from './runtime-client';

const colors = {
    background: 'var(--theia-editor-background, #1e1e1e)',
    panel: 'var(--theia-sideBar-background, #252526)',
    foreground: 'var(--theia-foreground, #cccccc)',
    muted: 'var(--theia-descriptionForeground, #9d9d9d)',
    border: 'var(--theia-panel-border, #3c3c3c)',
    accent: 'var(--theia-focusBorder, #007fd4)',
    button: 'var(--theia-button-background, #0e639c)',
    buttonHover: 'var(--theia-button-hoverBackground, #1177bb)',
    danger: 'var(--theia-errorForeground, #f48771)',
    success: 'var(--theia-testing-iconPassed, #73c991)',
    warning: 'var(--theia-editorWarning-foreground, #cca700)'
};

type StateTone = 'idle' | 'busy' | 'ok' | 'bad';

function toneForState(state: string): StateTone {
    switch (state) {
        case 'running':
        case 'waiting-approval':
            return 'busy';
        case 'completed':
            return 'ok';
        case 'cancelled':
        case 'denied':
        case 'interrupted':
            return 'bad';
        default:
            return 'idle';
    }
}

function stateColor(state: string): string {
    switch (toneForState(state)) {
        case 'busy': return colors.warning;
        case 'ok': return colors.success;
        case 'bad': return colors.danger;
        default: return colors.muted;
    }
}

const ActionButton: React.FC<{
    label: string;
    onClick: () => void;
    disabled?: boolean;
    testId?: string;
    primary?: boolean;
}> = ({ label, onClick, disabled, testId, primary }) => (
    <button
        data-testid={testId}
        onClick={onClick}
        disabled={disabled}
        style={{
            background: primary ? colors.button : 'transparent',
            color: colors.foreground,
            border: `1px solid ${colors.border}`,
            borderRadius: 3,
            padding: '3px 8px',
            marginRight: 4,
            marginBottom: 4,
            cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.5 : 1,
            whiteSpace: 'nowrap',
            fontSize: 12
        }}
        onMouseEnter={event => {
            if (!disabled) {
                event.currentTarget.style.background = colors.buttonHover;
            }
        }}
        onMouseLeave={event => {
            event.currentTarget.style.background = primary ? colors.button : 'transparent';
        }}
    >
        {label}
    </button>
);

const Transcript: React.FC<{
    model: TaskEventAccumulator;
    runtime: TaskRuntimeClient;
}> = ({ model, runtime }) => {
    const scroller = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        const element = scroller.current;
        if (element) {
            element.scrollTop = element.scrollHeight;
        }
    }, [model.events.length, model.pendingApproval?.approvalId]);

    return (
        <div
            ref={scroller}
            data-testid="message-list"
            style={{
                flex: 1,
                overflowY: 'auto',
                border: `1px solid ${colors.border}`,
                borderRadius: 3,
                padding: 6,
                background: colors.background,
                minHeight: 140
            }}
        >
            {model.events.length === 0 && (
                <div style={{ color: colors.muted, fontSize: 12 }}>
                    No events yet. Press Start to stream the deterministic gate runtime.
                </div>
            )}
            {model.events.map(event => renderEvent(event, model, runtime))}
        </div>
    );
};

function renderEvent(
    event: RuntimeEvent,
    model: TaskEventAccumulator,
    runtime: TaskRuntimeClient
): React.ReactNode {
    const meta = (
        <span style={{ color: colors.muted, fontSize: 10, marginRight: 6 }}>
            {event.taskId}#{event.seq}
        </span>
    );

    switch (event.kind) {
        case 'run-started':
            return (
                <div key={event.eventId} data-event-kind="run-started" style={{ fontSize: 11, color: colors.muted, margin: '2px 0' }}>
                    {meta}Run started: {event.title}
                </div>
            );
        case 'message':
            return (
                <div
                    key={event.eventId}
                    data-event-kind="message"
                    data-message-seq={event.seq}
                    data-message-origin={event.origin ?? 'backend'}
                    style={{ margin: '4px 0', padding: '3px 5px', borderLeft: `2px solid ${event.origin === 'offline-runtime' ? colors.warning : colors.accent}`, background: colors.panel }}
                >
                    {meta}
                    <span style={{ color: event.origin === 'offline-runtime' ? colors.warning : colors.accent, fontSize: 11 }}>
                        {event.role}{event.origin === 'offline-runtime' ? ' (offline runtime)' : ''}:{' '}
                    </span>
                    <span style={{ fontSize: 12 }}>{event.text}</span>
                </div>
            );
        case 'approval-requested': {
            const resolved = model.events.find(
                candidate => candidate.kind === 'approval-resolved' && candidate.approvalId === event.approvalId
            ) as { decision: 'approve' | 'deny' } | undefined;
            const pending = !resolved && model.pendingApproval?.approvalId === event.approvalId;
            return (
                <div
                    key={event.eventId}
                    data-event-kind="approval-requested"
                    data-approval-id={event.approvalId}
                    style={{
                        margin: '6px 0',
                        padding: 6,
                        border: `1px solid ${pending ? colors.warning : colors.border}`,
                        borderRadius: 3,
                        background: colors.panel
                    }}
                >
                    {meta}
                    <div style={{ fontSize: 12, fontWeight: 'bold' }}>Approval request: {event.title}</div>
                    <div style={{ fontSize: 11, color: colors.muted, margin: '2px 0 4px' }}>{event.detail}</div>
                    {resolved ? (
                        <div style={{ fontSize: 11, color: resolved.decision === 'approve' ? colors.success : colors.danger }}>
                            {resolved.decision === 'approve' ? 'Approved' : 'Denied'} by the user
                        </div>
                    ) : pending ? (
                        <div>
                            <ActionButton
                                label="Approve"
                                primary
                                testId="approve-request"
                                onClick={() => void runtime.resolveApproval(model.taskId, event.approvalId, 'approve')}
                            />
                            <ActionButton
                                label="Deny"
                                testId="deny-request"
                                onClick={() => void runtime.resolveApproval(model.taskId, event.approvalId, 'deny')}
                            />
                        </div>
                    ) : (
                        <div style={{ fontSize: 11, color: colors.muted }}>Awaiting decision...</div>
                    )}
                </div>
            );
        }
        case 'approval-resolved':
            return (
                <div key={event.eventId} data-event-kind="approval-resolved" style={{ fontSize: 11, color: colors.muted, margin: '2px 0' }}>
                    {meta}Approval {event.decision === 'approve' ? 'approved' : 'denied'} ({event.approvalId})
                </div>
            );
        case 'run-interrupted':
            return (
                <div
                    key={event.eventId}
                    data-event-kind="run-interrupted"
                    style={{ fontSize: 12, color: colors.danger, margin: '4px 0', fontWeight: 'bold' }}
                >
                    {meta}Run interrupted by backend restart (previous state: {event.previousState})
                </div>
            );
        case 'run-finished':
            return (
                <div
                    key={event.eventId}
                    data-event-kind="run-finished"
                    style={{ fontSize: 12, color: stateColor(event.state), margin: '4px 0', fontWeight: 'bold' }}
                >
                    {meta}Run finished: {event.state}
                </div>
            );
        default:
            return null;
    }
}

function readTerminal(terminal: { buffer: { getLines(start: number, length: number, trimRight?: boolean): string[]; length: number } }): string {
    try {
        return terminal.buffer.getLines(0, terminal.buffer.length, true).join('\n');
    } catch {
        return '';
    }
}

async function waitForTerminalText(
    terminal: { buffer: { getLines(start: number, length: number, trimRight?: boolean): string[]; length: number } },
    text: string,
    timeoutMs: number
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (readTerminal(terminal).includes(text)) {
            return true;
        }
        await delay(150);
    }
    return false;
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

@injectable()
export class TaskConsoleWidget extends ReactWidget {

    static readonly ID = 'violette-ade-gate-task-console';

    constructor(
        @inject(TaskRuntimeClient) protected readonly runtime: TaskRuntimeClient,
        @inject(OpenerService) protected readonly openerService: OpenerService,
        @inject(TerminalService) protected readonly terminalService: TerminalService
    ) {
        super();
        this.id = TaskConsoleWidget.ID;
        this.title.label = 'Task Console';
        this.title.caption = 'Violette ADE desktop gate: journal-backed task console';
        this.title.closable = true;
        this.addClass('violette-ade-gate-task-console');
        this.toDispose.push(this.runtime.onDidChange(() => this.update()));
    }

    protected render(): React.ReactNode {
        const model = this.runtime.getModel(this.runtime.activeTaskId);
        if (!model) {
            return <div style={{ padding: 8 }}>No task model available.</div>;
        }
        const running = model.state === 'running' || model.state === 'waiting-approval';
        const counters = model.counters;
        const reconnect = this.runtime.lastReconnect;

        return (
            <div
                data-testid="task-console"
                style={{
                    display: 'flex',
                    flexDirection: 'column',
                    height: '100%',
                    boxSizing: 'border-box',
                    padding: 8,
                    color: colors.foreground,
                    background: colors.panel,
                    fontFamily: 'var(--theia-ui-font-family, sans-serif)',
                    fontSize: 12
                }}
            >
                <div style={{ fontWeight: 'bold', fontSize: 13 }}>Violette ADE - Desktop Gate Task Console</div>
                <div style={{ color: colors.muted, fontSize: 11, marginBottom: 6 }}>
                    Journal-backed FakeRuntime over Theia RPC. No Polycode, no production Canon.
                </div>

                <div style={{ marginBottom: 6 }}>
                    {this.runtime.tasks.map(task => {
                        const active = task.taskId === this.runtime.activeTaskId;
                        return (
                            <button
                                key={task.taskId}
                                data-testid={`task-tab-${task.taskId}`}
                                onClick={() => this.runtime.setActiveTask(task.taskId)}
                                style={{
                                    background: active ? colors.button : 'transparent',
                                    color: colors.foreground,
                                    border: `1px solid ${active ? colors.accent : colors.border}`,
                                    borderRadius: 3,
                                    padding: '3px 8px',
                                    marginRight: 4,
                                    cursor: 'pointer',
                                    whiteSpace: 'nowrap',
                                    fontSize: 12
                                }}
                            >
                                {task.title}
                            </button>
                        );
                    })}
                </div>

                <div
                    style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: 8,
                        marginBottom: 4,
                        padding: '4px 6px',
                        border: `1px solid ${colors.border}`,
                        borderRadius: 3
                    }}
                >
                    <span data-testid="run-state" style={{ color: stateColor(model.state), fontWeight: 'bold' }}>
                        State: {model.state}
                    </span>
                    <span data-testid="last-seq" style={{ color: colors.muted }}>lastSeq: {model.lastSeq}</span>
                    <span data-testid="connection-state" style={{ color: this.runtime.online ? colors.success : colors.warning }}>
                        {this.runtime.online ? 'online' : 'transport offline'}
                    </span>
                    <span style={{ color: colors.muted }}>
                        task: <span data-testid="active-task-id">{this.runtime.activeTaskId}</span>
                    </span>
                </div>

                <div style={{ marginBottom: 4 }}>
                    <ActionButton
                        label="Start"
                        primary
                        testId="start-run"
                        disabled={running}
                        onClick={() => void this.runtime.start(this.runtime.activeTaskId)}
                    />
                    <ActionButton
                        label="Cancel"
                        testId="cancel-run"
                        disabled={!running}
                        onClick={() => void this.runtime.cancel(this.runtime.activeTaskId)}
                    />
                    <ActionButton
                        label="Open terminal"
                        testId="open-terminal"
                        onClick={() => void this.openTerminal()}
                    />
                </div>

                <div style={{ marginBottom: 4 }}>
                    <ActionButton
                        label="Open sample file"
                        testId="open-sample"
                        onClick={() => void this.openOriginal()}
                    />
                    <ActionButton
                        label="Show proposed diff"
                        testId="show-diff"
                        onClick={() => void this.openDiff()}
                    />
                </div>

                <div data-testid="counters" style={{ fontSize: 10, color: colors.muted, marginBottom: 6 }}>
                    live: {counters.liveApplied} | replayed: {counters.replayed} | offline-runtime replayed:{' '}
                    {counters.offlineRuntimeReplayed} | duplicates ignored: {counters.duplicatesIgnored}
                </div>

                {reconnect && (
                    <div data-testid="reconnect-summary" style={{ fontSize: 10, color: colors.muted, marginBottom: 6 }}>
                        Last transport reconnect: {reconnect.tasks} task(s), {reconnect.replayedEvents} event(s) replayed,{' '}
                        {reconnect.offlineRuntimeEvents} published while the shell backend was down.
                    </div>
                )}

                {this.runtime.lastError && (
                    <div data-testid="runtime-error" style={{ fontSize: 11, color: colors.danger, marginBottom: 6 }}>
                        {this.runtime.lastError}
                    </div>
                )}

                <Transcript model={model} runtime={this.runtime} />
            </div>
        );
    }

    async openOriginal(): Promise<void> {
        try {
            const files = await this.runtime.getSampleFiles();
            await open(this.openerService, new URI(files.original));
        } catch (error) {
            console.error('[gate-task-console] failed to open sample file', error);
        }
    }

    async openDiff(): Promise<void> {
        try {
            const files = await this.runtime.getSampleFiles();
            const original = new URI(files.original);
            const proposed = new URI(files.proposed);
            const diff = DiffUris.encode(original, proposed, 'greeter.ts (proposed)');
            await open(this.openerService, diff);
        } catch (error) {
            console.error('[gate-task-console] failed to open diff', error);
        }
    }

    async openTerminal(): Promise<void> {
        try {
            const terminal = await this.terminalService.newTerminal({
                title: 'Gate Terminal',
                destroyTermOnClose: true
            });
            await terminal.start();
            await this.terminalService.open(terminal);
        } catch (error) {
            console.error('[gate-task-console] failed to open terminal', error);
        }
    }

    /**
     * Exercises the supported Theia TerminalWidget end to end: create, send a
     * command, read the real xterm buffer, close, then create a second one.
     */
    async runTerminalUiProbe(): Promise<{
        ok: boolean;
        steps: Array<{ name: string; ok: boolean; detail?: string }>;
        firstBuffer?: string;
        secondBuffer?: string;
    }> {
        const steps: Array<{ name: string; ok: boolean; detail?: string }> = [];
        let firstBuffer: string | undefined;
        let secondBuffer: string | undefined;
        let first;
        try {
            first = await this.terminalService.newTerminal({
                title: 'Gate Terminal UI Probe',
                destroyTermOnClose: true
            });
            const terminalId = await Promise.race([
                first.start(),
                new Promise<number>(resolve => setTimeout(() => resolve(-1), 15_000))
            ]);
            await this.terminalService.open(first);
            steps.push({ name: 'create-terminal', ok: terminalId !== -1, detail: `terminal id ${terminalId}` });
            await delay(600);
            first.sendText('echo THEIA_UI_OK\r');
            const sawOutput = await waitForTerminalText(first, 'THEIA_UI_OK', 15_000);
            firstBuffer = readTerminal(first);
            steps.push({ name: 'command-output', ok: sawOutput, detail: firstBuffer.slice(-400) });
            first.close();
            await delay(600);
            steps.push({ name: 'close-terminal', ok: true });

            const second = await this.terminalService.newTerminal({
                title: 'Gate Terminal UI Probe Reopened',
                destroyTermOnClose: true
            });
            const secondId = await Promise.race([
                second.start(),
                new Promise<number>(resolve => setTimeout(() => resolve(-1), 15_000))
            ]);
            await this.terminalService.open(second);
            steps.push({ name: 'reopen-terminal', ok: secondId !== -1, detail: `terminal id ${secondId}` });
            await delay(600);
            second.sendText('echo THEIA_REOPEN_OK\r');
            const sawReopen = await waitForTerminalText(second, 'THEIA_REOPEN_OK', 15_000);
            secondBuffer = readTerminal(second);
            steps.push({ name: 'reopened-command-output', ok: sawReopen, detail: secondBuffer.slice(-400) });
            second.close();
            await delay(300);
        } catch (error) {
            steps.push({ name: 'terminal-probe', ok: false, detail: String(error) });
            try {
                first?.close();
            } catch {
                // Ignore.
            }
        }
        return {
            ok: steps.length >= 4 && steps.every(step => step.ok),
            steps,
            firstBuffer,
            secondBuffer
        };
    }
}
