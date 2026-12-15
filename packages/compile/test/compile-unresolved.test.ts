import assert from "node:assert/strict";
import test from "node:test";
import { PureCompiler } from "../dist/index.js";
import {
  TASK_ID,
  baseRequest,
  errorCode,
  outcomeUnknownPayload,
  outcomeUnknownRow,
  reconciledRow,
  runStartedRow,
  snapshot,
  unresolvedOf,
  userMessageRow,
} from "./support/helpers.ts";

test("every task-scoped unresolved outcome must be supplied with matching evidence", () => {
  const payload = outcomeUnknownPayload();
  const unknown = outcomeUnknownRow(2, payload);
  const rows = [runStartedRow(0), userMessageRow(1), unknown];
  const canon = snapshot(rows);
  const compiler = new PureCompiler();

  assert.throws(
    () => compiler.compile(baseRequest({ canon, unresolvedSideEffects: [] })),
    (error: unknown) => errorCode(error) === "COMPILE_UNRESOLVED_MISSING",
  );

  const supplied = unresolvedOf(payload, unknown.eventId);
  assert.throws(
    () =>
      compiler.compile(
        baseRequest({
          canon,
          unresolvedSideEffects: [{ ...supplied, unknownEventId: userMessageRow(9).eventId }],
        }),
      ),
    (error: unknown) => errorCode(error) === "COMPILE_UNRESOLVED_INVALID",
  );
  assert.throws(
    () =>
      compiler.compile(
        baseRequest({
          canon,
          unresolvedSideEffects: [{ ...supplied, targetPath: "somewhere-else.txt" }],
        }),
      ),
    (error: unknown) => errorCode(error) === "COMPILE_UNRESOLVED_INVALID",
  );

  const valid = compiler.compile(
    baseRequest({ canon, unresolvedSideEffects: [supplied] }),
  );
  assert.deepEqual(valid.provenance.unresolvedToolCallIds, [payload.toolCallId]);
  assert.match(valid.prompt, /UNRESOLVED SIDE EFFECTS \(1\) — MANDATORY/);
  assert.equal(valid.prompt.includes("MANDATORY UNRESOLVED SIDE EFFECT"), true);
});

test("an extra or duplicated unresolved entry is rejected", () => {
  const payload = outcomeUnknownPayload();
  const unknown = outcomeUnknownRow(1, payload);
  const canon = snapshot([runStartedRow(0), unknown]);
  const supplied = unresolvedOf(payload, unknown.eventId);
  const compiler = new PureCompiler();

  const extraPayload = outcomeUnknownPayload();
  const extra = unresolvedOf(extraPayload, unknown.eventId);
  assert.throws(
    () =>
      compiler.compile(
        baseRequest({ canon, unresolvedSideEffects: [supplied, extra] }),
      ),
    (error: unknown) => errorCode(error) === "COMPILE_UNRESOLVED_INVALID",
  );
  assert.throws(
    () =>
      compiler.compile(
        baseRequest({ canon, unresolvedSideEffects: [supplied, supplied] }),
      ),
    (error: unknown) => errorCode(error) === "COMPILE_UNRESOLVED_INVALID",
  );
});

test("unresolved rows are mandatory provenance and are never trimmed", () => {
  const payload = outcomeUnknownPayload();
  const unknown = outcomeUnknownRow(2, payload);
  const rows = [runStartedRow(0), userMessageRow(1), unknown];
  const canon = snapshot(rows);
  const result = new PureCompiler().compile(
    baseRequest({
      canon,
      selection: {
        mode: "provided",
        rowIndices: [],
        sessionSummary: null,
        selectionHash: null,
      },
      unresolvedSideEffects: [unresolvedOf(payload, unknown.eventId)],
      budget: { maxPromptBytes: 65_536, maxEstimatedTokens: null },
    }),
  );
  assert.equal(result.provenance.mandatoryRowIndices.includes(unknown.seq), true);
  assert.equal(
    result.provenance.renderedRows.some((entry) => entry.rowIndex === unknown.seq),
    true,
  );
  assert.equal(
    result.provenance.omittedRows.some((entry) => entry.rowIndex === unknown.seq),
    false,
  );
  assert.equal(
    result.provenance.sectionBytes.some(
      (entry) => entry.section === "unresolved_side_effects" && entry.bytes > 0,
    ),
    true,
  );
});

test("a reconciled outcome stops being mandatory", () => {
  const payload = outcomeUnknownPayload();
  const unknown = outcomeUnknownRow(1, payload);
  const reconciled = reconciledRow(2, payload);
  const canon = snapshot([runStartedRow(0), unknown, reconciled]);
  const result = new PureCompiler().compile(
    baseRequest({ canon, unresolvedSideEffects: [] }),
  );
  assert.deepEqual(result.provenance.unresolvedToolCallIds, []);
  assert.equal(result.prompt.includes("UNRESOLVED SIDE EFFECTS"), false);
});

test("unresolved outcomes are task-scoped: another task's row is not demanded", () => {
  const payload = outcomeUnknownPayload();
  const otherTaskUnknown = outcomeUnknownRow(1, payload, { taskId: "other-task" });
  const canon = snapshot([runStartedRow(0), otherTaskUnknown]);
  const result = new PureCompiler().compile(
    baseRequest({ canon, taskId: TASK_ID, unresolvedSideEffects: [] }),
  );
  assert.deepEqual(result.provenance.unresolvedToolCallIds, []);
  assert.equal(result.provenance.mandatoryRowIndices.includes(1), false);
});
