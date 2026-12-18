/**
 * Per-task runtime host keyed by taskId (ADR-0004 §1.2, §2.4).
 *
 * One `AdeRuntimeHost` (and therefore one real sidecar process) per task. The
 * sidecar's argv is scoped to exactly that task:
 *   --project <projectId> --task <taskId> --branch <canonBranchId>
 *   --storage-root <task.storageDir> --canon-dir <.../canon> --blob-dir <.../blobs>
 *   --project-root <task.worktreePath>
 * No other task's path is passed in argv or environment.
 */
import type { CommandPayloads, CommandType, EventEnvelope, StreamFrame } from "../../common/contracts";
import type { Backlog, CommandOutcome, RuntimeConnectionInfo } from "../../common/rpc";
import type { TaskSnapshot } from "../../common/view-model";
import {
  AdeRuntimeHost,
  type EventWriterAnnotation,
  type RuntimeHostListener,
  type RuntimeHostOptions,
  type RuntimeHostInfo,
} from "./host";
import type { RuntimeProviderConfig } from "./client-sdk-adapter";
import type { TaskRecord, TaskRuntimePaths } from "../tasks/types";

export interface TaskRuntimeHost {
  readonly taskId: string;
  readonly scope: { projectId: string; taskId: string; branchId: string };
  readonly paths: TaskRuntimePaths;
  readonly connectionInfo: RuntimeConnectionInfo;
  readonly initializedScope: { projectId: string; taskId: string; branchId: string } | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  command<T extends CommandType>(
    type: T,
    payload: CommandPayloads[T],
    runId: string | null,
  ): Promise<CommandOutcome>;
  snapshot(): TaskSnapshot;
  backlog(afterSeq: number): Backlog;
  subscribe(
    afterSeq: number,
    handlers: {
      onEvent(event: EventEnvelope): void;
      onStream(frame: StreamFrame): void;
      onConnection(info: RuntimeConnectionInfo): void;
    },
  ): Promise<{ unsubscribe(): Promise<void> }>;
  addListener(listener: RuntimeHostListener): () => void;
  runtimeInfo(): RuntimeHostInfo;
  writerAnnotation(seq: number): EventWriterAnnotation | null;
}

export interface TaskRuntimeHostCreateInput {
  projectId: string;
  task: TaskRecord;
  paths: TaskRuntimePaths;
  stateDir: string;
  provider?: RuntimeProviderConfig | null;
  resourcesPath?: string;
  sidecarPath?: string;
  compositionPath?: string;
  restartDelayMs?: number;
  maxRestartDelayMs?: number;
  maxRestartAttempts?: number;
}

export type TaskRuntimeHostFactory = (input: TaskRuntimeHostCreateInput) => TaskRuntimeHost;

export class TaskRuntimeHostImpl implements TaskRuntimeHost {
  readonly taskId: string;
  readonly scope: { projectId: string; taskId: string; branchId: string };
  readonly paths: TaskRuntimePaths;
  protected readonly host: AdeRuntimeHost;

  constructor(input: TaskRuntimeHostCreateInput) {
    this.taskId = input.task.taskId;
    this.scope = {
      projectId: input.projectId,
      taskId: input.task.taskId,
      branchId: input.task.canonBranchId,
    };
    this.paths = { ...input.paths };
    const options: RuntimeHostOptions = {
      project: {
        // The task worktree is the tool-confined project root for this sidecar.
        root: input.paths.projectRoot,
        projectId: input.projectId,
        taskId: input.task.taskId,
        branchId: input.task.canonBranchId,
        displayName: input.task.title,
      },
      stateDir: input.stateDir,
      storage: {
        storageRoot: input.paths.storageRoot,
        canonDir: input.paths.canonDir,
        blobDir: input.paths.blobDir,
      },
      ...(input.provider === undefined ? {} : { provider: input.provider }),
      ...(input.resourcesPath === undefined ? {} : { resourcesPath: input.resourcesPath }),
      ...(input.sidecarPath === undefined ? {} : { sidecarPath: input.sidecarPath }),
      ...(input.compositionPath === undefined ? {} : { compositionPath: input.compositionPath }),
      ...(input.restartDelayMs === undefined ? {} : { restartDelayMs: input.restartDelayMs }),
      ...(input.maxRestartDelayMs === undefined
        ? {}
        : { maxRestartDelayMs: input.maxRestartDelayMs }),
      ...(input.maxRestartAttempts === undefined
        ? {}
        : { maxRestartAttempts: input.maxRestartAttempts }),
    };
    this.host = new AdeRuntimeHost(options);
  }

  get connectionInfo(): RuntimeConnectionInfo {
    return this.host.connectionInfo;
  }

  get initializedScope(): { projectId: string; taskId: string; branchId: string } | null {
    return this.host.initializedScope;
  }

  async start(): Promise<void> {
    await this.host.start();
    const initialized = this.host.initializedScope;
    if (
      initialized === null ||
      initialized.projectId !== this.scope.projectId ||
      initialized.taskId !== this.scope.taskId ||
      initialized.branchId !== this.scope.branchId
    ) {
      await this.host.stop().catch(() => undefined);
      throw {
        code: "ENVELOPE_INVALID",
        message: `sidecar initialized for a different scope (expected project=${this.scope.projectId} task=${this.scope.taskId} branch=${this.scope.branchId})`,
        retryable: false,
      };
    }
  }

  async stop(): Promise<void> {
    await this.host.stop();
  }

  async restart(): Promise<void> {
    await this.host.restart();
  }

  command<T extends CommandType>(
    type: T,
    payload: CommandPayloads[T],
    runId: string | null,
  ): Promise<CommandOutcome> {
    return this.host.command(type, payload, runId);
  }

  snapshot(): TaskSnapshot {
    return this.host.snapshot();
  }

  backlog(afterSeq: number): Backlog {
    return this.host.backlog(afterSeq);
  }

  addListener(listener: RuntimeHostListener): () => void {
    return this.host.addListener(listener);
  }

  runtimeInfo(): RuntimeHostInfo {
    return this.host.runtimeInfo();
  }

  writerAnnotation(seq: number): EventWriterAnnotation | null {
    const info = this.host.runtimeInfo();
    const event = info.events.find(item => item.seq === seq);
    if (event === undefined) return null;
    return { seq, writerPid: event.writerPid };
  }

  async subscribe(
    afterSeq: number,
    handlers: {
      onEvent(event: EventEnvelope): void;
      onStream(frame: StreamFrame): void;
      onConnection(info: RuntimeConnectionInfo): void;
    },
  ): Promise<{ unsubscribe(): Promise<void> }> {
    let cursor = afterSeq;
    // Replay the retained snapshot first (branch-local, task-scoped only).
    const snapshot = this.host.snapshot();
    for (const event of snapshot.events) {
      if (event.seq <= cursor) continue;
      if (event.taskId !== null && event.taskId !== this.taskId) continue;
      cursor = event.seq;
      try {
        handlers.onEvent(event);
      } catch {
        // A broken subscriber must not break the runtime pump.
      }
    }
    const off = this.host.addListener({
      onEvent: event => {
        if (event.seq <= cursor) return;
        if (event.taskId !== null && event.taskId !== this.taskId) return;
        cursor = event.seq;
        try {
          handlers.onEvent(event);
        } catch {
          // Ignore a broken subscriber.
        }
      },
      onStream: frame => {
        if (frame.taskId !== this.taskId) return;
        try {
          handlers.onStream(frame);
        } catch {
          // Ignore.
        }
      },
      onConnection: info => {
        try {
          handlers.onConnection(info);
        } catch {
          // Ignore.
        }
      },
    });
    try {
      handlers.onConnection(this.host.connectionInfo);
    } catch {
      // Ignore.
    }
    return { unsubscribe: async () => off() };
  }
}

export function createTaskRuntimeHost(input: TaskRuntimeHostCreateInput): TaskRuntimeHost {
  return new TaskRuntimeHostImpl(input);
}
