/**
 * Preview UI-facing types and the app-window preload bridge.
 *
 * Mirrors `docs/integration/PREVIEW_INTERFACE.md` §2–§6. The trusted app
 * renderer only ever calls `PreviewService`; the preview page has no access to
 * this bridge. B1 owns the Electron-main implementation and the preload that
 * attaches it to the app window as `window.violettePreview`.
 */
import type {
  ElementHashes,
  ElementRedaction,
  ElementSelection,
  PreviewDevicePreset,
  PreviewErrorCode,
  PreviewRect,
  SelectorStrategy,
} from "../../common/preview-attachment";
import {
  PREVIEW_DEVICES,
  PREVIEW_LIMITS,
  PreviewError,
  isValidPreviewTaskId,
} from "../../common/preview-attachment";
import type { TaskId } from "../../common/tasks";

export type {
  ElementHashes,
  ElementRedaction,
  ElementSelection,
  PreviewDevicePreset,
  PreviewErrorCode,
  PreviewRect,
  SelectorStrategy,
};
export { PREVIEW_DEVICES, PREVIEW_LIMITS, PreviewError, isValidPreviewTaskId };

export type PreviewStatus =
  | "blank"
  | "loading"
  | "ready"
  | "stopped"
  | "blocked"
  | "error";

export type PreviewBlockedReason =
  | "invalid_url"
  | "scheme_not_allowed"
  | "credentials_not_allowed"
  | "external_http_not_allowed"
  | "external_https_requires_opt_in"
  | "popup_blocked"
  | "download_blocked"
  | "external_open_blocked"
  | "task_mismatch"
  | "task_inactive";

export interface PreviewBlockedNavigation {
  /** Sanitized/redacted display form: never credentials, query, or fragment. */
  attemptedUrl: string;
  /** Exact https origin when reason is external_https_requires_opt_in. */
  origin: string | null;
  reason: PreviewBlockedReason;
  at: string;
}

export interface PreviewHistoryEntry {
  url: string;
  visitedAt: string;
}

export interface PreviewTaskState {
  taskId: TaskId;
  url: string | null;
  history: readonly PreviewHistoryEntry[];
  historyIndex: number;
  device: PreviewDevicePreset;
  status: PreviewStatus;
  blocked: PreviewBlockedNavigation | null;
  lastError: string | null;
  externalAllowedOrigins: readonly string[];
  updatedAt: string;
}

export interface PreviewOpenInputByUrl {
  url: string;
  port?: never;
}

export interface PreviewOpenInputByPort {
  /** 1..65535; normalizes to `http://127.0.0.1:<port>/`. */
  port: number;
  url?: never;
}

export type PreviewOpenInput = PreviewOpenInputByUrl | PreviewOpenInputByPort;

export interface PreviewSurfaceBinding {
  /** Host region in app-renderer CSS pixels, relative to window content area. */
  bounds: PreviewRect;
  /** App renderer zoom factor, if not 1. Main converts/clamps to window DIP. */
  zoomFactor?: number;
}

export type PreviewPickResult =
  | { status: "selected"; selection: ElementSelection }
  | {
      status: "cancelled";
      reason:
        | "user"
        | "navigation"
        | "task_changed"
        | "stopped"
        | "blocked"
        | "error";
    };

export type PreviewEvent =  | { type: "state"; state: PreviewTaskState }
  | { type: "pick-started"; taskId: TaskId }
  | {
      type: "pick-ended";
      taskId: TaskId;
      reason:
        | "selected"
        | "cancelled"
        | "navigation"
        | "task_changed"
        | "stopped"
        | "blocked";
    }
  | {
      type: "navigation-blocked";
      taskId: TaskId;
      blocked: PreviewBlockedNavigation;
    }
  | {
      type: "external-opt-in-required";
      taskId: TaskId;
      origin: string;
      attemptedUrl: string;
    };

export interface PreviewService {
  getState(taskId: TaskId): Promise<PreviewTaskState>;
  open(taskId: TaskId, input: PreviewOpenInput): Promise<PreviewTaskState>;
  navigate(taskId: TaskId, url: string): Promise<PreviewTaskState>;
  reload(taskId: TaskId): Promise<PreviewTaskState>;
  stop(taskId: TaskId): Promise<PreviewTaskState>;
  back(taskId: TaskId): Promise<PreviewTaskState>;
  forward(taskId: TaskId): Promise<PreviewTaskState>;
  setDevice(
    taskId: TaskId,
    device: PreviewDevicePreset,
  ): Promise<PreviewTaskState>;
  openExternal(taskId: TaskId): Promise<void>;
  allowExternalOrigin(taskId: TaskId, origin: string): Promise<PreviewTaskState>;
  revokeExternalOrigin(taskId: TaskId, origin: string): Promise<PreviewTaskState>;
  pickElement(taskId: TaskId): Promise<PreviewPickResult>;
  cancelPicker(taskId: TaskId): Promise<void>;
  showSurface(taskId: TaskId, binding: PreviewSurfaceBinding): Promise<void>;
  hideSurface(taskId: TaskId): Promise<void>;
  releaseTask(taskId: TaskId): Promise<void>;
  onEvent(listener: (event: PreviewEvent) => void): () => void;
}

const REQUIRED_PREVIEW_METHODS = [
  "getState",
  "open",
  "navigate",
  "reload",
  "stop",
  "back",
  "forward",
  "setDevice",
  "openExternal",
  "allowExternalOrigin",
  "revokeExternalOrigin",
  "pickElement",
  "cancelPicker",
  "showSurface",
  "hideSurface",
  "releaseTask",
  "onEvent",
] as const;

export function isPreviewService(value: unknown): value is PreviewService {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  for (const method of REQUIRED_PREVIEW_METHODS) {
    if (typeof record[method] !== "function") return false;
  }
  return true;
}

/**
 * Resolve the dedicated app-window preload bridge (`window.violettePreview`).
 * The preview WebContentsView never receives this preload; only the trusted
 * Theia renderer can see it.
 */
export function resolvePreviewBridge(scope?: unknown): PreviewService | null {
  const target =
    scope !== undefined
      ? scope
      : typeof window !== "undefined"
        ? (window as unknown as { violettePreview?: unknown })
        : undefined;
  if (target === undefined || target === null) return null;
  const candidate =
    typeof target === "object"
      ? (target as { violettePreview?: unknown }).violettePreview ??
        (typeof target === "object" && isPreviewService(target) ? target : undefined)
      : undefined;
  return isPreviewService(candidate) ? candidate : null;
}

// ---------------------------------------------------------------------------
// Runtime validation guards for untrusted values crossing the bridge
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRect(value: unknown): value is PreviewRect {
  return (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.width) &&
    isFiniteNumber(value.height)
  );
}

const DEVICES: ReadonlySet<string> = new Set(["desktop", "tablet", "mobile"]);
const STRATEGIES: ReadonlySet<string> = new Set([
  "data-testid",
  "id",
  "name",
  "css-path",
]);
const HEX64 = /^[0-9a-f]{64}$/;

function isHex64(value: unknown): boolean {
  return typeof value === "string" && HEX64.test(value);
}

export function isElementSelection(value: unknown): value is ElementSelection {
  if (!isRecord(value)) return false;
  if (value.version !== 1 || value.localOnly !== true) return false;
  for (const field of [
    "selectionId",
    "taskId",
    "capturedAt",
    "url",
    "selector",
    "domPath",
    "tag",
    "accessibleName",
    "visibleText",
    "outerHTMLSnippet",
  ]) {
    if (typeof value[field] !== "string") return false;
  }
  if (!isValidPreviewTaskId(value.taskId)) return false;
  if (value.role !== null && typeof value.role !== "string") return false;
  if (typeof value.selectorStrategy !== "string" || !STRATEGIES.has(value.selectorStrategy)) {
    return false;
  }
  if (typeof value.device !== "string" || !DEVICES.has(value.device)) return false;
  if (!isRect(value.boundingBox)) return false;
  const viewport = value.viewport;
  if (
    !isRecord(viewport) ||
    !isFiniteNumber(viewport.width) ||
    !isFiniteNumber(viewport.height) ||
    !isFiniteNumber(viewport.devicePixelRatio)
  ) {
    return false;
  }
  const hashes = value.hashes;
  if (
    !isRecord(hashes) ||
    !isHex64(hashes.snippetSha256) ||
    !isHex64(hashes.visibleTextSha256) ||
    !isHex64(hashes.accessibleNameSha256)
  ) {
    return false;
  }
  const sizes = value.sizes;
  if (
    !isRecord(sizes) ||
    !isFiniteNumber(sizes.accessibleNameBytes) ||
    !isFiniteNumber(sizes.visibleTextBytes) ||
    !isFiniteNumber(sizes.snippetBytes)
  ) {
    return false;
  }
  const truncated = value.truncated;
  if (
    !isRecord(truncated) ||
    typeof truncated.accessibleName !== "boolean" ||
    typeof truncated.visibleText !== "boolean" ||
    typeof truncated.snippet !== "boolean"
  ) {
    return false;
  }
  if (!Array.isArray(value.redactions)) return false;
  for (const item of value.redactions) {
    if (
      !isRecord(item) ||
      typeof item.field !== "string" ||
      typeof item.kind !== "string" ||
      !isFiniteNumber(item.count)
    ) {
      return false;
    }
  }
  return true;
}

const STATUSES: ReadonlySet<string> = new Set([
  "blank",
  "loading",
  "ready",
  "stopped",
  "blocked",
  "error",
]);

export function isPreviewTaskState(value: unknown): value is PreviewTaskState {
  if (!isRecord(value)) return false;
  if (!isValidPreviewTaskId(value.taskId)) return false;
  if (value.url !== null && typeof value.url !== "string") return false;
  if (typeof value.status !== "string" || !STATUSES.has(value.status)) return false;
  if (typeof value.device !== "string" || !DEVICES.has(value.device)) return false;
  if (!Array.isArray(value.history)) return false;
  if (!isFiniteNumber(value.historyIndex)) return false;
  if (value.blocked !== null) {
    if (
      !isRecord(value.blocked) ||
      typeof value.blocked.reason !== "string" ||
      typeof value.blocked.attemptedUrl !== "string" ||
      typeof value.blocked.at !== "string" ||
      (value.blocked.origin !== null && typeof value.blocked.origin !== "string")
    ) {
      return false;
    }
  }
  if (value.lastError !== null && typeof value.lastError !== "string") return false;
  if (!Array.isArray(value.externalAllowedOrigins)) return false;
  if (!value.externalAllowedOrigins.every(item => typeof item === "string")) return false;
  if (typeof value.updatedAt !== "string") return false;
  return true;
}

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

/** Sanitize an error into a bounded, single-line UI message. */
export function sanitizePreviewError(error: unknown, fallback = "Preview action failed."): string {
  let message = fallback;
  let code: string | null = null;
  if (error instanceof PreviewError) {
    code = error.code;
    message = error.message.length > 0 ? error.message : fallback;
  } else if (isRecord(error)) {
    if (typeof error.code === "string") code = error.code;
    if (typeof error.message === "string" && error.message.length > 0) {
      message = error.message;
    }
  } else if (typeof error === "string" && error.length > 0) {
    message = error;
  } else if (error instanceof Error && error.message.length > 0) {
    message = error.message;
  }
  if (code !== null) {
    const mapped = previewErrorMessageForCode(code);
    if (mapped !== null) return mapped;
  }
  const cleaned = message.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return fallback;
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

export function previewErrorMessageForCode(code: string): string | null {
  switch (code) {
    case "PREVIEW_CONTEXT_TOO_LARGE":
      return "The preview attachment or composed message is too large to send (4 KiB per attachment block, 240 KiB per message).";
    case "PREVIEW_CONTEXT_TASK_MISMATCH":
      return "The preview attachment belongs to a different task and was not used.";
    case "PREVIEW_CONTEXT_INVALID":
      return "The preview attachment is invalid and was not used.";
    case "PREVIEW_NOT_READY":
      return "The preview page is not ready for that action.";
    case "PREVIEW_PICKER_ACTIVE":
      return "An element picker is already active for this task.";
    case "PREVIEW_TASK_NOT_FOUND":
      return "This task is not available for preview.";
    case "PREVIEW_TASK_INACTIVE":
      return "This task is inactive; preview is disabled.";
    case "PREVIEW_SURFACE_INVALID":
      return "The preview surface bounds are invalid; the view was hidden.";
    case "PREVIEW_INVALID_URL":
      return "Enter a valid URL or local port.";
    default:
      return null;
  }
}
