/**
 * Task-aware Automation API 1.1 backend seam over `TaskSupervisor`.
 *
 * This adapter is the only place where Automation 1.1 reads task state. It
 * projects one task at a time: a requested `taskId` must exist and resolve to
 * that task's own snapshot/paths; there is no cross-task fallback. All task
 * summaries pass through the Automation API sanitizer before crossing IPC.
 *
 * It never imports RuntimeCore, never appends a Canon row, and never allocates
 * a durable seq.
 */
import type {
  AutomationTaskLimits,
  AutomationTaskSummary,
} from "@violette/automation-api/protocol";
import type {
  AutomationBackendSnapshot,
  AutomationReadBackend,
  AutomationTaskBackend,
} from "@violette/automation-api/server";
import type { BackendInfo, RuntimeConnectionInfo } from "../../common/rpc";
import type { TaskSnapshot } from "../../common/view-model";
import type { TaskRecord, TaskSummaryView } from "../tasks/types";
import type { TaskSupervisor } from "../tasks/task-supervisor";
import { TaskHostError } from "../tasks/errors";

export interface TaskAutomationBackendOptions {
  supervisor: TaskSupervisor;
  providerSettings: () => Promise<unknown>;
  backendInfo: BackendInfo;
  /** Optional legacy event feed; supervisor events are authoritative. */
  legacyEventFeed?: (listener: (event: unknown) => void) => () => void;
}

export interface TaskAutomationBackend extends AutomationReadBackend {
  tasks: AutomationTaskBackend;
}

function summaryToAutomationTask(summary: TaskSummaryView): AutomationTaskSummary {
  const record = summary.record;
  const metrics = summary.metrics;
  return {
    taskId: record.taskId,
    title: record.title,
    state: record.state,
    baseCommit: record.baseCommit,
    branchName: record.branchName,
    worktreePath: record.worktreePath,
    canonBranchId: record.canonBranchId,
    storageDir: record.storageDir,
    createdAt: record.createdAt,
    lastActiveAt: record.lastActiveAt,
    archivedAt: record.archivedAt,
    runtime: {
      slot: summary.runtime.slot,
      state: summary.effectiveState,
      sidecarPid: summary.runtime.sidecarPid,
      headSeq: summary.runtime.connection.headSeq,
    },
    counts: {
      lastSeq: summary.counts.lastSeq,
      activeRunId: summary.counts.activeRunId,
      pendingApprovalCount: summary.counts.pendingApprovalCount,
      unresolvedOutcomeCount: summary.counts.unresolvedOutcomeCount,
    },
    conditions: [...summary.conditions],
    metrics: {
      totalBytes: metrics.disk.totalBytes,
      worktreeBytes: metrics.disk.worktreeBytes,
      canonBytes: metrics.disk.canonBytes,
      blobBytes: metrics.disk.blobBytes,
      partial: metrics.disk.partial,
      measuredAt: metrics.disk.measuredAt,
      canonWarning: metrics.canonWarning,
      diskWarning: metrics.diskWarning,
    },
  };
}

function emptyTaskSnapshot(projectId: string, taskId: string, lastSeq = -1): TaskSnapshot {
  return {
    contractVersion: "2.0.0",
    projectId,
    taskId,
    lastSeq,
    events: [],
    visibleEvents: [],
    runs: [],
    currentRunId: null,
    currentRun: null,
    tools: {},
    pendingApprovals: [],
    unresolvedOutcomes: [],
    runtime: {
      runtimeId: null,
      previousRuntimeId: null,
      restarted: false,
      recoveredTools: 0,
      unresolvedOutcomes: 0,
      platform: null,
      nodeVersion: null,
      pid: null,
    },
    streams: [],
    duplicatesIgnored: 0,
    outOfOrderBuffered: 0,
    rejected: [],
  };
}

function backendInfoToSnapshot(backend: BackendInfo): Record<string, unknown> {
  return {
    backendPid: backend.backendPid,
    backendBootId: backend.backendBootId,
    startedAt: backend.startedAt,
    appVersion: backend.appVersion,
    electronVersion: backend.electronVersion,
    nodeVersion: backend.nodeVersion,
    userDataPath: backend.userDataPath,
  };
}

function taskConnection(
  supervisor: TaskSupervisor,
  record: TaskRecord,
  connection: RuntimeConnectionInfo,
): RuntimeConnectionInfo {
  try {
    const paths = supervisor.layout.pathsFor(record);
    return { ...connection, canonPath: connection.canonPath ?? paths.canonPath };
  } catch {
    return connection;
  }
}

export function createTaskAutomationBackend(
  options: TaskAutomationBackendOptions,
): TaskAutomationBackend {
  const { supervisor } = options;

  const resolveTaskId = async (taskId?: string): Promise<string | null> => {
    if (taskId !== undefined && taskId !== null) return taskId;
    const focused = supervisor.getFocusedTaskId();
    if (focused !== null) return focused;
    const tasks = await supervisor.listTasks();
    return tasks[0]?.record.taskId ?? null;
  };

  const snapshot = (taskId?: string): AutomationBackendSnapshot => {
    let resolvedId: string | null;
    if (taskId !== undefined && taskId !== null) {
      resolvedId = taskId;
    } else {
      resolvedId = supervisor.getFocusedTaskId();
    }
    if (resolvedId === null) {
      // No focused/requested task: return an empty focused projection.
      return {
        project: null,
        connection: {
          status: "not-started",
          sidecarPath: null,
          compositionPath: null,
          canonPath: null,
          pid: null,
          restarts: 0,
          lastError: null,
          lastExit: null,
          contractVersion: null,
          protocolVersion: null,
          headSeq: null,
          sessionId: null,
          provider: { configured: false, providerId: null, model: null, transport: null },
          stderrTail: [],
        },
        backend: backendInfoToSnapshot(options.backendInfo),
        task: null,
      };
    }
    const record = supervisor.peekTask(resolvedId);
    if (record === null) {
      throw new TaskHostError("TASK_NOT_FOUND", `task '${resolvedId}' was not found`);
    }
    const runtime = supervisor.peekRuntime(resolvedId);
    const state = runtime.slot;
    const connection = taskConnection(supervisor, record, runtime.connection);
    const snapshotSource = supervisor.getTaskSnapshot(resolvedId);
    const task =
      snapshotSource !== null && snapshotSource.taskId === resolvedId
        ? snapshotSource
        : emptyTaskSnapshot(supervisor.projectId, resolvedId);
    return {
      project: {
        root: supervisor.projectRecord.root,
        projectId: supervisor.projectId,
        taskId: resolvedId,
        branchId: record.canonBranchId,
        displayName: record.title,
      },
      connection: {
        ...connection,
        status: state === "live" ? "ready" : state === "failed" ? "failed" : state === "starting" ? "starting" : "stopped",
      },
      backend: backendInfoToSnapshot(options.backendInfo),
      task,
    };
  };

  const tasks: AutomationTaskBackend = {
    async listTasks(): Promise<AutomationTaskSummary[]> {
      const summaries = await supervisor.listTaskSummaries();
      return summaries.map(summaryToAutomationTask);
    },
    limits(): AutomationTaskLimits {
      return { ...supervisor.limits };
    },
    async createTask(title: string): Promise<AutomationTaskSummary> {
      const view = await supervisor.createTask({ title });
      const summary = await supervisor.getTaskSummary(view.record.taskId);
      if (summary === null) {
        throw new TaskHostError("TASK_NOT_FOUND", `task '${view.record.taskId}' was not found`);
      }
      return summaryToAutomationTask(summary);
    },
    async archiveTask(taskId: string): Promise<AutomationTaskSummary> {
      const view = await supervisor.archiveTask(taskId);
      const summary = await supervisor.getTaskSummary(view.record.taskId);
      if (summary === null) {
        throw new TaskHostError("TASK_NOT_FOUND", `task '${view.record.taskId}' was not found`);
      }
      return summaryToAutomationTask(summary);
    },
  };

  return {
    snapshot,
    providerSettings: options.providerSettings,
    async getReview(toolCallId: string, taskId?: string): Promise<unknown> {
      const resolved = await resolveTaskId(taskId);
      if (resolved === null) {
        throw new TaskHostError("TASK_NOT_FOUND", "no task is focused");
      }
      return supervisor.getReview(resolved, toolCallId);
    },
    onDurableEvent(listener: (event: unknown, taskId?: string | null) => void): () => void {
      const offSupervisor = supervisor.onDurableEvent((event, taskId) => {
        listener(event, taskId);
      });
      const offLegacy =
        options.legacyEventFeed === undefined
          ? null
          : options.legacyEventFeed(event => listener(event, null));
      return () => {
        offSupervisor();
        offLegacy?.();
      };
    },
    tasks,
  };
}
