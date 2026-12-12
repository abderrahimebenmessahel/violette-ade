import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ReferenceCompiler, ReferenceSystem } from "@novaade/conformance";
import {
  buildEventDraft,
  sha256Hex,
  type EventEnvelope,
  type EventPayloads,
  type EventType,
} from "@novaade/contracts";
import { newDir } from "./util.ts";

function row<T extends EventType>(
  seq: number,
  type: T,
  payload: EventPayloads[T],
): EventEnvelope {
  const draft = buildEventDraft<T>({
    type,
    payload,
    eventId: randomUUID(),
    projectId: "review-project",
    taskId: "review-task",
    runId: "run-1",
    timestamp: new Date().toISOString(),
  });
  return { ...draft, seq, canonRef: { branchId: "main", rowIndex: seq } } as EventEnvelope;
}

function selection(rowIndices: number[]) {
  return { mode: "provided" as const, rowIndices, sessionSummary: null, selectionHash: null };
}

/**
 * Finding R8: `ReferenceSystem.compile()` calls `ensureReady()`, which runs
 * `init()` and appends `runtime.started`. Compile is defined as a read-only
 * function (CMP-1). The pure `ReferenceCompiler` is pure; the boundary method
 * the conformance suite calls is not.
 */
test("CMP-1: compile does not append to Canon even when the system is not yet initialized", async () => {
  const dir = await newDir("compile-init");
  const system = new ReferenceSystem({ dir, projectId: "review-project", taskId: "review-task" });
  try {
    const before = (await system.events()).length;
    await system
      .compile({
        userMessage: "x",
        budget: { maxPromptBytes: 1024, maxEstimatedTokens: null },
        selection: selection([]),
      })
      .catch(() => undefined);
    const after = (await system.events()).length;
    assert.equal(after, before, "CMP-1: Compile must not append runtime.started as a side effect");
  } finally {
    await system.dispose();
  }
});

/**
 * Finding R9: the selector-prefix budget projection omits the
 * `SELECTED CANON ROWS (N, ...)` section header. A selection can therefore pass
 * the per-row projection and then fail the final assembled-prompt check, where
 * CMP-3 requires the last row to be omitted instead. Consequence: a packet that
 * fits after trimming one more row is a hard COMPILE_BUDGET_EXCEEDED error.
 */
test("CMP-3: when trimming one more selected row would fit the budget, Compile trims instead of failing", () => {
  const summaries: EventEnvelope[] = [
    row(0, "run.started", {
      objective: "budget review",
      policy: { approvalMode: "all", maxOutputBytes: 65536 },
    }),
  ];
  const selected: number[] = [];
  for (let index = 0; index < 6; index += 1) {
    const seq = summaries.length;
    summaries.push(
      row(seq, "session.summary_appended", {
        summary: `summary-${index}-${"s".repeat(60)}`,
        summaryHash: sha256Hex(Buffer.from(`summary-${index}`)),
        bytes: 68,
      }),
    );
    selected.push(seq);
  }

  const compiler = new ReferenceCompiler();
  const base = {
    compileId: randomUUID(),
    projectId: "review-project",
    taskId: "review-task",
    runId: "run-1",
    canon: {
      branchId: "main",
      rows: summaries,
      verified: true as const,
      lastRowHash: sha256Hex(Buffer.from("head")),
      rowCount: summaries.length,
    },
    userMessage: "next",
    selection: selection(selected),
    unresolvedSideEffects: [],
  };

  const full = compiler.compile({
    ...base,
    budget: { maxPromptBytes: 1_000_000, maxEstimatedTokens: null },
  });
  // One byte below the full prompt: the prefix policy must drop the last row.
  const budget = full.promptBytes - 1;
  const trimmed = compiler.compile({
    ...base,
    budget: { maxPromptBytes: budget, maxEstimatedTokens: null },
  });

  assert.ok(
    trimmed.promptBytes <= budget,
    `assembled prompt ${trimmed.promptBytes} exceeds budget ${budget}`,
  );
  assert.equal(
    trimmed.provenance.omittedRows.at(-1)?.reason,
    "budget",
    "the last selected row is omitted for budget, not silently included",
  );
});

/**
 * Observation: CMP-7's second clause ("or the caller passes a snapshot that
 * fails verification") cannot be enforced by a pure compiler: the compiler has
 * no chain data and trusts `verified: true`. Trimming the snapshot and passing
 * an empty unresolved list produces a packet with no mandatory section.
 */
test("CMP-7 observation: a snapshot claiming verified:true is trusted even when a mandatory row is absent", () => {
  const unknownPayload = {
    toolCallId: "tool-1",
    commandId: "command-1",
    proposalHash: sha256Hex(Buffer.from("proposal")),
    reason: "crash_after_started" as const,
    evidence: {
      targetPath: "a.txt",
      baseContentHash: sha256Hex(Buffer.from("base")),
      plannedPostContentHash: sha256Hex(Buffer.from("post")),
      observedContentHash: null,
      tempPresent: false,
      preImageRef: null,
    },
  };
  const rows = [
    row(0, "run.started", {
      objective: "o",
      policy: { approvalMode: "all", maxOutputBytes: 65536 },
    }),
    row(1, "tool.outcome_unknown", unknownPayload),
  ];
  const compiler = new ReferenceCompiler();
  const base = {
    compileId: randomUUID(),
    projectId: "review-project",
    taskId: "review-task",
    runId: "run-1",
    userMessage: "x",
    budget: { maxPromptBytes: 65536, maxEstimatedTokens: null },
    selection: selection([]),
    unresolvedSideEffects: [],
  };

  assert.throws(
    () =>
      compiler.compile({
        ...base,
        canon: {
          branchId: "main",
          rows,
          verified: true,
          lastRowHash: sha256Hex(Buffer.from("head")),
          rowCount: rows.length,
        },
        unresolvedSideEffects: [],
      }),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_UNRESOLVED_MISSING",
  );

  // Remove the mandatory row but keep the "verified" claim.
  const tampered = [rows[0] as EventEnvelope];
  const packet = compiler.compile({
    ...base,
    canon: {
      branchId: "main",
      rows: tampered,
      verified: true,
      lastRowHash: sha256Hex(Buffer.from("head")),
      rowCount: tampered.length,
    },
    unresolvedSideEffects: [],
  });
  assert.equal(packet.provenance.unresolvedToolCallIds.length, 0);
  assert.equal(packet.prompt.includes("UNRESOLVED SIDE EFFECTS"), false);
});

/**
 * Observation: the reference's compileId is generated from the crypto id
 * factory when the caller omits it. CMP-1 says Compile performs no randomness.
 * The generated id is not part of the prompt, so this is a scope defect in the
 * statement, not a determinism defect in the packet.
 */
test("CMP-1 observation: the boundary generates a new compileId on every call when the caller omits one", async () => {
  const dir = await newDir("compile-id");
  const system = await new ReferenceSystem({ dir, projectId: "p", taskId: "t" });
  await system.startTask({ objective: "o", message: "m" });
  const budget = { maxPromptBytes: 4096, maxEstimatedTokens: null };
  const first = await system.compile({ userMessage: "x", budget, selection: selection([]) });
  const second = await system.compile({ userMessage: "x", budget, selection: selection([]) });
  assert.equal(first.prompt, second.prompt, "prompt bytes are deterministic");
  assert.notEqual(
    first.provenance.compileId,
    second.provenance.compileId,
    "the boundary reads a random id source",
  );
  await system.dispose();
});

