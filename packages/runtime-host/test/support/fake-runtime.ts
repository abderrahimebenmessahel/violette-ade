import { createHash, randomUUID } from "node:crypto";
import type {
  CanonPort,
  DurableEventDraft,
  EventEnvelope,
  EventPayloads,
  EventTransport,
  EventType,
  RunPolicy,
  RunState,
} from "@violette/contracts";
import { buildEventDraft, violetteError } from "@violette/contracts";
import type { HostedRuntime, RuntimeCore, RuntimeScope } from "../../src/composition/types.ts";
import { BoundedEventQueue } from "../../src/transport/durable-transport.ts";

const POLICY: RunPolicy = {
  approvalMode: "mutations_only",
  maxOutputBytes: 64 * 1024,
  maxToolIterations: 8,
};

const TERMINAL = new Set(["run.completed", "run.cancelled", "run.failed"]);

/**
 * Permissive in-memory runtime for host tests.
 *
 * It records every dispatch, appends ordinary events, and can inject raw
 * events (duplicates, gaps) to exercise the server's own continuity checks.
 * It does not claim any A1 behavior; the real core is tested elsewhere.
 */
export class FakeRuntime implements HostedRuntime {
  readonly scope: RuntimeScope = {
    projectId: "project-1",
    taskId: "task-1",
    branchId: "main",
  };
  readonly calls: Array<{ method: string; input: unknown }> = [];
  readonly startup = { runState: "idle" as RunState, runId: null };
  readonly core: RuntimeCore;
  readonly transport: EventTransport;
  readonly canon: CanonPort;
  nextStartResult: unknown = { runId: "run-1", replayed: false, seq: 0 };
  nextProposeResult: unknown = {
    toolCallId: "tool-1",
    proposalHash: "a".repeat(64),
    state: "approved",
    seq: 1,
    replayed: false,
  };
  nextCommandResult: unknown = { ok: true, replayed: false, seq: 0 };
  disposed = false;

  private readonly log: EventEnvelope[] = [];
  private readonly subscribers = new Set<BoundedEventQueue<EventEnvelope>>();
  private runStateValue: RunState = "idle";
  private runIdValue: string | null = null;

  constructor() {
    this.canon = {
      branchId: this.scope.branchId,
      readAll: () => Promise.resolve([...this.log]),
      readAfter: (seq) => Promise.resolve(this.log.filter((event) => event.seq > seq)),
      headSeq: () => Promise.resolve(this.log.length - 1),
      verify: () =>
        Promise.resolve({
          ok: true,
          rows: this.log.length,
          lastRowHash: "0".repeat(64),
          lastSeq: this.log.length - 1,
          fileBytes: 0,
        }),
      append: (draft) => Promise.resolve(this.appendDraft(draft)),
      close: () => Promise.resolve(),
    };
    this.transport = {
      append: (draft) => Promise.resolve(this.appendDraft(draft)),
      subscribe: (afterSeq) => this.subscribe(afterSeq),
      headSeq: () => Promise.resolve(this.log.length - 1),
      close: () => {
        for (const subscriber of this.subscribers) subscriber.end();
        this.subscribers.clear();
        return Promise.resolve();
      },
    };

    const record = (method: string, input: unknown): void => {
      this.calls.push({ method, input });
    };

    this.core = {
      init: () => Promise.resolve(this.startup),
      startTask: (input) => {
        record("startTask", input);
        this.runIdValue = "run-1";
        this.runStateValue = "running";
        this.emit(
          "run.started",
          { objective: input.objective, policy: POLICY },
          "run-1",
          input.contractVersion,
        );
        return Promise.resolve(this.nextStartResult);
      },
      cancel: (input) => {
        record("cancel", input);
        this.runStateValue = "cancelled";
        if (this.runIdValue !== null) {
          this.emit(
            "run.cancel_requested",
            { requestedBy: "user", reason: input?.reason ?? null },
            this.runIdValue,
          );
          this.emit(
            "run.cancelled",
            { reason: input?.reason ?? null, stage: "idle", framesEmitted: 0 },
            this.runIdValue,
          );
        }
        return Promise.resolve({ ...(this.nextCommandResult as object), replayed: false });
      },
      propose: (input) => {
        record("propose", input);
        return Promise.resolve(this.nextProposeResult);
      },
      decide: (input) => {
        record("decide", input);
        return Promise.resolve(this.nextCommandResult);
      },
      execute: (input) => {
        record("execute", input);
        return Promise.resolve(this.nextCommandResult);
      },
      reconcile: (input) => {
        record("reconcile", input);
        return Promise.resolve(this.nextCommandResult);
      },
      appendSessionSummary: (input) => {
        record("appendSessionSummary", input);
        const runId = this.runIdValue;
        if (runId !== null) {
          this.emit(
            "session.summary_appended",
            {
              summary: input.summary,
              summaryHash: createHash("sha256").update(input.summary, "utf8").digest("hex"),
              bytes: Buffer.byteLength(input.summary, "utf8"),
            },
            runId,
          );
        }
        return Promise.resolve(this.nextCommandResult);
      },
      runState: () => this.runStateValue,
      runId: () => this.runIdValue,
      dispose: () => {
        this.disposed = true;
        record("dispose", null);
        return Promise.resolve();
      },
    };
  }

  events(): readonly EventEnvelope[] {
    return this.log;
  }

  emit<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    runId: string | null = this.runIdValue,
    schemaVersion?: string,
  ): EventEnvelope {
    const draft = buildEventDraft({
      type,
      payload,
      eventId: randomUUID(),
      projectId: this.scope.projectId,
      taskId: this.scope.taskId,
      runId,
      timestamp: new Date().toISOString(),
      ...(schemaVersion === undefined ? {} : { schemaVersion }),
    });
    return this.appendDraft(draft as DurableEventDraft);
  }

  appendDraft(draft: DurableEventDraft): EventEnvelope {
    const seq = this.log.length;
    const envelope = {
      ...draft,
      seq,
      canonRef: { branchId: this.scope.branchId, rowIndex: seq },
    } as unknown as EventEnvelope;
    this.log.push(envelope);
    if (TERMINAL.has(envelope.type) && typeof envelope.runId === "string") {
      this.runStateValue =
        envelope.type === "run.completed"
          ? "completed"
          : envelope.type === "run.cancelled"
            ? "cancelled"
            : "failed";
    }
    for (const subscriber of this.subscribers) {
      subscriber.push(structuredClone(envelope));
    }
    return envelope;
  }

  /** Publish a raw event without appending it to the replay log. */
  injectLive(envelope: EventEnvelope): void {
    for (const subscriber of this.subscribers) {
      subscriber.push(structuredClone(envelope));
    }
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  private async *subscribe(afterSeq: number): AsyncGenerator<EventEnvelope> {
    const queue = new BoundedEventQueue<EventEnvelope>(512);
    this.subscribers.add(queue);
    try {
      let last = afterSeq;
      for (const event of this.log) {
        if (event.seq <= last) continue;
        last = event.seq;
        yield event;
      }
      for (;;) {
        const next = await queue.next();
        if (next.kind === "done") return;
        if (next.kind === "overflow") {
          throw violetteError("BACKPRESSURE", "fake subscriber queue overflowed", {
            details: { lastDeliveredSeq: last, maxQueuedEvents: 512 },
          });
        }
        if (next.value.seq <= last) continue;
        last = next.value.seq;
        yield next.value;
      }
    } finally {
      this.subscribers.delete(queue);
    }
  }
}
