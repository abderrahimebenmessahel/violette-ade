import { CONTRACT_VERSION } from "../src/common/contracts";
import type { EventEnvelope, EventType } from "../src/common/contracts";
import type {
  BackendInfo,
  RuntimeConnectionInfo,
} from "../src/common/rpc";
import type {
  MultiTaskShellState,
  MergeReadiness,
  ProjectRecord,
  TaskCounts,
  TaskRecord,
  TaskSummaryView,
  TaskUnreadState,
} from "../src/common/tasks";
import type { TaskSnapshot } from "../src/common/view-model";

export const PROJECT_ID = "project-test";
export const BASE_COMMIT = "1".repeat(40);
export const BASE_HEAD = "2".repeat(40);
export const TASK_HEAD = "3".repeat(40);

export function makeConnection(
  overrides: Partial<RuntimeConnectionInfo> = {},
): RuntimeConnectionInfo {
  return {
    status: "ready",
    sidecarPath: null,
    compositionPath: null,
    canonPath: null,
    pid: 100,
    restarts: 0,
    lastError: null,
    lastExit: null,
    contractVersion: CONTRACT_VERSION,
    protocolVersion: "2.0",
    headSeq: 0,
    sessionId: "session",
    provider: {
      configured: true,
      providerId: "fake",
      model: "fake-model",
      transport: "fake",
    },
    stderrTail: [],
    ...overrides,
  };
}

export function makeBackendInfo(): BackendInfo {
  return {
    backendPid: 1,
    backendBootId: "boot",
    startedAt: 1,
    port: null,
    appVersion: "0.1.0",
    electronVersion: null,
    nodeVersion: "22.24.0",
    userDataPath: "C:/Users/test/AppData/Local/violette",
  };
}

export interface TaskFixtureOverrides {
  taskId?: string;
  title?: string;
  state?: "active" | "archived";
  baseCommit?: string;
  branchName?: string;
  worktreePath?: string;
  canonBranchId?: string;
  storageDir?: string;
  createdAt?: string;
  lastActiveAt?: string;
  archivedAt?: string | null;
  slot?: TaskSummaryView["runtime"]["slot"];
  sidecarPid?: number | null;
  conditions?: TaskSummaryView["conditions"];
  counts?: Partial<TaskCounts>;
  unread?: Partial<TaskUnreadState>;
  merge?: MergeReadiness;
  contractVersion?: string;
  platform?: string | null;
}

export function makeTaskRecord(overrides: TaskFixtureOverrides = {}): TaskRecord {
  const taskId = overrides.taskId ?? "task-0000000000000001";
  return {
    taskId,
    title: overrides.title ?? "Task one",
    baseCommit: overrides.baseCommit ?? BASE_COMMIT,
    branchName: overrides.branchName ?? `violette/${taskId}`,
    worktreePath:
      overrides.worktreePath ??
      `C:/Users/test/AppData/Local/violette/projects/p/tasks/${taskId}/worktree`,
    canonBranchId: overrides.canonBranchId ?? taskId,
    storageDir:
      overrides.storageDir ??
      `C:/Users/test/AppData/Local/violette/projects/p/tasks/${taskId}`,
    state: overrides.state ?? "active",
    createdAt: overrides.createdAt ?? "2026-12-18T09:00:00.000Z",
    lastActiveAt: overrides.lastActiveAt ?? "2026-12-18T09:30:00.000Z",
    archivedAt:
      overrides.archivedAt !== undefined
        ? overrides.archivedAt
        : overrides.state === "archived"
          ? "2026-12-18T10:00:00.000Z"
          : null,
  };
}

export function makeTask(overrides: TaskFixtureOverrides = {}): TaskSummaryView {
  const record = makeTaskRecord(overrides);
  const archived = record.state === "archived";
  return {
    record,
    runtime: {
      slot: overrides.slot ?? (archived ? "cold" : "live"),
      sidecarPid: overrides.sidecarPid ?? (archived ? null : 4321),
      connection: makeConnection({
        status: archived ? "stopped" : "ready",
        pid: archived ? null : (overrides.sidecarPid ?? 4321),
        ...(overrides.contractVersion === undefined
          ? {}
          : { contractVersion: overrides.contractVersion }),
        ...(overrides.platform === undefined ? {} : { platform: overrides.platform }),
      }),
    },
    conditions: overrides.conditions ?? [],
    counts: {
      lastSeq: 0,
      activeRunId: null,
      pendingApprovalCount: 0,
      unresolvedOutcomeCount: 0,
      ...overrides.counts,
    },
    metrics: {
      disk: {
        worktreeBytes: 1024,
        canonBytes: 2048,
        blobBytes: 512,
        otherBytes: 0,
        totalBytes: 3584,
        measuredAt: "2026-12-18T09:30:00.000Z",
        partial: false,
      },
      canonSizeBytes: 2048,
      canonWarning: false,
      diskWarning: false,
    },
    unread: {
      unread: false,
      pendingApprovalCount: overrides.counts?.pendingApprovalCount ?? 0,
      unresolvedOutcomeCount: overrides.counts?.unresolvedOutcomeCount ?? 0,
      terminalSinceViewed: false,
      lastViewedSeq: 0,
      lastNotifiedSeq: -1,
      ...overrides.unread,
    },
    merge: overrides.merge ?? {
      ready: true,
      baseBranch: "main",
      baseHead: BASE_HEAD,
      taskHead: TASK_HEAD,
    },
  };
}

export function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    schemaVersion: 1,
    projectId: PROJECT_ID,
    root: "C:/Users/test/projects/demo",
    baseBranch: "main",
    createdAt: "2026-12-18T08:00:00.000Z",
    lastOpenedAt: "2026-12-18T08:30:00.000Z",
    baseHead: BASE_HEAD,
    ...overrides,
  };
}

export function makeState(
  tasks: TaskSummaryView[],
  overrides: Partial<MultiTaskShellState> = {},
): MultiTaskShellState {
  return {
    project: makeProject(),
    selectedTaskId: tasks[0]?.record.taskId ?? null,
    tasks,
    selectedSnapshot: null,
    connection: makeConnection(),
    backend: makeBackendInfo(),
    limits: { maxLiveSidecars: 2, maxActiveTasks: 20, maxTotalTasks: 100 },
    baseHead: BASE_HEAD,
    ...overrides,
  };
}

export function emptySnapshot(projectId: string, taskId: string): TaskSnapshot {
  return {
    contractVersion: CONTRACT_VERSION,
    projectId,
    taskId,
    lastSeq: -1,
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

export interface TaskEventSpec {
  type: EventType;
  payload: unknown;
  runId?: string | null;
  taskId?: string | null;
  projectId?: string;
  timestamp?: string;
  eventId?: string;
  branchId?: string;
  schemaVersion?: string;
}

export function makeTaskEvent(
  taskId: string,
  seq: number,
  spec: {
    type: EventType;
    payload: unknown;
    runId?: string | null;
    eventTaskId?: string | null;
    branchId?: string;
    projectId?: string;
    timestamp?: string;
    eventId?: string;
    schemaVersion?: string;
  },
): EventEnvelope {
  const runtimeScoped = spec.type.startsWith("runtime.");
  return {
    schemaVersion: spec.schemaVersion ?? CONTRACT_VERSION,
    eventId: spec.eventId ?? `${taskId}-event-${seq}`,
    commandId: null,
    seq,
    projectId: spec.projectId ?? PROJECT_ID,
    taskId: spec.eventTaskId !== undefined ? spec.eventTaskId : runtimeScoped ? null : taskId,
    runId: spec.runId ?? (runtimeScoped ? null : "run-1"),
    causationId: null,
    correlationId: null,
    timestamp: spec.timestamp ?? "2026-12-18T10:00:00.000Z",
    canonRef: { branchId: spec.branchId ?? taskId, rowIndex: seq },
    type: spec.type,
    payload: spec.payload,
  } as unknown as EventEnvelope;
}

export const RUN_STARTED_PAYLOAD = {
  objective: "Do the thing",
  policy: {
    approvalMode: "mutations_only",
    maxOutputBytes: 65536,
    maxToolIterations: 8,
  },
};

export const EVIDENCE = {
  targetPath: "src/greeter.ts",
  baseContentHash: "a".repeat(64),
  plannedPostContentHash: "c".repeat(64),
  observedContentHash: "c".repeat(64),
  tempPresent: false,
  preImageRef: `sha256:${"a".repeat(64)}`,
};
