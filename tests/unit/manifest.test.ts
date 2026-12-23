import assert from "node:assert/strict";
import test from "node:test";
import {
  createManifest,
  makeEntry,
  summarize,
  validateManifest,
} from "@violette/verification";
import type { VerificationEntry } from "@violette/verification";

function entry(id: string, status: VerificationEntry["status"], blocking = false): VerificationEntry {
  return makeEntry({
    id,
    title: id,
    layer: "integration",
    mode: "real",
    status,
    owners: ["A6"],
    requirement: "unit test",
    blocking,
    ...(status === "PASS" ? {} : { reason: "test reason" }),
  });
}

test("summarize counts each closed status exactly once", () => {
  const summary = summarize([
    entry("a", "PASS"),
    entry("b", "FAIL"),
    entry("c", "NOT_RUN", true),
    entry("d", "NOT_RUN"),
    entry("e", "NOT_APPLICABLE"),
  ]);
  assert.deepEqual(summary, {
    pass: 1,
    fail: 1,
    notRun: 2,
    notApplicable: 1,
    blockingNotRun: 1,
  });
});

test("validateManifest rejects duplicate ids and missing owners", () => {
  const manifest = createManifest({
    entries: [entry("same", "PASS"), entry("same", "PASS")],
    workspaceRoot: process.cwd(),
    workspaces: [],
    composition: {
      mode: "baseline",
      name: "unit",
      source: null,
      referenceFakes: true,
      targetName: "unit-target",
    },
    run: {
      id: "unit-run",
      mode: "baseline",
      selectedLayers: ["integration"],
      gitHead: null,
      dirty: null,
    },
    now: new Date("2026-01-01T00:00:00.000Z"),
  });
  const problems = validateManifest(manifest);
  assert.ok(problems.includes("duplicate entry id: same"));

  const ownerless: VerificationEntry = { ...entry("ownerless", "PASS"), owners: [] };
  const broken = {
    ...manifest,
    entries: [ownerless],
    summary: summarize([ownerless]),
  };
  assert.ok(validateManifest(broken).some((problem) => problem.includes("no implementation owner")));
});

test("an invalid status is reported without throwing during summary validation", () => {
  const manifest = createManifest({
    entries: [entry("valid", "PASS")],
    workspaceRoot: process.cwd(),
    workspaces: [],
    composition: {
      mode: "baseline",
      name: "unit",
      source: null,
      referenceFakes: true,
      targetName: "unit-target",
    },
    run: {
      id: "unit-run-3",
      mode: "baseline",
      selectedLayers: ["integration"],
      gitHead: null,
      dirty: null,
    },
  });
  const broken = structuredClone(manifest) as unknown as {
    entries: Array<{ status: string }>;
  };
  broken.entries[0]!.status = "BOGUS";
  const problems = validateManifest(broken);
  assert.ok(problems.some((problem) => problem.includes("invalid status")));
});

test("a NOT_RUN without a reason is invalid and never becomes PASS", () => {
  const invalid = entry("x", "NOT_RUN");
  invalid.reason = null;
  const manifest = createManifest({
    entries: [invalid],
    workspaceRoot: process.cwd(),
    workspaces: [],
    composition: {
      mode: "baseline",
      name: "unit",
      source: null,
      referenceFakes: true,
      targetName: "unit-target",
    },
    run: {
      id: "unit-run-2",
      mode: "baseline",
      selectedLayers: ["integration"],
      gitHead: null,
      dirty: null,
    },
  });
  assert.ok(validateManifest(manifest).some((problem) => problem.includes("without a reason")));
  assert.equal(manifest.summary.pass, 0);
  assert.equal(manifest.summary.notRun, 1);
});
