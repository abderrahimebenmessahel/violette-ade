import assert from "node:assert/strict";
import test from "node:test";
import {
  assessTraceability,
  loadLimitations,
  loadTraceability,
  ownerForInvariant,
  ownersForInvariants,
  parseLimitations,
  parseTraceability,
} from "@violette/verification";

test("the frozen traceability matrix parses with the expected partial/uncovered rows", () => {
  const rows = loadTraceability(process.cwd());
  assert.equal(rows.length, 153, `expected the full matrix, parsed ${rows.length}`);
  const partialOrUncovered = rows
    .filter((row) => row.status === "partial" || row.status === "uncovered")
    .map((row) => row.id)
    .sort();
  assert.deepEqual(partialOrUncovered, [
    "AGENT-6",
    "CANON-13",
    "CANON-1c",
    "CANON-5",
    "FS-9",
    "REC-14",
    "RPC-7",
    "TOOL-11",
    "TRANS-1",
    "TRANS-12",
  ]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(byId.get("ENV-1")?.status, "covered");
  assert.equal(byId.get("REC-14")?.status, "partial");
  assert.equal(byId.get("CANON-1c")?.status, "partial");
  assert.equal(byId.get("RPC-7")?.status, "partial");
  assert.equal(byId.get("TOOL-11")?.status, "uncovered");
  assert.equal(byId.get("FS-9")?.status, "uncovered");
  assert.equal(byId.get("REC-14")?.owners.includes("A1"), true);
});

test("owners route by invariant prefix and exact overrides", () => {
  assert.deepEqual(ownerForInvariant("RUN-3a"), ["A1"]);
  assert.deepEqual(ownerForInvariant("CANON-9"), ["A2"]);
  assert.deepEqual(ownerForInvariant("TRANS-10"), ["A3"]);
  assert.deepEqual(ownerForInvariant("TEX-7"), ["A4"]);
  assert.deepEqual(ownerForInvariant("REC-14"), ["A1"]);
  assert.deepEqual(ownerForInvariant("RPC-7"), ["A3", "A6"]);
  assert.deepEqual(ownersForInvariants(["F10", "RUN-5", "CANON-2", "RUN-6"]), ["A1", "A2"]);
});

test("limitations parse and keep the accepted non-claim owners", () => {
  const limitations = loadLimitations(process.cwd());
  const byId = new Map(limitations.map((row) => [row.id, row]));
  assert.deepEqual(byId.get("L3")?.owners, ["A3", "A6"]);
  assert.deepEqual(byId.get("L6")?.owners, ["A6"]);
});

test("a partial row is promoted only by a real case that declares it closes", () => {
  const rows = [
    {
      id: "RPC-7",
      invariant: "partial",
      evidence: "",
      status: "partial" as const,
      statusDetail: "partial",
      owners: ["A3", "A6"] as Array<"A3" | "A6">,
    },
  ];
  const baselineOnly = assessTraceability({
    rows,
    scenarioResults: [{ mode: "baseline", status: "passed", invariants: ["RPC-7"], id: "BASE" }],
    closedByCase: new Map(),
    failedCases: new Map(),
  });
  assert.equal(baselineOnly[0]?.realStatus, "not_verified");

  const realScenarioOnly = assessTraceability({
    rows,
    scenarioResults: [{ mode: "real", status: "passed", invariants: ["RPC-7"], id: "REAL" }],
    closedByCase: new Map(),
    failedCases: new Map(),
  });
  assert.equal(
    realScenarioOnly[0]?.realStatus,
    "not_verified",
    "a real scenario pass alone must not promote a partial row",
  );

  const realClosed = assessTraceability({
    rows,
    scenarioResults: [{ mode: "real", status: "passed", invariants: ["RPC-7"], id: "REAL" }],
    closedByCase: new Map([["RPC-7", ["INT-14"]]]),
    failedCases: new Map(),
  });
  assert.equal(realClosed[0]?.realStatus, "verified");
});

test("parseTraceability ignores non-matrix tables", () => {
  const rows = parseTraceability(
    "| ID | Invariant | Evidence | Status |\n|---|---|---|---|\n| ENV-1 | x | y | covered |\n",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, "ENV-1");
});

test("parseLimitations handles owner lists", () => {
  const rows = parseLimitations(
    "| # | Not claimed | What is established instead | Owner |\n|---|---|---|---|\n| L4 | no | yes | A6 |\n",
  );
  assert.equal(rows[0]?.owners[0], "A6");
});
