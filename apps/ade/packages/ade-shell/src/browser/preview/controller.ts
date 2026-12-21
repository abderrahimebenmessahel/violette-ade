/**
 * Preview UI controller (framework-agnostic, one per frontend window).
 *
 * Owns all task-scoped preview UI state and is the only place that calls the
 * `PreviewService` preload bridge. It never calls the runtime, writes Canon,
 * starts runs, or reads page content except the explicit `ElementSelection`
 * returned by a user-initiated pick. Every call is keyed to the selected task;
 * results, events, and selection cards for another task are discarded.
 */
import {
  PREVIEW_LIMITS,
  type ContextAttachment,
  type ElementSelection,
  type PreviewDevicePreset,
  type PreviewRect,
  isValidPreviewTaskId,
} from "../../common/preview-attachment";
import {
  type ComposedRunMessage,
  composeRunMessage,
  createContextAttachment,
  serializeContextAttachment,
  utf8ByteLength,
} from "../../common/preview-attachment";
import type { TaskId } from "../../common/tasks";
import {
  type PreviewBlockedNavigation,
  type PreviewEvent,
  type PreviewPickResult,
  type PreviewService,
  type PreviewTaskState,
  isElementSelection,
  isPreviewTaskState,
  sanitizePreviewError,
} from "./types";

export interface PreviewOptInPrompt {
  origin: string;
  attemptedUrl: string;
}

export interface PreviewStagedChip {
  readonly attachmentId: string;
  readonly attachment: ContextAttachment;
  readonly metadataOnly: boolean;
  /** In-memory source selection; never persisted and never shown to another task. */
  readonly selection: ElementSelection;
  readonly blockBytes: number;
  readonly snippetSha256: string;
}

export interface PreviewTaskUiState {
  readonly taskId: string;
  /** True after the first `getState` resolution (or failure). */
  loaded: boolean;
  state: PreviewTaskState;
  archived: boolean;
  pickerActive: boolean;
  /** Temporary local selection card; cleared on task switch. */
  selection: ElementSelection | null;
  selectionMetadataOnly: boolean;
  /** Staged composer chips; per-task UI memory for this app session. */
  staged: PreviewStagedChip[];
  optIn: PreviewOptInPrompt | null;
  /**
   * Key of the external-HTTPS blocked attempt the user dismissed or allowed
   * in this task. Repeated state echoes for the same attempt (surface show,
   * focus) must not re-open the prompt; explicit navigation clears it.
   */
  optInSuppressedKey: string | null;
  error: string | null;
  stagingError: string | null;
  statusNotice: string | null;
  surfaceVisible: boolean;
  lastBounds: PreviewRect | null;
  surfaceShown: boolean;
  surfaceShownKey: string | null;
  /** Internal stale-result guard for picker requests. */
  pickToken: number;
}

export type PreviewComposeResult =
  | { ok: true; composed: ComposedRunMessage }
  | { ok: false; error: string };

export interface PreviewUiControllerOptions {
  bridge: PreviewService | null;
  now?: () => string;
  maxAttachments?: number;
  windowFocused?: boolean;
}

const DEVICE_PRESETS: readonly PreviewDevicePreset[] = ["desktop", "tablet", "mobile"];

function defaultTaskState(taskId: string, now: string): PreviewTaskState {
  return {
    taskId,
    url: null,
    history: [],
    historyIndex: -1,
    device: "desktop",
    status: "blank",
    blocked: null,
    lastError: null,
    externalAllowedOrigins: [],
    updatedAt: now,
  };
}

function isValidSurfaceBounds(bounds: PreviewRect | null): bounds is PreviewRect {
  return (
    bounds !== null &&
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.x >= 0 &&
    bounds.y >= 0 &&
    bounds.width > 0 &&
    bounds.height > 0
  );
}

function optInBlockedKey(blocked: PreviewBlockedNavigation | null): string | null {
  if (blocked === null) return null;
  if (blocked.reason !== "external_https_requires_opt_in") return null;
  if (typeof blocked.origin !== "string" || blocked.origin.length === 0) return null;
  return `${blocked.origin}\u0000${blocked.attemptedUrl}`;
}

export class PreviewUiController {
  protected readonly bridgeInternal: PreviewService | null;
  protected readonly now: () => string;
  protected readonly maxAttachmentsInternal: number;
  protected readonly states = new Map<string, PreviewTaskUiState>();
  protected readonly loadingTasks = new Set<string>();
  protected readonly listeners = new Set<() => void>();
  protected selectedTaskIdInternal: string | null = null;
  protected windowFocusedInternal: boolean;
  protected documentHiddenInternal = false;
  protected eventDisposer: (() => void) | null = null;
  protected surfaceQueue: Promise<void> = Promise.resolve();
  protected disposed = false;

  constructor(options: PreviewUiControllerOptions) {
    this.bridgeInternal = options.bridge ?? null;
    this.now = options.now ?? (() => new Date().toISOString());
    this.maxAttachmentsInternal = Math.min(
      Math.max(1, options.maxAttachments ?? PREVIEW_LIMITS.maxAttachmentsPerMessage),
      PREVIEW_LIMITS.maxAttachmentsPerMessage,
    );
    this.windowFocusedInternal = options.windowFocused !== false;
    if (this.bridgeInternal !== null) {
      try {
        const unsubscribe = this.bridgeInternal.onEvent(event => this.handleEvent(event));
        this.eventDisposer = typeof unsubscribe === "function" ? unsubscribe : null;
      } catch {
        this.eventDisposer = null;
      }
    }
  }

  // -- Read surface ---------------------------------------------------------

  get bridge(): PreviewService | null {
    return this.bridgeInternal;
  }

  get bridgeAvailable(): boolean {
    return this.bridgeInternal !== null;
  }

  get maxAttachments(): number {
    return this.maxAttachmentsInternal;
  }

  get selectedTaskId(): string | null {
    return this.selectedTaskIdInternal;
  }

  onChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  /** Read-only UI state for a task, or null when it has never been initialized. */
  getTaskUiState(taskId: string): PreviewTaskUiState | null {
    return this.states.get(taskId) ?? null;
  }

  /** Staged attachments for a task in insertion order (for composer send). */
  stagedAttachments(taskId: string): readonly ContextAttachment[] {
    const state = this.states.get(taskId);
    if (state === undefined) return [];
    return state.staged.map(chip => chip.attachment);
  }

  // -- Per-task selection / lifecycle --------------------------------------

  setSelectedTask(taskId: string | null): void {
    if (this.disposed) return;
    const next = typeof taskId === "string" && isValidPreviewTaskId(taskId) ? taskId : null;
    if (next === this.selectedTaskIdInternal) return;
    const previous = this.selectedTaskIdInternal;
    if (previous !== null) {
      const prev = this.states.get(previous);
      if (prev !== undefined) {
        // A task switch clears the temporary local selection preview and
        // cancels an active picker; staged chips stay with their task.
        prev.selection = null;
        prev.selectionMetadataOnly = false;
        prev.statusNotice = null;
        if (prev.pickerActive) {
          prev.pickerActive = false;
          prev.pickToken += 1;
          const bridge = this.bridgeInternal;
          if (bridge !== null) {
            void Promise.resolve(bridge.cancelPicker(previous)).catch(() => undefined);
          }
        }
        prev.surfaceVisible = false;
        if (prev.surfaceShown) {
          prev.surfaceShown = false;
          prev.surfaceShownKey = null;
          const bridge = this.bridgeInternal;
          if (bridge !== null) {
            this.queueSurface(async () => {
              try {
                await bridge.hideSurface(previous);
              } catch {
                // Hiding is best-effort; the task's preview is no longer shown.
              }
            });
          }
        }
      }
    }
    this.selectedTaskIdInternal = next;
    if (next !== null) {
      const state = this.ensureState(next);
      if (!state.loaded && !this.loadingTasks.has(next)) {
        void this.loadState(next);
      }
    }
    this.emit();
  }

  setTaskArchived(taskId: string, archived: boolean): void {
    if (this.disposed || !isValidPreviewTaskId(taskId)) return;
    const state = this.ensureState(taskId);
    if (state.archived === archived) return;
    state.archived = archived;
    if (archived) {
      state.selection = null;
      state.selectionMetadataOnly = false;
      state.stagingError = null;
      if (state.pickerActive) {
        state.pickerActive = false;
        state.pickToken += 1;
        const bridge = this.bridgeInternal;
        if (bridge !== null) {
          void Promise.resolve(bridge.cancelPicker(taskId)).catch(() => undefined);
        }
      }
      state.surfaceVisible = false;
      this.syncSurface(taskId);
    }
    this.emit();
  }

  setTaskRemoved(taskId: string): void {
    if (this.disposed || !isValidPreviewTaskId(taskId)) return;
    const state = this.states.get(taskId);
    if (state === undefined) return;
    if (state.pickerActive && this.bridgeInternal !== null) {
      void Promise.resolve(this.bridgeInternal.cancelPicker(taskId)).catch(() => undefined);
    }
    if (this.selectedTaskIdInternal === taskId) {
      if (state.surfaceShown && this.bridgeInternal !== null) {
        const bridge = this.bridgeInternal;
        void Promise.resolve(bridge.hideSurface(taskId)).catch(() => undefined);
      }
      this.selectedTaskIdInternal = null;
    }
    this.states.delete(taskId);
    this.loadingTasks.delete(taskId);
    this.emit();
  }

  protected ensureState(taskId: string): PreviewTaskUiState {
    let state = this.states.get(taskId);
    if (state === undefined) {
      state = {
        taskId,
        loaded: false,
        state: defaultTaskState(taskId, this.now()),
        archived: false,
        pickerActive: false,
        selection: null,
        selectionMetadataOnly: false,
        staged: [],
        optIn: null,
        optInSuppressedKey: null,
        error: null,
        stagingError: null,
        statusNotice: null,
        surfaceVisible: false,
        lastBounds: null,
        surfaceShown: false,
        surfaceShownKey: null,
        pickToken: 0,
      };
      this.states.set(taskId, state);
    }
    return state;
  }

  protected pickTokenOf(state: PreviewTaskUiState): number {
    return state.pickToken;
  }

  protected bumpPickToken(state: PreviewTaskUiState): number {
    state.pickToken += 1;
    return state.pickToken;
  }

  protected async loadState(taskId: string): Promise<void> {
    const bridge = this.bridgeInternal;
    if (bridge === null || this.loadingTasks.has(taskId)) return;
    const state = this.ensureState(taskId);
    this.loadingTasks.add(taskId);
    try {
      const loaded = await bridge.getState(taskId);
      this.loadingTasks.delete(taskId);
      if (this.disposed || !this.states.has(taskId)) return;
      this.applyStateResult(taskId, loaded);
    } catch (error) {
      this.loadingTasks.delete(taskId);
      if (this.disposed || !this.states.has(taskId)) return;
      state.loaded = true;
      if (this.selectedTaskIdInternal === taskId) {
        state.error = sanitizePreviewError(error, "Preview state could not be loaded.");
      }
      this.emit();
    }
  }

  protected applyOptInFromState(
    state: PreviewTaskUiState,
    blocked: PreviewBlockedNavigation | null,
    force: boolean,
  ): void {
    const key = optInBlockedKey(blocked);
    if (key === null || blocked === null) {
      state.optInSuppressedKey = null;
      state.optIn = null;
      return;
    }
    if (!force && state.optInSuppressedKey === key) return;
    state.optInSuppressedKey = null;
    const origin = blocked.origin;
    if (typeof origin === "string" && origin.length > 0) {
      state.optIn = {
        origin,
        attemptedUrl: blocked.attemptedUrl,
      };
    }
  }

  protected applyStateResult(
    taskId: string,
    result: unknown,
    options: { forceOptIn?: boolean } = {},
  ): boolean {
    if (!isPreviewTaskState(result) || result.taskId !== taskId) {
      const state = this.states.get(taskId);
      if (state !== undefined && this.selectedTaskIdInternal === taskId) {
        state.error = "Ignored preview state that belongs to a different task.";
        this.emit();
      }
      return false;
    }
    const state = this.ensureState(taskId);
    state.state = result;
    state.loaded = true;
    this.applyOptInFromState(state, result.blocked, options.forceOptIn === true);
    if (this.selectedTaskIdInternal === taskId) {
      state.error = null;
    }
    return true;
  }

  // -- Surface (WebContentsView bounds/visibility) -------------------------

  reportSurface(
    taskId: string,
    binding: { visible: boolean; bounds?: PreviewRect | null },
  ): void {
    if (this.disposed || !isValidPreviewTaskId(taskId)) return;
    const state = this.states.get(taskId);
    if (state === undefined) return;
    if (taskId !== this.selectedTaskIdInternal) {
      // A stale unmount report from a previous task must only hide.
      if (!binding.visible && state.surfaceShown) this.hideSurfaceNow(taskId);
      return;
    }
    if (binding.visible) {
      const bounds = binding.bounds ?? null;
      if (isValidSurfaceBounds(bounds)) {
        state.surfaceVisible = true;
        state.lastBounds = {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
        };
      } else {
        state.surfaceVisible = false;
        state.lastBounds = null;
      }
    } else {
      state.surfaceVisible = false;
    }
    this.syncSurface(taskId);
  }

  setWindowFocused(focused: boolean): void {
    if (this.windowFocusedInternal === focused) return;
    this.windowFocusedInternal = focused;
    if (this.selectedTaskIdInternal !== null) {
      this.syncSurface(this.selectedTaskIdInternal);
    }
  }

  setDocumentHidden(hidden: boolean): void {
    if (this.documentHiddenInternal === hidden) return;
    this.documentHiddenInternal = hidden;
    if (this.selectedTaskIdInternal !== null) {
      this.syncSurface(this.selectedTaskIdInternal);
    }
  }

  protected hideSurfaceNow(taskId: string): void {
    const state = this.states.get(taskId);
    if (state === undefined || !state.surfaceShown) return;
    state.surfaceShown = false;
    state.surfaceShownKey = null;
    const bridge = this.bridgeInternal;
    if (bridge === null) return;
    this.queueSurface(async () => {
      try {
        await bridge.hideSurface(taskId);
      } catch {
        // Best-effort hide.
      }
    });
  }

  protected syncSurface(taskId: string): void {
    const state = this.states.get(taskId);
    const bridge = this.bridgeInternal;
    if (state === undefined || bridge === null) return;
    const shouldShow =
      taskId === this.selectedTaskIdInternal &&
      state.surfaceVisible &&
      !state.archived &&
      this.windowFocusedInternal &&
      !this.documentHiddenInternal &&
      state.lastBounds !== null;
    if (shouldShow && state.lastBounds !== null) {
      const bounds = state.lastBounds;
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (state.surfaceShown && state.surfaceShownKey === key) return;
      state.surfaceShown = true;
      state.surfaceShownKey = key;
      this.queueSurface(async () => {
        try {
          await bridge.showSurface(taskId, { bounds });
        } catch (error) {
          if (this.states.get(taskId) === state) {
            state.surfaceShown = false;
            state.surfaceShownKey = null;
            if (this.selectedTaskIdInternal === taskId) {
              state.error = sanitizePreviewError(
                error,
                "The preview surface could not be shown.",
              );
              this.emit();
            }
          }
        }
      });
    } else if (state.surfaceShown) {
      state.surfaceShown = false;
      state.surfaceShownKey = null;
      this.queueSurface(async () => {
        try {
          await bridge.hideSurface(taskId);
        } catch {
          // Best-effort hide.
        }
      });
    }
  }

  protected queueSurface(operation: () => Promise<void>): void {
    this.surfaceQueue = this.surfaceQueue.then(operation, operation).catch(() => undefined);
  }

  // -- Navigation / toolbar actions ----------------------------------------

  async openInput(taskId: string, rawInput: string): Promise<boolean> {
    const state = this.selectedState(taskId);
    if (state === null) return false;
    if (!this.requireWritable(state)) return false;
    const bridge = this.bridgeInternal;
    if (bridge === null) return false;
    const input = typeof rawInput === "string" ? rawInput.trim() : "";
    if (input.length === 0) {
      this.setError(state, "Enter a URL or a local port.");
      return false;
    }
    if (input.length > PREVIEW_LIMITS.maxUrlChars) {
      this.setError(state, `URLs must be at most ${PREVIEW_LIMITS.maxUrlChars} characters.`);
      return false;
    }
    if (/\s/.test(input)) {
      this.setError(state, "URLs must not contain spaces or control characters.");
      return false;
    }
    const currentState = state.state;
    const useOpen =
      currentState.url === null || currentState.status === "blank";
    try {
      let result: PreviewTaskState;
      if (/^[0-9]+$/.test(input)) {
        const port = Number(input);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          this.setError(state, "Port must be a whole number between 1 and 65535.");
          return false;
        }
        if (currentState.status === "blank" && currentState.url === null) {
          result = await bridge.open(taskId, { port });
        } else {
          result = await bridge.navigate(taskId, `http://127.0.0.1:${port}/`);
        }
      } else {
        try {
          new URL(input);
        } catch {
          this.setError(state, "Enter a valid URL (including http:// or https://) or a local port.");
          return false;
        }
        // Non-http(s) schemes are passed through so main applies the
        // authoritative navigation policy and blocked reason.
        if (useOpen) {
          result = await bridge.open(taskId, { url: input });
        } else {
          result = await bridge.navigate(taskId, input);
        }
      }
      if (this.selectedTaskIdInternal !== taskId) return false;
      const applied = this.applyStateResult(taskId, result, { forceOptIn: true });
      if (!applied) return false;
      if (!result.blocked) state.statusNotice = null;
      this.emit();
      return true;
    } catch (error) {
      if (this.selectedTaskIdInternal !== taskId) return false;
      this.setError(state, sanitizePreviewError(error, "The preview could not navigate."));
      return false;
    }
  }

  async reload(taskId: string): Promise<boolean> {
    const state = this.selectedState(taskId);
    if (state !== null) {
      const current = state.state;
      const blocked = current.blocked;
      if (
        current.status === "blocked" &&
        blocked !== null &&
        blocked.reason === "external_https_requires_opt_in" &&
        blocked.origin !== null &&
        blocked.attemptedUrl.length > 0 &&
        current.externalAllowedOrigins.includes(blocked.origin)
      ) {
        // Explicit user reload after opting in: re-attempt the sanitized
        // blocked URL (allow itself never auto-navigates).
        return this.runStateAction(
          taskId,
          bridge => bridge.navigate(taskId, blocked.attemptedUrl),
          { forceOptIn: true },
        );
      }
    }
    return this.runStateAction(taskId, bridge => bridge.reload(taskId), { forceOptIn: true });
  }

  async stop(taskId: string): Promise<boolean> {
    return this.runStateAction(taskId, bridge => bridge.stop(taskId));
  }

  async back(taskId: string): Promise<boolean> {
    return this.runStateAction(taskId, bridge => bridge.back(taskId), { forceOptIn: true });
  }

  async forward(taskId: string): Promise<boolean> {
    return this.runStateAction(taskId, bridge => bridge.forward(taskId), { forceOptIn: true });
  }

  async setDevice(taskId: string, device: PreviewDevicePreset): Promise<boolean> {
    if (!DEVICE_PRESETS.includes(device)) {
      const state = this.selectedState(taskId);
      if (state !== null) this.setError(state, "Unknown device preset.");
      return false;
    }
    return this.runStateAction(taskId, bridge => bridge.setDevice(taskId, device));
  }

  async openExternal(taskId: string): Promise<boolean> {
    const state = this.selectedState(taskId);
    if (state === null) return false;
    if (!this.requireWritable(state)) return false;
    const bridge = this.bridgeInternal;
    if (bridge === null) return false;
    try {
      await bridge.openExternal(taskId);
      state.error = null;
      this.emit();
      return true;
    } catch (error) {
      this.setError(state, sanitizePreviewError(error, "The URL could not be opened externally."));
      return false;
    }
  }

  async allowExternalOrigin(taskId: string, origin: string): Promise<boolean> {
    const state = this.selectedState(taskId);
    if (state === null) return false;
    if (typeof origin !== "string" || origin.trim().length === 0) {
      this.setError(state, "The external origin is invalid.");
      return false;
    }
    if (!this.requireWritable(state)) return false;
    const bridge = this.bridgeInternal;
    if (bridge === null) return false;
    try {
      const result = await bridge.allowExternalOrigin(taskId, origin);
      if (this.selectedTaskIdInternal !== taskId) return false;
      const applied = this.applyStateResult(taskId, result);
      if (!applied) return false;
      state.optIn = null;
      // The main state still carries the blocked navigation until the user
      // navigates again; suppress echoes so the prompt does not re-open.
      state.optInSuppressedKey = optInBlockedKey(result.blocked);
      // The UI never auto-navigates or auto-retries after opt-in: the user
      // must issue a fresh Go/Reload action.
      state.statusNotice =
        "External origin allowed for this task (session only). Press Go to load it.";
      state.error = null;
      this.emit();
      return true;
    } catch (error) {
      if (this.selectedTaskIdInternal !== taskId) return false;
      this.setError(state, sanitizePreviewError(error, "The external origin could not be allowed."));
      return false;
    }
  }

  async revokeExternalOrigin(taskId: string, origin: string): Promise<boolean> {
    const state = this.selectedState(taskId);
    if (state === null) return false;
    if (typeof origin !== "string" || origin.trim().length === 0) return false;
    if (!this.requireWritable(state)) return false;
    const bridge = this.bridgeInternal;
    if (bridge === null) return false;
    try {
      const result = await bridge.revokeExternalOrigin(taskId, origin);
      if (this.selectedTaskIdInternal !== taskId) return false;
      const applied = this.applyStateResult(taskId, result);
      if (!applied) return false;
      this.emit();
      return true;
    } catch (error) {
      if (this.selectedTaskIdInternal !== taskId) return false;
      this.setError(state, sanitizePreviewError(error, "The external origin could not be revoked."));
      return false;
    }
  }

  dismissOptIn(taskId: string): void {
    const state = this.selectedState(taskId);
    if (state === null || state.optIn === null) return;
    state.optInSuppressedKey =
      optInBlockedKey(state.state.blocked) ??
      `${state.optIn.origin}\u0000${state.optIn.attemptedUrl}`;
    state.optIn = null;
    this.emit();
  }

  clearError(taskId: string): void {
    const state = this.states.get(taskId);
    if (state === undefined) return;
    if (state.error === null && state.stagingError === null && state.statusNotice === null) return;
    state.error = null;
    state.stagingError = null;
    state.statusNotice = null;
    this.emit();
  }

  protected runStateAction(
    taskId: string,
    action: (bridge: PreviewService, state: PreviewTaskUiState) => Promise<PreviewTaskState>,
    options: { forceOptIn?: boolean } = {},
  ): Promise<boolean> {
    return (async (): Promise<boolean> => {
      const state = this.selectedState(taskId);
      if (state === null) return false;
      if (!this.requireWritable(state)) return false;
      const bridge = this.bridgeInternal;
      if (bridge === null) return false;
      try {
        const result = await action(bridge, state);
        if (this.selectedTaskIdInternal !== taskId) return false;
        const applied = this.applyStateResult(taskId, result, options);
        if (!applied) return false;
        this.emit();
        return true;
      } catch (error) {
        if (this.selectedTaskIdInternal !== taskId) return false;
        this.setError(state, sanitizePreviewError(error));
        return false;
      }
    })();
  }

  protected requireWritable(state: PreviewTaskUiState): boolean {
    if (this.bridgeInternal === null) {
      this.setError(state, "Preview is unavailable in this build.");
      return false;
    }
    if (state.archived) {
      this.setError(state, "Archived tasks are read-only.");
      return false;
    }
    return true;
  }

  // -- Picker ---------------------------------------------------------------

  async togglePicker(taskId: string): Promise<void> {
    const state = this.selectedState(taskId);
    if (state === null) return;
    if (state.pickerActive) {
      await this.cancelPicker(taskId);
      return;
    }
    await this.startPicker(taskId);
  }

  async startPicker(taskId: string): Promise<void> {
    const state = this.selectedState(taskId);
    if (state === null) return;
    if (state.pickerActive) return;
    if (!this.requireWritable(state)) return;
    const bridge = this.bridgeInternal;
    if (bridge === null) return;
    if (state.state.status !== "ready") {
      this.setError(state, "Load a page before selecting an element.");
      return;
    }
    state.pickerActive = true;
    state.error = null;
    state.statusNotice = null;
    const token = this.bumpPickToken(state);
    this.emit();
    let result: PreviewPickResult;
    try {
      result = await bridge.pickElement(taskId);
    } catch (error) {
      if (this.selectedTaskIdInternal === taskId && this.pickTokenOf(state) === token) {
        state.pickerActive = false;
        this.setError(state, sanitizePreviewError(error, "The element picker failed."));
      }
      return;
    }
    if (this.selectedTaskIdInternal !== taskId || this.pickTokenOf(state) !== token) {
      // Task switched or picker cancelled: discard the late result.
      return;
    }
    if (state.pickerActive) {
      state.pickerActive = false;
    }
    if (result !== null && typeof result === "object" && result.status === "cancelled") {
      state.error = null;
      state.statusNotice = "Element picker cancelled.";
      this.emit();
      return;
    }
    if (result !== null && typeof result === "object" && result.status === "selected") {
      if (!isElementSelection(result.selection)) {
        this.setError(state, "The picker returned an invalid selection and it was discarded.");
        return;
      }
      if (result.selection.taskId !== taskId) {
        this.setError(
          state,
          "The selected element belongs to a different task and was discarded.",
        );
        return;
      }
      state.selection = result.selection;
      state.selectionMetadataOnly = false;
      state.stagingError = null;
      state.error = null;
      state.statusNotice =
        "Element selected. Review the preview card, then choose Add to message.";
      this.emit();
      return;
    }
    state.pickerActive = false;
    this.setError(state, "The picker returned an invalid result and it was discarded.");
  }

  async cancelPicker(taskId: string): Promise<void> {
    const state = this.selectedState(taskId);
    if (state === null) return;
    this.bumpPickToken(state);
    state.pickerActive = false;
    state.statusNotice = "Element picker cancelled.";
    this.emit();
    const bridge = this.bridgeInternal;
    if (bridge !== null) {
      try {
        await bridge.cancelPicker(taskId);
      } catch {
        // The picker is already inactive in the UI.
      }
    }
  }

  // -- Selection card and composer staging ---------------------------------

  dismissSelection(taskId: string): void {
    const state = this.selectedState(taskId);
    if (state === null || state.selection === null) return;
    state.selection = null;
    state.selectionMetadataOnly = false;
    state.stagingError = null;
    this.emit();
  }

  setSelectionMetadataOnly(taskId: string, metadataOnly: boolean): void {
    const state = this.selectedState(taskId);
    if (state === null || state.selection === null) return;
    if (state.selectionMetadataOnly === metadataOnly) return;
    state.selectionMetadataOnly = metadataOnly;
    state.stagingError = null;
    this.emit();
  }

  addSelectionToMessage(
    taskId: string,
    options: { metadataOnly?: boolean } = {},
  ): ContextAttachment | null {
    const state = this.selectedState(taskId);
    if (state === null) return null;
    if (state.archived) {
      this.setStagingError(state, "Archived tasks are read-only.");
      return null;
    }
    const selection = state.selection;
    if (selection === null) {
      this.setStagingError(state, "Select an element in the preview first.");
      return null;
    }
    if (selection.taskId !== taskId) {
      this.setStagingError(
        state,
        "The selected element belongs to a different task and was not attached.",
      );
      return null;
    }
    if (state.staged.length >= this.maxAttachmentsInternal) {
      this.setStagingError(
        state,
        `At most ${this.maxAttachmentsInternal} preview attachments can be added to one message.`,
      );
      return null;
    }
    const metadataOnly = options.metadataOnly ?? state.selectionMetadataOnly;
    try {
      const attachment = createContextAttachment(selection, taskId, {
        includeExcerpt: !metadataOnly,
      });
      const block = serializeContextAttachment(attachment);
      const chip: PreviewStagedChip = {
        attachmentId: attachment.attachmentId,
        attachment,
        metadataOnly,
        selection,
        blockBytes: utf8ByteLength(block),
        snippetSha256: attachment.hashes.snippetSha256,
      };
      state.staged.push(chip);
      // Adding consumes the card; no run is started or queued.
      state.selection = null;
      state.selectionMetadataOnly = false;
      state.stagingError = null;
      state.error = null;
      state.statusNotice =
        "Added to the message draft. Nothing is sent until you press Start run in the composer.";
      this.emit();
      return attachment;
    } catch (error) {
      this.setStagingError(state, sanitizePreviewError(error));
      return null;
    }
  }

  removeChip(taskId: string, attachmentId: string): void {
    const state = this.selectedState(taskId);
    if (state === null) return;
    const index = state.staged.findIndex(chip => chip.attachmentId === attachmentId);
    if (index < 0) return;
    state.staged.splice(index, 1);
    state.stagingError = null;
    this.emit();
  }

  setChipMetadataOnly(
    taskId: string,
    attachmentId: string,
    metadataOnly: boolean,
  ): void {
    const state = this.selectedState(taskId);
    if (state === null) return;
    const index = state.staged.findIndex(chip => chip.attachmentId === attachmentId);
    if (index < 0) return;
    const chip = state.staged[index];
    if (chip.metadataOnly === metadataOnly) return;
    try {
      const attachment = createContextAttachment(chip.selection, taskId, {
        includeExcerpt: !metadataOnly,
        attachmentId: chip.attachmentId,
      });
      const block = serializeContextAttachment(attachment);
      state.staged[index] = {
        attachmentId: chip.attachmentId,
        attachment,
        metadataOnly,
        selection: chip.selection,
        blockBytes: utf8ByteLength(block),
        snippetSha256: attachment.hashes.snippetSha256,
      };
      state.stagingError = null;
      this.emit();
    } catch (error) {
      this.setStagingError(state, sanitizePreviewError(error));
    }
  }

  composeForSend(taskId: string, userText: string): PreviewComposeResult {
    if (taskId !== this.selectedTaskIdInternal) {
      return {
        ok: false,
        error: "Preview attachments belong to a different task and were not sent.",
      };
    }
    const state = this.states.get(taskId);
    if (state === undefined) {
      try {
        const composed = composeRunMessage({ taskId, userText, attachments: [] });
        return { ok: true, composed };
      } catch (error) {
        return { ok: false, error: sanitizePreviewError(error) };
      }
    }
    if (state.archived) {
      return { ok: false, error: "Archived tasks are read-only." };
    }
    try {
      const composed = composeRunMessage({
        taskId,
        userText,
        attachments: state.staged.map(chip => chip.attachment),
      });
      return { ok: true, composed };
    } catch (error) {
      return { ok: false, error: sanitizePreviewError(error) };
    }
  }

  // -- Bridge events --------------------------------------------------------

  protected handleEvent(event: PreviewEvent): void {
    if (this.disposed || event === null || typeof event !== "object") return;
    switch (event.type) {
      case "state": {
        if (!isPreviewTaskState(event.state)) return;
        const state = this.ensureState(event.state.taskId);
        state.state = event.state;
        state.loaded = true;
        this.applyOptInFromState(state, event.state.blocked, false);
        this.emit();
        return;
      }
      case "pick-started": {
        if (!isValidPreviewTaskId(event.taskId)) return;
        if (!this.states.has(event.taskId)) return;
        const state = this.ensureState(event.taskId);
        state.pickerActive = true;
        this.emit();
        return;
      }
      case "pick-ended": {
        if (!isValidPreviewTaskId(event.taskId)) return;
        const state = this.states.get(event.taskId);
        if (state === undefined) return;
        if (state.pickerActive) state.pickerActive = false;
        this.emit();
        return;
      }
      case "navigation-blocked": {
        if (!isValidPreviewTaskId(event.taskId)) return;
        const state = this.ensureState(event.taskId);
        const blocked: PreviewBlockedNavigation = event.blocked;
        state.state = {
          ...state.state,
          status: "blocked",
          blocked,
        };
        this.applyOptInFromState(state, blocked, true);
        this.emit();
        return;
      }
      case "external-opt-in-required": {
        if (!isValidPreviewTaskId(event.taskId)) return;
        if (typeof event.origin !== "string" || event.origin.length === 0) return;
        const state = this.ensureState(event.taskId);
        state.optInSuppressedKey = null;
        state.optIn = {
          origin: event.origin,
          attemptedUrl: typeof event.attemptedUrl === "string" ? event.attemptedUrl : "",
        };
        this.emit();
        return;
      }
      default:
        return;
    }
  }

  // -- Helpers --------------------------------------------------------------

  protected selectedState(taskId: string): PreviewTaskUiState | null {
    if (taskId !== this.selectedTaskIdInternal) return null;
    return this.states.get(taskId) ?? null;
  }

  protected setError(state: PreviewTaskUiState, message: string): void {
    state.error = message;
    this.emit();
  }

  protected setStagingError(state: PreviewTaskUiState, message: string): void {
    state.stagingError = message;
    this.emit();
  }

  protected emit(): void {
    if (this.disposed) return;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Listener failures are isolated.
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.eventDisposer?.();
    } catch {
      // Ignore unsubscribe failures.
    }
    this.eventDisposer = null;
    this.listeners.clear();
    this.states.clear();
    this.loadingTasks.clear();
    this.selectedTaskIdInternal = null;
  }
}

export type { TaskId };
