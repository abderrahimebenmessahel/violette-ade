/**
 * Non-Canon per-task preview UI state persistence.
 *
 * Stored at `<stateDir>/projects/<projectStorageKey>/preview-state.json` and
 * written atomically (temp + rename). It contains only sanitized URLs, bounded
 * history, history index, device preset, and timestamps. Cookies, storage,
 * external-origin opt-ins, selections, errors, and screenshots are never
 * written here.
 */
import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import {
  PREVIEW_DEVICES,
  PREVIEW_LIMITS,
  type PersistedPreviewTaskState,
  type PreviewDevicePreset,
  type PreviewHistoryEntry,
  type PreviewStateFileV1,
  type PreviewUrlPolicy,
} from "../../common/preview";
import { storageKeyFor } from "../../node/runtime/storage";
import { defaultPreviewUrlPolicy } from "./url-policy";

const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);

export interface PreviewStateStoreOptions {
  stateDir: string;
  projectId: string;
  urlPolicy?: PreviewUrlPolicy;
  now?: () => string;
}

export function previewStateFilePath(stateDir: string, projectId: string): string {
  return path.join(
    path.resolve(stateDir),
    "projects",
    storageKeyFor(projectId),
    "preview-state.json",
  );
}

export class PreviewStateStore {
  readonly stateDir: string;
  readonly projectId: string;
  readonly filePath: string;
  protected readonly urlPolicy: PreviewUrlPolicy;
  protected readonly now: () => string;

  constructor(options: PreviewStateStoreOptions) {
    if (typeof options.stateDir !== "string" || options.stateDir.length === 0) {
      throw new Error("Preview state store requires a state directory.");
    }
    if (typeof options.projectId !== "string" || options.projectId.length === 0) {
      throw new Error("Preview state store requires a project id.");
    }
    this.stateDir = path.resolve(options.stateDir);
    this.projectId = options.projectId;
    this.filePath = previewStateFilePath(this.stateDir, this.projectId);
    this.urlPolicy = options.urlPolicy ?? defaultPreviewUrlPolicy;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async load(): Promise<PreviewStateFileV1 | null> {
    let raw: string;
    try {
      raw = await fsp.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Preview state is non-Canon UI state: a corrupt file is discarded
      // rather than crashing the preview service.
      return null;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.schemaVersion !== 1 || record.projectId !== this.projectId) return null;
    if (typeof record.tasks !== "object" || record.tasks === null || Array.isArray(record.tasks)) {
      return null;
    }
    const tasks: Record<string, PersistedPreviewTaskState> = {};
    for (const [taskId, value] of Object.entries(record.tasks as Record<string, unknown>)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(taskId)) continue;
      const sanitized = this.sanitizePersistedState(value);
      if (sanitized !== null) tasks[taskId] = sanitized;
    }
    return { schemaVersion: 1, projectId: this.projectId, tasks };
  }

  async save(file: PreviewStateFileV1): Promise<void> {
    const normalized: PreviewStateFileV1 = {
      schemaVersion: 1,
      projectId: this.projectId,
      tasks: {},
    };
    for (const [taskId, state] of Object.entries(file.tasks)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(taskId)) continue;
      const sanitized = this.sanitizePersistedState(state);
      if (sanitized !== null) normalized.tasks[taskId] = sanitized;
    }
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    const bytes = Buffer.from(`${JSON.stringify(normalized, undefined, 2)}\n`, "utf8");
    const temp = `${this.filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
      await fsp.writeFile(temp, bytes);
      await renameWithRetry(temp, this.filePath);
    } catch (error) {
      await fsp.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  sanitizePersistedState(value: unknown): PersistedPreviewTaskState | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const device = normalizeDevice(record.device);
    const history: PreviewHistoryEntry[] = [];
    if (Array.isArray(record.history)) {
      for (const entry of record.history) {
        if (history.length >= PREVIEW_LIMITS.maxHistoryEntries) break;
        if (typeof entry !== "object" || entry === null) continue;
        const item = entry as Record<string, unknown>;
        const sanitizedUrl =
          typeof item.url === "string" ? this.sanitizeRestorableUrl(item.url) : null;
        if (sanitizedUrl === null) continue;
        const visitedAt =
          typeof item.visitedAt === "string" && !Number.isNaN(Date.parse(item.visitedAt))
            ? item.visitedAt
            : this.now();
        history.push({ url: sanitizedUrl, visitedAt });
      }
    }
    let url = typeof record.url === "string" ? this.sanitizeRestorableUrl(record.url) : null;
    let historyIndex =
      typeof record.historyIndex === "number" &&
      Number.isInteger(record.historyIndex) &&
      record.historyIndex >= -1 &&
      record.historyIndex < history.length
        ? record.historyIndex
        : history.length > 0
          ? history.length - 1
          : -1;
    if (url === null) {
      historyIndex = -1;
    } else if (historyIndex >= 0 && history[historyIndex]?.url !== url) {
      const match = findLastIndex(history, entry => entry.url === url);
      if (match >= 0) {
        historyIndex = match;
      } else {
        history.push({ url, visitedAt: this.now() });
        historyIndex = history.length - 1;
        if (history.length > PREVIEW_LIMITS.maxHistoryEntries) {
          history.shift();
          historyIndex -= 1;
        }
      }
    } else if (historyIndex < 0 && history.length > 0) {
      historyIndex = history.length - 1;
    }
    const updatedAt =
      typeof record.updatedAt === "string" && !Number.isNaN(Date.parse(record.updatedAt))
        ? record.updatedAt
        : this.now();
    return { url, history, historyIndex, device, updatedAt };
  }

  protected sanitizeRestorableUrl(input: string): string | null {
    const decision = this.urlPolicy.evaluate(input, {
      taskId: "persisted",
      externalAllowedOrigins: new Set<string>(),
    });
    if (!decision.allowed || decision.kind !== "loopback") return null;
    const sanitized = this.urlPolicy.sanitizeForDisplayAndState(input);
    if (
      sanitized.length === 0 ||
      sanitized.length > PREVIEW_LIMITS.maxUrlChars ||
      !/^https?:\/\//.test(sanitized)
    ) {
      return null;
    }
    return sanitized;
  }
}

function normalizeDevice(value: unknown): PreviewDevicePreset {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PREVIEW_DEVICES, value)
    ? (value as PreviewDevicePreset)
    : "desktop";
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (predicate(items[index])) return index;
  }
  return -1;
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !RENAME_RETRY_CODES.has(code)) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("atomic preview state rename failed");
}
