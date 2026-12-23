import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  EMPTY_CONTENT_HASH,
  sha256Hex,
  type ProviderFrame,
  type ProviderPort,
} from "@violette/contracts";
import {
  appendFramedRow,
  eventsOfType,
  expectVioletteError,
  externalWrite,
  newFakeProvider,
  proposeRead,
  proposeWrite,
  readProjectFile,
  scenario,
  startRun,
} from "../kit/helpers.ts";
import { SimulatedCrash } from "../reference/fs-audit.ts";

export const sequentialRunsScenario = scenario(
  "sequential-runs-per-task",
  "Sequential runs are keyed by runId; terminal run records are immutable and replay is exact",
  ["RUN-3", "RUN-3a", "RUN-5", "RUN-9", "CAN-7", "TRANS-6"],
  async (ctx) => {
    let system = await ctx.newSystem();
    const first = await startRun(system);
    await system.completeRun();
    assert.equal(system.runState(), "completed");

    const second = await system.startTask({ objective: "second", message: "again" });
    assert.notEqual(second.runId, first);
    assert.equal(system.runState(), "running");
    // At most one active run per task.
    await expectVioletteError(
      system.startTask({ objective: "overlap", message: "overlap" }),
      "RUN_ALREADY_ACTIVE",
    );
    await system.completeRun();

    const third = await system.startTask({ objective: "third", message: "third" });
    assert.notEqual(third.runId, second.runId);
    await system.cancel({ reason: "stop" });
    assert.equal(system.runState(), "cancelled");

    const fourth = await system.startTask({ objective: "fourth", message: "fourth" });
    assert.notEqual(fourth.runId, third.runId);
    await system.dispose();

    // Replay reconstructs every run; the active run is the last started one.
    system = await ctx.newSystem();
    try {
      const events = await system.events();
      const starts = eventsOfType(events, "run.started");
      assert.deepEqual(
        starts.map((event) => event.runId),
        [first, second.runId, third.runId, fourth.runId],
        "each run is a separate record",
      );
      const cancelled = eventsOfType(events, "run.cancelled");
      assert.equal(cancelled.length, 1);
      assert.equal(system.runState(), "running");
      // Every run has at most one terminal event.
      for (const runId of [first, second.runId, third.runId]) {
        const terminal = events.filter(
          (event) =>
            event.runId === runId &&
            (event.type === "run.completed" ||
              event.type === "run.cancelled" ||
              event.type === "run.failed"),
        );
        assert.equal(terminal.length, 1, `run ${runId} must have one terminal event`);
      }
      const verify = await system.verifyCanon();
      assert.equal(verify.ok, true);
    } finally {
      await system.dispose();
    }
  },
);

export const cancelRacesCompletionScenario = scenario(
  "cancel-races-provider-completion",
  "Cancelling as the provider completes yields exactly one terminal outcome and never INTERNAL_ERROR",
  ["CAN-1", "CAN-7", "CAN-8", "RUN-5"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      let release!: () => void;
      const aboutToComplete = new Promise<void>((resolve) => {
        release = resolve;
      });
      const provider: ProviderPort = {
        providerId: "completion-gate",
        model: "completion-gate-1",
        async *stream(): AsyncIterable<ProviderFrame> {
          const text = "z".repeat(60_000);
          yield { type: "delta", text };
          release();
          yield { type: "completed", message: text, frameCount: 1 };
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        },
      };
      const turnPromise = system.startTurn(provider);
      await aboutToComplete;
      const cancelled = await system.cancel({ reason: "race the completion" });
      assert.ok(["provider", "approval", "idle", "tool"].includes(cancelled.stage));
      await turnPromise.catch(() => undefined);

      assert.notEqual(system.runState(), "cancelling");
      const events = await system.events();
      assert.equal(
        eventsOfType(events, "run.cancelled").length + eventsOfType(events, "run.completed").length,
        1,
        "exactly one terminal event",
      );
      assert.equal(eventsOfType(events, "run.failed").length, 0);
    } finally {
      await system.dispose();
    }
  },
);

export const oneProviderTurnScenario = scenario(
  "one-provider-turn-and-one-outstanding-tool",
  "At most one provider turn and one outstanding tool call exist per run",
  ["RUN-10", "F10", "TURN_IN_PROGRESS"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      const first = newFakeProvider({ text: "first output", gateAfterFrame: 1 });
      const second = newFakeProvider({ text: "second output" });
      const firstTurn = system.startTurn(first);
      await first.waitForFrame(1);
      await expectVioletteError(system.startTurn(second), "TURN_IN_PROGRESS");
      first.releaseGate();
      const result = await firstTurn;
      assert.equal(result.message, "first output");
      assert.equal(second.calls.length, 0, "the second turn never reached the provider");

      // One outstanding tool call: a second proposal is refused until the
      // first reaches a terminal or parked state.
      const write = await proposeWrite(system, "one.txt", "x\n", EMPTY_CONTENT_HASH);
      await expectVioletteError(
        system.propose({
          toolName: "write",
          args: { path: "two.txt", content: "y\n", baseContentHash: EMPTY_CONTENT_HASH },
        }),
        "TOOL_IN_PROGRESS",
      );
      await system.decide({
        toolCallId: write.toolCallId,
        proposalHash: write.proposalHash,
        decision: "approve",
      });
      await system.execute({ toolCallId: write.toolCallId, proposalHash: write.proposalHash });
      const read = await proposeRead(system, "one.txt");
      assert.equal(read.state, "approved");
    } finally {
      await system.dispose();
    }
  },
);

export const taskScopedUnresolvedScenario = scenario(
  "unresolved-survives-cancel",
  "A cancelled run does not clear unresolved mutating outcomes; the next run starts blocked",
  ["RUN-14", "F14", "REC-11", "RUN-7", "REC-6"],
  async (ctx) => {
    let system = await ctx.newSystem({ crashAt: "tool.after_started_persist" });
    const baseHash = await externalWrite(system, "doc.txt", "base\n");
    const runA = await startRun(system);
    const proposal = await proposeWrite(system, "doc.txt", "planned\n", baseHash);
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    await assert.rejects(
      system.execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash }),
      (error: unknown) => error instanceof SimulatedCrash,
    );
    // Make the hash evidence ambiguous.
    await externalWrite(system, "doc.txt", "external interference\n");
    system = await ctx.newSystem({ reconcilePolicy: "always_ask" });
    assert.equal(system.runState(), "blocked");
    assert.deepEqual(system.unresolvedToolCallIds(), [proposal.toolCallId]);

    // Cancelling run A is allowed and does not absolve the unknown effect.
    await system.cancel({ reason: "give up on this run" });
    assert.equal(system.runState(), "cancelled");

    // Run B starts blocked for mutations but keeps reads and reconciliation.
    const runB = await system.startTask({ objective: "run B", message: "try again" });
    assert.notEqual(runB.runId, runA);
    assert.equal(system.runState(), "blocked");
    await expectVioletteError(
      system.propose({
        toolName: "write",
        args: { path: "other.txt", content: "x", baseContentHash: EMPTY_CONTENT_HASH },
      }),
      "RUN_BLOCKED",
    );
    const read = await proposeRead(system, "doc.txt");
    await system.execute({ toolCallId: read.toolCallId, proposalHash: read.proposalHash });

    // Compile includes the task-scoped unresolved outcome for the new run.
    const compiled = await system.compile({
      compileId: "9b8c0a0c-0000-4000-8000-000000000001",
      userMessage: "what now?",
      budget: { maxPromptBytes: 64 * 1024, maxEstimatedTokens: null },
      selection: { mode: "provided", rowIndices: [], sessionSummary: null, selectionHash: null },
    });
    assert.deepEqual(compiled.provenance.unresolvedToolCallIds, [proposal.toolCallId]);

    await system.reconcile({
      toolCallId: proposal.toolCallId,
      resolution: "not_applied",
      decisionId: "human-decision-1",
    });
    assert.equal(system.runState(), "running");
    assert.deepEqual(system.unresolvedToolCallIds(), []);
    const after = await proposeWrite(system, "after.txt", "ok\n", EMPTY_CONTENT_HASH);
    assert.equal(after.state, "awaiting_approval");
    await system.dispose();
  },
);

export const reconcileWindowScenario = scenario(
  "reconcile-window-is-reentrant",
  "A blocked run with zero unresolved outcomes is repaired on startup",
  ["REC-6", "REC-10", "REC-12", "REC-13"],
  async (ctx) => {
    let system = await ctx.newSystem({ crashAt: "tool.after_started_persist" });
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
      system.execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash }),
      (error: unknown) => error instanceof SimulatedCrash,
    );
    await externalWrite(system, "doc.txt", "external\n");
    system = await ctx.newSystem({ reconcilePolicy: "always_ask" });
    assert.equal(system.runState(), "blocked");
    const unknown = eventsOfType(await system.events(), "tool.outcome_unknown")[0];
    assert.ok(unknown !== undefined);
    const events = await system.events();
    const originalEvents = events.length;
    await system.dispose();

    // Model a crash: `tool.reconciled` is durable, `run.unblocked` is not.
    await appendFramedRow(
      system,
      "tool.reconciled",
      {
        toolCallId: proposal.toolCallId,
        mode: "user_decision",
        resolution: "not_applied",
        evidence: unknown.payload.evidence,
        decidedBy: "user",
        decisionId: "crash-window-decision",
      },
      runId,
    );

    system = await ctx.newSystem();
    try {
      assert.equal(system.toolState(proposal.toolCallId), "reconciled_not_applied");
      assert.equal(system.runState(), "running", "recovery repairs blocked-with-zero");
      const after = await system.events();
      assert.equal(
        after.length,
        originalEvents + 3,
        "fabricated reconciled row, runtime.restarted, and run.unblocked",
      );
      await system.completeRun();
    } finally {
      await system.dispose();
    }
  },
);

export const crashedReadScenario = scenario(
  "crashed-read-aborts-and-does-not-block",
  "A read that crashed mid-execution becomes tool.aborted and never blocks the run",
  ["REC-1", "F9", "RUN-7"],
  async (ctx) => {
    let system = await ctx.newSystem({ crashAt: "tool.read_after_started" });
    await externalWrite(system, "doc.txt", "readable\n");
    await startRun(system);
    const proposal = await proposeRead(system, "doc.txt");
    await assert.rejects(
      system.execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash }),
      (error: unknown) => error instanceof SimulatedCrash,
    );
    system = await ctx.newSystem();
    try {
      assert.notEqual(system.runState(), "blocked");
      assert.equal(system.toolState(proposal.toolCallId), "aborted");
      const events = await system.events();
      assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
      const aborted = eventsOfType(events, "tool.aborted");
      assert.equal(aborted.length, 1);
      assert.equal(aborted[0]?.payload.reason, "crashed_during_read");
      // Mutating work is admitted normally.
      const next = await proposeWrite(system, "next.txt", "ok\n", EMPTY_CONTENT_HASH);
      assert.equal(next.state, "awaiting_approval");
    } finally {
      await system.dispose();
    }
  },
);

export const canonRepairScenario = scenario(
  "canon-repair-incomplete-final-frame",
  "Only an incomplete final frame is repairable, with a human decisionId, quarantine, and canon.repaired",
  ["CANON-3", "CANON-9", "CANON-10", "F5"],
  async (ctx) => {
    let system = await ctx.newSystem();
    await startRun(system);
    await system.hooks.appendCanonBytes?.("VIOLETTE-CANON-FRAME 2 42 ");
    const torn = await system.verifyCanon();
    assert.equal(torn.ok, false);
    if (torn.ok) throw new Error("expected a torn frame");
    assert.equal(torn.failures[0]?.kind, "incomplete_final_frame");
    await system.dispose();

    const { readFile: read, readdir } = await import("node:fs/promises");
    const branchPath = join(ctx.dir, ".violette", "canon", "main.branch");
    const originalBytes = await read(branchPath);

    await assert.rejects(
      ctx.target.create({ dir: ctx.dir }),
      (error: unknown) => (error as { code?: string }).code === "CANON_TRUNCATED_TAIL",
    );

    system = await ctx.target.create({
      dir: ctx.dir,
      repair: { decisionId: "human-repair-1", confirmed: true },
    });
    try {
      const repaired = eventsOfType(await system.events(), "canon.repaired");
      assert.equal(repaired.length, 1);
      assert.equal(repaired[0]?.payload.decisionId, "human-repair-1");
      assert.equal(repaired[0]?.payload.discardedSuffixBytes > 0, true);
      assert.equal(repaired[0]?.payload.discardedSuffixDigest.length, 64);
      assert.equal(repaired[0]?.payload.originalFileDigest, sha256Hex(originalBytes));
      const verify = await system.verifyCanon();
      assert.equal(verify.ok, true);

      const quarantine = await readdir(join(ctx.dir, ".violette", "canon", "quarantine"));
      const frameFile = quarantine.find((name) => name.endsWith(".frame"));
      assert.ok(frameFile !== undefined, "the original bytes are preserved");
      const preserved = await read(join(ctx.dir, ".violette", "canon", "quarantine", frameFile));
      assert.deepEqual(preserved, originalBytes, "quarantine holds the original file bytes");
      // Normal operation resumed.
      const next = await proposeWrite(system, "after-repair.txt", "ok\n", EMPTY_CONTENT_HASH);
      assert.equal(next.state, "awaiting_approval");
    } finally {
      await system.dispose();
    }
  },
  { canonRepair: true },
);

export const canonRepairRefusalScenario = scenario(
  "canon-repair-refuses-non-tail-corruption",
  "Corruption in a complete frame remains fatal even when repair is requested",
  ["CANON-3", "CANON-9", "F5"],
  async (ctx) => {
    const system = await ctx.newSystem();
    await startRun(system);
    await system.hooks.appendCanonBytes?.('{"not":"a canon frame"}\n');
    await system.dispose();
    await assert.rejects(
      ctx.target.create({
        dir: ctx.dir,
        repair: { decisionId: "human-repair-2", confirmed: true },
      }),
      (error: unknown) => (error as { code?: string }).code === "CANON_MALFORMED_ROW",
    );
  },
  { canonRepair: true },
);

export const leaseOverrideScenario = scenario(
  "lease-requires-human-override",
  "A legacy or ambiguous lease needs an explicit human override and records canon.lease_broken",
  ["CANON-1", "CANON-1a", "CANON-1b", "F13"],
  async (ctx) => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const project = join(ctx.dir, "legacy-project");
    await mkdir(join(project, ".violette", "canon"), { recursive: true });
    const lockPath = join(project, ".violette", "canon", "main.lock");
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, branchId: "main", startedAt: new Date().toISOString() }),
      "utf8",
    );

    await assert.rejects(
      ctx.target.create({ dir: project }),
      (error: unknown) => (error as { code?: string }).code === "CANON_LOCKED",
    );

    // A lock with owner/fencing but no boot identity is ambiguous, not dead:
    // it still requires a human override rather than an automatic takeover.
    await writeFile(
      lockPath,
      JSON.stringify({
        ownerId: "previous-owner",
        pid: process.pid,
        processCreationTime: null,
        bootId: null,
        fencingToken: "previous-fence",
        acquiredAt: new Date().toISOString(),
      }),
      "utf8",
    );
    await assert.rejects(
      ctx.target.create({ dir: project }),
      (error: unknown) => (error as { code?: string }).code === "CANON_LOCKED",
    );
    // Reset to the legacy lock for the override assertions below.
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, branchId: "main", startedAt: new Date().toISOString() }),
      "utf8",
    );

    const system = await ctx.target.create({
      dir: project,
      leaseOverride: { decisionId: "human-unlock-1", confirmed: true },
    });
    try {
      const broken = eventsOfType(await system.events(), "canon.lease_broken");
      assert.equal(broken.length, 1);
      assert.equal(broken[0]?.payload.decisionId, "human-unlock-1");
      assert.equal(broken[0]?.payload.reason, "legacy_lock");
      assert.equal(broken[0]?.payload.previous?.pid, process.pid);
      assert.equal((await system.verifyCanon()).ok, true);

      // A demonstrably live lease is never overridden, even by a human.
      await assert.rejects(
        ctx.target.create({
          dir: project,
          leaseOverride: { decisionId: "human-unlock-2", confirmed: true },
        }),
        (error: unknown) => (error as { code?: string }).code === "CANON_LOCKED",
      );
    } finally {
      await system.dispose();
    }
  },
);

export const tornToolAppendScenario = scenario(
  "torn-tool-started-and-finished-appends",
  "A crash inside the tool.started or tool.finished append leaves an incomplete frame that repair makes recoverable",
  ["CANON-9", "CANON-10", "F5", "REC-1", "REC-7", "REC-9"],
  async (ctx) => {
    // Part A: the append that would have recorded tool.started tears. The row is
    // not durable, so there is no side effect and recovery aborts the tool.
    let system = await ctx.newSystem({ crashAt: "canon.torn_tool_started" });
    const baseA = await externalWrite(system, "a.txt", "base\n");
    const runA = await startRun(system);
    const proposalA = await proposeWrite(system, "a.txt", "next\n", baseA);
    await system.decide({
      toolCallId: proposalA.toolCallId,
      proposalHash: proposalA.proposalHash,
      decision: "approve",
    });
    await assert.rejects(
      system.execute({ toolCallId: proposalA.toolCallId, proposalHash: proposalA.proposalHash }),
      (error: unknown) => error instanceof SimulatedCrash,
    );
    await system.dispose();
    await assert.rejects(
      ctx.newSystem(),
      (error: unknown) => (error as { code?: string }).code === "CANON_TRUNCATED_TAIL",
    );
    system = await ctx.newSystem({
      repair: { decisionId: "repair-torn-started", confirmed: true },
    });
    try {
      assert.equal((await system.verifyCanon()).ok, true);
      assert.equal(system.toolState(proposalA.toolCallId), "aborted");
      assert.equal(await readProjectFile(system, "a.txt"), "base\n");
      const events = await system.events();
      assert.equal(eventsOfType(events, "tool.finished").length, 0);
      assert.equal(eventsOfType(events, "canon.repaired").length, 1);
      await system.completeRun();
      void runA;
    } finally {
      await system.dispose();
    }

    // Part B: the append that would have recorded tool.finished tears after the
    // rename. tool.started is durable, so recovery decides from the post hash.
    system = await ctx.newSystem({ crashAt: "canon.torn_tool_finished" });
    const baseB = await externalWrite(system, "b.txt", "before\n");
    await startRun(system);
    const proposalB = await proposeWrite(system, "b.txt", "after\n", baseB);
    await system.decide({
      toolCallId: proposalB.toolCallId,
      proposalHash: proposalB.proposalHash,
      decision: "approve",
    });
    await assert.rejects(
      system.execute({ toolCallId: proposalB.toolCallId, proposalHash: proposalB.proposalHash }),
      (error: unknown) => error instanceof SimulatedCrash,
    );
    assert.equal(await readProjectFile(system, "b.txt"), "after\n", "the rename survived");
    await system.dispose();

    system = await ctx.newSystem({
      repair: { decisionId: "repair-torn-finished", confirmed: true },
    });
    try {
      assert.equal((await system.verifyCanon()).ok, true);
      assert.equal(system.toolState(proposalB.toolCallId), "reconciled_applied");
      assert.equal(system.runState(), "running");
      const events = await system.events();
      assert.equal(eventsOfType(events, "tool.finished").length, 0);
      const reconciled = eventsOfType(events, "tool.reconciled");
      assert.equal(reconciled.length, 1);
      assert.equal(reconciled[0]?.payload.resolution, "applied");
      assert.equal(await readProjectFile(system, "b.txt"), "after\n");
    } finally {
      await system.dispose();
    }
  },
  { crashInjection: true, canonRepair: true },
);

export const transportBackpressureScenario = scenario(
  "transport-backpressure-bounds-subscriber-queues",
  "A slow subscriber fails with BACKPRESSURE and the last delivered seq, then resynchronizes",
  ["TRANS-10", "F15"],
  async (ctx) => {
    const system = await ctx.newSystem({ maxQueuedEvents: 2 });
    try {
      await startRun(system);
      const iterator = system.subscribe(-1)[Symbol.asyncIterator]();
      const first = await iterator.next();
      assert.equal(first.done, false);
      const firstSeq = first.value?.seq ?? -1;
      // Do not consume; fill the bounded queue and overflow it.
      await system.appendSessionSummary({ summary: "one" });
      await system.appendSessionSummary({ summary: "two" });
      await system.appendSessionSummary({ summary: "three" });
      await system.appendSessionSummary({ summary: "four" });
      // Events already queued are delivered; the next pull fails the
      // subscription rather than growing the queue without bound.
      let error: { code?: string; details?: unknown } | null = null;
      for (let pull = 0; pull < 24; pull += 1) {
        try {
          await iterator.next();
        } catch (reason) {
          error = reason as { code?: string; details?: unknown };
          break;
        }
      }
      assert.equal(error?.code, "BACKPRESSURE");
      const details = error?.details as { lastDeliveredSeq?: number } | undefined;
      assert.equal(typeof details?.lastDeliveredSeq, "number");

      // Resubscribe from the last delivered seq, not from the beginning.
      const resync = system.subscribe(firstSeq)[Symbol.asyncIterator]();
      const next = await resync.next();
      assert.equal(next.value?.seq, firstSeq + 1);
      await resync.return?.();
    } finally {
      await system.dispose();
    }
  },
);

export const canonSizeMetricScenario = scenario(
  "canon-size-metric-is-not-an-event",
  "Crossing the size threshold reports a non-Canon warning once and writes no event",
  ["CANON-11", "F20"],
  async (ctx) => {
    const system = await ctx.newSystem({ sizeWarningBytes: 1 });
    try {
      await startRun(system);
      const first = await system.sizeMetric();
      assert.equal(first.warning, true);
      assert.equal(first.warningThresholdBytes, 1);
      const second = await system.sizeMetric();
      assert.equal(second.warning, false, "one warning per crossing, not one per call");
      const events = await system.events();
      assert.equal(
        events.some((event) => (event.type as string) === "canon.size_warning"),
        false,
        "the warning is a metric, never a durable event",
      );
      // Starting a new branch is the documented remedy; it leaves this one intact.
      assert.equal((await system.verifyCanon()).ok, true);
      const cost = await system.verificationCost();
      assert.ok(cost.bytes > 0);
      assert.ok(cost.rows > 0);
      assert.ok(cost.durationMs >= 0, "startup verification cost is measured");
    } finally {
      await system.dispose();
    }
  },
);
