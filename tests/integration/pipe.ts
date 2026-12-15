import assert from "node:assert/strict";
import {
  CaseNotApplicable,
  PipeRpcClient,
  probePipeBackpressure,
} from "@novaade/verification";
import type { VerificationCase } from "@novaade/verification";
import {
  assertNoDuplicateIds,
  assertSeqContiguous,
  collectAll,
  commandEnvelope,
} from "../support/common.js";

const REQUIREMENT = "A6 objective 3 / RPC-7 / L3 — real sidecar pipe behavior";

export const pipeCases: VerificationCase[] = [
  {
    id: "INT-14",
    title: "Backpressure crosses the real sidecar pipe, fails with BACKPRESSURE, and resynchronizes",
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
        projectId: "novaade-project",
        taskId: "task-1",
        maxQueuedEvents: 16,
      });
      if (spec.capabilities?.backpressureOverPipe !== true) {
        if (ctx.mode === "baseline") {
          throw new CaseNotApplicable(
            "the frozen reference RPC server writes notifications without honoring stdout backpressure; BACKPRESSURE is only proven at the transport there, so RPC-7 stays partial for the reference (L3)",
          );
        }
        throw new Error(
          "the real sidecar spawn spec does not declare capabilities.backpressureOverPipe; TRANS-10/RPC-7 is not proven end-to-end",
        );
      }
      const result = await probePipeBackpressure({
        spec,
        projectId: "novaade-project",
        taskId: "task-1",
        eventCount: 600,
        timeoutMs: 90_000,
      });
      assert.equal(result.failureCode, "BACKPRESSURE");
      assert.equal(typeof result.lastDeliveredSeq, "number");
      assert.equal(result.resyncFirstSeq, (result.lastDeliveredSeq ?? -2) + 1);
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
        projectId: "novaade-project",
        taskId: "task-1",
      });
      const first = PipeRpcClient.spawn(spec);
      let firstEvents;
      let firstHead;
      let runId;
      try {
        const init = await first.initialize();
        const started = await first.request<{ runId: string }>("novaade/command", {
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
          await first.request("novaade/command", {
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
