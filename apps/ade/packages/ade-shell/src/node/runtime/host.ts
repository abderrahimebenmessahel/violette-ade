/**
 * Runtime host: process supervision + the single durable subscription.
 *
 * Responsibilities:
 *  - resolve the real packaged runtime resources and the external storage
 *    layout, failing closed when either is absent;
 *  - spawn the A3 sidecar through the one SDK adapter with the normative argv;
 *  - initialize the frozen protocol, subscribe from the last applied seq, and
 *    fan durable events/stream frames out to Theia connection sessions;
 *  - build command envelopes (the shell is allowed to create commands, never
 *    durable events) and map typed runtime errors back to the UI;
 *  - restart a dead sidecar after the previous child has exited, with bounded
 *    backoff, and resubscribe through the real runtime path.
 *
 * It never appends a Canon row, never mutates an event and never renumbers seq.
 */
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_2_1_0,
  isSupportedContractVersion,
  isVioletteError,
  type CommandEnvelope,
  type CommandPayloads,
  type CommandType,
  type ContractVersion,
  type EventEnvelope,
  type VioletteError,
  type StreamFrame,
} from "../../common/contracts";
import type {
  Backlog,
  CommandOutcome,
  ProjectInfo,
  RuntimeConnectionInfo,
  RuntimeProviderInfo,
} from "../../common/rpc";
import { TaskStore, type TaskSnapshot } from "../../common/view-model";
import {
  createRuntimeClientSdk,
  type RuntimeClientSdk,
  type RuntimeInitializeResult,
  type RuntimeProviderConfig,
} from "./client-sdk-adapter";
import {
  readResourceOverrides,
  resolveRuntimeResources,
  type RuntimeResourcePaths,
} from "./resources";
import {
  canonBranchPath,
  resolveProductionStorage,
  type ProductionStorage,
} from "./storage";
import {
  formatTaskErrorSummary,
  sanitizeErrorMessage,
  startupFailureFromError,
  taskHostErrorFromStartupFailure,
} from "../tasks/errors";
import { assertRuntimeStorageOutsideProjectRoot } from "../tasks/storage-layout";
import { parseStartupDiagnostic } from "./startup-error";

export const TOOL_CATALOG = ["read", "write", "edit"] as const;
export const TOOL_CATALOG_2_1_0 = ["read", "write", "edit", "command"] as const;

/** Versioned tool catalog reported by the shell diagnostic surface. */
export function toolsForContractVersion(version: string | null | undefined): string[] {
  return version === CONTRACT_VERSION_2_1_0
    ? [...TOOL_CATALOG_2_1_0]
    : [...TOOL_CATALOG];
}

/**
 * Run-scoped envelope schema version: every command (including
 * `command.task.start`, which selects the run version) uses the negotiated
 * session contract version, never a hard-coded legacy constant.
 */
export function commandEnvelopeSchemaVersion(
  initialized: { contractVersion: string } | null,
): ContractVersion {
  if (initialized !== null && isSupportedContractVersion(initialized.contractVersion)) {
    return initialized.contractVersion;
  }
  return CONTRACT_VERSION;
}

/** Explicit task-scoped storage roots (multi-task per-task layout). */
export interface RuntimeHostStorageOverride {
  storageRoot: string;
  canonDir: string;
  blobDir: string;
}

export interface RuntimeHostOptions {
  project: ProjectInfo;
  stateDir?: string;
  /** Per-task storage roots; when set, storage is not derived from projectId. */
  storage?: RuntimeHostStorageOverride;
  resourcesPath?: string;
  sidecarPath?: string;
  compositionPath?: string;
  /** Explicit provider configuration; only the designated E2E build sets it. */
  provider?: RuntimeProviderConfig | null;
  restartDelayMs?: number;
  maxRestartDelayMs?: number;
  maxRestartAttempts?: number;
}

export interface RuntimeHostListener {
  onEvent(event: EventEnvelope): void;
  onStream(frame: StreamFrame): void;
  onConnection(info: RuntimeConnectionInfo): void;
}

/** Test-only delivery metadata: never written to Canon or an event schema. */
export interface EventWriterAnnotation {
  seq: number;
  writerPid: number | null;
}

export interface RuntimeHostInfo {
  kind: "composed";
  contractVersion: string | null;
  sidecarPid: number | null;
  canonPath: string | null;
  canonDir: string | null;
  blobDir: string | null;
  storageRoot: string | null;
  sidecarPath: string | null;
  compositionPath: string | null;
  provider: RuntimeProviderInfo;
  tools: string[];
  events: Array<{
    seq: number;
    eventId: string;
    type: string;
    runId: string | null;
    writerPid: number | null;
    payload: Record<string, unknown> | null;
  }>;
}

export class AdeRuntimeHost {
  readonly project: ProjectInfo;
  readonly store: TaskStore;
  protected readonly listeners = new Set<RuntimeHostListener>();
  protected readonly restartDelayMs: number;
  protected readonly maxRestartDelayMs: number;
  protected readonly maxRestartAttempts: number;
  protected client: RuntimeClientSdk | null = null;
  protected connection: RuntimeConnectionInfo = emptyConnection();
  protected initializeResult: RuntimeInitializeResult | null = null;
  protected subscriptionId: string | null = null;
  protected stopping = false;
  protected restartTimer: ReturnType<typeof setTimeout> | null = null;
  protected restartAttempt = 0;
  protected broadcastSeq = -1;
  protected startPromise: Promise<void> | null = null;
  protected readonly stateDir: string;
  protected readonly storage: ProductionStorage | null;
  protected readonly resources: RuntimeResourcePaths | null;
  protected readonly pathError: string | null;
  protected readonly provider: RuntimeProviderConfig | null;
  protected unsubscribeStream: (() => void) | null = null;
  /**
   * Test-only writer attribution. A row delivered at or after this session's
   * startup head seq was appended by the current sidecar process; an earlier
   * historical row has no in-memory writer identity and is reported as null.
   */
  protected readonly writerBySeq = new Map<number, number | null>();
  protected attributionFrom: number | null = null;

  constructor(options: RuntimeHostOptions) {
    this.project = options.project;
    this.store = new TaskStore(options.project.projectId, options.project.taskId);
    this.restartDelayMs = options.restartDelayMs ?? 750;
    this.maxRestartDelayMs = options.maxRestartDelayMs ?? 10_000;
    this.maxRestartAttempts = options.maxRestartAttempts ?? 10;
    this.stateDir = options.stateDir ?? defaultStateDir();
    this.provider = options.provider ?? null;

    let storage: ProductionStorage | null = null;
    let resources: RuntimeResourcePaths | null = null;
    let pathError: string | null = null;
    try {
      if (options.storage !== undefined) {
        assertRuntimeStorageOutsideProjectRoot(
          options.project.root,
          options.storage.storageRoot,
          options.storage.canonDir,
          options.storage.blobDir,
        );
        storage = {
          storageRoot: path.resolve(options.storage.storageRoot),
          canonDir: path.resolve(options.storage.canonDir),
          blobDir: path.resolve(options.storage.blobDir),
          projectRoot: path.resolve(options.project.root),
          projectId: options.project.projectId,
        };
      } else {
        storage = resolveProductionStorage({
          stateDir: this.stateDir,
          projectRoot: options.project.root,
          projectId: options.project.projectId,
        });
      }
      const overrides = readResourceOverrides();
      resources = resolveRuntimeResources({
        resourcesPath:
          options.resourcesPath ??
          (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
        sidecarOverride: options.sidecarPath ?? overrides.sidecarOverride,
        compositionOverride: options.compositionPath ?? overrides.compositionOverride,
      });
    } catch (error) {
      pathError = error instanceof Error ? error.message : String(error);
    }
    this.storage = storage;
    this.resources = resources;
    this.pathError = pathError;
  }

  get connectionInfo(): RuntimeConnectionInfo {
    return { ...this.connection, stderrTail: [...this.connection.stderrTail] };
  }

  /** Initialized runtime scope read back from the sidecar, or null. */
  get initializedScope(): {
    projectId: string;
    taskId: string;
    branchId: string;
  } | null {
    if (this.initializeResult === null) return null;
    return {
      projectId: this.initializeResult.projectId,
      taskId: this.initializeResult.taskId,
      branchId: this.initializeResult.branchId,
    };
  }

  get initializeInfo(): RuntimeInitializeResult | null {
    return this.initializeResult === null ? null : { ...this.initializeResult };
  }

  get compositionPath(): string | null {
    return this.resources?.compositionPath ?? null;
  }

  get canonPath(): string | null {
    if (this.storage === null) return null;
    return canonBranchPath(this.storage.canonDir, this.project.branchId);
  }

  get storageRoot(): string | null {
    return this.storage?.storageRoot ?? null;
  }

  get blobDir(): string | null {
    return this.storage?.blobDir ?? null;
  }

  async start(): Promise<void> {
    if (this.startPromise !== null) return this.startPromise;
    if (this.client !== null) {
      if (this.connection.status === "ready") return;
      // A replacement may never be spawned while the previous writer is alive.
      const previous = this.client;
      this.client = null;
      previous.kill("superseded-start");
      await previous.waitForExit(5_000);
    }
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  protected async doStart(): Promise<void> {
    this.stopping = false;
    this.clearRestartTimer();
    if (this.pathError !== null || this.resources === null || this.storage === null) {
      const message =
        this.pathError ??
        "The real runtime composition resource is missing from this package; refusing to start.";
      this.setConnection({ ...this.connection, status: "failed", sidecarPath: null, lastError: message });
      throw new Error(message);
    }
    const { sidecarPath, compositionPath } = this.resources;
    this.setConnection({
      ...this.connection,
      status: "starting",
      sidecarPath,
      compositionPath,
      canonPath: this.canonPath,
      lastError: null,
    });

    let client: RuntimeClientSdk;
    try {
      client = createRuntimeClientSdk({
        sidecarPath,
        compositionPath,
        storageRoot: this.storage.storageRoot,
        canonDir: this.storage.canonDir,
        blobDir: this.storage.blobDir,
        projectRoot: this.project.root,
        projectId: this.project.projectId,
        taskId: this.project.taskId,
        branchId: this.project.branchId,
        ...(this.provider === null ? {} : { provider: this.provider }),
      });
    } catch (error) {
      this.setConnection({
        ...this.connection,
        status: "failed",
        lastError: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    this.client = client;
    client.onExit(exit => this.onClientExit(client, exit));
    // Ephemeral frames (`durable: false`) ride the ratified onStream path and
    // never touch the durable store cursor.
    this.unsubscribeStream?.();
    this.unsubscribeStream = client.onStream(frame => this.acceptStream(frame));

    let initialized: RuntimeInitializeResult;
    try {
      initialized = await client.initialize();
      if (this.stopping) throw new Error("runtime host stopped during initialize");
      if (
        initialized.projectId !== this.project.projectId ||
        initialized.taskId !== this.project.taskId ||
        initialized.branchId !== this.project.branchId
      ) {
        throw {
          code: "ENVELOPE_INVALID",
          message:
            `sidecar initialized for project=${initialized.projectId} task=${initialized.taskId} ` +
            `branch=${initialized.branchId}; shell expected project=${this.project.projectId} ` +
            `task=${this.project.taskId} branch=${this.project.branchId}`,
          retryable: false,
        } satisfies VioletteError;
      }
      this.initializeResult = initialized;
      this.store.setContractVersion(initialized.contractVersion);
      // Rows at or after the startup head were appended by this process.
      this.attributionFrom = initialized.headSeq;
      this.connection = {
        ...this.connection,
        contractVersion: initialized.contractVersion,
        protocolVersion: initialized.protocolVersion,
        platform: initialized.runtime?.platform ?? this.connection.platform ?? null,
        headSeq: initialized.headSeq,
        sessionId: initialized.sessionId,
        provider: normalizeProviderInfo(initialized.provider),
        pid: client.pid,
        lastError: null,
      };
    } catch (error) {
      client.kill("initialize-failed");
      await client.waitForExit(5_000);
      // A3 writes one typed JSON diagnostic line to stderr on startup failure.
      // Parse and sanitize it instead of losing it behind the generic
      // client-disconnect error. The typed error carries the sanitized cause
      // code; no retry is scheduled for a typed startup refusal.
      const diagnostic = parseStartupDiagnostic(client.stderrTail());
      if (diagnostic !== null) {
        this.setConnection({
          ...this.connection,
          status: "failed",
          lastError: `${diagnostic.code}: ${diagnostic.message}`,
          pid: client.pid,
        });
        throw taskHostErrorFromStartupFailure(diagnostic);
      }
      this.setConnection({
        ...this.connection,
        status: "failed",
        lastError: sanitizeErrorMessage(describe(error)),
        pid: client.pid,
      });
      throw error;
    }

    if (this.stopping) {
      client.kill("stopped-before-subscribe");
      await client.waitForExit(5_000);
      throw new Error("runtime host stopped before subscription");
    }
    try {
      await this.openSubscription(client);
    } catch (error) {
      this.setConnection({
        ...this.connection,
        status: "failed",
        lastError: `subscription failed: ${describe(error)}`,
      });
      client.kill("subscribe-failed");
      throw error;
    }
    this.restartAttempt = 0;
    this.setConnection({ ...this.connection, status: "ready" });
  }

  protected async openSubscription(client: RuntimeClientSdk): Promise<void> {
    const afterSeq = this.store.snapshot().lastSeq;
    const subscription = await client.subscribe(afterSeq, {
      onEvent: event => this.acceptEvent(event),
      onStream: frame => this.acceptStream(frame),
      onFailure: error => this.onSubscriptionFailure(error),
      onEnd: () => {
        if (this.stopping) return;
        this.setConnection({
          ...this.connection,
          status: "restarting",
          lastError: "runtime subscription ended",
        });
        // A live process with a dead subscription cannot serve commands. End
        // it through the normal exit path so the bounded restart runs.
        client.kill("subscription-ended");
      },
    });
    if (this.stopping) {
      await subscription.unsubscribe().catch(() => undefined);
      throw new Error("runtime host stopped during subscribe");
    }
    this.subscriptionId = subscription.subscriptionId;
  }

  protected acceptEvent(event: EventEnvelope): void {
    const result = this.store.apply(event);
    if (result === "duplicate") return;
    if (
      result === "unsupported-version" ||
      result === "invalid" ||
      result === "wrong-scope"
    ) {
      this.setConnection({
        ...this.connection,
        status: "failed",
        lastError:
          result === "unsupported-version"
            ? `Runtime sent unsupported schemaVersion ${event.schemaVersion}`
            : result === "wrong-scope"
              ? "Runtime event is outside the open project scope; failing closed"
              : "Runtime sent an invalid event envelope",
      });
      return;
    }
    this.annotateWriter(event);
    // Broadcast only newly committed, contiguous events. An out-of-order event
    // is buffered by the store and appears once the gap fills.
    const snapshot = this.store.snapshot();
    for (const committed of snapshot.events) {
      if (committed.seq <= this.broadcastSeq) continue;
      this.broadcastSeq = committed.seq;
      for (const listener of this.listeners) {
        try {
          listener.onEvent(committed);
        } catch {
          // One window must not break delivery to the others.
        }
      }
    }
  }

  protected acceptStream(frame: StreamFrame): void {
    if (!this.store.applyStream(frame)) return;
    for (const listener of this.listeners) {
      try {
        listener.onStream(frame);
      } catch {
        // Ignore a broken window.
      }
    }
  }

  /**
   * Test-only delivery metadata. It is not part of the envelope, is never
   * persisted, and never crosses the runtime wire.
   */
  protected annotateWriter(event: EventEnvelope): void {
    if (this.writerBySeq.has(event.seq)) return;
    const pid = this.client?.pid ?? null;
    const attributable =
      pid !== null && this.attributionFrom !== null && event.seq >= this.attributionFrom;
    this.writerBySeq.set(event.seq, attributable ? pid : null);
  }

  protected onSubscriptionFailure(error: VioletteError): void {
    if (this.stopping) return;
    if (this.client === null || this.client.exited) return;
    if (error.code === "EVENT_GAP") {
      // The requested cursor predates retained history. Skipping to the
      // earliest available seq would silently discard rows; fail and show the
      // gap instead of resubscribing forever at the same cursor.
      const earliest =
        typeof error.details?.["earliestAvailableSeq"] === "number"
          ? ` (earliest retained seq ${String(error.details["earliestAvailableSeq"])})`
          : "";
      this.setConnection({
        ...this.connection,
        status: "failed",
        lastError:
          `${error.message}${earliest}. The shell will not skip a durable row; ` +
          "start a new branch/task or restore the missing history.",
      });
      return;
    }
    this.setConnection({
      ...this.connection,
      status: "failed",
      lastError: `${error.code}: ${error.message}`,
    });
    // Any other subscription failure means the live subscription is dead.
    this.client.kill("subscription-failed");
  }

  protected onClientExit(
    client: RuntimeClientSdk,
    exit: { code: number | null; signal: string | null },
  ): void {
    if (this.client !== client) return;
    const wasReady = this.connection.status === "ready";
    this.client = null;
    this.subscriptionId = null;
    this.attributionFrom = null;
    this.unsubscribeStream?.();
    this.unsubscribeStream = null;
    this.setConnection({
      ...this.connection,
      status: this.stopping ? "stopped" : wasReady ? "restarting" : "failed",
      pid: null,
      lastExit: {
        code: exit.code,
        signal: exit.signal,
        at: new Date().toISOString(),
      },
      stderrTail: client.stderrTail(),
    });
    if (this.stopping) return;
    // An early exit before this process ever became ready is a startup
    // failure, not a crash of a live writer. `doStart()` surfaces it to the
    // caller (including any typed stderr diagnostic); never loop a retry here.
    if (!wasReady) return;
    this.scheduleRestart();
  }

  protected scheduleRestart(): void {
    this.clearRestartTimer();
    this.restartAttempt += 1;
    if (this.restartAttempt > this.maxRestartAttempts) {
      this.setConnection({
        ...this.connection,
        status: "failed",
        lastError: `runtime sidecar exited ${this.restartAttempt - 1} times; giving up`,
      });
      return;
    }
    const delayMs = Math.min(
      this.maxRestartDelayMs,
      this.restartDelayMs * 2 ** Math.max(0, this.restartAttempt - 1),
    );
    this.setConnection({
      ...this.connection,
      status: "restarting",
      lastError: `runtime sidecar restart ${this.restartAttempt} in ${delayMs} ms`,
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.start().catch(error => {
        const startup = startupFailureFromError(error);
        if (startup !== null) {
          this.setConnection({
            ...this.connection,
            status: "failed",
            lastError: formatTaskErrorSummary(startup),
            pid: null,
          });
          return;
        }
        this.setConnection({
          ...this.connection,
          status: "restarting",
          lastError: sanitizeErrorMessage(describe(error)),
        });
        this.scheduleRestart();
      });
    }, delayMs);
    this.restartTimer.unref?.();
  }

  protected clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearRestartTimer();
    const client = this.client;
    this.client = null;
    this.subscriptionId = null;
    this.attributionFrom = null;
    this.unsubscribeStream?.();
    this.unsubscribeStream = null;
    if (client !== null) {
      try {
        await client.shutdown();
      } finally {
        if (!client.exited) client.kill("host-stop");
        await client.waitForExit(5_000);
      }
    }
    this.setConnection({ ...this.connection, status: "stopped", pid: null });
  }

  async restart(): Promise<void> {
    await this.stop();
    this.stopping = false;
    await this.start();
  }

  async command<TType extends CommandType>(
    type: TType,
    payload: CommandPayloads[TType],
    runId: string | null,
  ): Promise<CommandOutcome> {
    if (type !== "command.task.start" && runId === null) {
      return {
        ok: false,
        commandId: null,
        error: {
          code: "INVALID_PARAMS",
          message: `${type} requires a non-null runId`,
          retryable: false,
        },
      };
    }
    const client = this.client;
    if (client === null || this.connection.status !== "ready") {
      return {
        ok: false,
        commandId: null,
        error: {
          code: "INTERNAL_ERROR",
          message: `runtime is ${this.connection.status}: ${this.connection.lastError ?? "not ready"}`,
          retryable: true,
        },
      };
    }
    if (this.initializeResult === null) {
      return {
        ok: false,
        commandId: null,
        error: { code: "INTERNAL_ERROR", message: "runtime is not initialized", retryable: true },
      };
    }
    const existingRunVersion =
      runId === null ? null : this.store.runContractVersion(runId);
    const envelope: CommandEnvelope = {
      schemaVersion:
        existingRunVersion ?? commandEnvelopeSchemaVersion(this.initializeResult),
      commandId: randomUUID(),
      eventId: null,
      seq: null,
      projectId: this.project.projectId,
      taskId: this.project.taskId,
      runId,
      causationId: null,
      correlationId: null,
      timestamp: new Date().toISOString(),
      canonRef: null,
      type,
      payload,
    };
    try {
      const result = await client.command(envelope);
      const replayed =
        typeof result === "object" &&
        result !== null &&
        (result as { replayed?: unknown }).replayed === true;
      return { ok: true, commandId: envelope.commandId, result, replayed };
    } catch (error) {
      return {
        ok: false,
        commandId: envelope.commandId,
        error: toVioletteError(error),
      };
    }
  }

  snapshot(): TaskSnapshot {
    return this.store.snapshot();
  }

  backlog(afterSeq: number): Backlog {
    const snapshot = this.store.snapshot();
    return {
      taskId: this.project.taskId,
      fromSeq: afterSeq,
      events: snapshot.events.filter(event => event.seq > afterSeq),
      task: snapshot,
    };
  }

  /** Test-only projection of the composed runtime (E2E control surface). */
  runtimeInfo(): RuntimeHostInfo {
    const snapshot = this.store.snapshot();
    return {
      kind: "composed",
      contractVersion: this.connection.contractVersion,
      sidecarPid: this.connection.status === "ready" ? this.connection.pid : null,
      canonPath: this.canonPath,
      canonDir: this.storage?.canonDir ?? null,
      blobDir: this.storage?.blobDir ?? null,
      storageRoot: this.storage?.storageRoot ?? null,
      sidecarPath: this.resources?.sidecarPath ?? null,
      compositionPath: this.resources?.compositionPath ?? null,
      provider: this.connection.provider,
      tools: toolsForContractVersion(
        this.initializeResult?.contractVersion ?? this.connection.contractVersion,
      ),
      events: snapshot.events.map(event => ({
        seq: event.seq,
        eventId: event.eventId,
        type: event.type,
        runId: event.runId,
        writerPid: this.writerBySeq.get(event.seq) ?? null,
        payload:
          typeof event.payload === "object" && event.payload !== null
            ? (event.payload as unknown as Record<string, unknown>)
            : null,
      })),
    };
  }

  /** First seq reported by the current writer session, or null. */
  get writerAttributionFrom(): number | null {
    return this.attributionFrom;
  }

  /**
   * A new Theia connection needs the whole branch history (or everything after
   * its cursor). The runtime subscription itself started at the backend's
   * cursor; events before it are replayed by A3 because `subscribe(0)` is
   * requested on a fresh backend. A connection with a later cursor is filtered.
   */
  addListener(listener: RuntimeHostListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected setConnection(info: RuntimeConnectionInfo): void {
    this.connection = { ...info, stderrTail: [...info.stderrTail] };
    for (const listener of this.listeners) {
      try {
        listener.onConnection(this.connectionInfo);
      } catch {
        // Ignore a broken window.
      }
    }
  }
}

export function defaultStateDir(): string {
  return (
    process.env.VIOLETTE_STATE_DIR ??
    path.join(os.homedir(), ".violette", "ade")
  );
}

export function emptyConnection(): RuntimeConnectionInfo {
  return {
    status: "not-started",
    sidecarPath: null,
    compositionPath: null,
    canonPath: null,
    pid: null,
    restarts: 0,
    lastError: null,
    lastExit: null,
    contractVersion: null,
    protocolVersion: null,
    platform: null,
    headSeq: null,
    sessionId: null,
    provider: { configured: false, providerId: null, model: null, transport: null },
    stderrTail: [],
  };
}

function normalizeProviderInfo(
  provider: RuntimeInitializeResult["provider"],
): RuntimeProviderInfo {
  if (provider === undefined || provider.configured !== true) {
    return { configured: false, providerId: null, model: null, transport: null };
  }
  const transport =
    provider.transport === "fake" || provider.transport === "http"
      ? provider.transport
      : null;
  return {
    configured: true,
    providerId: typeof provider.providerId === "string" ? provider.providerId : null,
    model: typeof provider.model === "string" ? provider.model : null,
    transport,
  };
}

function toVioletteError(error: unknown): VioletteError {
  if (isVioletteError(error)) return error;
  return {
    code: "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}

function describe(error: unknown): string {
  if (isVioletteError(error)) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
