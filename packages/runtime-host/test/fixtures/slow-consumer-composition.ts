/**
 * TEST-ONLY slow-consumer composition.
 *
 * The production bounded transport (`HostEventTransport`) is used unchanged;
 * only the subscription is throttled. This exercises the exact path the
 * contract describes: a slow subscriber lets the durable queue fill, the
 * queue bound fails the subscription with `BACKPRESSURE` plus the last
 * delivered seq, and the client resynchronizes with `subscribe(afterSeq)`.
 *
 * Why throttle here instead of pausing the OS pipe: on Windows the child's
 * stdio pipe is synchronous. When the parent stops reading stdout, the child's
 * entire event loop freezes (including stdin and timers), so no producer can
 * outrun the pump. The real pipe still carries every event and the failure
 * notification in this test.
 */
import { createHash, randomUUID } from "node:crypto";
import type {
  CanonPort,
  CanonVerifyResult,
  DurableEventDraft,
  EventEnvelope,
  EventPayloads,
  EventTransport,
  EventType,
  RunState,
} from "@violette/contracts";
import { buildEventDraft } from "@violette/contracts";
import { HostEventTransport } from "../../dist/index.js";
import type {
  OpenRuntime,
  RuntimeComposition,
  RuntimeCore,
  RuntimeHostConfig,
  RuntimeScope,
} from "../../src/composition/types.ts";

class MemoryCanon implements CanonPort {
  readonly branchId: string;
  readonly events: EventEnvelope[] = [];

  constructor(branchId: string) {
    this.branchId = branchId;
  }

  async append(draft: DurableEventDraft): Promise<EventEnvelope> {
    const seq = this.events.length;
    const envelope = {
      ...draft,
      seq,
      canonRef: { branchId: this.branchId, rowIndex: seq },
    } as unknown as EventEnvelope;
    this.events.push(envelope);
    return envelope;
  }

  async readAll(): Promise<readonly EventEnvelope[]> {
    return this.events;
  }

  async readAfter(seq: number): Promise<readonly EventEnvelope[]> {
    return this.events.filter((event) => event.seq > seq);
  }

  async headSeq(): Promise<number> {
    return this.events.length - 1;
  }

  async verify(): Promise<CanonVerifyResult> {
    return {
      ok: true,
      rows: this.events.length,
      lastRowHash: "0".repeat(64),
      lastSeq: this.events.length - 1,
      fileBytes: 0,
    };
  }

  async close(): Promise<void> {
    // no-op
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function* throttle(
  source: AsyncIterable<EventEnvelope>,
  ms: number,
): AsyncGenerator<EventEnvelope> {
  for await (const event of source) {
    await delay(ms);
    yield event;
  }
}

function event<T extends EventType>(
  type: T,
  payload: EventPayloads[T],
  scope: RuntimeScope,
  runId: string | null,
): DurableEventDraft {
  // The generic draft narrows `type` for the caller; the transport port takes
  // the discriminated union.
  const draft = buildEventDraft({
    type,
    payload,
    eventId: randomUUID(),
    projectId: scope.projectId,
    taskId: scope.taskId,
    runId,
    timestamp: new Date().toISOString(),
  }) as DurableEventDraft;
  return draft;
}

function createCore(
  transport: EventTransport,
  scope: RuntimeScope,
): RuntimeCore {
  let runId: string | null = null;
  let state: RunState = "idle";
  const commandResult = { ok: true, replayed: false, seq: 0 };

  return {
    init: async () => {
      await transport.append(
        event(
          "runtime.started",
          {
            runtimeId: randomUUID(),
            contractVersion: "2.0.0",
            platform: "other",
            nodeVersion: process.version,
            pid: process.pid,
          },
          scope,
          null,
        ),
      );
      return { runState: state, runId };
    },
    startTask: async (input) => {
      runId = `run-${randomUUID()}`;
      state = "running";
      await transport.append(
        event(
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
    cancel: async (input) => {
      if (runId !== null) {
        await transport.append(
          event(
            "run.cancel_requested",
            { requestedBy: "user", reason: input?.reason ?? null },
            scope,
            runId,
          ),
        );
        await transport.append(
          event(
            "run.cancelled",
            { reason: input?.reason ?? null, stage: "idle", framesEmitted: 0 },
            scope,
            runId,
          ),
        );
      }
      state = "cancelled";
      return commandResult;
    },
    propose: () => Promise.resolve(commandResult),
    decide: () => Promise.resolve(commandResult),
    execute: () => Promise.resolve(commandResult),
    reconcile: () => Promise.resolve(commandResult),
    appendSessionSummary: async (input) => {
      await transport.append(
        event(
          "session.summary_appended",
          {
            summary: input.summary,
            summaryHash: createHash("sha256").update(input.summary, "utf8").digest("hex"),
            bytes: Buffer.byteLength(input.summary, "utf8"),
          },
          scope,
          runId,
        ),
      );
      return commandResult;
    },
    runState: () => state,
    runId: () => runId,
    dispose: async () => {
      await transport.close();
    },
  };
}

export function createRuntimeComposition(config: RuntimeHostConfig): RuntimeComposition {
  let opened = false;
  return {
    async open(openConfig: RuntimeHostConfig): Promise<OpenRuntime> {
      if (opened) throw new Error("slow-consumer composition is already open");
      opened = true;
      const scope = openConfig.scope;
      const canon = new MemoryCanon(scope.branchId);
      const inner = new HostEventTransport(canon, {
        maxQueuedEvents: openConfig.subscriptionQueue,
      });
      const transport: EventTransport = {
        append: (draft) => inner.append(draft),
        subscribe: (afterSeq) => throttle(inner.subscribe(afterSeq), 25),
        headSeq: () => inner.headSeq(),
        close: () => inner.close(),
      };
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
