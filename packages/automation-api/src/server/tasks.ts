/**
 * Task scoping and sanitization helpers for Automation API 1.1.
 *
 * A task summary is metadata and counters only: no file content, tool
 * arguments, conversation text, Canon rows, or another task's paths. All
 * fields are allowlisted here rather than copied from the backend.
 */
import {
  automationError,
  isRecord,
  type AutomationTaskLimits,
  type AutomationTaskSummary,
  type RuntimeSlotState,
  type TaskCondition,
} from "../protocol.ts";
import { redactText, safeNumber, safePath, safeString, type SecretList } from "../sanitize.ts";
import type { AutomationBackendSnapshot, AutomationReadBackend } from "./backend.ts";

const SLOTS: ReadonlySet<string> = new Set([
  "cold",
  "starting",
  "live",
  "stopping",
  "failed",
]);

const CONDITIONS: ReadonlySet<string> = new Set([
  "worktree_missing",
  "worktree_moved",
  "worktree_dirty",
  "branch_missing",
  "branch_mismatch",
  "storage_invalid",
  "canon_locked",
  "runtime_failed",
  "active_run",
  "unresolved_outcomes",
  "manual_merge_required",
]);

export function sanitizeTaskTitle(value: unknown, secrets: SecretList): string {
  if (typeof value !== "string") return "";
  const cleaned = redactText(
    value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim(),
    secrets,
    512,
  );
  const chars = Array.from(cleaned);
  if (chars.length <= 120) return cleaned;
  return `${chars.slice(0, 119).join("")}…`;
}

export function snapshotTaskId(snapshot: unknown): string | null {
  if (!isRecord(snapshot)) return null;
  if (isRecord(snapshot["task"]) && typeof snapshot["task"]["taskId"] === "string") {
    return snapshot["task"]["taskId"];
  }
  if (isRecord(snapshot["project"]) && typeof snapshot["project"]["taskId"] === "string") {
    return snapshot["project"]["taskId"];
  }
  return null;
}

/**
 * Resolve the snapshot for an optional `taskId` param. When the backend has
 * no task support and answers with another task's snapshot, the request is
 * rejected rather than misrouted.
 */
export function resolveTaskSnapshot(
  backend: AutomationReadBackend,
  params: Record<string, unknown>,
): { snapshot: AutomationBackendSnapshot; taskId: string | null } {
  const taskId = optionalTaskId(params, "taskId");
  const snapshot = backend.snapshot(taskId ?? undefined);
  if (!isRecord(snapshot)) {
    throw automationError("INTERNAL_ERROR", "automation backend returned an invalid snapshot");
  }
  if (taskId !== null) {
    const actual = snapshotTaskId(snapshot);
    if (actual !== null && actual !== taskId) {
      throw automationError("TASK_NOT_FOUND", "The requested task was not found.");
    }
  }
  return { snapshot, taskId };
}

export function optionalTaskId(
  params: Record<string, unknown>,
  key: string,
): string | null {
  const value = params[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw automationError("INVALID_PARAMS", `Parameter '${key}' must be a task id.`);
  }
  return value;
}

export function sanitizeTaskLimits(raw: unknown): AutomationTaskLimits {
  const record = isRecord(raw) ? raw : {};
  return {
    maxLiveSidecars: clampInteger(record["maxLiveSidecars"], 2, 1, 8),
    maxActiveTasks: clampInteger(record["maxActiveTasks"], 20, 1, 10_000),
    maxTotalTasks: clampInteger(record["maxTotalTasks"], 100, 1, 100_000),
  };
}

export function sanitizeTaskSummary(
  raw: unknown,
  secrets: SecretList,
): AutomationTaskSummary {
  const record = isRecord(raw) ? raw : {};
  const runtime = isRecord(record["runtime"]) ? record["runtime"] : {};
  const counts = isRecord(record["counts"]) ? record["counts"] : {};
  const metrics = isRecord(record["metrics"]) ? record["metrics"] : {};
  const slotRaw = runtime["slot"];
  const slot: RuntimeSlotState =
    typeof slotRaw === "string" && SLOTS.has(slotRaw) ? (slotRaw as RuntimeSlotState) : "failed";
  const rawConditions = Array.isArray(record["conditions"]) ? record["conditions"] : [];
  const conditions: TaskCondition[] = [];
  for (const condition of rawConditions) {
    if (
      typeof condition === "string" &&
      CONDITIONS.has(condition) &&
      !conditions.includes(condition as TaskCondition)
    ) {
      conditions.push(condition as TaskCondition);
    }
  }
  const archivedAt = record["archivedAt"];
  return {
    taskId: safeString(record["taskId"], secrets, 128) ?? "",
    title: sanitizeTaskTitle(record["title"], secrets),
    state: record["state"] === "archived" ? "archived" : "active",
    baseCommit: safeString(record["baseCommit"], secrets, 128) ?? "",
    branchName: safeString(record["branchName"], secrets, 256) ?? "",
    worktreePath: safePath(record["worktreePath"], secrets) ?? "",
    canonBranchId: safeString(record["canonBranchId"], secrets, 128) ?? "",
    storageDir: safePath(record["storageDir"], secrets) ?? "",
    createdAt: safeString(record["createdAt"], secrets, 64) ?? "",
    lastActiveAt: safeString(record["lastActiveAt"], secrets, 64) ?? "",
    archivedAt: typeof archivedAt === "string" ? safeString(archivedAt, secrets, 64) : null,
    runtime: {
      slot,
      state: safeString(runtime["state"], secrets, 64) ?? "",
      sidecarPid: safeNumber(runtime["sidecarPid"]),
      headSeq: safeNumber(runtime["headSeq"]),
    },
    counts: {
      lastSeq: safeNumber(counts["lastSeq"]) ?? -1,
      activeRunId: safeString(counts["activeRunId"], secrets, 128),
      pendingApprovalCount: Math.max(0, safeNumber(counts["pendingApprovalCount"]) ?? 0),
      unresolvedOutcomeCount: Math.max(0, safeNumber(counts["unresolvedOutcomeCount"]) ?? 0),
    },
    conditions,
    metrics: {
      totalBytes: Math.max(0, safeNumber(metrics["totalBytes"]) ?? 0),
      worktreeBytes: Math.max(0, safeNumber(metrics["worktreeBytes"]) ?? 0),
      canonBytes: Math.max(0, safeNumber(metrics["canonBytes"]) ?? 0),
      blobBytes: Math.max(0, safeNumber(metrics["blobBytes"]) ?? 0),
      partial: metrics["partial"] === true,
      measuredAt: safeString(metrics["measuredAt"], secrets, 64) ?? "",
      canonWarning: metrics["canonWarning"] === true,
      diskWarning: metrics["diskWarning"] === true,
    },
  };
}

function clampInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return fallback;
  if (value < minimum) return minimum;
  if (value > maximum) return maximum;
  return value;
}
