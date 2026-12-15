/**
 * Runtime host: process supervision + the single durable subscription.
 *
 * Responsibilities:
 *  - resolve and spawn the A3/A4 sidecar entry point (via the one SDK adapter);
 *  - initialize the frozen protocol, subscribe from the last applied seq, and
 *    fan durable events/stream frames out to Theia connection sessions;
 *  - build command envelopes (the shell is allowed to create commands, never
 *    durable events) and map typed runtime errors back to the UI;
 *  - restart a dead sidecar with bounded backoff and resubscribe through the
 *    real runtime path. No page reload, no seq allocation.
 *
 * It never appends a Canon row, never mutates an event and never renumbers seq.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CONTRACT_VERSION,
  isNovaError,
  type CommandEnvelope,
  type CommandPayloads,
  type CommandType,
  type EventEnvelope,
  type NovaError,
  type StreamFrame,
} from "../../common/contracts";
import type {
  Backlog,
  CommandOutcome,
  ProjectInfo,
  RuntimeConnectionInfo,
} from "../../common/rpc";
import { TaskStore, type TaskSnapshot } from "../../common/view-model";
import {
  createRuntimeClientSdk,
  type RuntimeClientSdk,
  type RuntimeInitializeResult,
} from "./client-sdk-adapter";

export interface RuntimeHostOptions {
  project: ProjectInfo;
  sidecarPath?: string;
  stateDir?: string;
  restartDelayMs?: number;
  maxRestartDelayMs?: number;
  maxRestartAttempts?: number;
}

export interface RuntimeHostListener {
  onEvent(event: EventEnvelope): void;
  onStream(frame: StreamFrame): void;
  onConnection(info: RuntimeConnectionInfo): void;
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
  protected readonly sidecarPathOverride: string | undefined;

  constructor(options: RuntimeHostOptions) {
    this.project = options.project;
    this.store = new TaskStore(options.project.projectId, options.project.taskId);
    this.restartDelayMs = options.restartDelayMs ?? 750;
    this.maxRestartDelayMs = options.maxRestartDelayMs ?? 10_000;
    this.maxRestartAttempts = options.maxRestartAttempts ?? 10;
    this.stateDir = options.stateDir ?? defaultStateDir();
    this.sidecarPathOverride = options.sidecarPath;
  }

  get connectionInfo(): RuntimeConnectionInfo {
    return { ...this.connection, stderrTail: [...this.connection.stderrTail] };
  }

  async start(): Promise<void> {
    if (this.startPromise !== null) return this.startPromise;
    if (this.client !== null) {
      if (this.connection.status === "ready") return;
      this.client.kill("superseded-start");
      this.client = null;
    }
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  protected async doStart(): Promise<void> {
    this.stopping = false;
    this.clearRestartTimer();
    const sidecarPath = this.resolveSidecarPath();
    if (sidecarPath === null) {
      this.setConnection({
        ...this.connection,
        status: "failed",
        sidecarPath: null,
        lastError:
          "No runtime sidecar was found. Package A3/A4 at resources/runtime/novaade-runtime.js " +
          "or set NOVAADE_RUNTIME_SIDECAR to its absolute path.",
      });
      throw new Error(this.connection.lastError ?? "runtime sidecar not found");
    }
    this.setConnection({
      ...this.connection,
      status: "starting",
      sidecarPath,
      lastError: null,
    });

    let client: RuntimeClientSdk;
    try {
      client = createRuntimeClientSdk({
        sidecarPath,
        projectRoot: this.project.root,
        projectId: this.project.projectId,
        taskId: this.project.taskId,
        branchId: this.project.branchId,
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
        } satisfies NovaError;
      }
      this.initializeResult = initialized;
      this.connection = {
        ...this.connection,
        contractVersion: initialized.contractVersion,
        protocolVersion: initialized.protocolVersion,
        headSeq: initialized.headSeq,
        sessionId: initialized.sessionId,
        pid: client.pid,
        lastError: null,
      };
    } catch (error) {
      this.setConnection({
        ...this.connection,
        status: "failed",
        lastError: describe(error),
        pid: client.pid,
      });
      client.kill("initialize-failed");
      throw error;
    }

    if (this.broadcastSeq < this.store.snapshot().lastSeq) {
      // An existing in-process store (sidecar restart) keeps its cursor; the
      // subscription resumes after the last applied seq.
    }

    if (this.stopping) {
      client.kill("stopped-before-subscribe");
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

  protected onSubscriptionFailure(error: NovaError): void {
    if (this.stopping) return;
    this.setConnection({
      ...this.connection,
      status: "failed",
      lastError: `${error.code}: ${error.message}`,
    });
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
    if (error.code === "BACKPRESSURE") {
      void this.resubscribeAfterFailure(error);
      return;
    }
    // Any other subscription failure means the live subscription is dead.
    this.client?.kill("subscription-failed");
  }

  protected async resubscribeAfterFailure(error: NovaError): Promise<void> {
    if (this.stopping || this.client === null) return;
    if (error.code !== "BACKPRESSURE") return;
    await delay(250);
    if (this.stopping || this.client === null) return;
    try {
      await this.openSubscription(this.client);
      this.setConnection({ ...this.connection, status: "ready", lastError: null });
    } catch (failure) {
      this.setConnection({
        ...this.connection,
        status: "failed",
        lastError: describe(failure),
      });
      this.client?.kill("resubscribe-failed");
    }
  }

  protected onClientExit(
    client: RuntimeClientSdk,
    exit: { code: number | null; signal: string | null },
  ): void {
    if (this.client !== client) return;
    this.client = null;
    this.subscriptionId = null;
    this.setConnection({
      ...this.connection,
      status: this.stopping ? "stopped" : "restarting",
      pid: null,
      lastExit: {
        code: exit.code,
        signal: exit.signal,
        at: new Date().toISOString(),
      },
      stderrTail: client.stderrTail(),
    });
    if (this.stopping) return;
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
        this.setConnection({
          ...this.connection,
          status: "restarting",
          lastError: describe(error),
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
    if (client !== null) {
      try {
        await client.shutdown();
      } finally {
        client.kill("host-stop");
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
    const envelope: CommandEnvelope = {
      schemaVersion: CONTRACT_VERSION,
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
        error: toNovaError(error),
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

  protected resolveSidecarPath(): string | null {
    if (this.sidecarPathOverride) {
      return path.isAbsolute(this.sidecarPathOverride)
        ? path.resolve(this.sidecarPathOverride)
        : null;
    }
    const candidates: string[] = [];
    const env = process.env.NOVAADE_RUNTIME_SIDECAR;
    // An explicit override must be absolute. Resolving it against the current
    // working directory would make a packaged launch from an attacker-chosen
    // directory execute attacker-supplied JavaScript.
    if (env && path.isAbsolute(env)) candidates.push(path.resolve(env));
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resources) candidates.push(path.join(resources, "runtime", "novaade-runtime.js"));
    candidates.push(
      path.join(path.dirname(process.execPath), "resources", "runtime", "novaade-runtime.js"),
    );
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
  }
}

export function defaultStateDir(): string {
  return (
    process.env.NOVAADE_STATE_DIR ??
    path.join(os.homedir(), ".novaade", "ade")
  );
}

export function emptyConnection(): RuntimeConnectionInfo {
  return {
    status: "not-started",
    sidecarPath: null,
    pid: null,
    restarts: 0,
    lastError: null,
    lastExit: null,
    contractVersion: null,
    protocolVersion: null,
    headSeq: null,
    sessionId: null,
    stderrTail: [],
  };
}

function toNovaError(error: unknown): NovaError {
  if (isNovaError(error)) return error;
  return {
    code: "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}

function describe(error: unknown): string {
  if (isNovaError(error)) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
