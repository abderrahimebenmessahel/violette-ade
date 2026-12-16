import assert from "node:assert/strict";
import test from "node:test";
import { PureCompiler } from "../dist/index.js";
import {
  baseRequest,
  runStartedRow,
  sessionSummaryRow,
  snapshot,
  selection,
  userMessageRow,
} from "./support/helpers.ts";

function summarySnapshot(count: number): {
  rows: ReturnType<typeof runStartedRow>[];
  selected: number[];
} {
  const rows = [runStartedRow(0)];
  const selected: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const seq = rows.length;
    rows.push(sessionSummaryRow(seq, `summary-${index}-${"s".repeat(60)}`));
    selected.push(seq);
  }
  return { rows, selected };
}

test("CMP-3: the selected header is charged and Compile trims instead of failing", () => {
  const { rows, selected } = summarySnapshot(6);
  const compiler = new PureCompiler();
  const base = baseRequest({
    canon: snapshot(rows),
    selection: selection(selected),
  });
  const full = compiler.compile({
    ...base,
    budget: { maxPromptBytes: 1_000_000, maxEstimatedTokens: null },
  });
  const budget = full.promptBytes - 1;
  const trimmed = compiler.compile({
    ...base,
    budget: { maxPromptBytes: budget, maxEstimatedTokens: null },
  });
  assert.ok(trimmed.promptBytes <= budget, "the selected header and separators are charged");
  assert.equal(trimmed.provenance.omittedRows.at(-1)?.reason, "budget");
  assert.equal(
    trimmed.provenance.renderedRows.length < full.provenance.renderedRows.length,
    true,
    "at least one selected row was trimmed",
  );
  assert.equal(trimmed.provenance.omittedRows.length > 0, true);
});

test("the prefix policy stops at the first row that does not fit; later rows stay omitted", () => {
  const rows = [
    runStartedRow(0),
    sessionSummaryRow(1, "first-" + "a".repeat(120)),
    sessionSummaryRow(2, "second-" + "b".repeat(600)),
    sessionSummaryRow(3, "third"),
    sessionSummaryRow(4, "fourth"),
  ];
  const compiler = new PureCompiler();
  const canon = snapshot(rows);
  const prefix = compiler.compile(
    baseRequest({ canon, selection: selection([1, 2]) }),
  );
  const budget = prefix.promptBytes;
  const result = compiler.compile(
    baseRequest({
      canon,
      selection: selection([1, 2, 3, 4]),
      budget: { maxPromptBytes: budget, maxEstimatedTokens: null },
    }),
  );
  assert.equal(result.promptBytes <= budget, true);
  assert.deepEqual(
    result.provenance.omittedRows.map((entry) => entry.reason),
    ["budget", "budget"],
    "the prefix stops; the tiny later rows are not reconsidered",
  );
  assert.deepEqual(
    result.provenance.renderedRows.filter((entry) => entry.rowIndex >= 1).map((entry) => entry.rowIndex),
    [1, 2],
  );
});

test("user input is never truncated; an impossible mandatory packet fails explicitly", () => {
  const compiler = new PureCompiler();
  const huge = "x".repeat(200_000);
  assert.throws(
    () =>
      compiler.compile(
        baseRequest({
          canon: snapshot([runStartedRow(0), userMessageRow(1)]),
          userMessage: huge,
          budget: { maxPromptBytes: 8_192, maxEstimatedTokens: 2_048 },
        }),
      ),
    (error: unknown) => {
      const value = error as {
        code?: string;
        details?: { userMessageBytes?: number; mandatoryBytes?: number };
      };
      assert.equal(value.code, "COMPILE_BUDGET_EXCEEDED");
      assert.equal(value.details?.userMessageBytes, 200_000);
      assert.ok((value.details?.mandatoryBytes ?? 0) > 8_192);
      return true;
    },
  );
});

test("a budget of exactly the mandatory bytes omits every selected row and still succeeds", () => {
  const compiler = new PureCompiler();
  const rows = [runStartedRow(0), userMessageRow(1), sessionSummaryRow(2, "optional row")];
  const canon = snapshot(rows);
  const mandatory = compiler.compile(
    baseRequest({ canon, selection: selection([]) }),
  ).promptBytes;
  const result = compiler.compile(
    baseRequest({
      canon,
      selection: selection([2]),
      budget: { maxPromptBytes: mandatory, maxEstimatedTokens: null },
    }),
  );
  assert.equal(result.promptBytes, mandatory);
  assert.deepEqual(result.provenance.omittedRows, [
    { rowIndex: 2, reason: "budget" },
  ]);
});

test("tokens are advisory provenance and never reject a request", () => {
  const compiler = new PureCompiler();
  const result = compiler.compile(
    baseRequest({
      canon: snapshot([runStartedRow(0)]),
      budget: { maxPromptBytes: 64 * 1024, maxEstimatedTokens: 1 },
    }),
  );
  assert.ok(result.estimatedTokens > 1);
  assert.equal(result.provenance.budget.maxEstimatedTokens, 1);
  assert.equal(result.estimatedTokens, Math.ceil(result.promptBytes / 4));
});

test("assembly normalizes CRLF to LF in every rendered and mandatory section", () => {
  const compiler = new PureCompiler();
  const result = compiler.compile(
    baseRequest({
      canon: snapshot([runStartedRow(0), userMessageRow(1, "line1\r\nline2\rline3")]),
      userMessage: "current\r\nmessage",
      selection: selection([1], { sessionSummary: "summary\r\nline" }),
    }),
  );
  assert.equal(result.prompt.includes("\r"), false);
  assert.equal(result.prompt.includes("line1\nline2\nline3"), true);
  assert.equal(result.prompt.includes("current\nmessage"), true);
  assert.equal(result.prompt.includes("summary\nline"), true);
});
