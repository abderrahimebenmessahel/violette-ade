import assert from "node:assert/strict";
import { EMPTY_CONTENT_HASH, newUuid, sha256Hex } from "@novaade/contracts";
import {
  EMPTY_HASH,
  assertContiguous,
  compileWithDefaults,
  eventsOfType,
  expectNovaError,
  externalWrite,
  newFakeProvider,
  proposeRead,
  proposeWrite,
  readProjectFile,
  scenario,
  selection,
  startRun,
} from "../kit/helpers.ts";
import { SimulatedCrash } from "../reference/fs-audit.ts";
import { ReferenceCompiler } from "../reference/compiler.ts";

export const duplicateCommandScenario = scenario(
  "duplicate-command-delivery",
  "Duplicate command delivery is idempotent and performs no second mutation",
  ["TEX-2", "TEX-3", "TOOL-1", "TOOL-7", "RUN-3", "TRANS-9", "TOOL-5"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      await expectNovaError(
        system.startTask({ objective: "second", message: "second" }),
        "RUN_ALREADY_ACTIVE",
      );
      await expectNovaError(
        system.propose({ toolName: "bash" as never, args: { path: "x" } as never }),
        "TOOL_NOT_ALLOWED",
      );
      const proposeCommandId = "11111111-1111-4111-8111-111111111111";
      const first = await proposeWrite(system, "a.txt", "one\n", EMPTY_HASH, proposeCommandId);
      const duplicate = await proposeWrite(system, "a.txt", "one\n", EMPTY_HASH, proposeCommandId);

      assert.equal(duplicate.toolCallId, first.toolCallId);
      assert.equal(duplicate.replayed, true);
      let events = await system.events();
      assert.equal(
        events.filter(
          (event) => event.type === "tool.proposed" && event.payload.toolCallId === first.toolCallId,
        ).length,
        1,
        "duplicate propose must not append a second proposal",
      );

      await system.decide({
        toolCallId: first.toolCallId,
        proposalHash: first.proposalHash,
        decision: "approve",
      });

      const executeCommandId = "22222222-2222-4222-8222-222222222222";
      const executed = await system.execute({
        toolCallId: first.toolCallId,
        proposalHash: first.proposalHash,
        commandId: executeCommandId,
      });
      const replayed = await system.execute({
        toolCallId: first.toolCallId,
        proposalHash: first.proposalHash,
        commandId: executeCommandId,
      });

      assert.equal(executed.status, "succeeded");
      assert.equal(replayed.replayed, true);
      assert.equal(replayed.postContentHash, executed.postContentHash);
      assert.equal(await readProjectFile(system, "a.txt"), "one\n", "one write only");
      events = await system.events();
      assert.equal(eventsOfType(events, "tool.started").length, 1);
      assert.equal(eventsOfType(events, "tool.finished").length, 1);
      assert.equal(eventsOfType(events, "command.completed").length, 4);

      await expectNovaError(
        system.execute({
          toolCallId: first.toolCallId,
          proposalHash: first.proposalHash,
          commandId: newUuid(),
        }),
        "TOOL_ALREADY_FINISHED",
      );
    } finally {
      await system.dispose();
    }
  },
);

export const cancelBeforeToolEffectScenario = scenario(
  "cancel-before-tool-side-effect",
  "Cancellation before execution cancels the tool without touching the file",
  ["CAN-2", "CAN-4", "TOOL-7"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      const proposal = await proposeWrite(system, "later.txt", "never\n", EMPTY_HASH);
      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });

      const cancelCommandId = "33333333-3333-4333-8333-333333333333";
      const cancelled = await system.cancel({ reason: "stop", commandId: cancelCommandId });
      const duplicate = await system.cancel({ reason: "stop", commandId: cancelCommandId });

      assert.equal(cancelled.stage, "approval");
      assert.equal(duplicate.replayed, true);
      assert.equal(system.runState(), "cancelled");
      assert.equal(system.toolState(proposal.toolCallId), "cancelled");
      assert.equal(await readProjectFile(system, "later.txt"), null);

      const events = await system.events();
      assert.equal(eventsOfType(events, "tool.cancelled").length, 1);
      assert.equal(eventsOfType(events, "run.cancelled").length, 1, "exactly one terminal cancel event");

      await expectNovaError(
        system.execute({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
        }),
        "RUN_TERMINAL",
      );
      await expectNovaError(
        system.appendSessionSummary({ summary: "too late" }),
        "RUN_TERMINAL",
      );
    } finally {
      await system.dispose();
    }
  },
);

export const externalModificationScenario = scenario(
  "external-modification-while-awaiting-approval",
  "A file changed while approval is pending is rejected as stale with no mutation",
  ["TEX-6", "TEX-8", "FS-5"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      const base = "original\n";
      const baseHash = await externalWrite(system, "notes.txt", base);
      assert.equal(baseHash, sha256Hex(Buffer.from(base, "utf8")));

      await startRun(system);
      const proposal = await proposeWrite(system, "notes.txt", "approved content\n", baseHash);

      // External writer changes the file while the approval is pending.
      await externalWrite(system, "notes.txt", "external change\n");

      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });
      const result = await system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
      });

      assert.equal(result.status, "failed");
      assert.equal(result.error?.code, "STALE_BASE");
      assert.equal(await readProjectFile(system, "notes.txt"), "external change\n");

      const events = await system.events();
      assert.equal(eventsOfType(events, "tool.started").length, 0);
      const failures = eventsOfType(events, "tool.failed");
      assert.equal(failures.length, 1);
      assert.equal(failures[0]?.payload.stage, "preflight");
      assert.equal(failures[0]?.payload.sideEffectPossible, false);
      assert.equal(system.toolState(proposal.toolCallId), "failed");
      assert.equal(system.runState(), "running");
    } finally {
      await system.dispose();
    }
  },
);

export const unknownOutcomeBlocksScenario = scenario(
  "unknown-outcome-blocks-mutations",
  "An ambiguous side effect blocks mutating tools, stays mandatory in Compile, and clears only on user reconciliation",
  ["RUN-7", "RUN-8", "TEX-5", "REC-3", "REC-4", "REC-6", "REC-11"],
  async (ctx) => {
    let system = await ctx.newSystem({ crashAt: "tool.after_started_persist" });
    const base = "base\n";
    const baseHash = await externalWrite(system, "doc.txt", base);
    try {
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
          commandId: "44444444-4444-4444-8444-444444444444",
        }),
        (error: unknown) => error instanceof SimulatedCrash,
      );

      // Make the outcome genuinely ambiguous: neither base nor planned post.
      await externalWrite(system, "doc.txt", "external interference\n");
      system = await ctx.newSystem();

      assert.equal(system.runState(), "blocked");
      assert.equal(system.toolState(proposal.toolCallId), "outcome_unknown");

      let events = await system.events();
      assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 1);
      assert.equal(eventsOfType(events, "run.blocked").length, 1);
      assert.equal(await readProjectFile(system, "doc.txt"), "external interference\n");

      await expectNovaError(
        system.propose({
          toolName: "write",
          args: { path: "other.txt", content: "x\n", baseContentHash: EMPTY_CONTENT_HASH },
        }),
        "RUN_BLOCKED",
      );
      await expectNovaError(system.completeRun(), "RUN_HAS_UNRESOLVED_OUTCOMES");
      await expectNovaError(
        system.startTurn(newFakeProvider({ text: "should not run" })),
        "RUN_BLOCKED",
      );

      // Read-only work remains available while blocked.
      const readProposal = await proposeRead(system, "doc.txt");
      await system.decide({
        toolCallId: readProposal.toolCallId,
        proposalHash: readProposal.proposalHash,
        decision: "approve",
      });
      const readResult = await system.execute({
        toolCallId: readProposal.toolCallId,
        proposalHash: readProposal.proposalHash,
      });
      assert.equal(readResult.status, "succeeded");

      const compiled = await compileWithDefaults(system, "what happened?");
      assert.deepEqual(compiled.provenance.unresolvedToolCallIds, [proposal.toolCallId]);
      assert.match(compiled.prompt, /UNRESOLVED SIDE EFFECTS/);
      assert.ok(
        compiled.provenance.mandatoryRowIndices.includes(
          (await system.events()).find((event) => event.type === "tool.outcome_unknown")?.seq ?? -1,
        ),
      );

      // Compile refuses a request that omits a mandatory unresolved outcome.
      const snapshot = {
        branchId: compiled.provenance.canonBranchId,
        rows: await system.events(),
        verified: true as const,
        lastRowHash: compiled.provenance.canonLastRowHash,
        rowCount: compiled.provenance.canonRowCount,
      };
      assert.throws(
        () =>
          new ReferenceCompiler().compile({
            compileId: newUuid(),
            projectId: "novaade-project",
            taskId: "task-1",
            runId: "run",
            canon: snapshot,
            userMessage: "x",
            budget: { maxPromptBytes: 65536, maxEstimatedTokens: null },
            selection: selection([]),
            unresolvedSideEffects: [],
          }),
        (error: unknown) =>
          (error as { code?: string }).code === "COMPILE_UNRESOLVED_MISSING",
      );

      await system.reconcile({
        toolCallId: proposal.toolCallId,
        resolution: "not_applied",
        decisionId: "user-decision-1",
      });

      assert.equal(system.runState(), "running");
      assert.equal(system.toolState(proposal.toolCallId), "reconciled_not_applied");
      events = await system.events();
      assert.equal(eventsOfType(events, "run.unblocked").length, 1);
      const reconciled = eventsOfType(events, "tool.reconciled");
      assert.equal(reconciled.length, 1);
      assert.equal(reconciled[0]?.payload.mode, "user_decision");
      assert.equal(reconciled[0]?.payload.decisionId, "user-decision-1");

      // Further mutating work is admitted only after reconciliation.
      const next = await proposeWrite(system, "after.txt", "ok\n", EMPTY_HASH);
      assert.equal(next.state, "awaiting_approval");
    } finally {
      await system.dispose();
    }
  },
);

export const compileReadOnlyScenario = scenario(
  "compile-read-only-and-deterministic",
  "Compile never writes Canon and assembles identical bytes for identical requests",
  ["CMP-1", "CMP-2", "CMP-3", "CMP-6", "CMP-9", "CANON-7"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      const beforeEvents = await system.events();
      const beforeVerify = await system.verifyCanon();
      assert.equal(beforeVerify.ok, true);
      const compileId = "55555555-5555-4555-8555-555555555555";

      const first = await compileWithDefaults(system, "next step", {
        rowIndices: [beforeEvents.findIndex((event) => event.type === "user.message")],
        compileId,
      });
      const second = await compileWithDefaults(system, "next step", {
        rowIndices: [beforeEvents.findIndex((event) => event.type === "user.message")],
        compileId,
      });

      assert.equal(first.prompt, second.prompt, "assembly is byte-deterministic");
      assert.equal(first.resultHash, second.resultHash);
      assert.equal(first.provenance.deterministicAssembly, true);
      assert.equal(first.provenance.selectionDeterministic, false);

      const afterEvents = await system.events();
      const afterVerify = await system.verifyCanon();
      assert.equal(afterEvents.length, beforeEvents.length, "Compile appended nothing");
      assert.equal(afterVerify.ok, true);
      assert.equal(
        afterVerify.lastRowHash,
        beforeVerify.lastRowHash,
        "Compile did not change the Canon head",
      );

      // Appending a session summary is an explicit command, never a hidden
      // Compile side effect.
      const largeSummary = `explicit summary ${"z".repeat(2_000)}`;
      await system.appendSessionSummary({ summary: largeSummary });
      const withSummary = await system.events();
      assert.ok(withSummary.length > afterEvents.length);
      const summaryEvents = eventsOfType(withSummary, "session.summary_appended");
      assert.equal(summaryEvents.length, 1);
      assert.equal(summaryEvents[0]?.payload.summary, largeSummary);

      // Historical rows are trimmed by the same byte budget as user input;
      // trimming is explicit in provenance, never silent.
      const summaryRow = summaryEvents[0];
      assert.ok(summaryRow !== undefined);
      const trimmed = await compileWithDefaults(system, "short message", {
        rowIndices: [summaryRow.seq],
        budget: { maxPromptBytes: 1_024, maxEstimatedTokens: null },
      });
      assert.ok(trimmed.promptBytes <= 1_024);
      assert.deepEqual(trimmed.provenance.omittedRows, [
        { rowIndex: summaryRow.seq, reason: "budget" },
      ]);
      assert.equal(
        trimmed.provenance.renderedRows.some((row) => row.rowIndex === summaryRow.seq),
        false,
      );
    } finally {
      await system.dispose();
    }
  },
);

export const selectedNonRenderableScenario = scenario(
  "selected-non-renderable-rows",
  "Every selected row is rendered or explicitly represented as non-rendered",
  ["CMP-4", "CMP-5", "CMP-11"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      const events = await system.events();
      const unsupportedIndex = events.findIndex((event) => event.type === "command.received");
      const userIndex = events.findIndex((event) => event.type === "user.message");
      assert.ok(unsupportedIndex >= 0);
      assert.ok(userIndex >= 0);

      const result = await compileWithDefaults(system, "continue", {
        rowIndices: [unsupportedIndex, userIndex, userIndex, 9999],
      });

      const rendered = new Set(result.provenance.renderedRows.map((row) => row.rowIndex));
      const omitted = new Map(
        result.provenance.omittedRows.map((entry) => [entry.rowIndex, entry.reason]),
      );

      assert.ok(rendered.has(userIndex), "renderable selected row must be rendered");
      assert.equal(omitted.get(unsupportedIndex), "unsupported_type");
      assert.equal(omitted.get(9999), "missing_from_snapshot");
      assert.equal(omitted.get(userIndex), "duplicate_selection");

      for (const selected of [unsupportedIndex, userIndex, userIndex, 9999]) {
        assert.ok(
          rendered.has(selected) || omitted.has(selected),
          `selected row ${selected} is missing from provenance`,
        );
      }
      assert.ok(result.provenance.omittedRows.length >= 3);
      assert.match(result.prompt, /USER: make the requested change/);
    } finally {
      await system.dispose();
    }
  },
);

export const oversizedUserInputScenario = scenario(
  "oversized-user-input",
  "User input is never truncated; an over-budget mandatory packet fails explicitly",
  ["CMP-2", "CMP-3"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      const before = await system.verifyCanon();
      assert.equal(before.ok, true);
      const huge = "x".repeat(200_000);

      await expectNovaError(
        compileWithDefaults(system, huge, {
          budget: { maxPromptBytes: 8_192, maxEstimatedTokens: 2_048 },
        }),
        "COMPILE_BUDGET_EXCEEDED",
      );

      const after = await system.verifyCanon();
      assert.equal(after.ok, true);
      assert.equal(after.lastRowHash, before.lastRowHash);
      assert.equal(after.rows, before.rows);
    } finally {
      await system.dispose();
    }
  },
);

export const emptyFileWriteScenario = scenario(
  "write-new-file-with-empty-base",
  "Creating a new file uses the empty-content hash as its base and records a verified post hash",
  ["FS-7", "TEX-11"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      const proposal = await proposeWrite(system, "created.txt", "first\n", EMPTY_CONTENT_HASH);
      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });
      const result = await system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
      });
      assert.equal(result.status, "succeeded");
      assert.equal(await readProjectFile(system, "created.txt"), "first\n");
      assert.equal(
        result.postContentHash,
        sha256Hex(Buffer.from("first\n", "utf8")),
      );
    } finally {
      await system.dispose();
    }
  },
);
