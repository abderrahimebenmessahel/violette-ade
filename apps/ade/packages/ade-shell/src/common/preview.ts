/**
 * Browser preview shared types (ADR-0005, PREVIEW_INTERFACE, PREVIEW_DECISIONS).
 *
 * Shell/Electron-main-internal types only: this module is wire-neutral and
 * never touches the frozen runtime contract (`2.0.0`), RPC (`2.0`), or Canon
 * format (`2.0.0`). It has no Node or Electron imports so both the trusted
 * Theia renderer and Electron main can import it.
 *
 * The element-context attachment types and helpers are canonical in
 * `./preview-attachment` and re-exported here; this module keeps no second
 * metadata-only implementation.
 */
import type {
  ElementSelection,
  PreviewDevicePreset,
  PreviewErrorCode,
  PreviewRect,
} from "./preview-attachment";

export {
  PREVIEW_CONTEXT_HEADER,
  PREVIEW_CONTEXT_TRAILER,
  PREVIEW_CONTEXT_NOTICE,
  PREVIEW_DEVICES,
  PREVIEW_LIMITS,
  composeRunMessage,
  createContextAttachment,
  parseContextAttachments,
  serializeContextAttachment,
  type ComposedRunMessage,
  type ContextAttachment,
  type ElementHashes,
  type ElementRedaction,
  type ElementSelection,
  type ParsedContextAttachments,
  type PreviewDevicePreset,
  type PreviewErrorCode,
  type PreviewRect,
  type SelectorStrategy,
} from "./preview-attachment";

export type TaskId = string;

/** Contract slug grammar used for task ids in the preview service. */
export const PREVIEW_TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Theia Electron main <-> renderer IPC RPC path for the preview service. */
export const PREVIEW_IPC_PATH = "/services/violette/preview";

export interface PreviewTaskGate {
  taskExists(taskId: TaskId): Promise<boolean>;
  isActive(taskId: TaskId): Promise<boolean>;
}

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
  at: string; // ISO-8601 UTC ms
}

export type PreviewUrlDecision =
  | {
      allowed: true;
      kind: "loopback" | "external-https-opted-in";
      normalizedUrl: string;
      origin: string;
    }
  | {
      allowed: false;
      reason: PreviewBlockedReason;
      origin: string | null;
      sanitizedUrl: string | null;
    };

export interface PreviewUrlPolicy {
  evaluate(
    input: string,
    context: { taskId: TaskId; externalAllowedOrigins: ReadonlySet<string> },
  ): PreviewUrlDecision;
  /** Scheme + lowercased host + port + pathname; strips userinfo/query/fragment. */
  sanitizeForDisplayAndState(input: string): string;
  /** Validates and normalizes an exact `https://host[:port]` origin (no path). */
  parseExternalOrigin(origin: string): string;
}

export interface PreviewHistoryEntry {
  /** Sanitized origin + pathname only. */
  url: string;
  visitedAt: string; // ISO-8601 UTC ms
}

export interface PreviewTaskState {
  taskId: TaskId;
  url: string | null;
  history: readonly PreviewHistoryEntry[];
  historyIndex: number;
  device: PreviewDevicePreset;
  status: PreviewStatus;
  blocked: PreviewBlockedNavigation | null;
  /** Sanitized, bounded error text; never page content or credentials. */
  lastError: string | null;
  /** Session-only exact https origins allowed for this task. */
  externalAllowedOrigins: readonly string[];
  updatedAt: string;
}

export interface PersistedPreviewTaskState {
  url: string | null;
  history: readonly PreviewHistoryEntry[];
  historyIndex: number;
  device: PreviewDevicePreset;
  updatedAt: string;
}

export interface PreviewStateFileV1 {
  schemaVersion: 1;
  projectId: string;
  tasks: Record<TaskId, PersistedPreviewTaskState>;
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
  /** Host region in app-renderer CSS pixels, relative to the window content area. */
  bounds: PreviewRect;
  /** App renderer zoom factor, if not 1. Main converts/clamps to window DIP. */
  zoomFactor?: number;
}

export type PreviewPickCancelReason =
  | "user"
  | "navigation"
  | "task_changed"
  | "stopped"
  | "blocked"
  | "error";

export type PreviewPickResult =
  | { status: "selected"; selection: ElementSelection }
  | {
      status: "cancelled";
      reason: PreviewPickCancelReason;
    };

export interface PreviewPickResultEvent {
  taskId: TaskId;
  result: PreviewPickResult;
}

export interface PreviewError {
  /**
   * Shell/Electron-main-internal UI error codes. These are not runtime
   * `VioletteError` codes, are never sent over the runtime wire, and do not change
   * the frozen error-code catalog.
   */
  code: PreviewErrorCode;
  message: string;
  retryable: boolean;
}

export function previewError(
  code: PreviewErrorCode,
  message: string,
  retryable = false,
): PreviewError {
  return { code, message, retryable };
}

export function isPreviewError(value: unknown): value is PreviewError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { code?: unknown }).code === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

export type PreviewEvent =
  | { type: "state"; state: PreviewTaskState }
  | { type: "pick-started"; taskId: TaskId }
  | {
      type: "pick-ended";
      taskId: TaskId;
      reason: "selected" | "cancelled" | "navigation" | "task_changed" | "stopped" | "blocked";
    }
  | { type: "navigation-blocked"; taskId: TaskId; blocked: PreviewBlockedNavigation }
  | {
      type: "external-opt-in-required";
      taskId: TaskId;
      origin: string;
      /** Sanitized/redacted display form: never credentials, query, or fragment. */
      attemptedUrl: string;
    };

export interface PreviewService {
  getState(taskId: TaskId): Promise<PreviewTaskState>;

  /** Loads a URL or local port. No dev server/process is spawned. */
  open(taskId: TaskId, input: PreviewOpenInput): Promise<PreviewTaskState>;

  /** Navigates the task's preview; applies the URL policy and history rules. */
  navigate(taskId: TaskId, url: string): Promise<PreviewTaskState>;

  reload(taskId: TaskId): Promise<PreviewTaskState>;
  /** Aborts loading and unloads to an internal blank page; keeps last URL. */
  stop(taskId: TaskId): Promise<PreviewTaskState>;

  back(taskId: TaskId): Promise<PreviewTaskState>;
  forward(taskId: TaskId): Promise<PreviewTaskState>;

  setDevice(taskId: TaskId, device: PreviewDevicePreset): Promise<PreviewTaskState>;

  /** User-triggered app-chrome action; validates scheme before shell.openExternal. */
  openExternal(taskId: TaskId): Promise<void>;

  /** Explicit opt-in for an exact https origin, scoped to task + app session. */
  allowExternalOrigin(taskId: TaskId, origin: string): Promise<PreviewTaskState>;
  revokeExternalOrigin(taskId: TaskId, origin: string): Promise<PreviewTaskState>;

  /**
   * User-triggered picker. Resolves when the user selects, Escs, or the view is
   * navigated/stopped/switched. Only one picker per task may be active.
   */
  pickElement(taskId: TaskId): Promise<PreviewPickResult>;
  cancelPicker(taskId: TaskId): Promise<void>;

  /** Bind/show the task's WebContentsView in the sender window at these bounds. */
  showSurface(taskId: TaskId, binding: PreviewSurfaceBinding): Promise<void>;
  /** Hide/detach the view without discarding the task's persisted state. */
  hideSurface(taskId: TaskId): Promise<void>;

  /** Stop the view and clear this task's in-memory session partition. */
  releaseTask(taskId: TaskId): Promise<void>;

  onEvent(listener: (event: PreviewEvent) => void): () => void;
}

/**
 * Typed preview IPC service exposed from Electron main to the trusted Theia
 * renderer over Theia's existing Electron IPC RPC channel
 * (`ElectronConnectionHandler` <-> `ElectronIpcConnectionProvider`).
 *
 * Method names follow the v0.4.0 preview-core work item. `onPickResult` is a
 * notification method on the renderer-supplied client target
 * (see `PreviewIpcClient`) called when a picker resolves.
 */
export interface PreviewIpcService {
  create(taskId: TaskId, input?: PreviewOpenInput | null): Promise<PreviewTaskState>;
  setBounds(taskId: TaskId, rect: PreviewRect): Promise<void>;
  show(taskId: TaskId): Promise<PreviewTaskState>;
  hide(taskId: TaskId): Promise<void>;
  destroy(taskId: TaskId): Promise<void>;
  navigate(taskId: TaskId, url: string): Promise<PreviewTaskState>;
  reload(taskId: TaskId): Promise<PreviewTaskState>;
  stop(taskId: TaskId): Promise<PreviewTaskState>;
  back(taskId: TaskId): Promise<PreviewTaskState>;
  forward(taskId: TaskId): Promise<PreviewTaskState>;
  openExternal(taskId: TaskId): Promise<void>;
  setDevice(taskId: TaskId, device: PreviewDevicePreset): Promise<PreviewTaskState>;
  pickStart(taskId: TaskId): Promise<void>;
  pickCancel(taskId: TaskId): Promise<void>;
  setExternalOptIn(taskId: TaskId, origin: string, allowed: boolean): Promise<PreviewTaskState>;
  getState(taskId: TaskId): Promise<PreviewTaskState>;
}

/** Renderer-supplied target object exchanged with Electron main over IPC. */
export interface PreviewIpcClient {
  onPickResult(event: PreviewPickResultEvent): void;
}
