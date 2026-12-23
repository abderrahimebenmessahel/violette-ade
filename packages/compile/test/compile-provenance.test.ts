import assert from "node:assert/strict";
import test from "node:test";
import { sha256Hex } from "@violette/contracts";
import { PureCompiler } from "../dist/index.js";
import {
  baseRequest,
  commandReceivedRow,
  runStartedRow,
  sessionSummaryRow,
  selection,
  snapshot,
  userMessageRow,
} from "./support/helpers.ts";

test("every selected row is rendered or omitted with an explicit reason", () => {
  const rows = [runStartedRow(0), commandReceivedRow(1), userMessageRow(2)];
  const result = new PureCompiler().compile(
    baseRequest({
      canon: snapshot(rows),
      selection: selection([1, 2, 2, 9999]),
    }),
  );
  const rendered = new Set(result.provenance.renderedRows.map((entry) => entry.rowIndex));
  const omitted = new Map(
    result.provenance.omittedRows.map((entry) => [entry.rowIndex, entry.reason]),
  );
  assert.equal(rendered.has(2), true);
  assert.equal(omitted.get(1), "unsupported_type");
  assert.equal(omitted.get(2), "duplicate_selection");
  assert.equal(omitted.get(9999), "missing_from_snapshot");
  for (const selected of [1, 2, 9999]) {
    assert.equal(rendered.has(selected) || omitted.has(selected), true);
  }
  assert.match(result.prompt, /USER: make the requested change/);
});

test("the last run.started row is the active intent and is mandatory", () => {
  const rows = [
    runStartedRow(0, "old objective"),
    userMessageRow(1),
    runStartedRow(2, "current objective"),
  ];
  const result = new PureCompiler().compile(baseRequest({ canon: snapshot(rows) }));
  assert.equal(result.provenance.mandatoryRowIndices.includes(2), true);
  assert.equal(result.provenance.mandatoryRowIndices.includes(0), false);
  assert.match(result.prompt, /ACTIVE INTENT:\ncurrent objective/);
  assert.equal(result.prompt.includes("old objective"), false);
});

test("the header records the snapshot binding and the selection mode", () => {
  const rows = [runStartedRow(0)];
  const canon = snapshot(rows);
  const result = new PureCompiler().compile(baseRequest({ canon }));
  assert.equal(
    result.prompt.startsWith("[violette compile-packet v2.0.0]"),
    true,
  );
  assert.equal(result.prompt.includes(`canon_branch: ${canon.branchId}`), true);
  assert.equal(result.prompt.includes(`canon_rows: ${canon.rowCount}`), true);
  assert.equal(result.prompt.includes(`canon_last_row_hash: ${canon.lastRowHash}`), true);
  assert.equal(result.prompt.includes(`canon_snapshot_digest: ${canon.snapshotDigest}`), true);
  assert.equal(result.prompt.includes("selection_mode: provided"), true);
  assert.equal(result.prompt.endsWith("[end of compile packet]"), true);
});

test("the result hash is the SHA-256 of the exact prompt bytes", () => {
  const result = new PureCompiler().compile(
    baseRequest({ canon: snapshot([runStartedRow(0)]) }),
  );
  assert.equal(result.resultHash, sha256Hex(Buffer.from(result.prompt, "utf8")));
  assert.equal(result.promptBytes, Buffer.byteLength(result.prompt, "utf8"));
});

test("the session summary is caller-provided input, rendered but never treated as a Canon write", () => {
  const rows = [runStartedRow(0), sessionSummaryRow(1, "durable summary")];
  const result = new PureCompiler().compile(
    baseRequest({
      canon: snapshot(rows),
      selection: selection([], { sessionSummary: "caller supplied summary" }),
    }),
  );
  assert.match(result.prompt, /SESSION SUMMARY \(provided by caller; not written to Canon\):\ncaller supplied summary/);
  assert.equal(
    result.provenance.sectionBytes.some(
      (entry) => entry.section === "session_summary" && entry.bytes > 0,
    ),
    true,
  );

  const selected = new PureCompiler().compile(
    baseRequest({ canon: snapshot(rows), selection: selection([1]) }),
  );
  assert.match(selected.prompt, /SESSION SUMMARY: durable summary/);
});

test("an invalid selection index or budget fails with the named request error", () => {
  const compiler = new PureCompiler();
  const canon = snapshot([runStartedRow(0)]);
  assert.throws(
    () => compiler.compile(baseRequest({ canon, selection: selection([-1]) })),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_INVALID_REQUEST",
  );
  assert.throws(
    () =>
      compiler.compile(
        baseRequest({ canon, budget: { maxPromptBytes: 0, maxEstimatedTokens: null } }),
      ),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_INVALID_REQUEST",
  );
  assert.throws(
    () => compiler.compile(baseRequest({ canon, userMessage: "" })),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_INVALID_REQUEST",
  );
});
