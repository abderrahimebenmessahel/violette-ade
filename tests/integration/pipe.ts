import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  CaseNotApplicable,
  PipeRpcClient,
  probeSubscriberBackpressure,
} from "@violette/verification";
import type { VerificationCase } from "@violette/verification";
import {
  assertNoDuplicateIds,
  assertSeqContiguous,
  collectAll,
  commandEnvelope,
} from "../support/common.js";

const REQUIREMENT = "A6 objective 3 / RPC-7 / L3 — real sidecar pipe behavior";

/** Small bound so a deliberately slow subscriber overflows it quickly. */
const SUBSCRIBER_QUEUE_BOUND = 8;
/** Test-only pacing: each delivered event suspends the pull side by this long. */
const SUBSCRIBER_PACING_MS = 20;
/** Durable notes fired faster than the paced subscriber can consume. */
const BURST_EVENT_COUNT = 240;

export const pipeCases: VerificationCase[] = [
  {
    id: "INT-14",
    title:
      "A real paced subscriber overflows the bounded queue, BACKPRESSURE crosses the pipe, and resync replays exactly once",
    layer: "integration",
    requirement: `${REQUIREMENT} (TRANS-10, RPC-7)`,
    invariants: ["TRANS-10", "RPC-7", "L3"],
    closes: ["RPC-7"],
    requires: { sidecar: true },
    async run(ctx) {
      const createSidecar = ctx.composition.createSidecar;
      assert.ok(createSidecar !== undefined);
      const spec = await createSidecar({
        dir: ctx.tempDir,
        projectId: "violette-project",
        taskId: "task-1",
        maxQueuedEvents: SUBSCRIBER_QUEUE_BOUND,
      });
      if (spec.capabilities?.backpressureOverPipe !== true) {
        if (ctx.mode === "baseline") {
          throw new CaseNotApplicable(
            "the frozen reference RPC server has no bounded subscriber queue; RPC-7 stays partial for the reference (L3). The real composition is proven separately.",
          );
        }
        throw new Error(
          "the real sidecar spawn spec does not declare capabilities.backpressureOverPipe; TRANS-10/RPC-7 is not proven end-to-end",
        );
      }
      assert.equal(
        ctx.composition.kind,
        "real",
        "a composition that claims pipe backpressure must be the real composition",
      );

      // The test-only adapter paces the *real* composition's subscription
      // view. It lives outside every production package and is never imported
      // by production code; the case passes its compiled path explicitly.
      const pacedCompositionModule = path.join(
        ctx.workspaceRoot,
        "tests",
        "dist",
        "support",
        "paced-subscriber-composition.js",
      );
      if (!existsSync(pacedCompositionModule)) {
        throw new Error(
          `the test-only paced composition adapter is missing: ${pacedCompositionModule} (run npm run build)`,
        );
      }

      const result = await probeSubscriberBackpressure({
        spec,
        pacedCompositionModule,
        projectId: "violette-project",
        taskId: "task-1",
        pacingMs: SUBSCRIBER_PACING_MS,
        eventCount: BURST_EVENT_COUNT,
        timeoutMs: 120_000,
      });

      // Typed failure crossed the real pipe and named the exact bound.
      assert.equal(result.failureCode, "BACKPRESSURE");
      assert.equal(result.queueBound, SUBSCRIBER_QUEUE_BOUND);
      // lastDeliveredSeq is accurate: it equals the last seq the failed
      // subscription actually rendered, and it is below the burst end.
      assert.equal(result.lastDeliveredSeq, result.firstSubscription.lastSeq);
      assert.ok(result.firstSubscription.firstSeq === 0);
      // Resync starts exactly at the reported position.
      assert.equal(result.resync.afterSeq, result.lastDeliveredSeq);
      assert.equal(result.resync.firstSeq, result.lastDeliveredSeq + 1);
      // Exactly once, contiguous, no duplicate rendering.
      assert.equal(result.duplicateEventIds, 0);
      assert.equal(result.gapCount, 0);
      assert.equal(result.notesObserved, BURST_EVENT_COUNT);
      assert.equal(result.mergedEvents, result.durableEvents);
      // The OS reader was drained continuously; no pause was used anywhere.
      assert.equal(result.osPipePauseCount, 0);
      assert.equal(result.osPipePausedObserved, false);
      // Honest scope: OS write backpressure is not claimed.
      assert.equal(result.osWriteBackpressure, "NOT_CLAIMED");
      // The paced adapter loaded the production composition module that the
      // unmodified spawn spec named; no test/fake composition replaced it.
      assert.ok(
        result.realCompositionModule
          .split(path.sep)
          .join("/")
          .endsWith("packages/skeleton-composition/dist/index.js"),
        `INT-14 must run the production composition module, got ${result.realCompositionModule}`,
      );
      ctx.log(JSON.stringify(result));
    },
  },

  {
    id: "INT-15",
    title: "A sidecar restart over the same branch continues seq and never duplicates events",
    layer: "integration",
    requirement: `${REQUIREMENT} (TRANS-6, TRANS-9, CANON-6)`,
    invariants: ["TRANS-6", "TRANS-9", "CANON-6", "ENV-8"],
    requires: { sidecar: true },
    async run(ctx) {
      const createSidecar = ctx.composition.createSidecar;
      assert.ok(createSidecar !== undefined);
      const spec = await createSidecar({
        dir: ctx.tempDir,
        projectId: "violette-project",
        taskId: "task-1",
      });
      const first = PipeRpcClient.spawn(spec);
      let firstEvents;
      let firstHead;
      let runId;
      try {
        const init = await first.initialize();
        const started = await first.request<{ runId: string }>("violette/command", {
          envelope: commandEnvelope({
            type: "command.task.start",
            payload: { objective: "restart probe", message: "hello" },
            projectId: init.projectId,
            taskId: init.taskId,
            runId: null,
          }),
        });
        runId = started.runId;
        for (let index = 0; index < 3; index += 1) {
          await first.request("violette/command", {
            envelope: commandEnvelope({
              type: "command.session.note",
              payload: { noteType: "session_summary", summary: `before-restart-${index}` },
              projectId: init.projectId,
              taskId: init.taskId,
              runId,
            }),
          });
        }
        const head = await first.initialize();
        firstHead = head.headSeq;
        firstEvents = await collectAll(first, firstHead);
        assertSeqContiguous(firstEvents);
        assertNoDuplicateIds(firstEvents);
      } finally {
        await first.close();
      }

      const second = PipeRpcClient.spawn(spec);
      try {
        const init = await second.initialize();
        assert.ok(init.headSeq >= (firstHead ?? 0), "seq is not reused after restart");
        const events = await collectAll(second, init.headSeq);
        assertSeqContiguous(events);
        assertNoDuplicateIds(events);
        assert.ok(
          events.length >= (firstEvents?.length ?? 0),
          "the transcript survives restart",
        );
        for (let index = 0; index < (firstEvents?.length ?? 0); index += 1) {
          assert.equal(
            events[index]?.eventId,
            firstEvents?.[index]?.eventId,
            "the durable prefix is replayed exactly",
          );
        }
        const newEvents = events.filter((event) => event.seq > (firstHead ?? 0));
        const firstRuntimeEvent = newEvents.find(
          (event) => event.type !== "canon.lease_broken" && event.type !== "canon.repaired",
        );
        assert.equal(
          firstRuntimeEvent?.type,
          "runtime.restarted",
          "runtime.restarted is the first new non-control event",
        );
        const afterRestart = events.filter((event) => event.seq > (firstRuntimeEvent?.seq ?? -1));
        assert.equal(
          afterRestart.some(
            (event) =>
              event.type === "provider.started" ||
              event.type === "tool.started" ||
              event.type === "run.completed",
          ),
          false,
          "no run work is replayed as new work",
        );
      } finally {
        await second.close();
      }
    },
  },
];
