import assert from "node:assert/strict";
import { sha256Hex } from "@novaade/contracts";
import {
  eventsOfType,
  expectNovaError,
  externalWrite,
  proposeRead,
  proposeWrite,
  startRun,
} from "@novaade/conformance";
import type { VerificationCase } from "@novaade/verification";
import { isCrashError, writeAtRoot } from "../support/common.js";

const REQUIREMENT = "A6 objective 3 — unknown outcome, task-scoped recovery, crashed read";

export const recoveryCases: VerificationCase[] = [
  {
    id: "INT-11",
    title: "An unresolved outcome blocks mutating work in a later run until an explicit reconciliation",
    layer: "integration",
    requirement: `${REQUIREMENT} (RUN-7, RUN-11, RUN-14, REC-6)`,
    invariants: ["RUN-7", "RUN-11", "RUN-14", "REC-6", "CMP-8"],
    requires: { targetCapabilities: ["crashInjection"] },
    async run(ctx) {
      let system = await ctx.target.create({
        dir: ctx.tempDir,
        crashAt: "tool.after_started_persist",
      });
      const baseHash = await externalWrite(system, "doc.txt", "base\n");
      const firstRun = await startRun(system);
      const proposal = await proposeWrite(system, "doc.txt", "planned\n", baseHash);
      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });
      await assert.rejects(
        system.execute({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
        }),
        isCrashError,
      );
      await writeAtRoot(ctx.tempDir, "doc.txt", "external\n");
      await system.dispose().catch(() => undefined);

      system = await ctx.target.create({ dir: ctx.tempDir, reconcilePolicy: "always_ask" });
      try {
        assert.equal(system.runState(), "blocked");
        assert.deepEqual([...system.unresolvedToolCallIds()], [proposal.toolCallId]);

        // Cancelling the run does not absolve the unknown side effect.
        await system.cancel({ reason: "start a new run" });
        assert.equal(system.runState(), "cancelled");
        assert.deepEqual([...system.unresolvedToolCallIds()], [proposal.toolCallId]);

        const second = await system.startTask({
          objective: "later run",
          message: "try again",
        });
        assert.notEqual(second.runId, firstRun);
        assert.equal(system.runState(), "blocked", "a new run starts blocked for mutations");
        await expectNovaError(
          system.propose({
            toolName: "write",
            args: { path: "doc.txt", content: "x\n", baseContentHash: baseHash },
          }),
          "RUN_BLOCKED",
        );
        const read = await proposeRead(system, "doc.txt");
        assert.equal(read.state, "approved", "reads remain available while blocked");

        const reconciled = await system.reconcile({
          toolCallId: proposal.toolCallId,
          resolution: "not_applied",
          decisionId: "A6-INT-11-user-decision",
          note: "reviewed the external change",
        });
        assert.equal(reconciled.mode, "user_decision");
        assert.equal(reconciled.resolution, "not_applied");
        assert.equal(system.runState(), "running");
        assert.deepEqual([...system.unresolvedToolCallIds()], []);

        const events = await system.events();
        const reconciledIndex = events.findIndex((event) => event.type === "tool.reconciled");
        const unblockedIndex = events.findIndex((event) => event.type === "run.unblocked");
        assert.ok(reconciledIndex >= 0 && unblockedIndex > reconciledIndex);
        await system.completeRun();
        assert.equal(system.runState(), "completed");
      } finally {
        await system.dispose().catch(() => undefined);
      }
    },
  },

  {
    id: "INT-12",
    title: "Probe: reconciliation of a terminal run's tool with no active run",
    layer: "integration",
    requirement: `${REQUIREMENT} — REC-14 terminal-run reconciliation (frozen partial row)`,
    invariants: ["REC-14", "REC-15", "RUN-11"],
    closes: ["REC-14"],
    // Documented contract issue; see the case reason and CONTRACT_ISSUE-2.
    blockingNotRun: false,
    requires: { targetCapabilities: ["crashInjection"] },
    async run(ctx) {
      let system = await ctx.target.create({
        dir: ctx.tempDir,
        crashAt: "tool.after_started_persist",
      });
      const baseHash = await externalWrite(system, "doc.txt", "base\n");
      const firstRun = await startRun(system);
      const proposal = await proposeWrite(system, "doc.txt", "planned\n", baseHash);
      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });
      await assert.rejects(
        system.execute({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
        }),
        isCrashError,
      );
      await writeAtRoot(ctx.tempDir, "doc.txt", "external\n");
      await system.dispose().catch(() => undefined);
      system = await ctx.target.create({ dir: ctx.tempDir, reconcilePolicy: "always_ask" });
      try {
        assert.equal(system.runState(), "blocked");

        await system.cancel({ reason: "terminal before reconciliation" });
        assert.equal(system.runState(), "cancelled", "run 1 is terminal");
        assert.deepEqual([...system.unresolvedToolCallIds()], [proposal.toolCallId]);

        // No active run exists. REC-14 prose says this reconciliation remains
        // available; the frozen admitCommand() rejects all commands from a
        // terminal run with RUN_TERMINAL. Report NOT_RUN (blocked) with the
        // reproduction instead of forcing either reading.
        let reconciled;
        try {
          reconciled = await system.reconcile({
            toolCallId: proposal.toolCallId,
            resolution: "not_applied",
            decisionId: "A6-INT-12-user-decision",
          });
        } catch (error) {
          const code = (error as { code?: string } | null)?.code;
          if (code === "RUN_TERMINAL") {
            const { CaseNotRun } = await import("@novaade/verification");
            throw new CaseNotRun(
              "CONTRACT_ISSUE: REC-14 says a terminal run's tool remains reconcilable while the task has unresolved outcomes, but frozen admitCommand() rejects command.tool.reconcile from a terminal run with RUN_TERMINAL when no later run is active. The later-active-run case is covered by unresolved-survives-cancel; this uncovered half cannot pass without a contract change. Reproduced by cancelling the blocked run and reconciling its tool.",
            );
          }
          throw error;
        }
        assert.equal(reconciled.mode, "user_decision");
        assert.equal(system.toolState(proposal.toolCallId), "reconciled_not_applied");
        assert.deepEqual([...system.unresolvedToolCallIds()], []);

        const third = await system.startTask({
          objective: "after terminal reconciliation",
          message: "continue",
        });
        assert.notEqual(third.runId, firstRun);
        assert.equal(system.runState(), "running", "the next run is not blocked");
        await system.completeRun();
        assert.equal(system.runState(), "completed");
      } finally {
        await system.dispose().catch(() => undefined);
      }
    },
  },

  {
    id: "INT-13",
    title: "A crashed read becomes tool.aborted and never blocks the run",
    layer: "integration",
    requirement: `${REQUIREMENT} (REC-1, READ-5)`,
    invariants: ["REC-1", "READ-5", "F9"],
    requires: { targetCapabilities: ["crashInjection"] },
    async run(ctx) {
      let system = await ctx.target.create({
        dir: ctx.tempDir,
        crashAt: "tool.read_after_started",
      });
      await externalWrite(system, "doc.txt", "readable\n");
      await startRun(system);
      const proposal = await proposeRead(system, "doc.txt");
      await assert.rejects(
        system.execute({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
        }),
        isCrashError,
      );

      await system.dispose().catch(() => undefined);
      system = await ctx.target.create({ dir: ctx.tempDir });
      try {
        assert.notEqual(system.runState(), "blocked");
        assert.equal(system.toolState(proposal.toolCallId), "aborted");
        const events = await system.events();
        assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
        const aborted = eventsOfType(events, "tool.aborted");
        assert.equal(aborted.length, 1);
        assert.equal(aborted[0]?.payload.reason, "crashed_during_read");
        // Mutating work is admitted normally.
        const next = await proposeWrite(
          system,
          "next.txt",
          "ok\n",
          sha256Hex(Buffer.from("", "utf8")),
        );
        assert.equal(next.state, "awaiting_approval");
        assert.notEqual(system.runState(), "blocked");
      } finally {
        await system.dispose().catch(() => undefined);
      }
    },
  },
];
