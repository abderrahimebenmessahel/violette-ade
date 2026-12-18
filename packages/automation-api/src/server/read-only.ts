/**
 * Read-only diagnostics method implementations.
 *
 * Each handler builds its response only from sanitizer output. Product state
 * comes from the injected backend snapshot; nothing here writes Canon, allocates
 * a seq, or imports runtime internals.
 */
import {
  AUTOMATION_API_VERSION,
  AUTOMATION_DEFAULT_ERROR_LIMIT,
  AUTOMATION_DEFAULT_EVENT_LIMIT,
  AUTOMATION_DEFAULT_REVIEW_EVENT_LIMIT,
  AUTOMATION_MAX_ERROR_LIMIT,
  AUTOMATION_MAX_EVENT_LIMIT,
  AUTOMATION_MAX_REVIEW_CONTENT_BYTES,
  AUTOMATION_MAX_SUBSCRIPTION_FILTERS,
  AUTOMATION_TRANSPORT_KIND,
  automationError,
  isRecord,
  type AutomationErrorEntry,
  type AutomationEvent,
  type AutomationListEventsResult,
  type ListTasksResult,
  type AutomationProviderStatusResult,
  type AutomationRecentErrorsResult,
  type AutomationReviewResult,
  type AutomationRun,
  type AutomationRunResult,
  type AutomationRuntimeInfo,
  type AutomationRuntimeProcessesResult,
  type AutomationStatusResult,
  type AutomationTaskResult,
  type AutomationTool,
} from "../protocol.ts";
import {
  buildProviderTurns,
  redactText,
  safeHash,
  safeNumber,
  safePath,
  safeString,
  sanitizeApproval,
  sanitizeBatchDiagnostics,
  sanitizeError,
  sanitizeErrorEntries,
  sanitizeEvent,
  sanitizeProject,
  sanitizeProviderInfo,
  sanitizeProviderStatus,
  sanitizeReviewDocument,
  sanitizeRun,
  sanitizeTaskSnapshot,
  sanitizeTool,
  sanitizeUnresolvedOutcome,
  toolBatchMap,
  type SecretList,
} from "../sanitize.ts";
import type {
  AutomationBackendSnapshot,
  AutomationReadBackend,
} from "./backend.ts";
import {
  resolveTaskSnapshot,
  sanitizeTaskLimits,
  sanitizeTaskSummary,
} from "./tasks.ts";

export interface ReadOnlyHandlerEnvironment {
  adapter: string;
  profile: AutomationStatusResult["profile"];
  build: { e2e: boolean };
  methods: string[];
  serverPid: number;
  bootId: string | null;
  startedAt: string;
  secrets: SecretList;
  backend: AutomationReadBackend;
  snapshot(taskId?: string): AutomationBackendSnapshot;
}

function recordOrEmpty(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function arrayOrEmpty(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function normalizeIsoTime(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return fallback;
}

function sanitizeLastExit(
  value: unknown,
  secrets: SecretList,
): { code: number | null; signal: string | null; at: string } | null {
  if (!isRecord(value)) return null;
  return {
    code: safeNumber(value["code"]),
    signal: safeString(value["signal"], secrets, 32),
    at: safeString(value["at"], secrets, 64) ?? "",
  };
}

function sanitizeRuntime(
  snapshot: AutomationBackendSnapshot,
  secrets: SecretList,
): AutomationRuntimeInfo {
  const connection = recordOrEmpty(snapshot.connection);
  const backend = recordOrEmpty(snapshot.backend);
  const state =
    typeof connection["status"] === "string" ? connection["status"] : "not-started";
  const sidecarPid = safeNumber(connection["pid"]);
  return {
    state,
    sidecarPid,
    backendPid: safeNumber(backend["backendPid"]) ?? process.pid,
    contractVersion: safeString(connection["contractVersion"], secrets, 64),
    protocolVersion: safeString(connection["protocolVersion"], secrets, 64),
    headSeq: safeNumber(connection["headSeq"]),
    sessionId: safeHash(connection["sessionId"]),
    lastError:
      typeof connection["lastError"] === "string"
        ? redactText(connection["lastError"], secrets, 2_048)
        : null,
    lastExit: sanitizeLastExit(connection["lastExit"], secrets),
    provider: sanitizeProviderInfo(connection["provider"]),
  };
}

function effectiveTaskRaw(snapshot: AutomationBackendSnapshot): Record<string, unknown> | null {
  const rawTask = isRecord(snapshot.task) ? snapshot.task : null;
  if (rawTask === null) return null;
  if (snapshot.providerBatches === undefined) return rawTask;
  return { ...rawTask, providerBatches: snapshot.providerBatches };
}

export function createReadOnlyHandlers(env: ReadOnlyHandlerEnvironment): {
  [method: string]: (params: Record<string, unknown>) => unknown | Promise<unknown>;
} {
  return {
    getStatus(params: Record<string, unknown>): AutomationStatusResult {
      const { snapshot } = resolveTaskSnapshot(env.backend, params);
      const backend = recordOrEmpty(snapshot.backend);
      const rawTask = isRecord(snapshot.task) ? snapshot.task : null;
      const project = sanitizeProject(snapshot.project, env.secrets);
      const runs = rawTask === null ? [] : arrayOrEmpty(rawTask["runs"]);
      const tools = rawTask === null ? [] : arrayOrEmpty(rawTask["tools"]);
      const toolCount =
        rawTask === null
          ? 0
          : isRecord(rawTask["tools"])
            ? Object.keys(rawTask["tools"]).length
            : tools.length;
      return {
        apiVersion: AUTOMATION_API_VERSION,
        transport: AUTOMATION_TRANSPORT_KIND,
        adapter: env.adapter,
        profile: env.profile,
        build: env.build,
        methods: [...env.methods],
        server: {
          pid: env.serverPid,
          bootId: env.bootId,
          startedAt: env.startedAt,
          appVersion: safeString(backend["appVersion"], env.secrets, 64),
          electronVersion: safeString(backend["electronVersion"], env.secrets, 64),
          nodeVersion:
            safeString(backend["nodeVersion"], env.secrets, 64) ?? process.versions.node,
        },
        project,
        runtime: sanitizeRuntime(snapshot, env.secrets),
        task:
          rawTask === null
            ? null
            : {
                projectId: safeString(rawTask["projectId"], env.secrets, 128) ?? "",
                taskId: safeString(rawTask["taskId"], env.secrets, 128) ?? "",
                lastSeq: safeNumber(rawTask["lastSeq"]) ?? -1,
                currentRunId: safeString(rawTask["currentRunId"], env.secrets, 128),
                runCount: runs.length,
                toolCount,
                pendingApprovalCount: arrayOrEmpty(rawTask["pendingApprovals"]).length,
                unresolvedOutcomeCount: arrayOrEmpty(rawTask["unresolvedOutcomes"]).length,
              },
      };
    },

    async getProviderStatus(): Promise<AutomationProviderStatusResult> {
      const snapshot = env.snapshot();
      const connection = recordOrEmpty(snapshot.connection);
      const settings = await env.backend.providerSettings();
      const sanitized = sanitizeProviderStatus(settings, connection["provider"], env.secrets);
      return {
        apiVersion: AUTOMATION_API_VERSION,
        ...sanitized,
      };
    },

    getTask(params: Record<string, unknown>): AutomationTaskResult {
      const { snapshot } = resolveTaskSnapshot(env.backend, params);
      const rawTask = effectiveTaskRaw(snapshot);
      return {
        apiVersion: AUTOMATION_API_VERSION,
        project: sanitizeProject(snapshot.project, env.secrets),
        task: sanitizeTaskSnapshot(rawTask, env.secrets),
      };
    },

    getRun(params: Record<string, unknown>): AutomationRunResult {
      const runId = requireString(params, "runId", 256);
      const eventLimit = optionalInteger(
        params,
        "eventLimit",
        AUTOMATION_DEFAULT_EVENT_LIMIT,
        1,
        AUTOMATION_MAX_EVENT_LIMIT,
      );
      const { snapshot } = resolveTaskSnapshot(env.backend, params);
      const project = sanitizeProject(snapshot.project, env.secrets);
      const rawTask = effectiveTaskRaw(snapshot);
      const rawRuns = rawTask === null ? [] : arrayOrEmpty(rawTask["runs"]);
      const rawRun = rawRuns.find(entry => isRecord(entry) && entry["runId"] === runId) ?? null;
      if (rawRun === null || !isRecord(rawRun)) {
        throw automationError("RUN_NOT_FOUND", "The requested run was not found.");
      }
      const run = sanitizeRun(rawRun, env.secrets);
      if (run === null) {
        throw automationError("RUN_NOT_FOUND", "The requested run was not found.");
      }
      const rawEvents = rawTask === null ? [] : arrayOrEmpty(rawTask["events"]);
      const runRawEvents = rawEvents
        .filter(event => isRecord(event) && event["runId"] === runId)
        .sort(
          (left, right) =>
            (isRecord(left) ? safeNumber(left["seq"]) ?? -1 : -1) -
            (isRecord(right) ? safeNumber(right["seq"]) ?? -1 : -1),
        );
      const runsBatches = toolBatchMap(rawEvents);
      const rawTools =
        rawTask !== null && isRecord(rawTask["tools"])
          ? Object.entries(rawTask["tools"])
          : [];
      const tools: AutomationTool[] = [];
      for (const [toolCallId, rawTool] of rawTools) {
        if (!isRecord(rawTool) || rawTool["runId"] !== runId) continue;
        const tool = sanitizeTool(
          typeof rawTool["toolCallId"] === "string"
            ? rawTool
            : { ...rawTool, toolCallId },
          env.secrets,
          runsBatches.get(toolCallId) ?? null,
        );
        if (tool !== null) tools.push(tool);
      }
      const pendingApprovals = arrayOrEmpty(rawTask?.["pendingApprovals"])
        .filter(item => isRecord(item) && item["runId"] === runId)
        .map(item => sanitizeApproval(item, env.secrets))
        .filter((item): item is NonNullable<typeof item> => item !== null);
      const unresolvedOutcomes = arrayOrEmpty(rawTask?.["unresolvedOutcomes"])
        .filter(item => isRecord(item) && item["runId"] === runId)
        .map(item => sanitizeUnresolvedOutcome(item, env.secrets))
        .filter((item): item is NonNullable<typeof item> => item !== null);
      const batches = sanitizeBatchDiagnostics(
        rawTask === null ? [] : rawTask["providerBatches"],
        env.secrets,
      ).filter(batch => batch.runId === runId);
      const errorEntries = sanitizeErrorEntries(runRawEvents, env.secrets);
      const sanitizedEvents = runRawEvents.map(raw => sanitizeEvent(raw, env.secrets));
      const truncated = sanitizedEvents.length > eventLimit;
      const visibleEvents =
        truncated ? sanitizedEvents.slice(sanitizedEvents.length - eventLimit) : sanitizedEvents;
      return {
        apiVersion: AUTOMATION_API_VERSION,
        project,
        taskId:
          rawTask === null
            ? null
            : safeString(rawTask["taskId"], env.secrets, 128),
        lastSeq: rawTask === null ? -1 : safeNumber(rawTask["lastSeq"]) ?? -1,
        run,
        providerTurns: buildProviderTurns(runRawEvents, runId, env.secrets),
        tools,
        pendingApprovals,
        unresolvedOutcomes,
        providerBatches: batches,
        errors: errorEntries,
        events: visibleEvents,
        eventsTruncated: truncated,
      };
    },

    listEvents(params: Record<string, unknown>): AutomationListEventsResult {
      const afterSeq = optionalInteger(params, "afterSeq", -1, -1, Number.MAX_SAFE_INTEGER);
      const limit = optionalInteger(
        params,
        "limit",
        AUTOMATION_DEFAULT_EVENT_LIMIT,
        1,
        AUTOMATION_MAX_EVENT_LIMIT,
      );
      const runId = optionalString(params, "runId", 256);
      const types = optionalStringArray(params, "types", AUTOMATION_MAX_SUBSCRIPTION_FILTERS);
      const { snapshot } = resolveTaskSnapshot(env.backend, params);
      const rawTask = isRecord(snapshot.task) ? snapshot.task : null;
      const rawEvents = rawTask === null ? [] : arrayOrEmpty(rawTask["events"]);
      const project = sanitizeProject(snapshot.project, env.secrets);
      let latestSeq: number | null = null;
      for (const raw of rawEvents) {
        if (!isRecord(raw)) continue;
        const seq = safeNumber(raw["seq"]);
        if (seq === null) continue;
        if (latestSeq === null || seq > latestSeq) latestSeq = seq;
      }
      const matching = rawEvents
        .filter(raw => {
          if (!isRecord(raw)) return false;
          const seq = safeNumber(raw["seq"]);
          if (seq === null || seq <= afterSeq) return false;
          if (runId !== null && raw["runId"] !== runId) return false;
          if (types !== null && (typeof raw["type"] !== "string" || !types.includes(raw["type"]))) {
            return false;
          }
          return true;
        })
        .sort(
          (left, right) =>
            (isRecord(left) ? safeNumber(left["seq"]) ?? -1 : -1) -
            (isRecord(right) ? safeNumber(right["seq"]) ?? -1 : -1),
        );
      const page = matching.slice(0, limit);
      const events = page.map(raw => sanitizeEvent(raw, env.secrets));
      const lastPageSeq = events.length > 0 ? events[events.length - 1]?.seq ?? afterSeq : afterSeq;
      return {
        apiVersion: AUTOMATION_API_VERSION,
        projectId: project?.projectId ?? null,
        taskId:
          rawTask === null
            ? project?.taskId ?? null
            : safeString(rawTask["taskId"], env.secrets, 128),
        fromSeq: afterSeq,
        latestSeq,
        events,
        count: events.length,
        hasMore: matching.length > limit,
        nextAfterSeq: lastPageSeq,
      };
    },

    getRecentErrors(params: Record<string, unknown>): AutomationRecentErrorsResult {
      const limit = optionalInteger(
        params,
        "limit",
        AUTOMATION_DEFAULT_ERROR_LIMIT,
        1,
        AUTOMATION_MAX_ERROR_LIMIT,
      );
      const { snapshot } = resolveTaskSnapshot(env.backend, params);
      const rawTask = isRecord(snapshot.task) ? snapshot.task : null;
      const rawEvents = rawTask === null ? [] : arrayOrEmpty(rawTask["events"]);
      const allErrors: AutomationErrorEntry[] = sanitizeErrorEntries(rawEvents, env.secrets);
      const connection = recordOrEmpty(snapshot.connection);
      const project = sanitizeProject(snapshot.project, env.secrets);
      return {
        apiVersion: AUTOMATION_API_VERSION,
        projectId:
          (project?.projectId ?? null) ??
          (rawTask === null ? null : safeString(rawTask["projectId"], env.secrets, 128)),
        taskId:
          (project?.taskId ?? null) ??
          (rawTask === null ? null : safeString(rawTask["taskId"], env.secrets, 128)),
        lastSeq: rawTask === null ? null : safeNumber(rawTask["lastSeq"]),
        errors: allErrors.slice(0, limit),
        runtime: {
          state: typeof connection["status"] === "string" ? connection["status"] : "not-started",
          lastError:
            typeof connection["lastError"] === "string"
              ? redactText(connection["lastError"], env.secrets, 2_048)
              : null,
          lastExit: sanitizeLastExit(connection["lastExit"], env.secrets),
        },
      };
    },

    getRuntimeProcesses(params: Record<string, unknown>): AutomationRuntimeProcessesResult {
      const { snapshot } = resolveTaskSnapshot(env.backend, params);
      const connection = recordOrEmpty(snapshot.connection);
      const backend = recordOrEmpty(snapshot.backend);
      const backendPid = safeNumber(backend["backendPid"]) ?? process.pid;
      const sidecarPid = safeNumber(connection["pid"]);
      const sidecarAlive = sidecarPid === null ? false : isProcessAlive(sidecarPid);
      const state = typeof connection["status"] === "string" ? connection["status"] : "not-started";
      const processes: AutomationRuntimeProcessesResult["processes"] = [
        { role: "backend", pid: backendPid, alive: isProcessAlive(backendPid) },
      ];
      if (sidecarPid !== null) {
        processes.push({ role: "sidecar", pid: sidecarPid, alive: sidecarAlive });
      }
      return {
        apiVersion: AUTOMATION_API_VERSION,
        backend: {
          pid: backendPid,
          bootId: safeString(backend["backendBootId"], env.secrets, 128),
          startedAt: normalizeIsoTime(backend["startedAt"], env.startedAt),
          nodeVersion:
            safeString(backend["nodeVersion"], env.secrets, 64) ?? process.versions.node,
          electronVersion: safeString(backend["electronVersion"], env.secrets, 64),
        },
        sidecar: {
          pid: sidecarPid,
          running: state === "ready" && sidecarPid !== null && sidecarAlive,
          state,
          lastExit: sanitizeLastExit(connection["lastExit"], env.secrets),
        },
        processes,
      };
    },

    async getReview(params: Record<string, unknown>): Promise<AutomationReviewResult> {
      const toolCallId = requireString(params, "toolCallId", 256);
      const includeContent = params["includeContent"] === true;
      const { taskId } = resolveTaskSnapshot(env.backend, params);
      const raw = await env.backend.getReview(toolCallId, taskId ?? undefined);
      return {
        apiVersion: AUTOMATION_API_VERSION,
        ...sanitizeReviewDocument(raw, includeContent, env.secrets),
        contentLimitBytes: AUTOMATION_MAX_REVIEW_CONTENT_BYTES,
      };
    },

    async listTasks(): Promise<ListTasksResult> {
      const tasks = env.backend.tasks;
      if (tasks !== undefined) {
        const rawTasks = await tasks.listTasks();
        const list = Array.isArray(rawTasks) ? rawTasks : [];
        return {
          apiVersion: AUTOMATION_API_VERSION,
          tasks: list.map(task => sanitizeTaskSummary(task, env.secrets)),
          limits: sanitizeTaskLimits(tasks.limits()),
        };
      }
      // Legacy single-task backend fallback: synthesize one sanitized summary
      // from the focused snapshot so 1.1 read-only clients can still inspect it.
      const snapshot = env.snapshot();
      const rawTask = isRecord(snapshot.task) ? snapshot.task : null;
      const project = isRecord(snapshot.project) ? snapshot.project : null;
      const connection = recordOrEmpty(snapshot.connection);
      const taskId =
        rawTask !== null && typeof rawTask["taskId"] === "string"
          ? rawTask["taskId"]
          : project !== null && typeof project["taskId"] === "string"
            ? project["taskId"]
            : null;
      if (taskId === null) {
        return {
          apiVersion: AUTOMATION_API_VERSION,
          tasks: [],
          limits: sanitizeTaskLimits(undefined),
        };
      }
      const status = typeof connection["status"] === "string" ? connection["status"] : "not-started";
      const summary = sanitizeTaskSummary(
        {
          taskId,
          title: "",
          state: "active",
          baseCommit: "",
          branchName:
            project !== null && typeof project["branchId"] === "string" ? project["branchId"] : "",
          worktreePath: project !== null && typeof project["root"] === "string" ? project["root"] : "",
          canonBranchId:
            project !== null && typeof project["branchId"] === "string" ? project["branchId"] : taskId,
          storageDir: "",
          createdAt: "",
          lastActiveAt: "",
          archivedAt: null,
          runtime: {
            slot: status === "ready" ? "live" : "cold",
            state: status,
            sidecarPid: connection["pid"],
            headSeq: connection["headSeq"],
          },
          counts: {
            lastSeq: rawTask !== null ? rawTask["lastSeq"] : -1,
            activeRunId: rawTask !== null ? rawTask["currentRunId"] : null,
            pendingApprovalCount: rawTask !== null ? arrayOrEmpty(rawTask["pendingApprovals"]).length : 0,
            unresolvedOutcomeCount:
              rawTask !== null ? arrayOrEmpty(rawTask["unresolvedOutcomes"]).length : 0,
          },
          conditions: [],
          metrics: {
            totalBytes: 0,
            worktreeBytes: 0,
            canonBytes: 0,
            blobBytes: 0,
            partial: true,
            measuredAt: env.startedAt,
            canonWarning: false,
            diskWarning: false,
          },
        },
        env.secrets,
      );
      return {
        apiVersion: AUTOMATION_API_VERSION,
        tasks: [summary],
        limits: { maxLiveSidecars: 1, maxActiveTasks: 1, maxTotalTasks: 1 },
      };
    },
  };
}

// Small local validation helpers shared by the handlers and the server.
export function requireString(
  params: Record<string, unknown>,
  key: string,
  maxLength: number,
): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw automationError("INVALID_PARAMS", `Parameter '${key}' is required.`);
  }
  return value;
}

export function optionalString(
  params: Record<string, unknown>,
  key: string,
  maxLength: number,
): string | null {
  const value = params[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw automationError("INVALID_PARAMS", `Parameter '${key}' must be a string.`);
  }
  return value;
}

export function optionalStringArray(
  params: Record<string, unknown>,
  key: string,
  maxItems: number,
): string[] | null {
  const value = params[key];
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > maxItems) {
    throw automationError("INVALID_PARAMS", `Parameter '${key}' must be a bounded string array.`);
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > 128) {
      throw automationError("INVALID_PARAMS", `Parameter '${key}' must contain event type names.`);
    }
    result.push(item);
  }
  return result;
}

export function optionalInteger(
  params: Record<string, unknown>,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const value = params[key];
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw automationError(
      "INVALID_PARAMS",
      `Parameter '${key}' must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return value;
}

export function sanitizeErrorEntryFallback(
  error: unknown,
  secrets: SecretList,
): AutomationErrorEntry["error"] {
  return sanitizeError(error, secrets);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

// Expose type-only to keep the handler surface explicit.
export type { AutomationEvent, AutomationRun, AutomationTaskResult };
