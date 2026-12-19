/**
 * Deterministic in-memory TaskRuntimeHost for host unit tests.
 *
 * It exercises the real TaskSupervisor slot/LRU/restore/command logic without
 * spawning sidecars. Real-sidecar integration is covered separately.
 */
import type {
  CommandPayloads,
  CommandType,
  EventEnvelope,
  StreamFrame,
} from "../../../src/common/contracts";
import { CONTRACT_VERSION } from "../../../src/common/contracts";
import type { Backlog, CommandOutcome, RuntimeConnectionInfo } from "../../../src/common/rpc";
import { TaskStore as ViewTaskStore, type TaskSnapshot } from "../../../src/common/view-model";
import type { RuntimeHostListener } from "../../../src/node/runtime/host";
import { emptyConnection } from "../../../src/node/runtime/host";
import type {
  TaskRuntimeHost,
  TaskRuntimeHostCreateInput,
} from "../../../src/node/runtime/task-host";

let fakePid = 100_000;
let fakeRun = 0;

function eventFor(
  input: TaskRuntimeHostCreateInput,
  seq: number,
  type: string,
  payload: Record<string, unknown>,
  runId: string | null,
): EventEnvelope {
  return {
    schemaVersion: CONTRACT_VERSION,
    eventId: `evt-${input.task.taskId}-${seq}`,
    commandId: null,
    seq,
    projectId: input.projectId,
    taskId: type.startsWith("runtime.") ? null : input.task.taskId,
    runId,
    causationId: null,
    correlationId: null,
    timestamp: new Date().toISOString(),
    canonRef: { branchId: input.task.canonBranchId, rowIndex: seq },
    type,
    payload,
  } as unknown as EventEnvelope;
}

export class FakeTaskRuntimeHost implements TaskRuntimeHost {
  readonly taskId: string;
  readonly scope: { projectId: string; taskId: string; branchId: string };
  readonly paths: TaskRuntimeHostCreateInput["paths"];
  readonly connection: RuntimeConnectionInfo;
  readonly store: ViewTaskStore;
  readonly listeners = new Set<RuntimeHostListener>();
  started = false;
  stopCount = 0;
  startCount = 0;
  syntheticUnresolved: TaskSnapshot["unresolvedOutcomes"] = [];
  readonly registry: FakeHostRegistry;
  readonly input: TaskRuntimeHostCreateInput;

  constructor(
    input: TaskRuntimeHostCreateInput,
    registry: FakeHostRegistry,
    store: ViewTaskStore,
  ) {
    this.input = input;
    this.taskId = input.task.taskId;
    this.scope = {
      projectId: input.projectId,
      taskId: input.task.taskId,
      branchId: input.task.canonBranchId,
    };
    this.paths = { ...input.paths };
    this.registry = registry;
    this.store = store;
    this.connection = {
      ...emptyConnection(),
      status: "not-started",
      canonPath: this.paths.canonPath,
      sidecarPath: null,
      compositionPath: null,
    };
  }

  get connectionInfo(): RuntimeConnectionInfo {
    return { ...this.connection, stderrTail: [...this.connection.stderrTail] };
  }

  get initializedScope(): { projectId: string; taskId: string; branchId: string } | null {
    return this.started ? { ...this.scope } : null;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.startCount += 1;
    const behavior = this.registry.behaviors.get(this.taskId);
    if (behavior?.failStart !== undefined) {
      const failure = behavior.failStart;
      const message =
        typeof failure === "object" &&
        failure !== null &&
        typeof (failure as { message?: unknown }).message === "string"
          ? (failure as { message: string }).message
          : "startup failed";
      this.connection.status = "failed";
      this.connection.lastError = message;
      for (const listener of [...this.listeners]) listener.onConnection(this.connectionInfo);
      throw failure;
    }
    this.started = true;
    this.connection.status = "ready";
    this.connection.pid = ++fakePid;
    this.connection.headSeq = this.store.snapshot().lastSeq;
    this.registry.liveCount += 1;
    this.registry.maxLive = Math.max(this.registry.maxLive, this.registry.liveCount);
    this.registry.startOrder.push(this.taskId);
    for (const listener of [...this.listeners]) listener.onConnection(this.connectionInfo);
    if (behavior !== undefined) {
      for (const event of behavior.startEvents ?? []) {
        if (this.store.snapshot().lastSeq >= event.seq) continue;
        this.store.apply(event);
        for (const listener of [...this.listeners]) listener.onEvent(event);
      }
      this.connection.headSeq = this.store.snapshot().lastSeq;
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.stopCount += 1;
    this.registry.liveCount = Math.max(0, this.registry.liveCount - 1);
    this.connection.status = "stopped";
    this.connection.pid = null;
    for (const listener of [...this.listeners]) listener.onConnection(this.connectionInfo);
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  private nextSeq(): number {
    return this.store.snapshot().lastSeq + 1;
  }

  private emit(type: string, payload: Record<string, unknown>, runId: string | null): EventEnvelope {
    const seq = this.store.snapshot().lastSeq + 1;
    const event = eventFor(this.input, seq, type, payload, runId);
    this.store.apply(event);
    for (const listener of [...this.listeners]) listener.onEvent(event);
    this.connection.headSeq = seq;
    return event;
  }

  injectApproval(toolCallId: string): void {
    const snapshot = this.store.snapshot();
    const runId = snapshot.currentRunId ?? "run-missing";
    this.emit(
      "tool.proposed",
      {
        toolCallId,
        providerToolCallId: null,
        origin: "host",
        toolName: "write",
        proposalHash: "b".repeat(64),
        proposalRef: "proposal-1",
        targetPath: "file.txt",
        baseContentHash: "a".repeat(64),
        argumentsBytes: 10,
      },
      runId,
    );
    this.emit(
      "tool.approval_requested",
      {
        toolCallId,
        proposalHash: "b".repeat(64),
        summary: "write file",
        expiresAt: null,
      },
      runId,
    );
  }

  async command<T extends CommandType>(
    type: T,
    payload: CommandPayloads[T],
    runId: string | null,
  ): Promise<CommandOutcome> {
    this.registry.commands.push({ taskId: this.taskId, type, payload, runId });
    if (!this.started) {
      return {
        ok: false,
        commandId: null,
        error: { code: "INTERNAL_ERROR", message: "runtime is stopped", retryable: true },
      };
    }
    if (type === "command.task.start") {
      const id = `run-${++fakeRun}`;
      const startPayload = payload as CommandPayloads["command.task.start"];
      this.emit(
        "run.started",
        {
          objective: startPayload.objective,
          policy: {
            approvalMode: "mutations_only",
            maxOutputBytes: 65_536,
            maxToolIterations: 8,
          },
        },
        id,
      );
      this.emit(
        "user.message",
        {
          text: startPayload.message,
          textHash: "c".repeat(64),
          bytes: startPayload.message.length,
        },
        id,
      );
      return {
        ok: true,
        commandId: `cmd-${id}`,
        result: { runId: id, seq: this.store.snapshot().lastSeq, replayed: false },
        replayed: false,
      };
    }
    if (type === "command.run.cancel") {
      const snapshot = this.store.snapshot();
      const current = snapshot.currentRun;
      if (current === null || !["running", "blocked", "cancelling"].includes(current.phase)) {
        return {
          ok: false,
          commandId: null,
          error: { code: "RUN_NOT_FOUND", message: "no run to cancel", retryable: false },
        };
      }
      const cancelPayload = payload as CommandPayloads["command.run.cancel"];
      this.emit(
        "run.cancelled",
        { reason: cancelPayload.reason, stage: "idle", framesEmitted: 0 },
        current.runId,
      );
      return { ok: true, commandId: `cmd-cancel-${current.runId}`, result: {}, replayed: false };
    }
    return {
      ok: true,
      commandId: `cmd-${type}`,
      result: { accepted: true },
      replayed: false,
    };
  }

  snapshot(): TaskSnapshot {
    const base = this.store.snapshot();
    if (this.syntheticUnresolved.length === 0) return base;
    return { ...base, unresolvedOutcomes: [...base.unresolvedOutcomes, ...this.syntheticUnresolved] };
  }

  backlog(afterSeq: number): Backlog {
    const snapshot = this.snapshot();
    return {
      taskId: this.taskId,
      fromSeq: afterSeq,
      events: snapshot.events.filter(event => event.seq > afterSeq),
      task: snapshot,
    };
  }

  addListener(listener: RuntimeHostListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async subscribe(
    afterSeq: number,
    handlers: {
      onEvent(event: EventEnvelope): void;
      onStream(frame: StreamFrame): void;
      onConnection(info: RuntimeConnectionInfo): void;
    },
  ): Promise<{ unsubscribe(): Promise<void> }> {
    for (const event of this.store.snapshot().events) {
      if (event.seq <= afterSeq) continue;
      if (event.taskId !== null && event.taskId !== this.taskId) continue;
      handlers.onEvent(event);
    }
    const listener: RuntimeHostListener = {
      onEvent: event => {
        if (event.taskId !== null && event.taskId !== this.taskId) return;
        handlers.onEvent(event);
      },
      onStream: frame => handlers.onStream(frame),
      onConnection: info => handlers.onConnection(info),
    };
    this.listeners.add(listener);
    handlers.onConnection(this.connectionInfo);
    return {
      unsubscribe: async () => {
        this.listeners.delete(listener);
      },
    };
  }

  runtimeInfo(): ReturnType<TaskRuntimeHost["runtimeInfo"]> {
    const snapshot = this.store.snapshot();
    return {
      kind: "composed",
      contractVersion: CONTRACT_VERSION,
      sidecarPid: this.started ? (this.connection.pid ?? null) : null,
      canonPath: this.paths.canonPath,
      canonDir: this.paths.canonDir,
      blobDir: this.paths.blobDir,
      storageRoot: this.paths.storageRoot,
      sidecarPath: null,
      compositionPath: null,
      provider: { configured: false, providerId: null, model: null, transport: null },
      tools: ["read", "write", "edit"],
      events: snapshot.events.map(event => ({
        seq: event.seq,
        eventId: event.eventId,
        type: event.type,
        runId: event.runId,
        writerPid: null,
        payload: event.payload as unknown as Record<string, unknown> | null,
      })),
    };
  }

  writerAnnotation(): null {
    return null;
  }
}

export interface FakeHostBehavior {
  startEvents?: EventEnvelope[];
  /** When set, `start()` rejects with this value (typed startup failure). */
  failStart?: unknown;
}

export class FakeHostRegistry {
  readonly instances: FakeTaskRuntimeHost[] = [];
  readonly commands: Array<{
    taskId: string;
    type: string;
    payload: unknown;
    runId: string | null;
  }> = [];
  readonly startOrder: string[] = [];
  readonly behaviors = new Map<string, FakeHostBehavior>();
  readonly stores = new Map<string, ViewTaskStore>();
  liveCount = 0;
  maxLive = 0;

  create(input: TaskRuntimeHostCreateInput): TaskRuntimeHost {
    let store = this.stores.get(input.task.taskId);
    if (store === undefined) {
      store = new ViewTaskStore(input.projectId, input.task.taskId);
      this.stores.set(input.task.taskId, store);
    }
    const host = new FakeTaskRuntimeHost(input, this, store);
    this.instances.push(host);
    this.currentByTask.set(input.task.taskId, host);
    return host;
  }

  readonly currentByTask = new Map<string, FakeTaskRuntimeHost>();

  /** Pre-populate a task's durable store (simulates existing Canon rows). */
  seed(taskId: string, projectId: string, events: EventEnvelope[]): void {
    const store = new ViewTaskStore(projectId, taskId);
    for (const event of events) {
      const result = store.apply(event);
      if (result === "invalid" || result === "wrong-scope") {
        throw new Error(`seed event rejected: ${event.type} (${String(result)})`);
      }
    }
    this.stores.set(taskId, store);
  }

  current(taskId: string): FakeTaskRuntimeHost | undefined {
    return this.currentByTask.get(taskId);
  }

  commandsFor(taskId: string) {
    return this.commands.filter(command => command.taskId === taskId);
  }

}

export { eventFor };
