/**
 * TEST-ONLY plain-JavaScript composition.
 *
 * No TypeScript, no tsconfig paths, no loader: it imports only the compiled
 * runtime-host transport and Node builtins. This is what the packaged sidecar
 * looks like under Electron's embedded Node (ELECTRON_RUN_AS_NODE=1).
 */
import { randomUUID } from "node:crypto";
import { HostEventTransport } from "../../dist/transport/durable-transport.js";

class MemoryCanon {
  constructor(branchId) {
    this.branchId = branchId;
    this.events = [];
  }

  async append(draft) {
    const seq = this.events.length;
    const envelope = {
      ...draft,
      seq,
      canonRef: { branchId: this.branchId, rowIndex: seq },
    };
    this.events.push(envelope);
    return envelope;
  }

  async readAll() {
    return this.events;
  }

  async readAfter(seq) {
    return this.events.filter((event) => event.seq > seq);
  }

  async headSeq() {
    return this.events.length - 1;
  }

  async verify() {
    return {
      ok: true,
      rows: this.events.length,
      lastRowHash: "0".repeat(64),
      lastSeq: this.events.length - 1,
      fileBytes: 0,
    };
  }

  async close() {}
}

function draft(type, payload, scope, runId) {
  return {
    schemaVersion: "2.0.0",
    eventId: randomUUID(),
    commandId: null,
    seq: null,
    projectId: scope.projectId,
    taskId: scope.taskId,
    runId,
    causationId: null,
    correlationId: null,
    timestamp: new Date().toISOString(),
    type,
    canonRef: null,
    payload,
  };
}

function createCore(transport, scope) {
  let runId = null;
  let state = "idle";
  const ack = { ok: true, replayed: false, seq: 0 };

  return {
    async init() {
      await transport.append(
        draft(
          "runtime.started",
          {
            runtimeId: randomUUID(),
            contractVersion: "2.0.0",
            platform: process.platform,
            nodeVersion: process.version,
            pid: process.pid,
          },
          scope,
          null,
        ),
      );
      return { runState: state, runId };
    },
    async startTask(input) {
      runId = `run-${randomUUID()}`;
      state = "running";
      await transport.append(
        draft(
          "run.started",
          {
            objective: input.objective,
            policy: {
              approvalMode: "mutations_only",
              maxOutputBytes: 64 * 1024,
              maxToolIterations: 8,
            },
          },
          scope,
          runId,
        ),
      );
      return { runId, replayed: false, seq: await transport.headSeq() };
    },
    async cancel(input) {
      await transport.append(
        draft(
          "run.cancel_requested",
          { requestedBy: "user", reason: input?.reason ?? null },
          scope,
          runId,
        ),
      );
      state = "cancelled";
      return ack;
    },
    async propose() {
      return ack;
    },
    async decide() {
      return ack;
    },
    async execute() {
      return ack;
    },
    async reconcile() {
      return ack;
    },
    async appendSessionSummary(input) {
      await transport.append(
        draft(
          "session.summary_appended",
          { summary: input.summary, summaryHash: "0".repeat(64), bytes: input.summary.length },
          scope,
          runId,
        ),
      );
      return ack;
    },
    runState: () => state,
    runId: () => runId,
    dispose: () => transport.close(),
  };
}

export function createRuntimeComposition(config) {
  let opened = false;
  return {
    async open(openConfig) {
      if (opened) throw new Error("in-memory composition is already open");
      opened = true;
      const scope = openConfig.scope;
      const canon = new MemoryCanon(scope.branchId);
      const transport = new HostEventTransport(canon, {
        maxQueuedEvents: openConfig.subscriptionQueue,
      });
      const core = createCore(transport, scope);
      const startup = await core.init();
      return {
        scope,
        core,
        transport,
        canon,
        startup,
        controls: { leaseBreak: null, repair: null, lease: null },
        dispose: () => core.dispose(),
      };
    },
  };
}
