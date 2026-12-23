/**
 * Canonical TypeScript client for the Violette ADE Automation API.
 *
 * It speaks only the versioned local IPC protocol. It never imports RuntimeCore
 * or any runtime package and never opens a network listener or TCP connection.
 * Every product action is a request to the Theia backend automation adapter,
 * which in turn drives the real A3 sidecar client.
 */
import * as net from "node:net";
import {
  AUTHENTICATE_METHOD,
  AUTOMATION_API_VERSION,
  AUTOMATION_MAX_FRAME_BYTES,
  AUTOMATION_SUPPORTED_API_VERSIONS,
  isAutomationError,
  isRecord,
  type ArchiveTaskParams,
  type ArchiveTaskResult,
  type ArmNamedFaultParams,
  type AutomationApiVersion,
  type AutomationControlOutcome,
  type AutomationError,
  type AutomationEvent,
  type AutomationHello,
  type AutomationListEventsResult,
  type AutomationProviderStatusResult,
  type AutomationRecentErrorsResult,
  type AutomationRequest,
  type AutomationResponse,
  type AutomationReviewResult,
  type AutomationRunResult,
  type AutomationRuntimeProcessesResult,
  type AutomationServerMessage,
  type AutomationStatusResult,
  type AutomationSubscribeResult,
  type AutomationTaskResult,
  type AutomationUnsubscribeResult,
  type CancelRunParams,
  type CreateTaskParams,
  type CreateTaskResult,
  type DecideToolParams,
  type ExecuteToolParams,
  type GetRecentErrorsParams,
  type GetReviewParams,
  type GetRunParams,
  type GetRuntimeProcessesParams,
  type GetStatusParams,
  type GetTaskParams,
  type ListEventsParams,
  type ListTasksResult,
  type ReconcileToolParams,
  type RestartSidecarParams,
  type StartTaskParams,
  type SubscribeParams,
  type WaitForEventOptions,
} from "./protocol.ts";
import { readCapabilityTokenFile, resolveAutomationPaths } from "./paths.ts";

export class AutomationClientError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(error: AutomationError) {
    super(error.message);
    this.name = "AutomationClientError";
    this.code = error.code;
    this.retryable = error.retryable;
  }

  toJSON(): AutomationError {
    return { code: this.code, message: this.message, retryable: this.retryable };
  }
}

export interface AutomationClientOptions {
  /** Backend state directory (Electron `<userData>/violette` or --state-dir). */
  stateDir?: string;
  /**
   * Test-only explicit token. The CLI never passes a token on argv/env; it
   * reads the token file from the userData automation area.
   */
  token?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  /**
   * Preferred protocol version. Defaults to 1.1 with automatic fallback to
   * 1.0 when a server rejects 1.1. Pass an explicit version to pin it.
   */
  apiVersion?: AutomationApiVersion;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: AutomationClientError) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SubscriptionWaiter {
  predicate: (event: AutomationEvent) => boolean;
  resolve: (event: AutomationEvent) => void;
  reject: (error: AutomationClientError) => void;
  timer: ReturnType<typeof setTimeout> | null;
  signal: AbortSignal | null;
  onAbort: (() => void) | null;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MAX_BUFFERED_SUBSCRIPTION_EVENTS = 2_048;

export interface AutomationSubscribeOptions {
  runId?: string;
  types?: string[];
  taskId?: string;
}

export interface AutomationWaitForEventOptions extends WaitForEventOptions {
  predicate: (event: AutomationEvent) => boolean;
}

/** Event subscription backed by the canonical `subscribe` IPC method. */
export class AutomationSubscription {
  private readonly queue: AutomationEvent[] = [];
  private readonly waiters: SubscriptionWaiter[] = [];
  private failure: AutomationClientError | null = null;
  private closed = false;
  private unsubscribePromise: Promise<void> | null = null;

  constructor(
    private readonly client: AutomationClient,
    readonly subscriptionId: string,
    readonly afterSeq: number,
    readonly latestSeq: number | null,
    readonly projectId: string | null,
    readonly taskId: string | null,
  ) {}

  /** Internal: deliver one sanitized event from the server. */
  deliver(event: AutomationEvent): void {
    if (this.closed) return;
    for (let index = 0; index < this.waiters.length; index += 1) {
      const waiter = this.waiters[index];
      if (waiter === undefined) continue;
      let matches = false;
      try {
        matches = waiter.predicate(event);
      } catch {
        matches = false;
      }
      if (!matches) continue;
      this.waiters.splice(index, 1);
      this.settleWaiter(waiter);
      waiter.resolve(event);
      return;
    }
    if (this.queue.length >= MAX_BUFFERED_SUBSCRIPTION_EVENTS) {
      this.queue.shift();
    }
    this.queue.push(event);
  }

  /** Internal: terminate the subscription with an error. */
  fail(error: AutomationError): void {
    if (this.closed) return;
    this.closed = true;
    const clientError = new AutomationClientError(error);
    this.failure = clientError;
    for (const waiter of this.waiters.splice(0)) {
      this.settleWaiter(waiter);
      waiter.reject(clientError);
    }
  }

  /** Internal: connection ended. */
  end(reason: string = "automation connection closed"): void {
    this.fail({ code: "CONNECTION_FAILED", message: reason, retryable: true });
  }

  /** Wait for the first event after the subscription cursor matching `predicate`. */
  waitFor(predicate: (event: AutomationEvent) => boolean, options: WaitForEventOptions = {}): Promise<AutomationEvent> {
    if (this.failure !== null) return Promise.reject(this.failure);
    if (this.closed) {
      return Promise.reject(
        new AutomationClientError({
          code: "CONNECTION_FAILED",
          message: "event subscription is closed",
          retryable: false,
        }),
      );
    }
    if (options.signal !== undefined && options.signal.aborted) {
      return Promise.reject(abortedError());
    }
    for (let index = 0; index < this.queue.length; index += 1) {
      const event = this.queue[index];
      if (event === undefined) continue;
      let matches = false;
      try {
        matches = predicate(event);
      } catch {
        matches = false;
      }
      if (!matches) continue;
      this.queue.splice(index, 1);
      if (options.signal !== undefined) {
        // Already aborted is checked before matching only for future waits.
      }
      return Promise.resolve(event);
    }
    const timeoutMs = options.timeoutMs;
    return new Promise<AutomationEvent>((resolve, reject) => {
      const waiter: SubscriptionWaiter = {
        predicate,
        resolve,
        reject,
        timer: null,
        signal: options.signal ?? null,
        onAbort: null,
      };
      if (timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          this.removeWaiter(waiter);
          reject(
            new AutomationClientError({
              code: "TIMEOUT",
              message: "timed out waiting for automation event",
              retryable: false,
            }),
          );
        }, Math.max(0, timeoutMs));
      }
      if (options.signal !== undefined) {
        const signal = options.signal;
        waiter.onAbort = () => {
          this.removeWaiter(waiter);
          reject(abortedError());
        };
        if (signal.aborted) {
          waiter.onAbort();
          return;
        }
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<AutomationEvent> {
    for (;;) {
      if (this.failure !== null) throw this.failure;
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.closed) return;
      // Waiting for the next event without a fixed poll interval.
      try {
        yield await this.waitFor(() => true);
      } catch (error) {
        if (this.closed) return;
        throw error;
      }
    }
  }

  async unsubscribe(): Promise<void> {
    if (this.unsubscribePromise !== null) return this.unsubscribePromise;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      this.settleWaiter(waiter);
      waiter.reject(
        new AutomationClientError({
          code: "CONNECTION_FAILED",
          message: "event subscription closed",
          retryable: false,
        }),
      );
    }
    this.unsubscribePromise = this.client
      .unsubscribe(this.subscriptionId)
      .then(() => undefined)
      .catch(() => undefined);
    return this.unsubscribePromise;
  }

  private removeWaiter(waiter: SubscriptionWaiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index >= 0) this.waiters.splice(index, 1);
    this.settleWaiter(waiter);
  }

  private settleWaiter(waiter: SubscriptionWaiter): void {
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.signal !== null && waiter.onAbort !== null) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.onAbort = null;
    }
  }
}

function abortedError(): AutomationClientError {
  return new AutomationClientError({
    code: "ABORTED",
    message: "automation wait was aborted",
    retryable: false,
  });
}

export class AutomationClient {
  hello: AutomationHello;
  profile: AutomationHello["profile"];
  methods: readonly string[];
  /** Protocol version negotiated for this connection. */
  readonly apiVersion: AutomationApiVersion;
  private readonly socket: net.Socket;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly subscriptions = new Map<string, AutomationSubscription>();
  private readonly orphanEvents = new Map<string, AutomationEvent[]>();
  private readonly orphanErrors = new Map<string, AutomationError>();
  private buffer: Buffer = Buffer.alloc(0);
  private nextRequestId = 1;
  private closed = false;
  private readonly requestTimeoutMs: number;

  private constructor(
    socket: net.Socket,
    hello: AutomationHello,
    requestTimeoutMs: number,
    apiVersion: AutomationApiVersion = AUTOMATION_API_VERSION,
  ) {
    this.socket = socket;
    this.hello = hello;
    this.profile = hello.profile;
    this.methods = [...hello.methods];
    this.requestTimeoutMs = requestTimeoutMs;
    this.apiVersion = apiVersion;
    socket.on("data", chunk => this.onData(chunk));
    socket.on("error", () => this.onConnectionClosed("automation IPC connection error"));
    socket.on("close", () => this.onConnectionClosed("automation IPC connection closed"));
  }

  static async connect(options: AutomationClientOptions = {}): Promise<AutomationClient> {
    const paths = resolveAutomationPaths(options.stateDir);
    let token: string;
    if (options.token !== undefined) {
      if (options.token.length === 0) {
        throw new AutomationClientError({
          code: "AUTH_REQUIRED",
          message: "automation capability token is missing",
          retryable: false,
        });
      }
      token = options.token;
    } else {
      const read = readCapabilityTokenFile(paths.tokenFile);
      if (read.status === "missing") {
        throw new AutomationClientError({
          code: "AUTH_REQUIRED",
          message: "automation is disabled or its capability token is missing for this state directory",
          retryable: false,
        });
      }
      if (read.status === "invalid") {
        throw new AutomationClientError({
          code: "AUTH_FAILED",
          message: "automation capability token is invalid",
          retryable: false,
        });
      }
      token = read.token;
    }
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    // Additive version negotiation: try the preferred/latest version first,
    // then fall back to 1.0 when the server rejects the request version.
    const versions: AutomationApiVersion[] =
      options.apiVersion !== undefined
        ? [options.apiVersion]
        : ["1.1", "1.0"];
    let lastError: unknown = null;
    for (let index = 0; index < versions.length; index += 1) {
      const version = versions[index]!;
      const socket = await connectLocal(paths.endpoint, connectTimeoutMs);
      const client = new AutomationClient(
        socket,
        {
          apiVersion: version,
          supportedVersions: [...AUTOMATION_SUPPORTED_API_VERSIONS],
          transport: "named-pipe",
          adapter: "",
          profile: "read-only",
          build: { e2e: false },
          methods: [],
          server: { pid: 0, bootId: null, startedAt: "" },
        },
        requestTimeoutMs,
        version,
      );
      try {
        const hello = await client.authenticate(token);
        client.hello = hello;
        client.profile = hello.profile;
        client.methods = [...hello.methods];
        return client;
      } catch (error) {
        client.close();
        lastError = error;
        if (
          error instanceof AutomationClientError &&
          error.code === "API_VERSION_UNSUPPORTED" &&
          index < versions.length - 1
        ) {
          continue;
        }
        throw error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new AutomationClientError({
          code: "API_VERSION_UNSUPPORTED",
          message: "automation server does not support a compatible API version",
          retryable: false,
        });
  }

  private async authenticate(token: string): Promise<AutomationHello> {
    const result = await this.call<AutomationHello>(AUTHENTICATE_METHOD, { token });
    if (
      !isRecord(result) ||
      result["apiVersion"] !== this.apiVersion ||
      (result["profile"] !== "read-only" && result["profile"] !== "e2e") ||
      !Array.isArray(result["methods"])
    ) {
      throw new AutomationClientError({
        code: "API_VERSION_UNSUPPORTED",
        message: "automation server returned an invalid hello",
        retryable: false,
      });
    }
    return result as unknown as AutomationHello;
  }

  get stateDirInfo(): { profile: AutomationHello["profile"]; methods: readonly string[] } {
    return { profile: this.profile, methods: this.methods };
  }

  async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.closed) {
      throw new AutomationClientError({
        code: "CONNECTION_FAILED",
        message: "automation client is closed",
        retryable: true,
      });
    }
    const id = `req-${this.nextRequestId}`;
    this.nextRequestId += 1;
    const request: AutomationRequest = {
      v: this.apiVersion,
      id,
      method,
      params: params ?? {},
    };
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new AutomationClientError({
            code: "TIMEOUT",
            message: `automation request '${method}' timed out`,
            retryable: true,
          }),
        );
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        method,
        resolve: value => resolve(value as T),
        reject,
        timer,
      });
    });
    try {
      this.socket.write(`${JSON.stringify(request)}\n`);
    } catch {
      const pending = this.pending.get(id);
      if (pending !== undefined) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
      }
      throw new AutomationClientError({
        code: "CONNECTION_FAILED",
        message: "automation IPC write failed",
        retryable: true,
      });
    }
    return promise;
  }

  getStatus(params: GetStatusParams = {}): Promise<AutomationStatusResult> {
    return this.call<AutomationStatusResult>("getStatus", { ...params });
  }

  listTasks(): Promise<ListTasksResult> {
    return this.call<ListTasksResult>("listTasks", {});
  }

  createTask(params: CreateTaskParams | string): Promise<CreateTaskResult> {
    const body: CreateTaskParams =
      typeof params === "string" ? { title: params } : { ...params };
    return this.call<CreateTaskResult>("createTask", { ...body });
  }

  archiveTask(taskIdOrParams: string | ArchiveTaskParams): Promise<ArchiveTaskResult> {
    const body: ArchiveTaskParams =
      typeof taskIdOrParams === "string" ? { taskId: taskIdOrParams } : { ...taskIdOrParams };
    return this.call<ArchiveTaskResult>("archiveTask", { ...body });
  }

  getProviderStatus(): Promise<AutomationProviderStatusResult> {
    return this.call<AutomationProviderStatusResult>("getProviderStatus");
  }

  getTask(params: GetTaskParams = {}): Promise<AutomationTaskResult> {
    return this.call<AutomationTaskResult>("getTask", { ...params });
  }

  getRun(
    runIdOrParams: string | GetRunParams,
    options: { eventLimit?: number } = {},
  ): Promise<AutomationRunResult> {
    const params: Record<string, unknown> =
      typeof runIdOrParams === "string"
        ? { runId: runIdOrParams, ...options }
        : { ...runIdOrParams };
    return this.call<AutomationRunResult>("getRun", params);
  }

  listEvents(
    afterSeqOrParams?: number | ListEventsParams,
    options: Omit<ListEventsParams, "afterSeq"> = {},
  ): Promise<AutomationListEventsResult> {
    const params: Record<string, unknown> =
      typeof afterSeqOrParams === "object" && afterSeqOrParams !== null
        ? { ...afterSeqOrParams }
        : {
            ...(afterSeqOrParams === undefined ? {} : { afterSeq: afterSeqOrParams }),
            ...options,
          };
    return this.call<AutomationListEventsResult>("listEvents", params);
  }

  async subscribe(
    afterSeq: number | SubscribeParams,
    options: AutomationSubscribeOptions = {},
  ): Promise<AutomationSubscription> {
    const params: Record<string, unknown> =
      typeof afterSeq === "number"
        ? {
            afterSeq,
            ...(options.runId === undefined ? {} : { runId: options.runId }),
            ...(options.types === undefined ? {} : { types: options.types }),
            ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
          }
        : { ...afterSeq };
    const result = await this.call<AutomationSubscribeResult>("subscribe", params);
    if (
      !isRecord(result) ||
      typeof result["subscriptionId"] !== "string" ||
      typeof result["afterSeq"] !== "number"
    ) {
      throw new AutomationClientError({
        code: "INTERNAL_ERROR",
        message: "automation server returned an invalid subscription",
        retryable: false,
      });
    }
    const subscription = new AutomationSubscription(
      this,
      result["subscriptionId"],
      result["afterSeq"],
      typeof result["latestSeq"] === "number" ? result["latestSeq"] : null,
      typeof result["projectId"] === "string" ? result["projectId"] : null,
      typeof result["taskId"] === "string" ? result["taskId"] : null,
    );
    this.subscriptions.set(subscription.subscriptionId, subscription);
    const orphans = this.orphanEvents.get(subscription.subscriptionId);
    if (orphans !== undefined) {
      this.orphanEvents.delete(subscription.subscriptionId);
      for (const event of orphans) subscription.deliver(event);
    }
    const orphanError = this.orphanErrors.get(subscription.subscriptionId);
    if (orphanError !== undefined) {
      this.orphanErrors.delete(subscription.subscriptionId);
      subscription.fail(orphanError);
    }
    return subscription;
  }

  unsubscribe(subscriptionId: string): Promise<AutomationUnsubscribeResult> {
    this.subscriptions.get(subscriptionId)?.end("event subscription closed");
    this.subscriptions.delete(subscriptionId);
    return this.call<AutomationUnsubscribeResult>("unsubscribe", { subscriptionId });
  }

  getReview(
    toolCallIdOrParams: string | GetReviewParams,
    options: { includeContent?: boolean; taskId?: string } = {},
  ): Promise<AutomationReviewResult> {
    const params: Record<string, unknown> =
      typeof toolCallIdOrParams === "string"
        ? { toolCallId: toolCallIdOrParams, ...options }
        : { ...toolCallIdOrParams };
    return this.call<AutomationReviewResult>("getReview", params);
  }

  getRuntimeProcesses(
    params: GetRuntimeProcessesParams = {},
  ): Promise<AutomationRuntimeProcessesResult> {
    return this.call<AutomationRuntimeProcessesResult>("getRuntimeProcesses", { ...params });
  }

  getRecentErrors(
    limitOrOptions?: number | GetRecentErrorsParams,
  ): Promise<AutomationRecentErrorsResult> {
    const params: Record<string, unknown> =
      typeof limitOrOptions === "number"
        ? { limit: limitOrOptions }
        : typeof limitOrOptions === "object" && limitOrOptions !== null
          ? { ...limitOrOptions }
          : {};
    return this.call<AutomationRecentErrorsResult>("getRecentErrors", params);
  }

  /**
   * Wait deterministically for the first matching event after `afterSeq`.
   * Uses the server-pushed subscription; there is no polling or fixed sleep.
   * When `afterSeq` is omitted the current task head is captured first, so
   * events committed between the capture and subscribe are replayed, not lost.
   */
  async waitForEvent(options: AutomationWaitForEventOptions): Promise<AutomationEvent> {
    if (options.signal !== undefined && options.signal.aborted) throw abortedError();
    let afterSeq = options.afterSeq;
    if (afterSeq === undefined) {
      const status = await this.getStatus(
        options.taskId === undefined ? {} : { taskId: options.taskId },
      );
      afterSeq = status.task?.lastSeq ?? -1;
    }
    const subscription = await this.subscribe({
      afterSeq,
      ...(options.runId === undefined ? {} : { runId: options.runId }),
      ...(options.types === undefined ? {} : { types: options.types }),
      ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    });
    try {
      return await subscription.waitFor(options.predicate, {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } finally {
      await subscription.unsubscribe().catch(() => undefined);
    }
  }

  // ------------------------------------------------------ E2E control API

  startTask(params: StartTaskParams): Promise<AutomationControlOutcome> {
    return this.call<AutomationControlOutcome>("startTask", { ...params });
  }

  cancelRun(params: CancelRunParams = {}): Promise<AutomationControlOutcome> {
    return this.call<AutomationControlOutcome>("cancelRun", { ...params });
  }

  decideTool(params: DecideToolParams): Promise<AutomationControlOutcome> {
    return this.call<AutomationControlOutcome>("decideTool", { ...params });
  }

  executeTool(params: ExecuteToolParams): Promise<AutomationControlOutcome> {
    return this.call<AutomationControlOutcome>("executeTool", { ...params });
  }

  reconcileTool(params: ReconcileToolParams): Promise<AutomationControlOutcome> {
    return this.call<AutomationControlOutcome>("reconcileTool", { ...params });
  }

  restartBackend(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("restartBackend", {});
  }

  restartSidecar(params: RestartSidecarParams = {}): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("restartSidecar", { ...params });
  }

  armNamedFault(params: ArmNamedFaultParams): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("armNamedFault", { ...params });
  }

  close(): void {
    const wasClosed = this.closed;
    this.onConnectionClosed("automation client closed");
    if (!wasClosed) {
      try {
        this.socket.end();
      } catch {
        // Already ended.
      }
    }
    try {
      this.socket.destroy();
    } catch {
      // Already closed.
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline === -1) {
        if (this.buffer.length > AUTOMATION_MAX_FRAME_BYTES) {
          this.close();
        }
        return;
      }
      const lineBytes = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      const line = lineBytes.toString("utf8").replace(/\r$/, "");
      if (line.trim().length === 0) continue;
      this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.onConnectionClosed("automation server sent malformed JSON");
      return;
    }
    if (!isRecord(parsed)) return;
    const version = parsed["v"];
    if (
      typeof version !== "string" ||
      !(AUTOMATION_SUPPORTED_API_VERSIONS as readonly string[]).includes(version)
    ) {
      return;
    }
    const record = parsed;
    if (
      record["type"] === "event" &&
      typeof record["subscriptionId"] === "string" &&
      isRecord(record["event"])
    ) {
      const subscriptionId = record["subscriptionId"];
      const subscription = this.subscriptions.get(subscriptionId);
      const event = record["event"] as unknown as AutomationEvent;
      if (subscription !== undefined) {
        subscription.deliver(event);
      } else {
        const list = this.orphanEvents.get(subscriptionId) ?? [];
        if (list.length >= MAX_BUFFERED_SUBSCRIPTION_EVENTS) list.shift();
        list.push(event);
        this.orphanEvents.set(subscriptionId, list);
      }
      return;
    }
    if (record["type"] === "subscription.error" && typeof record["subscriptionId"] === "string") {
      const subscriptionId = record["subscriptionId"];
      const rawError = record["error"];
      const error: AutomationError = isAutomationError(rawError)
        ? rawError
        : { code: "INTERNAL_ERROR", message: "automation subscription error", retryable: false };
      const subscription = this.subscriptions.get(subscriptionId);
      if (subscription !== undefined) {
        subscription.fail(error);
      } else {
        this.orphanErrors.set(subscriptionId, error);
      }
      return;
    }
    if (typeof record["id"] !== "string" || typeof record["ok"] !== "boolean") return;
    const responseId = record["id"];
    const response = record as unknown as AutomationResponse;
    const pending = this.pending.get(responseId);
    if (pending === undefined) return;
    this.pending.delete(responseId);
    clearTimeout(pending.timer);
    if (response.ok === true) {
      pending.resolve(response.result);
    } else {
      const error = isAutomationError(response.error)
        ? response.error
        : { code: "INTERNAL_ERROR", message: "automation server returned an invalid error", retryable: false };
      pending.reject(new AutomationClientError(error));
    }
  }

  private onConnectionClosed(message: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new AutomationClientError({
          code: "CONNECTION_FAILED",
          message,
          retryable: true,
        }),
      );
    }
    this.pending.clear();
    for (const subscription of this.subscriptions.values()) {
      subscription.end(message);
    }
    this.subscriptions.clear();
  }
}

function connectLocal(endpoint: string, timeoutMs: number): Promise<net.Socket> {
  if (process.platform === "win32") {
    if (!endpoint.startsWith("\\\\.\\pipe\\")) {
      return Promise.reject(
        new AutomationClientError({
          code: "AUTOMATION_UNAVAILABLE",
          message: "automation endpoint is not a local named pipe",
          retryable: false,
        }),
      );
    }
  }
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection(endpoint);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(
        new AutomationClientError({
          code: "AUTOMATION_UNAVAILABLE",
          message: "automation is not available for this state directory",
          retryable: true,
        }),
      );
    }, Math.max(1, timeoutMs));
    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const code = (error as NodeJS.ErrnoException).code;
      reject(
        new AutomationClientError({
          code:
            code === "ENOENT" || code === "ECONNREFUSED" || code === "EACCES"
              ? "AUTOMATION_UNAVAILABLE"
              : "CONNECTION_FAILED",
          message:
            code === "ENOENT"
              ? "automation is not running for this state directory"
              : "could not connect to the automation endpoint",
          retryable: true,
        }),
      );
      socket.destroy();
    });
  });
}
