import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ReferenceCompiler, ReferenceSystem } from "@violette/conformance";
import {
  buildEventDraft,
  computeSnapshotDigest,
  sha256Hex,
  type EventEnvelope,
  type EventPayloads,
  type EventType,
} from "@violette/contracts";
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

function snapshot(rows: EventEnvelope[]) {
  return {
    branchId: "main",
    rows,
    verified: true as const,
    lastRowHash: sha256Hex(Buffer.from("head")),
    rowCount: rows.length,
    snapshotDigest: computeSnapshotDigest(rows),
  };
}

/**
 * F6 (was R8): `ReferenceSystem.compile()` used to call `init()` and append
 * `runtime.started`, contradicting the pure read-only claim. In v2 Compile
 * never initializes storage.
 */
test("CMP-1: compile does not append to Canon even when the system is not yet initialized", async () => {
  const dir = await newDir("compile-init");
  const system = new ReferenceSystem({ dir, projectId: "review-project", taskId: "review-task" });
  try {
    const before = (await system.events()).length;
    await system
      .compile({
        compileId: randomUUID(),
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
 * F8 (was R9): the selected-section header was not charged, so a packet with a
 * valid trimmed form failed after projection. v2 measures the exact assembled
 * prompt for every candidate prefix.
 */
test("CMP-3: when trimming one more selected row would fit the budget, Compile trims instead of failing", () => {
  const summaries: EventEnvelope[] = [
    row(0, "run.started", {
      objective: "budget review",
      policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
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
    canon: snapshot(summaries),
    userMessage: "next",
    selection: selection(selected),
    unresolvedSideEffects: [],
  };

  const full = compiler.compile({
    ...base,
    budget: { maxPromptBytes: 1_000_000, maxEstimatedTokens: null },
  });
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
 * F19 (was an observation): v1's compiler trusted `verified: true` and had no
 * chain data. v2 binds the snapshot to `snapshotDigest`, which the runtime
 * attestation component computes after full chain verification; the pure
 * compiler recomputes it, so a snapshot whose rows were edited is rejected.
 */
test("CMP-7/CMP-12: a snapshot whose rows do not match its digest is rejected", () => {
  const unknownPayload = {
    toolCallId: "11111111-1111-4111-8111-111111111111",
    commandId: "22222222-2222-4222-8222-222222222222",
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
      policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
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
  };

  assert.throws(
    () =>
      compiler.compile({
        ...base,
        canon: snapshot(rows),
        unresolvedSideEffects: [],
      }),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_UNRESOLVED_MISSING",
  );

  // Remove the mandatory row but keep the old digest: the compiler rejects the
  // attestation instead of compiling a packet with no mandatory section.
  const attested = snapshot(rows);
  const tampered = { ...attested, rows: [rows[0] as EventEnvelope], rowCount: 1 };
  assert.throws(
    () =>
      compiler.compile({
        ...base,
        canon: tampered,
        unresolvedSideEffects: [],
      }),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_UNVERIFIED_CANON",
  );
});

/**
 * F6 (was an observation): the boundary generated a random compileId. v2 makes
 * `compileId` an explicit caller input; neither the port nor the runtime
 * generates one inside Compile.
 */
test("CMP-1: compileId is explicit caller input, never generated by Compile", async () => {
  const dir = await newDir("compile-id");
  const system = new ReferenceSystem({ dir, projectId: "p", taskId: "t" });
  await system.startTask({ objective: "o", message: "m" });
  const budget = { maxPromptBytes: 4096, maxEstimatedTokens: null };
  const compileId = randomUUID();
  const first = await system.compile({
    compileId,
    userMessage: "x",
    budget,
    selection: selection([]),
  });
  const second = await system.compile({
    compileId,
    userMessage: "x",
    budget,
    selection: selection([]),
  });
  assert.equal(first.prompt, second.prompt);
  assert.equal(first.provenance.compileId, compileId);
  assert.equal(second.provenance.compileId, compileId);

  await assert.rejects(
    system.compile({
      compileId: undefined as unknown as string,
      userMessage: "x",
      budget,
      selection: selection([]),
    }),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_INVALID_REQUEST",
  );
  await system.dispose();
});
