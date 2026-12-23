/**
 * Local IPC server for the Automation API.
 *
 * Transport: Windows named pipe derived from the app userData state directory
 * (Unix domain socket fallback outside Windows). No TCP listener is created.
 * Auth: one high-entropy capability token per connection, timing-safe
 * comparison, never logged or echoed. Profile enforcement happens here: a
 * read-only profile only ever registers the read-only method table and rejects
 * every other method with METHOD_FORBIDDEN. E2E control methods exist only
 * when the caller supplied both a build-time E2E build and a runtime-gated
 * control binding.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import {
  AUTHENTICATE_METHOD,
  AUTOMATION_API_VERSION,
  AUTOMATION_API_VERSION_1_1,
  AUTOMATION_SUPPORTED_API_VERSIONS,
  AUTOMATION_MAX_FRAME_BYTES,
  AUTOMATION_MAX_SUBSCRIBER_BACKLOG_BYTES,
  AUTOMATION_TRANSPORT_KIND,
  READ_ONLY_METHODS,
  automationError,
  isRecord,
  type AutomationApiVersion,
  type AutomationEndpointRecord,
  type AutomationError,
  type AutomationEvent,
  type AutomationHello,
  type AutomationProfile,
  type AutomationRequest,
  type AutomationResponse,
  type AutomationServerMessage,
  type AutomationSubscribeResult,
  type AutomationUnsubscribeResult,
} from "../protocol.ts";
import {
  ensureCapabilityToken,
  removeEndpointRecord,
  resolveAutomationPaths,
  writeEndpointRecord,
  type AutomationPaths,
} from "../paths.ts";
import { redactText, sanitizeEvent } from "../sanitize.ts";
import type {
  AutomationControlBinding,
  AutomationControlHandler,
  AutomationHandlerContext,
  AutomationServerOptions,
} from "./backend.ts";
import {
  createReadOnlyHandlers,
  optionalInteger,
  optionalString,
  optionalStringArray,
} from "./read-only.ts";
import {
  optionalTaskId,
  sanitizeTaskSummary,
  snapshotTaskId,
} from "./tasks.ts";

export class AutomationStartupError extends Error {
  constructor(
    readonly code: AutomationError["code"],
    message: string,
  ) {
    super(message);
    this.name = "AutomationStartupError";
  }
}

export interface AutomationServerInfo {
  endpoint: string;
  stateDir: string;
  profile: AutomationProfile;
  adapter: string;
  build: { e2e: boolean };
  methods: readonly string[];
  pid: number;
  tokenCreated: boolean;
}

interface ConnectionState {
  socket: net.Socket;
  authenticated: boolean;
  closed: boolean;
  buffer: Buffer;
  subscriptions: Set<string>;
  /** Negotiated protocol version for this connection. */
  version: AutomationApiVersion;
}

interface SubscriptionState {
  id: string;
  connection: ConnectionState;
  runId: string | null;
  types: string[] | null;
  lastSentSeq: number;
  version: AutomationApiVersion;
  /** Exactly one task per subscription; branch-local seq only. */
  targetTaskId: string | null;
}

function timingSafeTokenEquals(expected: string, provided: string): boolean {
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

function jsonLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

export class AutomationIpcServer {
  protected readonly options: AutomationServerOptions;
  protected readonly paths: AutomationPaths;
  protected readonly startedAt: string;
  protected readonly token: string;
  protected readonly methods: string[];
  protected readonly activeControl: AutomationControlBinding | null;
  protected readonly readOnlyHandlers: Record<
    string,
    (params: Record<string, unknown>) => unknown | Promise<unknown>
  >;
  protected readonly connections = new Map<net.Socket, ConnectionState>();
  protected readonly subscriptions = new Map<string, SubscriptionState>();
  protected server: net.Server | null = null;
  protected unsubscribeEvents: (() => void) | null = null;
  protected running = false;
  protected bootId: string | null = null;

  constructor(options: AutomationServerOptions) {
    this.options = options;
    this.paths = resolveAutomationPaths(options.stateDir);
    this.startedAt = new Date(options.now?.() ?? Date.now()).toISOString();
    if (options.adapter.length === 0) {
      throw new AutomationStartupError(
        "AUTOMATION_DISABLED",
        "automation adapter marker is empty",
      );
    }
    if (options.profile === "e2e") {
      if (options.build.e2e !== true) {
        throw new AutomationStartupError(
          "AUTOMATION_DISABLED",
          "E2E automation control requires a designated E2E build",
        );
      }
      if (options.control === null || options.control === undefined) {
        throw new AutomationStartupError(
          "AUTOMATION_DISABLED",
          "E2E automation control requires an explicitly gated control adapter",
        );
      }
    }
    this.activeControl =
      options.profile === "e2e" && options.build.e2e === true
        ? options.control ?? null
        : null;
    const controlMethods =
      this.activeControl === null ? [] : Object.keys(this.activeControl.methods);
    const taskMethods: string[] = [];
    if (
      options.profile === "e2e" &&
      options.backend.tasks !== undefined
    ) {
      if (options.backend.tasks.createTask !== undefined) taskMethods.push("createTask");
      if (options.backend.tasks.archiveTask !== undefined) taskMethods.push("archiveTask");
    }
    this.methods = [...READ_ONLY_METHODS, ...taskMethods, ...controlMethods];
    const snapshot = options.backend.snapshot();
    if (isRecord(snapshot)) {
      const backend = isRecord(snapshot.backend) ? snapshot.backend : null;
      const bootId = backend?.["backendBootId"];
      this.bootId = typeof bootId === "string" ? bootId : null;
    }
    this.token = ensureCapabilityToken(this.paths);
    this.readOnlyHandlers = createReadOnlyHandlers({
      adapter: options.adapter,
      profile: options.profile,
      build: options.build,
      methods: this.methods,
      serverPid: process.pid,
      bootId: this.bootId,
      startedAt: this.startedAt,
      secrets: [this.token],
      backend: options.backend,
      snapshot: (taskId?: string) => options.backend.snapshot(taskId),
    });
  }

  get endpoint(): string {
    return this.paths.endpoint;
  }

  get profile(): AutomationProfile {
    return this.options.profile;
  }

  info(): AutomationServerInfo {
    return {
      endpoint: this.paths.endpoint,
      stateDir: this.paths.stateDir,
      profile: this.options.profile,
      adapter: this.options.adapter,
      build: { ...this.options.build },
      methods: [...this.methods],
      pid: process.pid,
      tokenCreated: true,
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.unsubscribeEvents = this.options.backend.onDurableEvent((event, taskId) =>
      this.onDurableEvent(event, taskId),
    );
    const server = net.createServer(socket => this.onConnection(socket));
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off("listening", onListening);
          reject(
            new AutomationStartupError(
              "AUTOMATION_UNAVAILABLE",
              `automation endpoint could not listen: ${redactText(error.message, [this.token], 256)}`,
            ),
          );
        };
        const onListening = (): void => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        if (process.platform !== "win32") {
          try {
            fs.rmSync(this.paths.endpoint, { force: true });
          } catch {
            // A stale socket path is not fatal; listen will report a real error.
          }
        }
        server.listen(this.paths.endpoint);
      });
    } catch (error) {
      this.server = null;
      this.unsubscribeEvents?.();
      this.unsubscribeEvents = null;
      try {
        server.close();
      } catch {
        // Not listening.
      }
      throw error;
    }
    server.on("error", error => {
      this.options.log?.(
        `[violette-automation] server error: ${redactText(error.message, [this.token], 256)}`,
      );
    });
    this.running = true;
    const record: Omit<
      AutomationEndpointRecord,
      "apiVersion" | "transport" | "endpoint" | "stateDir"
    > = {
      profile: this.options.profile,
      build: { ...this.options.build },
      adapter: this.options.adapter,
      pid: process.pid,
      startedAt: this.startedAt,
    };
    writeEndpointRecord(this.paths, record);
    this.options.log?.(
      `[violette-automation] started profile=${this.options.profile} pid=${process.pid}`,
    );
  }

  async stop(): Promise<void> {
    if (!this.running && this.server === null) return;
    this.running = false;
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    removeEndpointRecord(this.paths, process.pid);
    for (const subscription of this.subscriptions.values()) {
      subscription.connection.subscriptions.delete(subscription.id);
    }
    this.subscriptions.clear();
    for (const state of this.connections.values()) {
      state.closed = true;
      try {
        state.socket.destroy();
      } catch {
        // Already closed.
      }
    }
    this.connections.clear();
    const server = this.server;
    this.server = null;
    if (server !== null) {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
      });
    }
    if (process.platform !== "win32") {
      try {
        fs.rmSync(this.paths.endpoint, { force: true });
      } catch {
        // Best effort cleanup of a socket file.
      }
    }
  }

  protected onConnection(socket: net.Socket): void {
    const state: ConnectionState = {
      socket,
      authenticated: false,
      closed: false,
      buffer: Buffer.alloc(0),
      subscriptions: new Set(),
      version: AUTOMATION_API_VERSION,
    };
    this.connections.set(socket, state);
    socket.on("data", chunk => this.onData(state, chunk));
    socket.on("error", () => this.cleanupConnection(state));
    socket.on("close", () => this.cleanupConnection(state));
  }

  protected cleanupConnection(state: ConnectionState): void {
    if (state.closed && !this.connections.has(state.socket)) return;
    state.closed = true;
    this.connections.delete(state.socket);
    for (const subscriptionId of [...state.subscriptions]) {
      this.subscriptions.delete(subscriptionId);
    }
    state.subscriptions.clear();
  }

  protected onData(state: ConnectionState, chunk: Buffer): void {
    if (state.closed) return;
    state.buffer = state.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([state.buffer, chunk]);
    for (;;) {
      const newline = state.buffer.indexOf(0x0a);
      if (newline === -1) {
        if (state.buffer.length > AUTOMATION_MAX_FRAME_BYTES) {
          this.sendError(state, null, automationError("MESSAGE_TOO_LARGE", "automation frame exceeds the maximum size"));
          this.closeSocket(state);
        }
        return;
      }
      if (newline > AUTOMATION_MAX_FRAME_BYTES) {
        this.sendError(state, null, automationError("MESSAGE_TOO_LARGE", "automation frame exceeds the maximum size"));
        this.closeSocket(state);
        return;
      }
      const lineBytes = state.buffer.subarray(0, newline);
      state.buffer = state.buffer.subarray(newline + 1);
      const line = lineBytes.toString("utf8").replace(/\r$/, "");
      if (line.trim().length === 0) continue;
      this.handleLine(state, line);
      if (state.closed) return;
    }
  }

  protected handleLine(state: ConnectionState, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.sendError(state, null, automationError("MESSAGE_INVALID", "automation frame is not valid JSON"));
      this.closeSocket(state);
      return;
    }
    if (!isRecord(parsed)) {
      this.sendError(state, null, automationError("MESSAGE_INVALID", "automation frame must be an object"));
      this.closeSocket(state);
      return;
    }
    const versionValue = parsed["v"];
    const idValue = parsed["id"];
    const id = typeof idValue === "string" && idValue.length > 0 && idValue.length <= 128 ? idValue : null;
    if (
      typeof versionValue !== "string" ||
      !(AUTOMATION_SUPPORTED_API_VERSIONS as readonly string[]).includes(versionValue)
    ) {
      this.sendError(
        state,
        id,
        automationError(
          "API_VERSION_UNSUPPORTED",
          `automation API version must be one of '${AUTOMATION_SUPPORTED_API_VERSIONS.join("', '")}'`,
        ),
      );
      this.closeSocket(state);
      return;
    }
    const version = versionValue as AutomationApiVersion;
    state.version = version;
    if (id === null) {
      this.sendError(state, null, automationError("MESSAGE_INVALID", "automation request id is required"));
      this.closeSocket(state);
      return;
    }
    const method = parsed["method"];
    const paramsRaw = parsed["params"];
    if (typeof method !== "string" || method.length === 0 || method.length > 128) {
      this.sendError(state, id, automationError("MESSAGE_INVALID", "automation method name is required"));
      return;
    }
    if (paramsRaw !== undefined && !isRecord(paramsRaw)) {
      this.sendError(state, id, automationError("MESSAGE_INVALID", "automation params must be an object"));
      return;
    }
    const request: AutomationRequest = {
      v: version,
      id,
      method,
      params: isRecord(paramsRaw) ? paramsRaw : {},
    };
    if (method === AUTHENTICATE_METHOD) {
      this.handleAuthenticate(state, request);
      return;
    }
    if (!state.authenticated) {
      this.sendError(state, id, automationError("AUTH_REQUIRED", "automation authentication is required"));
      this.closeSocket(state);
      return;
    }
    this.dispatch(state, request);
  }

  protected handleAuthenticate(state: ConnectionState, request: AutomationRequest): void {
    if (state.authenticated) {
      this.sendError(
        state,
        request.id,
        automationError("METHOD_FORBIDDEN", "the connection is already authenticated"),
      );
      return;
    }
    const provided = request.params?.["token"];
    if (typeof provided !== "string" || provided.length === 0) {
      this.sendError(state, request.id, automationError("AUTH_REQUIRED", "automation authentication is required"));
      this.closeSocket(state);
      return;
    }
    if (!timingSafeTokenEquals(this.token, provided)) {
      this.sendError(state, request.id, automationError("AUTH_FAILED", "automation authentication failed"));
      this.closeSocket(state);
      return;
    }
    state.authenticated = true;
    const hello: AutomationHello = {
      apiVersion: state.version,
      supportedVersions: [...AUTOMATION_SUPPORTED_API_VERSIONS],
      transport: AUTOMATION_TRANSPORT_KIND,
      adapter: this.options.adapter,
      profile: this.options.profile,
      build: { ...this.options.build },
      methods: [...this.methods],
      server: {
        pid: process.pid,
        bootId: this.bootId,
        startedAt: this.startedAt,
      },
    };
    this.sendResult(state, request.id, hello);
  }

  protected dispatch(state: ConnectionState, request: AutomationRequest): void {
    if (request.method === "subscribe") {
      this.handleSubscribe(state, request);
      return;
    }
    if (request.method === "unsubscribe") {
      this.handleUnsubscribe(state, request);
      return;
    }
    if (request.method === "createTask" || request.method === "archiveTask") {
      this.handleTaskMutation(state, request);
      return;
    }
    const handler = this.readOnlyHandlers[request.method];
    if (handler !== undefined) {
      this.invokeHandler(state, request, handler, null);
      return;
    }
    if (this.activeControl !== null && Object.hasOwn(this.activeControl.methods, request.method)) {
      const control = this.activeControl.methods[request.method];
      if (control !== undefined) {
        this.invokeControl(state, request, control);
        return;
      }
    }
    if (this.options.profile === "read-only") {
      this.sendError(
        state,
        request.id,
        automationError(
          "METHOD_FORBIDDEN",
          "method is not available in the read-only diagnostics profile",
        ),
      );
      return;
    }
    this.sendError(state, request.id, automationError("METHOD_NOT_FOUND", "automation method was not found"));
  }

  protected invokeHandler(
    state: ConnectionState,
    request: AutomationRequest,
    handler: (params: Record<string, unknown>) => unknown | Promise<unknown>,
    afterCallbacks: (() => void)[] | null,
  ): void {
    Promise.resolve()
      .then(() => handler(request.params ?? {}))
      .then(
        result => {
          if (state.closed) return;
          this.sendResult(state, request.id, result);
          if (afterCallbacks !== null) this.runAfterCallbacks(afterCallbacks);
        },
        error => {
          if (state.closed) return;
          this.sendError(state, request.id, this.toWireError(error));
        },
      );
  }

  protected invokeControl(
    state: ConnectionState,
    request: AutomationRequest,
    handler: AutomationControlHandler,
  ): void {
    const afterCallbacks: (() => void)[] = [];
    const context: AutomationHandlerContext = {
      afterRespond: callback => {
        afterCallbacks.push(callback);
      },
    };
    Promise.resolve()
      .then(() => handler(request.params ?? {}, context))
      .then(
        result => {
          if (state.closed) return;
          this.sendResult(state, request.id, result);
          this.runAfterCallbacks(afterCallbacks);
        },
        error => {
          if (state.closed) return;
          this.sendError(state, request.id, this.toWireError(error));
        },
      );
  }

  protected runAfterCallbacks(callbacks: readonly (() => void)[]): void {
    for (const callback of callbacks) {
      try {
        callback();
      } catch (error) {
        this.options.log?.(
          `[violette-automation] after-respond callback failed: ${redactText(
            error instanceof Error ? error.message : String(error),
            [this.token],
            256,
          )}`,
        );
      }
    }
  }

  protected handleSubscribe(state: ConnectionState, request: AutomationRequest): void {
    let afterSeq: number;
    let runId: string | null;
    let types: string[] | null;
    let requestedTaskId: string | null;
    try {
      const params = request.params ?? {};
      afterSeq = optionalInteger(params, "afterSeq", -1, -1, Number.MAX_SAFE_INTEGER);
      runId = optionalString(params, "runId", 256);
      types = optionalStringArray(params, "types", 64);
      requestedTaskId = optionalTaskId(params, "taskId");
    } catch (error) {
      this.sendError(state, request.id, this.toWireError(error));
      return;
    }
    let snapshot: ReturnType<typeof this.options.backend.snapshot>;
    try {
      snapshot = this.options.backend.snapshot(requestedTaskId ?? undefined);
      if (requestedTaskId !== null) {
        const actual = snapshotTaskId(snapshot);
        if (actual !== null && actual !== requestedTaskId) {
          throw automationError("TASK_NOT_FOUND", "The requested task was not found.");
        }
      }
    } catch (error) {
      this.sendError(state, request.id, this.toWireError(error));
      return;
    }
    const rawTask = isRecord(snapshot) && isRecord(snapshot.task) ? snapshot.task : null;
    const rawProject = isRecord(snapshot) && isRecord(snapshot.project) ? snapshot.project : null;
    const targetTaskId =
      requestedTaskId ??
      (rawTask !== null && typeof rawTask["taskId"] === "string"
        ? rawTask["taskId"]
        : rawProject !== null && typeof rawProject["taskId"] === "string"
          ? rawProject["taskId"]
          : null);
    const rawEvents = rawTask !== null && Array.isArray(rawTask["events"]) ? rawTask["events"] : [];
    let latestSeq: number | null = null;
    const replay: AutomationEvent[] = [];
    const sorted = rawEvents
      .filter((event): event is Record<string, unknown> => isRecord(event))
      .map(event => ({ event, seq: typeof event["seq"] === "number" ? event["seq"] : -1 }))
      .filter(entry => entry.seq >= 0)
      .sort((left, right) => left.seq - right.seq);
    for (const entry of sorted) {
      if (latestSeq === null || entry.seq > latestSeq) latestSeq = entry.seq;
      if (entry.seq <= afterSeq) continue;
      if (runId !== null && entry.event["runId"] !== runId) continue;
      if (types !== null && (typeof entry.event["type"] !== "string" || !types.includes(entry.event["type"]))) {
        continue;
      }
      replay.push(sanitizeEvent(entry.event, [this.token]));
    }
    const subscriptionId = randomUUID();
    const subscription: SubscriptionState = {
      id: subscriptionId,
      connection: state,
      runId,
      types,
      lastSentSeq: Math.max(afterSeq, latestSeq ?? -1),
      version: state.version,
      targetTaskId,
    };
    this.subscriptions.set(subscriptionId, subscription);
    state.subscriptions.add(subscriptionId);
    const project = rawProject;
    const result: AutomationSubscribeResult = {
      subscriptionId,
      afterSeq,
      latestSeq,
      projectId:
        project !== null && typeof project["projectId"] === "string"
          ? project["projectId"]
          : null,
      taskId: targetTaskId,
    };
    this.sendResult(state, request.id, result);
    for (const event of replay) {
      if (!this.subscriptions.has(subscriptionId)) break;
      this.sendNotification(subscription, event);
      if (state.closed) return;
    }
  }

  protected handleUnsubscribe(state: ConnectionState, request: AutomationRequest): void {
    const subscriptionId = (request.params ?? {})["subscriptionId"];
    if (typeof subscriptionId !== "string" || subscriptionId.length === 0) {
      this.sendError(state, request.id, automationError("INVALID_PARAMS", "Parameter 'subscriptionId' is required."));
      return;
    }
    const subscription = this.subscriptions.get(subscriptionId);
    const owned = subscription !== undefined && subscription.connection === state;
    if (owned) {
      this.subscriptions.delete(subscriptionId);
      state.subscriptions.delete(subscriptionId);
    }
    const result: AutomationUnsubscribeResult = { unsubscribed: owned };
    this.sendResult(state, request.id, result);
  }

  protected onDurableEvent(raw: unknown, sourceTaskId?: string | null): void {
    if (this.subscriptions.size === 0) return;
    if (!isRecord(raw)) return;
    const seq = raw["seq"];
    if (typeof seq !== "number" || !Number.isFinite(seq)) return;
    const rawRunId = typeof raw["runId"] === "string" ? raw["runId"] : null;
    const rawType = typeof raw["type"] === "string" ? raw["type"] : "";
    const attributedTaskId =
      typeof sourceTaskId === "string" && sourceTaskId.length > 0
        ? sourceTaskId
        : typeof raw["taskId"] === "string"
          ? raw["taskId"]
          : null;
    const multiTask = this.options.backend.tasks !== undefined;
    let event: AutomationEvent | null = null;
    for (const subscription of [...this.subscriptions.values()]) {
      if (subscription.targetTaskId !== null) {
        if (attributedTaskId !== null) {
          if (attributedTaskId !== subscription.targetTaskId) continue;
        } else if (multiTask) {
          // A multi-task backend attributes runtime-scoped rows to their task;
          // an unattributed row is never delivered to a task subscription.
          continue;
        }
      }
      if (seq <= subscription.lastSentSeq) continue;
      subscription.lastSentSeq = seq;
      if (subscription.runId !== null && rawRunId !== subscription.runId) continue;
      if (subscription.types !== null && !subscription.types.includes(rawType)) continue;
      if (event === null) {
        try {
          event = sanitizeEvent(raw, [this.token]);
        } catch {
          continue;
        }
      }
      this.sendNotification(subscription, event);
    }
  }

  protected sendNotification(subscription: SubscriptionState, event: AutomationEvent): void {
    const state = subscription.connection;
    if (state.closed || state.socket.destroyed) {
      this.subscriptions.delete(subscription.id);
      state.subscriptions.delete(subscription.id);
      return;
    }
    if (!this.subscriptions.has(subscription.id)) return;
    if (state.socket.writableLength > AUTOMATION_MAX_SUBSCRIBER_BACKLOG_BYTES) {
      this.subscriptions.delete(subscription.id);
      state.subscriptions.delete(subscription.id);
      const message: AutomationServerMessage = {
        v: AUTOMATION_API_VERSION,
        type: "subscription.error",
        subscriptionId: subscription.id,
        error: automationError(
          "SUBSCRIPTION_BACKPRESSURE",
          "event subscription exceeded its bounded queue",
          true,
        ),
      };
      this.writeRaw(state, jsonLine(message));
      return;
    }
    const message: AutomationServerMessage =
      subscription.version === "1.1"
        ? {
            v: AUTOMATION_API_VERSION_1_1,
            type: "event",
            subscriptionId: subscription.id,
            taskId: subscription.targetTaskId ?? "",
            event,
          }
        : {
            v: subscription.version,
            type: "event",
            subscriptionId: subscription.id,
            event,
          };
    this.writeRaw(state, jsonLine(message));
  }

  protected sendResult(state: ConnectionState, id: string, result: unknown): void {
    // Echo the negotiated version in both the envelope and a result apiVersion
    // field so a 1.0 client keeps its exact-version checks working.
    let payload = result;
    if (isRecord(payload) && typeof payload["apiVersion"] === "string") {
      payload = { ...payload, apiVersion: state.version };
    }
    const response: AutomationResponse = {
      v: state.version,
      id,
      ok: true,
      result: payload,
    };
    this.writeRaw(state, jsonLine(response));
  }

  protected sendError(
    state: ConnectionState,
    id: string | null,
    error: AutomationError,
  ): void {
    const response: AutomationResponse = {
      v: state.version,
      id,
      ok: false,
      error,
    };
    this.writeRaw(state, jsonLine(response));
  }

  /**
   * `createTask` / `archiveTask` are E2E-only Automation 1.1 methods. They
   * mutate the local task registry/worktree or stop a sidecar, never write
   * Canon, and are absent from the read-only profile.
   */
  protected handleTaskMutation(state: ConnectionState, request: AutomationRequest): void {
    if (this.options.profile !== "e2e") {
      this.sendError(
        state,
        request.id,
        automationError(
          "METHOD_FORBIDDEN",
          "method is not available in the read-only diagnostics profile",
        ),
      );
      return;
    }
    const tasks = this.options.backend.tasks;
    if (tasks === undefined) {
      this.sendError(state, request.id, automationError("METHOD_NOT_FOUND", "automation method was not found"));
      return;
    }
    if (request.method === "createTask") {
      if (tasks.createTask === undefined) {
        this.sendError(state, request.id, automationError("METHOD_NOT_FOUND", "automation method was not found"));
        return;
      }
      const rawTitle = (request.params ?? {})["title"];
      if (typeof rawTitle !== "string" || rawTitle.trim().length === 0 || rawTitle.length > 512) {
        this.sendError(
          state,
          request.id,
          automationError("INVALID_PARAMS", "Parameter 'title' is required."),
        );
        return;
      }
      this.invokeHandler(
        state,
        request,
        async () => {
          const task = await tasks.createTask!(rawTitle);
          return {
            apiVersion: AUTOMATION_API_VERSION_1_1,
            task: sanitizeTaskSummary(task, [this.token]),
          };
        },
        null,
      );
      return;
    }
    const taskId = (request.params ?? {})["taskId"];
    if (typeof taskId !== "string" || taskId.length === 0 || taskId.length > 128) {
      this.sendError(
        state,
        request.id,
        automationError("INVALID_PARAMS", "Parameter 'taskId' is required."),
      );
      return;
    }
    if (tasks.archiveTask === undefined) {
      this.sendError(state, request.id, automationError("METHOD_NOT_FOUND", "automation method was not found"));
      return;
    }
    this.invokeHandler(
      state,
      request,
      async () => {
        const task = await tasks.archiveTask!(taskId);
        return {
          apiVersion: AUTOMATION_API_VERSION_1_1,
          task: sanitizeTaskSummary(task, [this.token]),
        };
      },
      null,
    );
  }

  protected writeRaw(state: ConnectionState, line: string): void {
    if (state.closed || state.socket.destroyed) return;
    try {
      // Defense in depth: the capability token must never cross the pipe in
      // any response, notification, or error, even if a backend value echoed it.
      const safeLine = line.split(this.token).join("[REDACTED]");
      state.socket.write(safeLine);
    } catch {
      this.cleanupConnection(state);
    }
  }

  protected closeSocket(state: ConnectionState): void {
    if (state.closed) return;
    // Clean state immediately; the peer may still receive the queued error
    // frame before the FIN because the socket write was already issued.
    state.closed = true;
    try {
      state.socket.end();
    } catch {
      // Already ended.
    }
    this.cleanupConnection(state);
  }

  protected toWireError(error: unknown): AutomationError {
    if (isRecord(error)) {
      const code = typeof error["code"] === "string" ? error["code"] : "INTERNAL_ERROR";
      const message =
        typeof error["message"] === "string"
          ? redactText(error["message"], [this.token], 2_048)
          : "automation error";
      const retryable = typeof error["retryable"] === "boolean" ? error["retryable"] : false;
      if (/^[A-Z][A-Z0-9_]{2,63}$/.test(code)) {
        return { code, message, retryable };
      }
    }
    const message =
      error instanceof Error ? error.message : typeof error === "string" ? error : "automation error";
    return {
      code: "INTERNAL_ERROR",
      message: redactText(message, [this.token], 2_048),
      retryable: false,
    };
  }
}

export function createAutomationServer(options: AutomationServerOptions): AutomationIpcServer {
  return new AutomationIpcServer(options);
}
