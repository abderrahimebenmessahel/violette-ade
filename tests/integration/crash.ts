import assert from "node:assert/strict";
import path from "node:path";
import { newUuid, sha256Hex } from "@violette/contracts";
import {
  eventsOfType,
  expectVioletteError,
  externalWrite,
  proposeWrite,
  readProjectFile,
  startRun,
} from "@violette/conformance";
import type { ConformanceSystem } from "@violette/conformance";
import type { VerificationCase } from "@violette/verification";
import {
  appendFramedRow,
  isCrashError,
  readAtRoot,
  writeAtRoot,
} from "../support/common.js";

const REQUIREMENT = "A6 objective 3 — crash matrix and reconciliation";

export const crashCases: VerificationCase[] = [
  {
    id: "INT-06",
    title: "Crash before tool.started leaves no side effect and does not retry",
    layer: "integration",
    requirement: `${REQUIREMENT} (REC-7, TOOL-8)`,
    invariants: ["REC-7", "TOOL-8", "FS-3", "FS-4"],
    requires: { targetCapabilities: ["crashInjection"] },
    async run(ctx) {
      let system = await ctx.target.create({
        dir: ctx.tempDir,
        crashAt: "tool.before_started_persist",
      });
      const base = "base\n";
      const baseHash = await externalWrite(system, "safe.txt", base);
      await startRun(system);
      const proposal = await proposeWrite(system, "safe.txt", "mutated\n", baseHash);
      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });
      const executeCommandId = newUuid();
      await assert.rejects(
        system.execute({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
          commandId: executeCommandId,
        }),
        isCrashError,
      );

      await system.dispose().catch(() => undefined);
      system = await ctx.target.create({ dir: ctx.tempDir });
      try {
        const events = await system.events();
        assert.equal(eventsOfType(events, "tool.started").length, 0);
        assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
        const aborted = eventsOfType(events, "tool.aborted");
        assert.equal(aborted.length, 1);
        assert.equal(aborted[0]?.payload.reason, "crashed_before_start");
        assert.equal(await readProjectFile(system, "safe.txt"), base);
        assert.equal((await system.verifyCanon()).ok, true);
        await expectVioletteError(
          system.execute({
            toolCallId: proposal.toolCallId,
            proposalHash: proposal.proposalHash,
            commandId: executeCommandId,
          }),
          "COMMAND_OUTCOME_UNKNOWN",
        );
        await expectVioletteError(
          system.execute({
            toolCallId: proposal.toolCallId,
            proposalHash: proposal.proposalHash,
            commandId: newUuid(),
          }),
          "TOOL_ALREADY_FINISHED",
        );
      } finally {
        await system.dispose();
      }
    },
  },

  {
    id: "INT-07",
    title: "Crash after tool.started before mutation reconciles as not_applied and removes the temp file",
    layer: "integration",
    requirement: `${REQUIREMENT} (REC-1, REC-2, REC-8)`,
    invariants: ["REC-1", "REC-2", "REC-8", "FS-5"],
    requires: { targetCapabilities: ["crashInjection"] },
    async run(ctx) {
      let system = await ctx.target.create({
        dir: ctx.tempDir,
        crashAt: "tool.after_temp_fsynced",
      });
      const base = "base\n";
      const baseHash = await externalWrite(system, "doc.txt", base);
      await startRun(system);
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

      await system.dispose().catch(() => undefined);
      system = await ctx.target.create({ dir: ctx.tempDir });
      try {
        const events = await system.events();
        assert.equal(eventsOfType(events, "tool.started").length, 1);
        assert.equal(eventsOfType(events, "tool.finished").length, 0);
        const unknown = eventsOfType(events, "tool.outcome_unknown");
        const reconciled = eventsOfType(events, "tool.reconciled");
        assert.equal(unknown.length, 1);
        assert.equal(reconciled.length, 1);
        assert.equal(reconciled[0]?.payload.mode, "hash_evidence");
        assert.equal(reconciled[0]?.payload.resolution, "not_applied");
        assert.equal(reconciled[0]?.payload.decisionId, null);
        assert.equal(system.toolState(proposal.toolCallId), "reconciled_not_applied");
        assert.equal(await readProjectFile(system, "doc.txt"), base);
        assert.equal(await readAtRoot(ctx.tempDir, ".violette-tmp-" + proposal.toolCallId), null);
        assert.equal(system.runState(), "running");
        await system.completeRun();
      } finally {
        await system.dispose();
      }
    },
  },

  {
    id: "INT-08",
    title: "Crash after rename before tool.finished reconciles as applied and never rewrites the file",
    layer: "integration",
    requirement: `${REQUIREMENT} (REC-2, REC-9, FS-7)`,
    invariants: ["REC-2", "REC-9", "TEX-11", "FS-7"],
    requires: { targetCapabilities: ["crashInjection"] },
    async run(ctx) {
      const base = "before\n";
      const next = "after\n";
      let system = await ctx.target.create({ dir: ctx.tempDir, crashAt: "tool.after_rename" });
      const baseHash = await externalWrite(system, "doc.txt", base);
      await startRun(system);
      const proposal = await proposeWrite(system, "doc.txt", next, baseHash);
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
      assert.equal(await readAtRoot(ctx.tempDir, "doc.txt"), next, "rename survived the crash");

      const bytesBeforeRecovery = await readAtRoot(ctx.tempDir, "doc.txt");
      await system.dispose().catch(() => undefined);
      system = await ctx.target.create({ dir: ctx.tempDir });
      try {
        assert.equal(await readProjectFile(system, "doc.txt"), next);
        assert.equal(await readAtRoot(ctx.tempDir, "doc.txt"), bytesBeforeRecovery);
        const events = await system.events();
        assert.equal(eventsOfType(events, "tool.finished").length, 0);
        assert.equal(eventsOfType(events, "tool.started").length, 1);
        const reconciled = eventsOfType(events, "tool.reconciled");
        assert.equal(reconciled.length, 1);
        assert.equal(reconciled[0]?.payload.resolution, "applied");
        assert.equal(
          reconciled[0]?.payload.evidence.observedContentHash,
          sha256Hex(Buffer.from(next, "utf8")),
        );
        assert.equal(system.toolState(proposal.toolCallId), "reconciled_applied");
        await expectVioletteError(
          system.execute({
            toolCallId: proposal.toolCallId,
            proposalHash: proposal.proposalHash,
            commandId: newUuid(),
          }),
          "TOOL_ALREADY_FINISHED",
        );
        assert.equal(await readProjectFile(system, "doc.txt"), next);
      } finally {
        await system.dispose();
      }
    },
  },

  {
    id: "INT-09",
    title: "Torn tool.started / tool.finished appends are repaired only by explicit human decision",
    layer: "integration",
    requirement: `${REQUIREMENT} (CANON-9, CANON-10)`,
    invariants: ["CANON-9", "CANON-10", "REC-1", "REC-7", "REC-9"],
    requires: { targetCapabilities: ["crashInjection", "canonRepair"] },
    async run(ctx) {
      // Part A: the append recording tool.started tears.
      let system = await ctx.target.create({
        dir: ctx.tempDir,
        crashAt: "canon.torn_tool_started",
      });
      const baseA = await externalWrite(system, "a.txt", "base\n");
      await startRun(system);
      const proposalA = await proposeWrite(system, "a.txt", "next\n", baseA);
      await system.decide({
        toolCallId: proposalA.toolCallId,
        proposalHash: proposalA.proposalHash,
        decision: "approve",
      });
      await assert.rejects(
        system.execute({
          toolCallId: proposalA.toolCallId,
          proposalHash: proposalA.proposalHash,
        }),
        isCrashError,
      );
      await assert.rejects(
        ctx.target.create({ dir: ctx.tempDir }),
        (error: unknown) => (error as { code?: string }).code === "CANON_TRUNCATED_TAIL",
        "an unrepaired torn tail must be refused",
      );
      await system.dispose().catch(() => undefined);
      system = await ctx.target.create({
        dir: ctx.tempDir,
        repair: { decisionId: "A6-INT-09-repair-started", confirmed: true },
      });
      try {
        assert.equal((await system.verifyCanon()).ok, true);
        assert.equal(system.toolState(proposalA.toolCallId), "aborted");
        assert.equal(await readProjectFile(system, "a.txt"), "base\n");
        const events = await system.events();
        assert.equal(eventsOfType(events, "canon.repaired").length, 1);
        assert.equal(eventsOfType(events, "tool.finished").length, 0);
        await system.completeRun();
      } finally {
        await system.dispose();
      }

      // Part B: tool.finished tears after the rename.
      const tornDir = path.join(ctx.tempDir, "part-b");
      system = await ctx.target.create({
        dir: tornDir,
        crashAt: "canon.torn_tool_finished",
      });
      const baseB = await externalWrite(system, "b.txt", "before\n");
      await startRun(system);
      const proposalB = await proposeWrite(system, "b.txt", "after\n", baseB);
      await system.decide({
        toolCallId: proposalB.toolCallId,
        proposalHash: proposalB.proposalHash,
        decision: "approve",
      });
      await assert.rejects(
        system.execute({
          toolCallId: proposalB.toolCallId,
          proposalHash: proposalB.proposalHash,
        }),
        isCrashError,
      );
      assert.equal(await readAtRoot(tornDir, "b.txt"), "after\n");
      await system.dispose().catch(() => undefined);
      system = await ctx.target.create({
        dir: tornDir,
        repair: { decisionId: "A6-INT-09-repair-finished", confirmed: true },
      });
      try {
        assert.equal((await system.verifyCanon()).ok, true);
        assert.equal(system.toolState(proposalB.toolCallId), "reconciled_applied");
        assert.equal(system.runState(), "running");
        const events = await system.events();
        assert.equal(eventsOfType(events, "canon.repaired").length, 1);
        assert.equal(eventsOfType(events, "tool.finished").length, 0);
        const reconciled = eventsOfType(events, "tool.reconciled");
        assert.equal(reconciled.length, 1);
        assert.equal(reconciled[0]?.payload.resolution, "applied");
        assert.equal(await readProjectFile(system, "b.txt"), "after\n");
      } finally {
        await system.dispose();
      }
    },
  },

  {
    id: "INT-10",
    title: "An interrupted reconciliation is re-entered on startup and the run leaves blocked",
    layer: "integration",
    requirement: `${REQUIREMENT} (REC-12, REC-13)`,
    invariants: ["REC-6", "REC-10", "REC-12", "REC-13"],
    requires: { targetCapabilities: ["crashInjection", "canonCorruptionHook"] },
    async run(ctx) {
      let system = await ctx.target.create({
        dir: ctx.tempDir,
        crashAt: "tool.after_started_persist",
      });
      await externalWrite(system, "doc.txt", "base\n");
      const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));
      const runId = await startRun(system);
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
      // Force ambiguous evidence so hash evidence cannot decide automatically.
      await writeAtRoot(ctx.tempDir, "doc.txt", "external\n");
      await system.dispose().catch(() => undefined);
      system = await ctx.target.create({
        dir: ctx.tempDir,
        reconcilePolicy: "always_ask",
      });
      try {
        assert.equal(system.runState(), "blocked");
        const unknown = eventsOfType(await system.events(), "tool.outcome_unknown")[0];
        assert.ok(unknown !== undefined);

        // Crash window: tool.reconciled is durable, run.unblocked is not. The
        // row is fabricated while the system still has a readable branch head.
        await appendFramedRow(
          system,
          "tool.reconciled",
          {
            toolCallId: proposal.toolCallId,
            mode: "user_decision",
            resolution: "not_applied",
            evidence: unknown.payload.evidence,
            decidedBy: "user",
            decisionId: "A6-INT-10-decision",
          },
          runId,
        );
      } finally {
        await system.dispose().catch(() => undefined);
      }

      system = await ctx.target.create({ dir: ctx.tempDir });
      try {
        assert.equal(system.toolState(proposal.toolCallId), "reconciled_not_applied");
        assert.equal(system.runState(), "running", "recovery repairs blocked-with-zero");
        const events = await system.events();
        assert.ok(
          events.some((event) => event.type === "runtime.restarted"),
          "restart is durable",
        );
        assert.equal(eventsOfType(events, "run.unblocked").length, 1);
        await system.completeRun();
      } finally {
        await system.dispose().catch(() => undefined);
      }
    },
  },
];

/** Kept for type clarity in later cases. */
export type CrashSystem = ConformanceSystem;
