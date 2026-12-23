import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  AUTOMATION_API_VERSION,
  AutomationClient,
  AutomationClientError,
  READ_ONLY_METHODS,
  automationError,
  resolveAutomationPaths,
} from "@violette/automation-api";
import {
  createAutomationServer,
  type AutomationBackendSnapshot,
  type AutomationReadBackend,
  type AutomationTaskBackend,
} from "@violette/automation-api/server";

const PROJECT_ID = "project-v11";
const TASK_A = "task-aaaaaaaaaaaaaaaa";
const TASK_B = "task-bbbbbbbbbbbbbbbb";

interface RawTaskState {
  taskId: string;
  title: string;
  state: "active" | "archived";
  events: Record<string, unknown>[];
  extra?: Record<string, unknown>;
}

function makeRawEvent(
  taskId: string,
  seq: number,
  type: string,
  payload: Record<string, unknown>,
  runId: string | null = "run-1",
): Record<string, unknown> {
  return {
    schemaVersion: "2.0.0",
    eventId: `event-${taskId}-${seq}`,
    commandId: null,
    seq,
    projectId: PROJECT_ID,
    taskId: type.startsWith("runtime.") ? null : taskId,
    runId,
    causationId: null,
    correlationId: null,
    timestamp: "2026-12-18T00:00:00.000Z",
    canonRef: { branchId: taskId, rowIndex: seq },
    type,
    payload,
  };
}

class FakeTaskBackend implements AutomationReadBackend {
  readonly dir: string;
  readonly states = new Map<string, RawTaskState>();
  readonly listeners = new Set<(event: unknown, taskId?: string | null) => void>();
  readonly reviewCalls: Array<{ toolCallId: string; taskId: string | undefined }> = [];
  readonly createCalls: string[] = [];
  readonly archiveCalls: string[] = [];
  focused = TASK_A;
  ignoreTaskId = false;
  readonly tasksApi: AutomationTaskBackend;

  constructor(dir: string) {
    this.dir = dir;
    this.states.set(TASK_A, {
      taskId: TASK_A,
      title: "Task A",
      state: "active",
      events: [
        makeRawEvent(TASK_A, 0, "run.started", {
          objective: "A objective",
          policy: { approvalMode: "mutations_only", maxOutputBytes: 1024, maxToolIterations: 8 },
        }),
      ],
    });
    this.states.set(TASK_B, {
      taskId: TASK_B,
      title: "Task B\nwith control chars " + "y".repeat(300),
      state: "active",
      events: [
        makeRawEvent(TASK_B, 0, "run.started", {
          objective: "B objective",
          policy: { approvalMode: "mutations_only", maxOutputBytes: 1024, maxToolIterations: 8 },
        }),
      ],
    });
    this.tasksApi = {
      listTasks: async () =>
        [...this.states.values()].map(task => this.summaryRaw(task)) as never,
      limits: () => ({ maxLiveSidecars: 2, maxActiveTasks: 20, maxTotalTasks: 100 }),
      createTask: async (title: string) => {
        this.createCalls.push(title);
        const id = `task-${(this.states.size + 1).toString(16).padStart(16, "0")}`;
        const state: RawTaskState = { taskId: id, title, state: "active", events: [] };
        this.states.set(id, state);
        return this.summaryRaw(state) as never;
      },
      archiveTask: async (taskId: string) => {
        this.archiveCalls.push(taskId);
        const task = this.states.get(taskId);
        if (task === undefined) throw automationError("TASK_NOT_FOUND", "task not found");
        task.state = "archived";
        return this.summaryRaw(task) as never;
      },
    };
  }

  private summaryRaw(task: RawTaskState): Record<string, unknown> {
    return {
      taskId: task.taskId,
      title: task.title,
      state: task.state,
      baseCommit: "a".repeat(40),
      branchName: `violette/${task.taskId}`,
      worktreePath: `/state/tasks/${task.taskId}/worktree`,
      canonBranchId: task.taskId,
      storageDir: `/state/tasks/${task.taskId}`,
      createdAt: "2026-12-18T00:00:00.000Z",
      lastActiveAt: "2026-12-18T00:00:01.000Z",
      archivedAt: task.state === "archived" ? "2026-12-18T00:00:02.000Z" : null,
      runtime: { slot: "cold", state: "paused", sidecarPid: null, headSeq: -1 },
      counts: {
        lastSeq: task.events.length - 1,
        activeRunId: null,
        pendingApprovalCount: 0,
        unresolvedOutcomeCount: 0,
      },
      conditions: ["worktree_dirty", "bogus_condition"],
      metrics: {
        totalBytes: 10,
        worktreeBytes: 5,
        canonBytes: 3,
        blobBytes: 2,
        partial: false,
        measuredAt: "2026-12-18T00:00:00.000Z",
        canonWarning: false,
        diskWarning: false,
        secretField: "must-not-leak",
      },
      // Extra fields must never cross the pipe.
      payload: { text: "raw conversation content" },
      content: "raw file content",
      arguments: { path: "x" },
      secret: "must-not-leak",
    };
  }

  snapshot(taskId?: string): AutomationBackendSnapshot {
    const id = (!this.ignoreTaskId && taskId !== undefined ? taskId : this.focused) || TASK_A;
    const task = this.states.get(id);
    if (task === undefined) {
      throw automationError("TASK_NOT_FOUND", "The requested task was not found.");
    }
    const lastSeq = task.events.length - 1;
    return {
      project: {
        root: "/state/project",
        projectId: PROJECT_ID,
        taskId: id,
        branchId: id,
        displayName: "project",
      },
      connection: {
        status: "ready",
        sidecarPath: null,
        compositionPath: null,
        canonPath: `/state/tasks/${id}/canon/${id}.branch`,
        pid: 4321,
        restarts: 0,
        lastError: null,
        lastExit: null,
        contractVersion: "2.0.0",
        protocolVersion: "2.0",
        headSeq: 0,
        sessionId: "session-1",
        provider: { configured: false, providerId: null, model: null, transport: null },
        stderrTail: [],
      },
      backend: {
        backendPid: process.pid,
        backendBootId: "boot-1",
        startedAt: "2026-12-18T00:00:00.000Z",
        appVersion: "0.1.0",
        electronVersion: null,
        nodeVersion: process.version,
        userDataPath: this.dir,
      },
      task: {
        contractVersion: "2.0.0",
        projectId: PROJECT_ID,
        taskId: id,
        lastSeq,
        events: task.events,
        visibleEvents: task.events,
        runs: [],
        currentRunId: null,
        currentRun: null,
        tools: {},
        pendingApprovals: [],
        unresolvedOutcomes: [],
        runtime: {
          runtimeId: null,
          previousRuntimeId: null,
          restarted: false,
          recoveredTools: 0,
          unresolvedOutcomes: 0,
          platform: null,
          nodeVersion: null,
          pid: null,
        },
        streams: [],
        duplicatesIgnored: 0,
        outOfOrderBuffered: 0,
        rejected: [],
      },
    };
  }

  get tasks(): AutomationTaskBackend {
    return this.tasksApi;
  }

  async providerSettings(): Promise<unknown> {
    return { configured: false, saved: false, credentialStatus: "not-configured", keychainAvailable: true, provider: null };
  }

  async getReview(toolCallId: string, taskId?: string): Promise<unknown> {
    this.reviewCalls.push({ toolCallId, taskId });
    return {
      toolCallId,
      runId: "run-1",
      toolName: "write",
      targetPath: "file.txt",
      baseContentHash: "a".repeat(64),
      postContentHash: "b".repeat(64),
      source: "runtime-host",
      note: "review",
      before: { text: null, hash: null, bytes: null, missing: true },
      after: { text: null, hash: null, bytes: null, missing: true },
      diff: null,
    };
  }

  onDurableEvent(listener: (event: unknown, taskId?: string | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(taskId: string, event: Record<string, unknown>, sourceTaskId: string | null = taskId): void {
    for (const listener of [...this.listeners]) listener(event, sourceTaskId);
  }

  appendEvent(taskId: string, type: string, payload: Record<string, unknown>, taskIdField: string | null = taskId): Record<string, unknown> {
    const task = this.states.get(taskId);
    assert.ok(task !== undefined);
    const seq = task.events.length;
    const event = makeRawEvent(taskId, seq, type, payload);
    if (taskIdField === null) (event as Record<string, unknown>)["taskId"] = null;
    task.events.push(event);
    return event;
  }
}

async function startServer(
  dir: string,
  profile: "read-only" | "e2e",
  backend: FakeTaskBackend,
) {
  const server = createAutomationServer({
    stateDir: dir,
    profile,
    build: { e2e: profile === "e2e" },
    adapter: "violette-automation-adapter-readonly",
    backend,
    ...(profile === "e2e" ? { control: { methods: {} } } : {}),
  });
  await server.start();
  return server;
}

function tempStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "violette-auto-v11-"));
}

class RawAutomationClient {
  private buffer = "";
  private readonly frames: Array<Record<string, unknown>> = [];
  private readonly socket: net.Socket;
  private readonly waiters: Array<() => void> = [];
  private readonly endpoint: string;
  private readonly token: string;
  private hello: Record<string, unknown> | null = null;

  constructor(stateDir: string) {
    const paths = resolveAutomationPaths(stateDir);
    this.endpoint = paths.endpoint;
    this.token = fs.readFileSync(paths.tokenFile, "utf8").trim();
    this.socket = net.createConnection(this.endpoint);
    this.socket.on("data", chunk => {
      this.buffer += chunk.toString("utf8");
      for (;;) {
        const index = this.buffer.indexOf("\n");
        if (index === -1) break;
        const line = this.buffer.slice(0, index).replace(/\r$/, "");
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim().length === 0) continue;
        try {
          this.frames.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // Ignore malformed frame in tests.
        }
        for (const waiter of this.waiters.splice(0)) waiter();
      }
    });
  }

  send(frame: Record<string, unknown>): void {
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  async waitFor(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const existingIndex = this.frames.findIndex(predicate);
      if (existingIndex >= 0) {
        return this.frames.splice(existingIndex, 1)[0]!;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for frame; buffered=${JSON.stringify(this.frames)}`);
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 50);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async authenticate(version: string): Promise<Record<string, unknown>> {
    this.send({ v: version, id: "auth-1", method: "authenticate", params: { token: this.token } });
    const hello = await this.waitFor(frame => frame["id"] === "auth-1");
    this.hello = hello;
    return hello;
  }

  close(): void {
    this.socket.destroy();
  }
}

test("1.1 negotiation accepts 1.0 and 1.1, scopes reads by taskId, and sanitizes task summaries", async () => {
  const dir = tempStateDir();
  const backend = new FakeTaskBackend(dir);
  const server = await startServer(dir, "read-only", backend);
  try {
    // 1.1 client (default) negotiates 1.1.
    const client = await AutomationClient.connect({ stateDir: dir });
    try {
      assert.equal(AUTOMATION_API_VERSION, "1.1");
      assert.equal(client.apiVersion, "1.1");
      assert.equal(client.hello.apiVersion, "1.1");
      assert.deepEqual(client.hello.supportedVersions, ["1.0", "1.1"]);
      for (const method of READ_ONLY_METHODS) {
        assert.equal(client.methods.includes(method), true, `missing read-only method ${method}`);
      }
      assert.equal(client.methods.includes("listTasks"), true);
      await assert.rejects(
        client.call("createTask", { title: "x" }),
        (error: unknown) => error instanceof AutomationClientError && error.code === "METHOD_FORBIDDEN",
      );
      await assert.rejects(
        client.call("archiveTask", { taskId: TASK_A }),
        (error: unknown) => error instanceof AutomationClientError && error.code === "METHOD_FORBIDDEN",
      );
      assert.deepEqual(backend.archiveCalls, []);

      // Focused reads default to the focused task; explicit taskId selects one.
      const focused = await client.getStatus();
      assert.equal(focused.project?.taskId, TASK_A);
      assert.equal(focused.apiVersion, "1.1");
      const taskBStatus = await client.getStatus({ taskId: TASK_B });
      assert.equal(taskBStatus.project?.taskId, TASK_B);
      const taskB = await client.getTask({ taskId: TASK_B });
      assert.equal(taskB.task?.taskId, TASK_B);
      await assert.rejects(
        client.getTask({ taskId: "task-cccccccccccccccc" }),
        (error: unknown) => error instanceof AutomationClientError && error.code === "TASK_NOT_FOUND",
      );
      const eventsB = await client.listEvents({ afterSeq: -1, taskId: TASK_B });
      assert.equal(eventsB.taskId, TASK_B);
      assert.equal(eventsB.events.every(event => event.taskId === TASK_B), true);
      assert.equal(eventsB.events.length, 1);
      const eventsA = await client.listEvents({ afterSeq: -1, taskId: TASK_A });
      assert.equal(eventsA.events.length, 1);
      assert.notEqual(eventsA.events[0]?.eventId, eventsB.events[0]?.eventId);

      const review = await client.getReview({ toolCallId: "tool-1", taskId: TASK_B });
      assert.equal(review.toolCallId, "tool-1");
      assert.deepEqual(backend.reviewCalls.at(-1), { toolCallId: "tool-1", taskId: TASK_B });

      const processes = await client.getRuntimeProcesses({ taskId: TASK_B });
      assert.equal(processes.sidecar.state, "ready");
      const errors = await client.getRecentErrors({ taskId: TASK_B });
      assert.equal(errors.taskId, TASK_B);

      // Token redaction and allowlisted sanitization of task summaries.
      const token = fs.readFileSync(resolveAutomationPaths(dir).tokenFile, "utf8").trim();
      backend.states.get(TASK_A)!.title = `Title with ${token}`;
      const list = await client.listTasks();
      assert.equal(list.apiVersion, "1.1");
      assert.deepEqual(list.limits, { maxLiveSidecars: 2, maxActiveTasks: 20, maxTotalTasks: 100 });
      assert.equal(list.tasks.length, 2);
      const summaryA = list.tasks.find(task => task.taskId === TASK_A)!;
      const summaryB = list.tasks.find(task => task.taskId === TASK_B)!;
      assert.equal(summaryA.title, "Title with [REDACTED]");
      assert.equal(summaryB.title.includes("\n"), false);
      assert.ok(Array.from(summaryB.title).length <= 121);
      assert.deepEqual(summaryA.conditions, ["worktree_dirty"]);
      const rawList = JSON.stringify(list);
      assert.equal(rawList.includes(token), false);
      assert.equal(rawList.includes("raw conversation content"), false);
      assert.equal(rawList.includes("raw file content"), false);
      assert.equal(rawList.includes("must-not-leak"), false);
      assert.equal("payload" in summaryA, false);
      assert.equal("content" in summaryA, false);
    } finally {
      client.close();
    }

    // 1.0 client keeps working against the single/ negotiated surface.
    const legacy = await AutomationClient.connect({ stateDir: dir, apiVersion: "1.0" });
    try {
      assert.equal(legacy.apiVersion, "1.0");
      assert.equal(legacy.hello.apiVersion, "1.0");
      const status = await legacy.getStatus();
      assert.equal(status.apiVersion, "1.0");
      assert.equal(status.project?.taskId, TASK_A);
    } finally {
      legacy.close();
    }

    // Backend that ignores taskId must not be allowed to misroute a task read.
    backend.ignoreTaskId = true;
    const strict = await AutomationClient.connect({ stateDir: dir });
    try {
      await assert.rejects(
        strict.getTask({ taskId: TASK_B }),
        (error: unknown) => error instanceof AutomationClientError && error.code === "TASK_NOT_FOUND",
      );
    } finally {
      strict.close();
    }
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("task-scoped subscriptions deliver branch-local events only and 1.0/1.1 notification envelopes differ", async () => {
  const dir = tempStateDir();
  const backend = new FakeTaskBackend(dir);
  const server = await startServer(dir, "read-only", backend);
  try {
    const client = await AutomationClient.connect({ stateDir: dir });
    try {
      const subscription = await client.subscribe({ afterSeq: 0, taskId: TASK_B });
      assert.equal(subscription.taskId, TASK_B);
      // Event for A must not reach B's subscription.
      const eventA = backend.appendEvent(TASK_A, "user.message", {
        text: "a",
        textHash: "a".repeat(64),
        bytes: 1,
      });
      backend.emit(TASK_A, eventA);
      await assert.rejects(
        subscription.waitFor(() => true, { timeoutMs: 150 }),
        (error: unknown) => error instanceof AutomationClientError && error.code === "TIMEOUT",
      );
      // Event for B is delivered.
      const eventB = backend.appendEvent(TASK_B, "user.message", {
        text: "b",
        textHash: "b".repeat(64),
        bytes: 1,
      });
      backend.emit(TASK_B, eventB);
      const delivered = await subscription.waitFor(
        event => event.seq === eventB["seq"],
        { timeoutMs: 1_500 },
      );
      assert.equal(delivered.taskId, TASK_B);
      // Runtime-scoped row attributed to B delivered; attributed to A dropped.
      const runtimeA = makeRawEvent(TASK_A, 99, "runtime.started", {
        runtimeId: "r-a",
        contractVersion: "2.0.0",
        platform: "linux",
        nodeVersion: process.version,
        pid: 1,
      });
      (runtimeA as Record<string, unknown>)["seq"] = backend.states.get(TASK_A)!.events.length;
      (runtimeA as Record<string, unknown>)["canonRef"] = {
        branchId: TASK_A,
        rowIndex: (runtimeA as Record<string, unknown>)["seq"],
      };
      backend.emit(TASK_A, runtimeA, TASK_A);
      const runtimeB = makeRawEvent(TASK_B, 99, "runtime.started", {
        runtimeId: "r-b",
        contractVersion: "2.0.0",
        platform: "linux",
        nodeVersion: process.version,
        pid: 2,
      });
      (runtimeB as Record<string, unknown>)["seq"] = backend.states.get(TASK_B)!.events.length;
      (runtimeB as Record<string, unknown>)["canonRef"] = {
        branchId: TASK_B,
        rowIndex: (runtimeB as Record<string, unknown>)["seq"],
      };
      backend.emit(TASK_B, runtimeB, TASK_B);
      const runtimeDelivered = await subscription.waitFor(
        event => event.type === "runtime.started",
        { timeoutMs: 1_500 },
      );
      assert.equal(runtimeDelivered.taskId, null);
      await subscription.unsubscribe();

      // Client-side waitForEvent forwards taskId to status + subscribe.
      const waitPromise = client.waitForEvent({
        taskId: TASK_B,
        types: ["user.message"],
        afterSeq: backend.states.get(TASK_B)!.events.length - 1,
        timeoutMs: 2_000,
        predicate: event => event.type === "user.message" && event.taskId === TASK_B,
      });
      const eventA2 = backend.appendEvent(TASK_A, "user.message", {
        text: "ignored",
        textHash: "a".repeat(64),
        bytes: 1,
      });
      backend.emit(TASK_A, eventA2);
      const eventB2 = backend.appendEvent(TASK_B, "user.message", {
        text: "waited",
        textHash: "b".repeat(64),
        bytes: 1,
      });
      backend.emit(TASK_B, eventB2);
      const waited = await waitPromise;
      assert.equal(waited.taskId, TASK_B);
      assert.equal(waited.seq, eventB2["seq"]);
    } finally {
      client.close();
    }

    // Raw 1.1 connection: notifications carry v=1.1 and taskId tag.
    const raw11 = new RawAutomationClient(dir);
    try {
      const hello = await raw11.authenticate("1.1");
      assert.equal(hello["ok"], true);
      raw11.send({
        v: "1.1",
        id: "sub-1",
        method: "subscribe",
        params: { afterSeq: backend.states.get(TASK_B)!.events.length - 1, taskId: TASK_B },
      });
      const subResult = await raw11.waitFor(frame => frame["id"] === "sub-1");
      assert.equal((subResult["result"] as Record<string, unknown>)["taskId"], TASK_B);
      const runtimeScoped = makeRawEvent(TASK_B, 100, "runtime.started", {
        runtimeId: "r-raw",
        contractVersion: "2.0.0",
        platform: "linux",
        nodeVersion: process.version,
        pid: 3,
      });
      (runtimeScoped as Record<string, unknown>)["seq"] = backend.states.get(TASK_B)!.events.length;
      (runtimeScoped as Record<string, unknown>)["canonRef"] = {
        branchId: TASK_B,
        rowIndex: (runtimeScoped as Record<string, unknown>)["seq"],
      };
      backend.emit(TASK_B, runtimeScoped, TASK_B);
      const notification = await raw11.waitFor(
        frame => frame["type"] === "event" && frame["subscriptionId"] !== undefined,
      );
      assert.equal(notification["v"], "1.1");
      assert.equal(notification["taskId"], TASK_B);
      assert.equal((notification["event"] as Record<string, unknown>)["taskId"], null);
    } finally {
      raw11.close();
    }

    // Raw 1.0 connection: hello and notification envelopes stay 1.0-shaped.
    const raw10 = new RawAutomationClient(dir);
    try {
      const hello = await raw10.authenticate("1.0");
      assert.equal((hello["result"] as Record<string, unknown>)["apiVersion"], "1.0");
      raw10.send({
        v: "1.0",
        id: "sub-0",
        method: "subscribe",
        params: { afterSeq: backend.states.get(TASK_B)!.events.length - 1, taskId: TASK_B },
      });
      const subResult = await raw10.waitFor(frame => frame["id"] === "sub-0");
      assert.equal(subResult["v"], "1.0");
      const eventB = backend.appendEvent(TASK_B, "user.message", {
        text: "legacy",
        textHash: "e".repeat(64),
        bytes: 6,
      });
      backend.emit(TASK_B, eventB);
      const notification = await raw10.waitFor(
        frame => frame["type"] === "event" && frame["subscriptionId"] !== undefined,
      );
      assert.equal(notification["v"], "1.0");
      assert.equal("taskId" in notification, false);
    } finally {
      raw10.close();
    }
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("1.1 client falls back to 1.0 against a 1.0-only server", async () => {
  const stateDir = tempStateDir();
  const paths = resolveAutomationPaths(stateDir);
  fs.mkdirSync(path.dirname(paths.endpoint), { recursive: true });
  const server = net.createServer(socket => {
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const index = buffer.indexOf("\n");
        if (index === -1) break;
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length === 0) continue;
        const frame = JSON.parse(line) as { v: string; id: string; method: string };
        if (frame.v !== "1.0") {
          socket.write(
            `${JSON.stringify({
              v: "1.0",
              id: frame.id,
              ok: false,
              error: {
                code: "API_VERSION_UNSUPPORTED",
                message: "automation API version must be '1.0'",
                retryable: false,
              },
            })}\n`,
          );
          socket.destroy();
          continue;
        }
        if (frame.method === "authenticate") {
          socket.write(
            `${JSON.stringify({
              v: "1.0",
              id: frame.id,
              ok: true,
              result: {
                apiVersion: "1.0",
                transport: "named-pipe",
                adapter: "legacy-1.0-server",
                profile: "read-only",
                build: { e2e: false },
                methods: ["getStatus"],
                server: { pid: process.pid, bootId: null, startedAt: "2026-12-18T00:00:00.000Z" },
              },
            })}\n`,
          );
        }
      }
    });
  });
  await new Promise<void>(resolve => server.listen(paths.endpoint, () => resolve()));
  try {
    const client = await AutomationClient.connect({ stateDir, token: "explicit-test-token" });
    try {
      assert.equal(client.apiVersion, "1.0");
      assert.equal(client.hello.apiVersion, "1.0");
      assert.equal(client.hello.adapter, "legacy-1.0-server");
    } finally {
      client.close();
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("createTask and archiveTask are available only in the E2E profile", async () => {
  const dir = tempStateDir();
  const backend = new FakeTaskBackend(dir);
  const server = await startServer(dir, "e2e", backend);
  try {
    const client = await AutomationClient.connect({ stateDir: dir });
    try {
      assert.equal(client.profile, "e2e");
      assert.equal(client.methods.includes("createTask"), true);
      assert.equal(client.methods.includes("archiveTask"), true);
      const created = await client.createTask({ title: "New E2E task" });
      assert.equal(created.apiVersion, "1.1");
      assert.equal(created.task.title, "New E2E task");
      assert.match(created.task.taskId, /^task-[0-9a-f]{16}$/);
      assert.deepEqual(backend.createCalls, ["New E2E task"]);
      const archived = await client.archiveTask(created.task.taskId);
      assert.equal(archived.task.state, "archived");
      assert.notEqual(archived.task.archivedAt, null);
      assert.deepEqual(backend.archiveCalls, [created.task.taskId]);
      await assert.rejects(
        client.createTask({ title: "   " }),
        (error: unknown) => error instanceof AutomationClientError && error.code === "INVALID_PARAMS",
      );
      await assert.rejects(
        client.archiveTask({ taskId: "" }),
        (error: unknown) => error instanceof AutomationClientError && error.code === "INVALID_PARAMS",
      );
    } finally {
      client.close();
    }
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
