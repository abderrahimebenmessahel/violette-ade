/**
 * Per-task disk and Canon metrics (ADR-0004 §8).
 *
 * Measurement is asynchronous and cached; it never follows symlinks/reparse
 * points and never blocks command handling. Canon warning reuses the existing
 * 64 MiB threshold; the task disk soft warning defaults to 2 GiB. Nothing is
 * deleted, truncated, or garbage-collected.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { TaskMetricsView, TaskRecord } from "./types";
import type { TaskStorageLayout } from "./storage-layout";

export const DEFAULT_CANON_WARNING_BYTES = 64 * 1024 * 1024;
export const DEFAULT_TASK_DISK_WARNING_BYTES = 2 * 1024 * 1024 * 1024;

export interface TaskMetricsOptions {
  canonWarningBytes?: number;
  diskWarningBytes?: number;
  ttlMs?: number;
  now?: () => Date;
}

interface CacheEntry {
  metrics: TaskMetricsView;
  measuredAtMs: number;
}

export class TaskMetricsCache {
  protected readonly cache = new Map<string, CacheEntry>();
  protected readonly inflight = new Map<string, Promise<TaskMetricsView>>();
  protected readonly canonWarningBytes: number;
  protected readonly diskWarningBytes: number;
  protected readonly ttlMs: number;
  protected readonly now: () => Date;

  constructor(options: TaskMetricsOptions = {}) {
    this.canonWarningBytes = options.canonWarningBytes ?? DEFAULT_CANON_WARNING_BYTES;
    this.diskWarningBytes = options.diskWarningBytes ?? DEFAULT_TASK_DISK_WARNING_BYTES;
    this.ttlMs = options.ttlMs ?? 15_000;
    this.now = options.now ?? (() => new Date());
  }

  invalidate(taskId: string): void {
    this.cache.delete(taskId);
  }

  async get(
    task: Pick<TaskRecord, "taskId" | "storageDir" | "worktreePath" | "canonBranchId">,
    layout: TaskStorageLayout,
    options: { force?: boolean } = {},
  ): Promise<TaskMetricsView> {
    const existing = this.cache.get(task.taskId);
    const nowMs = this.now().getTime();
    if (
      options.force !== true &&
      existing !== undefined &&
      nowMs - existing.measuredAtMs < this.ttlMs
    ) {
      return existing.metrics;
    }
    const running = this.inflight.get(task.taskId);
    if (running !== undefined) return running;
    const promise = this.measure(task, layout)
      .then(metrics => {
        this.cache.set(task.taskId, { metrics, measuredAtMs: this.now().getTime() });
        return metrics;
      })
      .finally(() => {
        this.inflight.delete(task.taskId);
      });
    this.inflight.set(task.taskId, promise);
    return promise;
  }

  protected async measure(
    task: Pick<TaskRecord, "taskId" | "storageDir" | "worktreePath" | "canonBranchId">,
    layout: TaskStorageLayout,
  ): Promise<TaskMetricsView> {
    const paths = layout.pathsFor(task);
    let worktreeBytes = 0;
    let canonBytes = 0;
    let blobBytes = 0;
    let otherBytes = 0;
    let partial = false;

    const walk = async (absolute: string, relative: string): Promise<void> => {
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(absolute);
      } catch {
        partial = true;
        return;
      }
      if (stat.isSymbolicLink()) {
        // Never follow symlinks/reparse points and do not count their target.
        partial = true;
        return;
      }
      if (stat.isDirectory()) {
        let entries: string[];
        try {
          entries = await fs.promises.readdir(absolute);
        } catch {
          partial = true;
          return;
        }
        for (const entry of entries) {
          await walk(path.join(absolute, entry), relative.length === 0 ? entry : `${relative}/${entry}`);
        }
        return;
      }
      if (!stat.isFile()) return;
      const top = relative.split("/")[0] ?? "";
      if (top === "worktree") worktreeBytes += stat.size;
      else if (top === "canon") canonBytes += stat.size;
      else if (top === "blobs") blobBytes += stat.size;
      else otherBytes += stat.size;
    };

    await walk(paths.storageRoot, "");
    const totalBytes = worktreeBytes + canonBytes + blobBytes + otherBytes;
    return {
      disk: {
        worktreeBytes,
        canonBytes,
        blobBytes,
        otherBytes,
        totalBytes,
        measuredAt: this.now().toISOString(),
        partial,
      },
      canonSizeBytes: canonBytes,
      canonWarning: canonBytes >= this.canonWarningBytes,
      diskWarning: totalBytes >= this.diskWarningBytes,
    };
  }
}

export function emptyMetricsView(now: Date = new Date(), partial = true): TaskMetricsView {
  return {
    disk: {
      worktreeBytes: 0,
      canonBytes: 0,
      blobBytes: 0,
      otherBytes: 0,
      totalBytes: 0,
      measuredAt: now.toISOString(),
      partial,
    },
    canonSizeBytes: 0,
    canonWarning: false,
    diskWarning: false,
  };
}
