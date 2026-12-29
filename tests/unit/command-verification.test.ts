import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  COMMAND_CHECKLIST,
  COMMAND_E2E_CASE_IDS,
  COMMAND_INTEGRATION_CASE_IDS,
  CONFORMANCE_2_1_EXPECTED_TESTS,
  evaluateCommandCaseGate,
  evaluateCommandChecklist,
  runStaticSecurityChecks,
} from "@violette/verification";

test("command case gate requires every new command integration and E2E case id", () => {
  const full = evaluateCommandCaseGate({
    integrationCaseIds: [...COMMAND_INTEGRATION_CASE_IDS, "INT-01"],
    e2eCaseIds: [...COMMAND_E2E_CASE_IDS, "E2E-01"],
  });
  assert.equal(full.ok, true, full.problems.join("; "));
  assert.equal(full.expectedIntegration, 18);
  assert.equal(full.expectedE2e, 6);
  assert.deepEqual(full.problems, []);

  const missing = evaluateCommandCaseGate({
    integrationCaseIds: COMMAND_INTEGRATION_CASE_IDS.filter((id) => id !== "INT-CMD-09"),
    e2eCaseIds: COMMAND_E2E_CASE_IDS.filter((id) => id !== "E2E-CMD-05"),
  });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missingIntegration, ["INT-CMD-09"]);
  assert.deepEqual(missing.missingE2e, ["E2E-CMD-05"]);

  const duplicates = evaluateCommandCaseGate({
    integrationCaseIds: [...COMMAND_INTEGRATION_CASE_IDS, "INT-CMD-01"],
    e2eCaseIds: [...COMMAND_E2E_CASE_IDS],
  });
  assert.equal(duplicates.ok, false);
  assert.ok(duplicates.problems.some((problem) => problem.includes("duplicate")));

  // A layer that was not selected is not required.
  const integrationOnly = evaluateCommandCaseGate({
    integrationCaseIds: [...COMMAND_INTEGRATION_CASE_IDS],
  });
  assert.equal(integrationOnly.ok, true);
  assert.equal(integrationOnly.expectedE2e, 0);
});

test("2.1.0 command checklist covers CMD-V01..CMD-V16 and maps every command case", () => {
  assert.equal(COMMAND_CHECKLIST.length, 16);
  assert.deepEqual(
    COMMAND_CHECKLIST.map((item) => item.id),
    Array.from({ length: 16 }, (_, index) => `CMD-V${String(index + 1).padStart(2, "0")}`),
  );
  assert.equal(CONFORMANCE_2_1_EXPECTED_TESTS, 22);

  const full = evaluateCommandChecklist({
    integrationCaseIds: [...COMMAND_INTEGRATION_CASE_IDS],
    e2eCaseIds: [...COMMAND_E2E_CASE_IDS],
  });
  assert.equal(full.ok, true, full.problems.join("; "));
  assert.equal(full.contractVersion, "2.1.0");
  assert.deepEqual(full.conforms.frozenCountGates, {
    main: 71,
    adversarial: 30,
    scenarios: 46,
  });
  assert.equal(full.conforms.conformance2_1ExpectedTests, 22);
  assert.equal(full.items.every((item) => item.status === "covered"), true);

  const missingCase = evaluateCommandChecklist({
    integrationCaseIds: COMMAND_INTEGRATION_CASE_IDS.filter((id) => id !== "INT-CMD-11"),
    e2eCaseIds: [...COMMAND_E2E_CASE_IDS],
  });
  assert.equal(missingCase.ok, false);
  assert.ok(missingCase.items.some((item) => item.id === "CMD-V09" && item.status === "missing-case"));
  assert.ok(missingCase.problems.some((problem) => problem.includes("INT-CMD-11")));

  // An integration-only run defers the E2E evidence rather than failing.
  const integrationOnly = evaluateCommandChecklist({
    integrationCaseIds: [...COMMAND_INTEGRATION_CASE_IDS],
  });
  assert.equal(integrationOnly.ok, true, integrationOnly.problems.join("; "));
  assert.ok(integrationOnly.items.some((item) => item.status === "deferred"));

  const e2eOnly = evaluateCommandChecklist({
    e2eCaseIds: [...COMMAND_E2E_CASE_IDS],
  });
  assert.equal(e2eOnly.ok, true, e2eOnly.problems.join("; "));
  assert.ok(e2eOnly.items.some((item) => item.status === "deferred"));
});

test("command-production security profile classifies only shell:false process launches", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "violette-command-security-"));
  try {
    const packageDir = path.join(root, "packages", "command-exec");
    await mkdir(path.join(packageDir, "src"), { recursive: true });
    await writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({ name: "@violette/command-exec", version: "0.5.0" }),
      "utf8",
    );
    await writeFile(
      path.join(packageDir, "src", "executor.ts"),
      [
        'import { spawn } from "node:child_process";',
        "export function run(command: string): void {",
        "  spawn('/bin/sh', ['-c', command], { shell: false });",
        "}",
      ].join("\n"),
      "utf8",
    );
    const workspace = {
      name: "@violette/command-exec",
      version: "0.5.0",
      dir: packageDir,
      manifestPath: path.join(packageDir, "package.json"),
      manifest: { name: "@violette/command-exec", version: "0.5.0" },
      relativeDir: "packages/command-exec",
    };
    const workspaces = [
      workspace,
      ...Array.from({ length: 0 }, () => workspace),
    ];
    const ok = runStaticSecurityChecks({
      workspaceRoot: root,
      workspaces: workspaces as never,
      artifactsDir: path.join(root, "artifacts"),
    });
    const profile = ok.profiles.find((entry) => entry.id === "command-production");
    assert.ok(profile !== undefined);
    assert.equal(profile.status, "PASS", JSON.stringify(profile.findings));
    assert.ok(
      profile.allowances.some((entry) => entry.rule === "fixed-shell-command-executor"),
    );
    // shell:true is never classified as acceptable.
    await writeFile(
      path.join(packageDir, "src", "bad.ts"),
      ['import { spawn } from "node:child_process";', "spawn('sh', [], { shell: true });"].join("\n"),
      "utf8",
    );
    const bad = runStaticSecurityChecks({
      workspaceRoot: root,
      workspaces: workspaces as never,
      artifactsDir: path.join(root, "artifacts"),
    });
    const badProfile = bad.profiles.find((entry) => entry.id === "command-production");
    assert.ok(badProfile !== undefined);
    assert.equal(badProfile.status, "FAIL");
    assert.ok(badProfile.findings.some((finding) => finding.kind === "shell-true"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
