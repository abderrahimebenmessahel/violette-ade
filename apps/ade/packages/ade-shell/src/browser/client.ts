/**
 * Frontend runtime client.
 *
 * Owns one frontend projection of the open task, receives durable events and
 * ephemeral frames over the Theia RPC boundary, and drives the token-refresh /
 * resubscribe recovery path after a backend restart. It never reloads the page
 * and never fabricates a connection.
 */
import { inject, injectable } from "inversify";
import { Emitter, Event } from "@theia/core/lib/common/event";
import type { RpcProxy } from "@theia/core/lib/common/messaging/proxy-factory";
import {
  RemoteConnectionProvider,
  ServiceConnectionProvider,
} from "@theia/core/lib/browser/messaging/service-connection-provider";
import { WebSocketConnectionSource } from "@theia/core/lib/browser/messaging/ws-connection-source";
import type {
  AdeBackendService,
  AdeFrontendClient,
  BackendInfo,
  CommandOutcome,
  ProjectInfo,
  ProviderSettingsInput,
  ProviderSettingsResult,
  ProviderSettingsView,
  ProviderTestResult,
  ReviewDocument,
  RuntimeConnectionInfo,
  ShellState,
} from "../common/rpc";
import type { EventEnvelope, StreamFrame } from "../common/contracts";
import type {
  CommandOutputReadResult,
  CommandOutputRequest,
  CommandProposalReadResult,
  CommandProposalRequest,
} from "../common/command-view-model";
import type { TaskNotification } from "../common/tasks";
import { TaskStore, type TaskSnapshot } from "../common/view-model";
import { ConnectionTokenRefreshAdapter, type TokenRefreshResult } from "./token-refresh-adapter";

export interface ClientReconnectSummary {
  reason: "transport";
  at: number;
  fromSeq: number;
  replayed: number;
  duplicatesIgnored: number;
}

/** Observer surface used by the multi-task UI (browser-only, additive). */
export interface RuntimeEventObserver {
  taskEvent?(taskId: string | null, event: EventEnvelope): void;
  taskStream?(taskId: string, frame: StreamFrame): void;
  taskNotification?(notification: TaskNotification): void;
  stateChanged?(): void;
}

@injectable()
export class AdeRuntimeClient implements AdeFrontendClient {
  protected readonly changeEmitter = new Emitter<void>();
  readonly onDidChange: Event<void> = this.changeEmitter.event;

  protected readonly service: RpcProxy<AdeBackendService>;
  protected readonly socketSource: WebSocketConnectionSource;
  protected readonly tokenRefresh: ConnectionTokenRefreshAdapter;
  protected readonly runtimeObservers = new Set<RuntimeEventObserver>();
  protected multiTaskActive = false;
  protected multiTaskProbePending = true;
  protected storeInternal: TaskStore | null = null;
  protected stateInternal: ShellState | null = null;
  protected initialized = false;
  protected initializePromise: Promise<void> | null = null;
  protected resyncPromise: Promise<void> | null = null;
  protected onlineInternal = false;
  protected socketClosed = false;
  protected readonly pendingEvents: EventEnvelope[] = [];
  protected readonly pendingStreams: StreamFrame[] = [];
  protected lastErrorInternal: string | null = null;
  protected lastReconnectInternal: ClientReconnectSummary | null = null;
  protected lastTokenRefreshInternal: TokenRefreshResult | null = null;
  protected transportEverOpened = false;
  protected recoveryTimer: ReturnType<typeof setInterval> | null = null;
  protected tokenRefreshInFlight = false;
  protected transportHoldForTest = false;
  protected readonly routeTaskId: string | null;

  constructor(
    @inject(RemoteConnectionProvider) connection: ServiceConnectionProvider,
    @inject(WebSocketConnectionSource) socketSource: WebSocketConnectionSource,
    @inject(ConnectionTokenRefreshAdapter) tokenRefresh: ConnectionTokenRefreshAdapter,
  ) {
    this.tokenRefresh = tokenRefresh;
    this.socketSource = socketSource;
    this.routeTaskId = readQuery("violetteTask");
    this.service = connection.createProxy<AdeBackendService>("/services/violette/ade", this);

    socketSource.onSocketDidClose(() => {
      this.socketClosed = true;
      if (this.onlineInternal) {
        this.onlineInternal = false;
        this.fireChange();
      }
      this.startTransportRecovery();
    });

    this.service.onDidOpenConnection(() => {
      const reconnected = this.transportEverOpened;
      this.transportEverOpened = true;
      this.socketClosed = false;
      this.onlineInternal = true;
      this.stopTransportRecovery();
      if (this.multiTaskActive) {
        this.notifyObserversStateChanged();
      } else if (!this.initialized) {
        // Wait for the multi-task probe before running the legacy single-task
        // initializer; onStart calls initialize() after the probe completes.
        if (!this.multiTaskProbePending) {
          void this.initialize().catch(error => {
            this.lastErrorInternal = `Initialization failed: ${errorMessage(error)}`;
            this.fireChange();
          });
        }
      } else if (reconnected) {
        void this.resyncAll();
      }
      this.fireChange();
    });
    this.service.onDidCloseConnection(() => {
      this.onlineInternal = false;
      this.fireChange();
    });
  }

  get state(): ShellState | null {
    return this.stateInternal;
  }

  /**
   * The typed backend proxy. Used by the E2E-only control surface; the normal
   * UI keeps going through the typed client methods above.
   */
  get backend(): RpcProxy<AdeBackendService> {
    return this.service;
  }

  /**
   * Switch the client into multi-task mode. The legacy single-task projection
   * stops receiving/applying events (the multi-task controller observes them
   * instead); transport and token-refresh behavior is unchanged.
   */
  setMultiTaskMode(active: boolean): void {
    if (this.multiTaskActive === active) return;
    this.multiTaskActive = active;
    if (active) {
      this.storeInternal = null;
      this.stateInternal = null;
      this.pendingEvents.length = 0;
      this.pendingStreams.length = 0;
      this.lastErrorInternal = null;
    }
  }

  get isMultiTaskMode(): boolean {
    return this.multiTaskActive;
  }

  /** Called once the multi-task probe decides which UI mode this window uses. */
  markMultiTaskProbeComplete(): void {
    this.multiTaskProbePending = false;
  }

  addTaskEventObserver(observer: RuntimeEventObserver): { dispose(): void } {
    this.runtimeObservers.add(observer);
    return {
      dispose: () => {
        this.runtimeObservers.delete(observer);
      },
    };
  }

  protected notifyObserversStateChanged(): void {
    for (const observer of [...this.runtimeObservers]) {
      try {
        observer.stateChanged?.();
      } catch {
        // Observer failures never affect the transport.
      }
    }
  }

  protected notifyObserversTaskEvent(taskId: string | null, event: EventEnvelope): void {
    for (const observer of [...this.runtimeObservers]) {
      try {
        observer.taskEvent?.(taskId, event);
      } catch {
        // Observer failures never affect event delivery.
      }
    }
  }

  protected notifyObserversTaskStream(taskId: string, frame: StreamFrame): void {
    for (const observer of [...this.runtimeObservers]) {
      try {
        observer.taskStream?.(taskId, frame);
      } catch {
        // Observer failures never affect event delivery.
      }
    }
  }

  protected notifyObserversTaskNotification(notification: TaskNotification): void {
    for (const observer of [...this.runtimeObservers]) {
      try {
        observer.taskNotification?.(notification);
      } catch {
        // Observer failures never affect notification delivery.
      }
    }
  }

  /** Backend push: sanitized task notification (same RPC channel as events). */
  readonly deliverTaskNotification = (notification: TaskNotification): void => {
    this.notifyObserversTaskNotification(notification);
  };

  /** Report window focus to the backend supervisor notification suppression. */
  reportWindowFocus(focused: boolean): void {
    try {
      const target = this.service as unknown as { notifyWindowFocus?(value: boolean): void };
      if (typeof target.notifyWindowFocus === "function") target.notifyWindowFocus(focused);
    } catch {
      // Focus reporting is best effort; notifications are never lost.
    }
  }

  /**
   * Optional backend push entry point carrying an explicit subscription task
   * id (needed only when a runtime-scoped event has `event.taskId === null`).
   * Existing backends keep calling `deliverEvent`.
   */
  deliverTaskEvent(taskId: string | null, event: EventEnvelope): void {
    this.notifyObserversTaskEvent(taskId, event);
    if (this.multiTaskActive) return;
    this.applyLegacyEvent(event);
    this.fireChange();
  }

  get project(): ProjectInfo | null {
    return this.stateInternal?.project ?? null;
  }

  get connection(): RuntimeConnectionInfo | null {
    return this.stateInternal?.connection ?? null;
  }

  get snapshot(): TaskSnapshot | null {
    return this.storeInternal?.snapshot() ?? null;
  }

  get online(): boolean {
    return this.onlineInternal;
  }

  get lastError(): string | null {
    return this.lastErrorInternal;
  }

  get lastReconnect(): ClientReconnectSummary | null {
    return this.lastReconnectInternal;
  }

  get lastTokenRefresh(): TokenRefreshResult | null {
    return this.lastTokenRefreshInternal;
  }

  get routeTask(): string | null {
    return this.routeTaskId;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initializePromise !== null) return this.initializePromise;
    this.initializePromise = this.doInitialize().catch(error => {
      this.initializePromise = null;
      throw error;
    });
    return this.initializePromise;
  }

  protected async doInitialize(): Promise<void> {
    if (this.multiTaskActive) {
      this.initialized = true;
      this.onlineInternal = !this.socketClosed;
      this.fireChange();
      return;
    }
    try {
      const state = await this.service.getState(this.routeTaskId ?? undefined);
      this.applyShellState(state);
      if (state.routeTaskMismatch) {
        this.lastErrorInternal =
          `This window is routed to task '${this.routeTaskId}', but the open project owns ` +
          `'${state.project?.taskId ?? "none"}'.`;
        this.initialized = true;
        this.onlineInternal = !this.socketClosed;
        return;
      }
      if (state.project !== null) {
        await this.ensureSubscribed(false);
      }
      this.initialized = true;
      this.onlineInternal = !this.socketClosed;
      this.lastErrorInternal = null;
    } finally {
      this.fireChange();
    }
  }

  protected async ensureSubscribed(
    resync: boolean,
    recordReconnect = false,
  ): Promise<void> {
    const state = this.stateInternal;
    if (state?.project === null || state === null) return;
    const taskId = this.routeTaskId ?? state.project.taskId;
    if (state.routeTaskMismatch || taskId !== state.project.taskId) {
      this.lastErrorInternal =
        `This window is routed to task '${taskId}', but the open project owns '${state.project.taskId}'.`;
      this.fireChange();
      return;
    }
    if (this.storeInternal === null) {
      this.storeInternal = new TaskStore(state.project.projectId, state.project.taskId);
    }
    const afterSeq = resync ? this.storeInternal.snapshot().lastSeq : -1;
    const backlog = await this.withRetry(() => this.service.subscribe(taskId, afterSeq));
    for (const event of backlog.events) this.applyEvent(event);
    for (const event of this.pendingEvents.splice(0)) this.applyEvent(event);
    for (const frame of this.pendingStreams.splice(0)) this.storeInternal.applyStream(frame);
    if (resync && recordReconnect) {
      this.lastReconnectInternal = {
        reason: "transport",
        at: Date.now(),
        fromSeq: afterSeq,
        replayed: backlog.events.length,
        duplicatesIgnored: this.storeInternal.snapshot().duplicatesIgnored,
      };
      this.lastErrorInternal = null;
    }
    this.fireChange();
  }

  /** Backend push: durable event. */
  readonly deliverEvent = (event: EventEnvelope): void => {
    this.notifyObserversTaskEvent(event.taskId, event);
    if (this.multiTaskActive) return;
    this.applyLegacyEvent(event);
    this.fireChange();
  };

  protected applyLegacyEvent(event: EventEnvelope): void {
    if (this.storeInternal === null) {
      if (this.pendingEvents.length < 2000) this.pendingEvents.push(event);
      else this.lastErrorInternal = "Event backlog overflowed before the project store was ready.";
      return;
    }
    this.applyEvent(event);
  }

  /** Backend push: ephemeral stream frame. */
  readonly deliverStream = (frame: StreamFrame): void => {
    this.notifyObserversTaskStream(frame.taskId, frame);
    if (this.multiTaskActive) return;
    if (this.storeInternal === null) {
      if (this.pendingStreams.length < 500) this.pendingStreams.push(frame);
      else this.lastErrorInternal = "Stream backlog overflowed before the project store was ready.";
      return;
    }
    if (this.storeInternal.applyStream(frame)) this.fireChange();
  };

  readonly connectionChanged = (info: RuntimeConnectionInfo): void => {
    if (this.stateInternal === null) return;
    this.stateInternal = { ...this.stateInternal, connection: info };
    this.fireChange();
  };

  readonly stateChanged = (): void => {
    this.notifyObserversStateChanged();
    if (this.multiTaskActive) return;
    void this.refreshShellState();
  };

  async refreshShellState(): Promise<void> {
    if (this.multiTaskActive) return;
    try {
      const previous = this.stateInternal?.project ?? null;
      const state = await this.service.getState(this.routeTaskId ?? undefined);
      this.applyShellState(state);
      if (state.project !== null && !state.routeTaskMismatch) {
        const changed =
          previous === null ||
          previous.projectId !== state.project.projectId ||
          previous.taskId !== state.project.taskId;
        const targetLastSeq = state.task?.lastSeq ?? -1;
        if (changed || (this.storeInternal?.snapshot().lastSeq ?? -1) < targetLastSeq) {
          // Another window may have opened/closed/restarted the project. A
          // change needs a fresh store; the same project only needs replay
          // after the current cursor.
          await this.ensureSubscribed(!changed, false);
        }
      }
      this.fireChange();
    } catch (error) {
      this.lastErrorInternal = `State refresh failed: ${errorMessage(error)}`;
      this.fireChange();
    }
  }

  protected applyShellState(state: ShellState): void {
    const previous = this.stateInternal?.project;
    this.stateInternal = state;
    if (state.project === null) {
      this.storeInternal = null;
      this.pendingEvents.length = 0;
      this.pendingStreams.length = 0;
      return;
    }
    if (
      this.storeInternal === null ||
      previous === undefined ||
      previous === null ||
      previous.projectId !== state.project.projectId ||
      previous.taskId !== state.project.taskId
    ) {
      this.storeInternal = new TaskStore(state.project.projectId, state.project.taskId);
      this.pendingEvents.length = 0;
      this.pendingStreams.length = 0;
    }
  }

  protected applyEvent(event: EventEnvelope): void {
    if (this.storeInternal === null) {
      if (this.pendingEvents.length < 2000) this.pendingEvents.push(event);
      else this.lastErrorInternal = "Event backlog overflowed before the project store was ready.";
      return;
    }
    this.storeInternal.apply(event);
  }

  async openProject(root: string): Promise<void> {
    try {
      const state = await this.service.openProject(root);
      if (this.multiTaskActive) {
        this.lastErrorInternal = null;
        this.notifyObserversStateChanged();
        return;
      }
      this.storeInternal = null;
      this.applyShellState(state);
      if (state.project !== null) {
        await this.ensureSubscribed(false);
      }
      this.lastErrorInternal = null;
    } catch (error) {
      this.lastErrorInternal = `Open project failed: ${errorMessage(error)}`;
    } finally {
      this.fireChange();
    }
  }

  async closeProject(): Promise<void> {
    try {
      const state = await this.service.closeProject();
      this.storeInternal = null;
      this.stateInternal = state;
      this.pendingEvents.length = 0;
      this.pendingStreams.length = 0;
      this.lastErrorInternal = null;
    } catch (error) {
      this.lastErrorInternal = `Close project failed: ${errorMessage(error)}`;
    } finally {
      this.fireChange();
    }
  }

  async startRun(message: string): Promise<CommandOutcome | null> {
    return this.runCommand(() => this.service.startRun(message, message));
  }

  async cancelRun(reason: string | null): Promise<CommandOutcome | null> {
    return this.runCommand(() => this.service.cancelRun(reason));
  }

  async decideTool(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
    reason: string | null,
  ): Promise<CommandOutcome | null> {
    return this.runCommand(() =>
      this.service.decideTool(toolCallId, proposalHash, decision, reason),
    );
  }

  async reconcileTool(
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note: string | null,
  ): Promise<CommandOutcome | null> {
    const decisionId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `decision-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return this.runCommand(() =>
      this.service.reconcileTool(toolCallId, resolution, decisionId, note),
    );
  }

  protected async runCommand(
    operation: () => Promise<CommandOutcome>,
  ): Promise<CommandOutcome | null> {
    let outcome: CommandOutcome;
    try {
      outcome = await operation();
    } catch (error) {
      this.lastErrorInternal = `Command failed: ${errorMessage(error)}`;
      this.fireChange();
      return null;
    }
    if (!outcome.ok) {
      this.lastErrorInternal = `${outcome.error.code}: ${outcome.error.message}`;
    } else {
      this.lastErrorInternal = null;
    }
    // The command outcome is authoritative. A failed state refresh must not
    // turn a successful, already-durable mutation into "command failed".
    try {
      await this.resync();
      await this.refreshShellState();
    } catch (error) {
      const syncError = `state sync failed after command ${outcome.commandId}: ${errorMessage(error)}`;
      this.lastErrorInternal = outcome.ok
        ? syncError
        : `${this.lastErrorInternal ?? "command failed"}; ${syncError}`;
    }
    this.fireChange();
    return outcome;
  }

  async getReview(toolCallId: string): Promise<ReviewDocument> {
    return this.service.getReview(toolCallId);
  }

  async getCommandProposal(input: CommandProposalRequest): Promise<CommandProposalReadResult> {
    const method = this.service.getCommandProposal;
    if (typeof method !== "function") {
      return {
        ok: false,
        error: {
          code: "PROPOSAL_NOT_FOUND",
          message: "This backend does not expose the trusted command proposal reader.",
        },
      };
    }
    try {
      return await method.call(this.service, input);
    } catch (error) {
      return {
        ok: false,
        error: { code: "PROPOSAL_NOT_FOUND", message: errorMessage(error) },
      };
    }
  }

  async getCommandOutput(input: CommandOutputRequest): Promise<CommandOutputReadResult> {
    const method = this.service.getCommandOutput;
    if (typeof method !== "function") {
      return {
        ok: false,
        error: {
          code: "OUTPUT_NOT_FOUND",
          message: "This backend does not expose the trusted command output reader.",
        },
      };
    }
    try {
      return await method.call(this.service, input);
    } catch (error) {
      return {
        ok: false,
        error: { code: "OUTPUT_NOT_FOUND", message: errorMessage(error) },
      };
    }
  }

  async getBackendInfo(): Promise<BackendInfo> {
    return this.service.getBackendInfo();
  }

  async getTestInfo(): Promise<Record<string, unknown>> {
    if (typeof this.service.getTestInfo !== "function") {
      return { error: "test hooks unavailable" };
    }
    return this.service.getTestInfo();
  }

  async restartRuntime(): Promise<void> {
    try {
      const state = await this.service.restartRuntime();
      this.applyShellState(state);
      await this.ensureSubscribed(true);
    } catch (error) {
      this.lastErrorInternal = `Runtime restart failed: ${errorMessage(error)}`;
      this.fireChange();
    }
  }

  async getProviderSettings(): Promise<ProviderSettingsView> {
    return this.service.getProviderSettings();
  }

  async saveProviderSettings(input: ProviderSettingsInput): Promise<ProviderSettingsResult> {
    try {
      const result = await this.service.saveProviderSettings(input);
      if (result.settings.configured || result.ok) {
        await this.resync();
        await this.refreshShellState();
      }
      this.fireChange();
      return result;
    } catch (error) {
      return {
        ok: false,
        settings: await this.getProviderSettings().catch(() => emptyProviderSettings()),
        error: {
          code: "INTERNAL_ERROR",
          message: errorMessage(error),
          retryable: false,
        },
      };
    }
  }

  async deleteProviderSettings(): Promise<ProviderSettingsResult> {
    try {
      const result = await this.service.deleteProviderSettings();
      await this.resync();
      await this.refreshShellState();
      this.fireChange();
      return result;
    } catch (error) {
      return {
        ok: false,
        settings: await this.getProviderSettings().catch(() => emptyProviderSettings()),
        error: {
          code: "INTERNAL_ERROR",
          message: errorMessage(error),
          retryable: false,
        },
      };
    }
  }

  async testProviderConnection(): Promise<ProviderTestResult> {
    try {
      return await this.service.testProviderConnection();
    } catch (error) {
      return {
        ok: false,
        status: null,
        latencyMs: null,
        error: {
          code: "PROVIDER_FAILED",
          message: errorMessage(error),
          retryable: false,
        },
      };
    }
  }

  protected async resync(): Promise<void> {
    if (this.resyncPromise !== null) return this.resyncPromise;
    this.resyncPromise = this.ensureSubscribed(true).finally(() => {
      this.resyncPromise = null;
    });
    return this.resyncPromise;
  }

  protected async resyncAll(): Promise<void> {
    try {
      await this.refreshShellState();
      if (this.stateInternal?.project != null) {
        await this.ensureSubscribed(true, true);
      }
    } catch (error) {
      this.lastErrorInternal = `Reconnect failed: ${errorMessage(error)}`;
      this.fireChange();
    }
  }

  protected startTransportRecovery(): void {
    if (this.recoveryTimer !== null || typeof window === "undefined") return;
    this.recoveryTimer = setInterval(() => {
      if (this.onlineInternal) {
        this.stopTransportRecovery();
        return;
      }
      if (this.tokenRefreshInFlight) return;
      this.tokenRefreshInFlight = true;
      void this.tokenRefresh
        .refresh()
        .then(result => {
          this.lastTokenRefreshInternal = result;
          if (!result.refreshed || this.transportHoldForTest) return;
          const socket = this.socketSource.socket;
          if (socket && !socket.connected) {
            socket.connect();
          }
        })
        .finally(() => {
          this.tokenRefreshInFlight = false;
        });
    }, 750);
  }

  protected stopTransportRecovery(): void {
    if (this.recoveryTimer !== null) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  transportState(): Record<string, unknown> {
    const socket = this.socketSource.socket as unknown as {
      connected?: boolean;
      disconnected?: boolean;
      id?: string;
      io?: { engine?: { readyState?: string } };
    } | undefined;
    return {
      online: this.onlineInternal,
      authMode: this.tokenRefresh.mode,
      lastTokenRefresh: this.lastTokenRefreshInternal,
      connected: socket?.connected,
      disconnected: socket?.disconnected,
      id: socket?.id,
      readyState: socket?.io?.engine?.readyState,
    };
  }

  /** Test-only transport control used by the packaged multi-window race. */
  dropTransportForTest(): boolean {
    const socket = this.socketSource.socket;
    if (!socket) return false;
    this.transportHoldForTest = true;
    socket.disconnect();
    return true;
  }

  restoreTransportForTest(): void {
    this.transportHoldForTest = false;
    const socket = this.socketSource.socket;
    if (socket && !socket.connected) socket.connect();
  }

  protected async withRetry<T>(operation: () => Promise<T>, attempts = 25): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (
          typeof error === "object" &&
          error !== null &&
          typeof (error as { code?: unknown }).code === "string" &&
          ["INVALID_PARAMS", "ENVELOPE_INVALID", "SCHEMA_VERSION_UNSUPPORTED", "RUN_NOT_FOUND"].includes(
            (error as { code: string }).code,
          )
        ) {
          throw error;
        }
        await delay(200);
      }
    }
    throw lastError ?? new Error("Theia backend did not become available.");
  }

  protected fireChange(): void {
    this.changeEmitter.fire(undefined);
  }

  dispose(): void {
    this.stopTransportRecovery();
  }
}

function readQuery(name: string): string | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get(name);
  return value === null || value.length === 0 ? null : value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyProviderSettings(): ProviderSettingsView {
  return {
    configured: false,
    saved: false,
    credentialStatus: "not-configured",
    keychainAvailable: false,
    provider: null,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
