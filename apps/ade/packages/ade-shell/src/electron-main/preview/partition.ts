/**
 * Per-task in-memory Electron session partition naming.
 *
 * The partition has no `persist:` prefix, so Chromium keeps cookies, storage,
 * cache, and service workers in memory for the lifetime of the app only. The
 * key includes both projectId and taskId so partitions are never shared
 * across tasks or projects.
 */
import * as crypto from "node:crypto";
import { previewError } from "../../common/preview";

export const PREVIEW_PARTITION_PREFIX = "violette-preview-";

export function previewSessionPartition(projectId: string, taskId: string): string {
  if (typeof projectId !== "string" || projectId.length === 0) {
    throw previewError("PREVIEW_INVALID_URL", "Preview partition requires a project id.");
  }
  if (typeof taskId !== "string" || taskId.length === 0) {
    throw previewError("PREVIEW_TASK_NOT_FOUND", "Preview partition requires a task id.");
  }
  const digest = crypto
    .createHash("sha256")
    .update(`${projectId}\u0000${taskId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `${PREVIEW_PARTITION_PREFIX}${digest}`;
}

export function assertPreviewPartition(partition: string): void {
  if (
    typeof partition !== "string" ||
    !new RegExp(`^${PREVIEW_PARTITION_PREFIX}[0-9a-f]{32}$`).test(partition) ||
    partition.startsWith("persist:")
  ) {
    throw new Error(`Refusing an invalid preview session partition: ${String(partition)}`);
  }
}
