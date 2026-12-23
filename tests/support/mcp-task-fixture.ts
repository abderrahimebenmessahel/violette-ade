/**
 * Two-task fake Automation API fixture (protocol 1.1) for MCP adapter
 * task-scoping tests. Each task has isolated runs, events, tools, review,
 * processes, and a sanitized task summary so tests can prove that every
 * task-scoped tool stays within the requested task and never leaks the other
 * task's data.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  automationError,
  resolveAutomationPaths,
  type AutomationProfile,
} from "@violette/automation-api";
import {
  createAutomationServer,
  sanitizeCommandOutcome,
  type AutomationBackendSnapshot,
  type AutomationControlBinding,
  type AutomationReadBackend,
  type AutomationTaskBackend,
} from "@violette/automation-api/server";

export const TASK_A_ID = "task-" + "a".repeat(16);
export const TASK_B_ID = "task-" + "b".repeat(16);
export const TASK_A_RUN_ID = "run-alpha";
export const TASK_B_RUN_ID = "run-beta";
export const TASK_A_TOOL_CALL_ID = "tool-alpha";
export const TASK_B_TOOL_CALL_ID = "tool-beta";
export const TASK_A_MARKER = "ALPHA_TASK_ONLY_MARKER_1101";
export const TASK_B_MARKER = "BETA_TASK_ONLY_MARKER_2202";
export const TASK_A_SIDECAR_PID = 910001;
export const TASK_B_SIDECAR_PID = 920002;

const PROJECT_ID = "proj-mcp-tasks";
const TIMESTAMP = "2026-12-18T00:00:00.000Z";

interface TaskState {
  taskId: string;
  title: string;
  runId: string;
  toolCallId: string;
  marker: string;
  sidecarPid: number;
  worktreePath: string;
  storageDir: string;
  events: Record<string, unknown>[];
  runs: Record<string, unknown>[];
  tools: Record<string, Record<string, unknown>>;
}

export interface RecordedControlCall {
  method: string;
  params: Record<string, unknown>;
}

export interface TwoTaskAutomationFixture {
  dir: string;
  stateDir: string;
  token: string;
  controlCalls: RecordedControlCall[];
  server: ReturnType<typeof createAutomationServer>;
  focusedTaskId(): string;
  setFocusedTaskId(taskId: string): void;
  stop(): Promise<void>;
  cleanup(): void;
}

function makeEvent(
  taskId: string,
  seq: number,
  type: string,
  runId: string | null,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    schemaVersion: "2.0.0",
    eventId: `event-${taskId}-${seq}`,
    commandId: null,
    seq,
    projectId: PROJECT_ID,
    taskId,
    runId,
    causationId: null,
    correlationId: null,
    timestamp: TIMESTAMP,
    canonRef: { branchId: taskId, rowIndex: seq },
    type,
    payload,
  };
}

function makeTask(
  dir: string,
  seed: {
    taskId: string;
    title: string;
    runId: string;
    toolCallId: string;
    marker: string;
    sidecarPid: number;
  },
): TaskState {
  const { taskId, runId, marker } = seed;
  return {
    ...seed,
    worktreePath: path.join(dir, "tasks", taskId, "worktree"),
    storageDir: path.join(dir, "tasks", taskId),
    events: [
      makeEvent(taskId, 0, "run.started", runId, {
        objective: `${marker} objective`,
        policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
      }),
      makeEvent(taskId, 1, "user.message", runId, {
        text: `${marker} user message`,
        textHash: "d".repeat(64),
        bytes: 42,
      }),
      makeEvent(taskId, 2, "run.failed", runId, {
        error: {
          code: "PROVIDER_FAILED",
          message: `${marker} failure`,
          retryable: false,
          details: { reason: "failed", status: 500 },
        },
      }),
    ],
    runs: [
      {
        runId,
        objective: `${marker} objective`,
        startedAt: TIMESTAMP,
        phase: "failed",
        turnsCompleted: 1,
        cancelStage: null,
        error: {
          code: "PROVIDER_FAILED",
          message: `${marker} failure`,
          retryable: false,
        },
        lastSeq: 2,
      },
    ],
    tools: {
      [seed.toolCallId]: {
        toolCallId: seed.toolCallId,
        runId,
        toolName: "write",
        targetPath: `${taskId}.txt`,
        phase: "failed",
        proposalHash: "b".repeat(64),
        baseContentHash: "a".repeat(64),
        summary: `${marker} tool summary`,
        error: {
          code: "TOOL_FAILED",
          message: `${marker} tool failure`,
          retryable: false,
        },
      },
    },
  };
}

function taskSummaryRaw(task: TaskState, focused: boolean): Record<string, unknown> {
  const lastSeq = task.events.length - 1;
  return {
    taskId: task.taskId,
    title: task.title,
    state: "active",
    baseCommit: "a".repeat(40),
    branchName: `violette/${task.taskId}`,
    worktreePath: task.worktreePath,
    canonBranchId: task.taskId,
    storageDir: task.storageDir,
    createdAt: TIMESTAMP,
    lastActiveAt: TIMESTAMP,
    archivedAt: null,
    runtime: {
      slot: focused ? "live" : "cold",
      state: focused ? "ready" : "stopped",
      sidecarPid: task.sidecarPid,
      headSeq: lastSeq,
    },
    counts: {
      lastSeq,
      activeRunId: null,
      pendingApprovalCount: 0,
      unresolvedOutcomeCount: 0,
    },
    conditions: [],
    metrics: {
      totalBytes: 0,
      worktreeBytes: 0,
      canonBytes: 0,
      blobBytes: 0,
      partial: true,
      measuredAt: TIMESTAMP,
      canonWarning: false,
      diskWarning: false,
    },
    // Extra unsanitized fields must never cross the pipe.
    rawPayload: { marker: task.marker },
    secretField: task.marker,
    otherTaskData: task.taskId === TASK_A_ID ? TASK_B_MARKER : TASK_A_MARKER,
  };
}

function snapshotForTask(
  task: TaskState,
  dir: string,
): AutomationBackendSnapshot {
  const lastSeq = task.events.length - 1;
  return {
    project: {
      root: dir,
      projectId: PROJECT_ID,
      taskId: task.taskId,
      branchId: task.taskId,
      displayName: task.title,
    },
    connection: {
      status: "ready",
      pid: task.sidecarPid,
      contractVersion: "2.0.0",
      protocolVersion: "2.0",
      headSeq: lastSeq,
      sessionId: `session-${task.taskId}`,
      lastError: null,
      lastExit: null,
      provider: {
        configured: false,
        providerId: null,
        model: null,
        transport: null,
      },
    },
    backend: {
      backendPid: process.pid,
      backendBootId: "boot-tasks-1",
      startedAt: TIMESTAMP,
      appVersion: "0.1.0",
      electronVersion: null,
      nodeVersion: process.version,
      userDataPath: dir,
    },
    task: {
      contractVersion: "2.0.0",
      projectId: PROJECT_ID,
      taskId: task.taskId,
      lastSeq,
      events: task.events,
      runs: task.runs,
      tools: task.tools,
      pendingApprovals: [],
      unresolvedOutcomes: [],
      runtime: {
        runtimeId: null,
        previousRuntimeId: null,
        restarted: false,
        recoveredTools: 0,
        unresolvedOutcomes: 0,
        platform: process.platform,
        nodeVersion: process.version,
        pid: task.sidecarPid,
      },
      currentRunId: null,
      duplicatesIgnored: 0,
      outOfOrderBuffered: 0,
      providerBatches: [],
    },
  };
}

export interface StartTwoTaskAutomationOptions {
  profile?: AutomationProfile;
  build?: { e2e: boolean };
  withControl?: boolean;
}

export async function startTwoTaskFakeAutomation(
  options: StartTwoTaskAutomationOptions = {},
): Promise<TwoTaskAutomationFixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-mcp-tasks-"));
  const tasks = new Map<string, TaskState>([
    [
      TASK_A_ID,
      makeTask(dir, {
        taskId: TASK_A_ID,
        title: "Task Alpha",
        runId: TASK_A_RUN_ID,
        toolCallId: TASK_A_TOOL_CALL_ID,
        marker: TASK_A_MARKER,
        sidecarPid: TASK_A_SIDECAR_PID,
      }),
    ],
    [
      TASK_B_ID,
      makeTask(dir, {
        taskId: TASK_B_ID,
        title: "Task Beta",
        runId: TASK_B_RUN_ID,
        toolCallId: TASK_B_TOOL_CALL_ID,
        marker: TASK_B_MARKER,
        sidecarPid: TASK_B_SIDECAR_PID,
      }),
    ],
  ]);
  let focusedTaskId = TASK_A_ID;
  const controlCalls: RecordedControlCall[] = [];

  const resolveTask = (taskId?: string): TaskState => {
    const resolved = taskId === undefined || taskId === null ? focusedTaskId : taskId;
    const task = tasks.get(resolved);
    if (task === undefined) {
      throw automationError("TASK_NOT_FOUND", "The requested task was not found.");
    }
    return task;
  };

  const tasksApi: AutomationTaskBackend = {
    listTasks: async () => {
      const list = [...tasks.values()];
      return list.map(task => taskSummaryRaw(task, task.taskId === focusedTaskId)) as never;
    },
    limits: () => ({ maxLiveSidecars: 2, maxActiveTasks: 3, maxTotalTasks: 4 }),
  };

  const backend: AutomationReadBackend = {
    snapshot: (taskId?: string) => snapshotForTask(resolveTask(taskId), dir),
    providerSettings: async () => ({
      configured: false,
      saved: false,
      credentialStatus: "not-configured",
      keychainAvailable: true,
      provider: null,
    }),
    getReview: async (toolCallId: string, taskId?: string) => {
      const task = resolveTask(taskId);
      return {
        toolCallId,
        runId: task.runId,
        toolName: "write",
        targetPath: `${task.taskId}.txt`,
        baseContentHash: "a".repeat(64),
        postContentHash: "b".repeat(64),
        source: "fixture",
        note: `${task.marker} review note`,
        before: {
          text: `${task.marker} before ${task.runId}`,
          hash: "a".repeat(64),
          bytes: 20,
          missing: false,
        },
        after: {
          text: `${task.marker} after ${task.runId}`,
          hash: "b".repeat(64),
          bytes: 20,
          missing: false,
        },
        diff: null,
      };
    },
    onDurableEvent: () => () => undefined,
    tasks: tasksApi,
  };

  const createControl = (): AutomationControlBinding => {
    const methods: AutomationControlBinding["methods"] = {};
    for (const method of [
      "startTask",
      "cancelRun",
      "decideTool",
      "executeTool",
      "reconcileTool",
      "restartSidecar",
    ]) {
      methods[method] = async params => {
        controlCalls.push({ method, params: { ...params } });
        const taskId = typeof params["taskId"] === "string" ? params["taskId"] : null;
        const task = taskId === null ? undefined : tasks.get(taskId);
        if (task === undefined) {
          return sanitizeCommandOutcome({
            ok: false,
            commandId: null,
            replayed: false,
            result: null,
            error: automationError("TASK_NOT_FOUND", "The requested task was not found."),
          });
        }
        return sanitizeCommandOutcome({
          ok: true,
          commandId: "cmd-1",
          replayed: false,
          result: {
            taskId: task.taskId,
            runId: task.runId,
            status: "completed",
          },
          error: null,
        });
      };
    }
    return { methods };
  };

  const stateDir = path.join(dir, "state");
  const profile = options.profile ?? "read-only";
  const server = createAutomationServer({
    stateDir,
    profile,
    build: options.build ?? { e2e: profile === "e2e" },
    adapter: "violette-automation-adapter-readonly",
    backend,
    control:
      profile === "e2e" || options.withControl === true ? createControl() : null,
  });
  await server.start();
  const paths = resolveAutomationPaths(stateDir);
  const token = fs.readFileSync(paths.tokenFile, "utf8").trim();

  return {
    dir,
    stateDir,
    token,
    controlCalls,
    server,
    focusedTaskId: () => focusedTaskId,
    setFocusedTaskId: (taskId: string) => {
      if (!tasks.has(taskId)) {
        throw new Error("unknown task id");
      }
      focusedTaskId = taskId;
    },
    stop: async () => {
      await server.stop().catch(() => undefined);
    },
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
