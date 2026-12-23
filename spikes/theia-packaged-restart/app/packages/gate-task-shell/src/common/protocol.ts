/**
 * Wire contract shared by the gate frontend, the gate backend and the pure
 * Node tests. This file must stay free of Theia/Node imports so it can be
 * unit-tested with plain Node.
 *
 * Gate-only differences from the prior browser spike:
 *  - `seq` is monotonic per task for the lifetime of the journal, not per run.
 *  - `run-interrupted` records a backend restart that did not resume a run.
 *  - The service exposes journal/native/terminal probes for evidence.
 */

export const GATE_RUNTIME_PATH = '/services/violette-ade/gate-runtime';

export type TaskId = string;

export type RunState =
    | 'idle'
    | 'running'
    | 'waiting-approval'
    | 'completed'
    | 'cancelled'
    | 'denied'
    | 'interrupted';

export type ApprovalDecision = 'approve' | 'deny';

export interface RuntimeEventBase {
    /** Unique within the journal: `<taskId>#<seq>`. */
    readonly eventId: string;
    /** Monotonic per task for the journal lifetime, starting at 1. */
    readonly seq: number;
    readonly taskId: TaskId;
    /** Producer wall-clock time (ms). Diagnostic only. */
    readonly at: number;
}

export interface RunStartedEvent extends RuntimeEventBase {
    readonly kind: 'run-started';
    readonly title: string;
}

export interface MessageEvent extends RuntimeEventBase {
    readonly kind: 'message';
    readonly role: 'agent' | 'system';
    readonly text: string;
    /** Present when a runtime-side journal writer produced the event while the shell backend was down. */
    readonly origin?: 'backend' | 'offline-runtime';
}

export interface ApprovalRequestedEvent extends RuntimeEventBase {
    readonly kind: 'approval-requested';
    readonly approvalId: string;
    readonly title: string;
    readonly detail: string;
}

export interface ApprovalResolvedEvent extends RuntimeEventBase {
    readonly kind: 'approval-resolved';
    readonly approvalId: string;
    readonly decision: ApprovalDecision;
}

export interface RunInterruptedEvent extends RuntimeEventBase {
    readonly kind: 'run-interrupted';
    readonly reason: 'backend-restart';
    readonly previousState: RunState;
}

export interface RunFinishedEvent extends RuntimeEventBase {
    readonly kind: 'run-finished';
    readonly state: 'completed' | 'cancelled' | 'denied';
}

export type RuntimeEvent =
    | RunStartedEvent
    | MessageEvent
    | ApprovalRequestedEvent
    | ApprovalResolvedEvent
    | RunInterruptedEvent
    | RunFinishedEvent;

export interface TaskSummary {
    readonly taskId: TaskId;
    readonly title: string;
    readonly state: RunState;
    readonly lastSeq: number;
}

/** Complete state + events after `afterSeq`. */
export interface TaskBacklog extends TaskSummary {
    readonly events: RuntimeEvent[];
}

export interface GateInfo {
    readonly serverPid: number;
    readonly bootId: string;
    readonly startedAt: number;
    readonly journalPath: string;
    readonly journalEvents: number;
    readonly port: number;
    readonly selftest: boolean;
    readonly versions: Record<string, string | undefined>;
}

export interface NativeModuleProbe {
    readonly name: string;
    readonly requestedVersion?: string;
    readonly resolvedVersion?: string;
    readonly resolvedPath?: string;
    readonly loaded: boolean;
    readonly detail?: string;
    readonly error?: string;
}

export interface NativeProbeResult {
    readonly collectedAt: number;
    readonly platform: string;
    readonly arch: string;
    readonly versions: Record<string, string | undefined>;
    readonly modules: NativeModuleProbe[];
}

export interface PtyProbeStep {
    readonly name: string;
    readonly ok: boolean;
    readonly detail?: string;
}

export interface PtyProbeResult {
    readonly collectedAt: number;
    readonly ok: boolean;
    readonly steps: PtyProbeStep[];
    readonly rawOutput: string;
    readonly cleanOutput: string;
    readonly exitCode?: number;
    readonly nodePtyVersion?: string;
    readonly versions: Record<string, string | undefined>;
}

/** Backend service exposed to the frontend over Theia RPC. */
export const GateRuntimeService = Symbol('GateRuntimeService');
export interface GateRuntimeService {
    listTasks(): Promise<TaskSummary[]>;
    /** Returns backlog for a task and marks this connection as a subscriber. */
    subscribe(taskId: TaskId, afterSeq: number): Promise<TaskBacklog>;
    startRun(taskId: TaskId): Promise<TaskBacklog>;
    cancelRun(taskId: TaskId): Promise<void>;
    resolveApproval(taskId: TaskId, approvalId: string, decision: ApprovalDecision): Promise<void>;
    /** Absolute `file://` URIs of the sample before/after pair. */
    getSampleFiles(): Promise<{ original: string; proposed: string }>;
    getGateInfo(): Promise<GateInfo>;
    getNativeInfo(): Promise<NativeProbeResult>;
    runPtyProbe(): Promise<PtyProbeResult>;
    /** Test-only: writes JSON to the path in VIOLETTE_GATE_RESULT. */
    writeGateResult(result: unknown): Promise<string>;
    /** Test-only: writes a named JSON artifact under VIOLETTE_GATE_ARTIFACT_DIR. */
    writeGateArtifact(name: string, result: unknown): Promise<string>;
}

/** Server-to-client push channel. */
export const GateRuntimeClient = Symbol('GateRuntimeClient');
export interface GateRuntimeClient {
    deliverEvent(event: RuntimeEvent): void;
}

/** Fixed roster so both tasks exist before the backend answers. */
export interface GateTaskDefinition {
    readonly taskId: TaskId;
    readonly title: string;
}

export const GATE_TASKS: ReadonlyArray<GateTaskDefinition> = [
    { taskId: 'alpha', title: 'Task Alpha - Refactor greeter' },
    { taskId: 'beta', title: 'Task Beta - Draft release notes' }
];
