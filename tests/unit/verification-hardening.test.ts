import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  discoverWorkspaces,
  readStoredCanonRows,
  runStaticSecurityChecks,
  withPacedComposition,
} from "@violette/verification";
import type { SidecarSpawnSpec } from "@violette/verification";

const PACED = path.join(process.cwd(), "tests", "dist", "support", "paced-subscriber-composition.js");

function spec(args: string[]): SidecarSpawnSpec {
  return {
    command: process.execPath,
    args,
    cwd: process.cwd(),
    capabilities: { backpressureOverPipe: true },
  };
}

test("INT-14 spawn rewriting replaces only the composition module", () => {
  const original = spec([
    "sidecar.js",
    "--storage-root",
    "D:/tmp/storage",
    "--project",
    "p",
    "--task",
    "t",
    "--composition",
    "D:/repo/packages/skeleton-composition/dist/index.js",
    "--subscription-queue",
    "8",
  ]);
  const { spec: paced, realCompositionModule } = withPacedComposition(original, PACED, 20);
  assert.equal(realCompositionModule, "D:/repo/packages/skeleton-composition/dist/index.js");
  const index = paced.args.indexOf("--composition");
  assert.equal(paced.args[index + 1], PACED);
  // Every other argument is byte-identical.
  assert.deepEqual(
    paced.args.filter((_, position) => position !== index + 1),
    original.args.filter((_, position) => position !== index + 1),
  );
  assert.equal(paced.env?.["VIOLETTE_TEST_REAL_COMPOSITION"], realCompositionModule);
  assert.equal(paced.env?.["VIOLETTE_TEST_SUBSCRIBER_PACING_MS"], "20");
  assert.equal(paced.capabilities?.backpressureOverPipe, true);
});

test("INT-14 spawn rewriting supports --composition=... and refuses a missing module", () => {
  const equalsForm = spec([
    "sidecar.js",
    "--composition=D:/repo/packages/skeleton-composition/dist/index.js",
  ]);
  const rewritten = withPacedComposition(equalsForm, PACED, 5);
  assert.equal(rewritten.realCompositionModule, "D:/repo/packages/skeleton-composition/dist/index.js");
  assert.deepEqual(rewritten.spec.args, ["sidecar.js", `--composition=${PACED}`]);

  assert.throws(
    () => withPacedComposition(spec(["sidecar.js", "--project", "p"]), PACED, 5),
    /does not name a --composition module/,
  );
});

test("stored Canon reader is the authority and does not treat writerPid as a field", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-canon-read-"));
  try {
    const file = path.join(dir, "main.branch");
    await writeFile(
      file,
      [
        "VIOLETTE-CANON-FRAME 2 1 aaa",
        '{"branchId":"main","canonVersion":"2.0.0","envelope":{"seq":0,"eventId":"e0","type":"runtime.started","runId":null,"payload":{}},"rowIndex":0}',
        "COMMIT bbb",
        '{"branchId":"main","canonVersion":"2.0.0","envelope":{"seq":1,"eventId":"e1","type":"run.started","runId":"r1","payload":{"writerPid":42}},"rowIndex":1}',
        '{"envelope":',
        "",
      ].join("\n"),
      "utf8",
    );
    const read = readStoredCanonRows(file);
    assert.equal(read.rows.length, 2);
    assert.equal(read.unparsedLines, 1);
    assert.deepEqual(
      read.rows.map((row) => [row.seq, row.eventId, row.type, row.runId, row.hasWriterPid]),
      [
        [0, "e0", "runtime.started", null, false],
        [1, "e1", "run.started", "r1", true],
      ],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("security profiles scan production source and record every exclusion", () => {
  const workspaceRoot = process.cwd();
  const check = runStaticSecurityChecks({
    workspaceRoot,
    workspaces: discoverWorkspaces(workspaceRoot),
    artifactsDir: path.join(workspaceRoot, "artifacts", "verification"),
  });
  const runtime = check.profiles.find((profile) => profile.id === "runtime-production");
  const command = check.profiles.find((profile) => profile.id === "command-production");
  const shell = check.profiles.find((profile) => profile.id === "shell-production");
  assert.ok(runtime !== undefined);
  assert.ok(command !== undefined);
  assert.ok(shell !== undefined);
  // The old scan failed on test fixtures and the Theia shell; the scoped
  // profiles must find no production finding there.
  assert.equal(runtime.status, "PASS", JSON.stringify(runtime.findings.slice(0, 5)));
  assert.equal(shell.status, "PASS", JSON.stringify(shell.findings.slice(0, 5)));
  // packages/command-exec is scanned with an explicit allowance table for its
  // intentional fixed-shell/taskkill launches (shell:false only). When the
  // package is not present in this tree the profile is an honest NOT_RUN.
  if (command.status === "PASS") {
    assert.ok(
      command.roots.some((root) => root.includes("packages/command-exec")),
      "command profile scans packages/command-exec",
    );
    assert.ok(command.filesScanned > 0);
    assert.ok(
      command.allowances.some((entry) => entry.rule === "fixed-shell-command-executor"),
      "fixed-shell process launches are classified by explicit rule",
    );
    assert.equal(
      command.findings.some((finding) => finding.kind === "shell-true"),
      false,
      "shell:true is never allowed in the command executor",
    );
  } else {
    assert.equal(command.status, "NOT_RUN");
    assert.ok((command.reason ?? "").length > 0);
  }
  assert.ok(
    runtime.exclusions.some((entry) => entry.path.endsWith("/test")),
    "package test directories are excluded with a recorded reason",
  );
  assert.ok(
    runtime.exclusions.every((entry) => entry.reason.length > 0),
    "every exclusion carries a reason",
  );
  assert.ok(
    shell.allowances.some((entry) => entry.rule === "theia-framework"),
    "the shell profile classifies Theia imports by an explicit rule",
  );
  const artifact = check.profiles.find((profile) => profile.id === "artifact");
  assert.ok(artifact !== undefined);
  // No packaged artifact exists in this workspace; it must never be reported
  // as clean-by-source.
  if (artifact.status === "NOT_RUN") {
    assert.ok((artifact.reason ?? "").length > 0);
  }
});
