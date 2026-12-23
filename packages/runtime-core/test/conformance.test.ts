import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runConformance, scenarios } from "@violette/conformance";
import { runtimeCoreTarget } from "./support/target.ts";

// The JSON-RPC-over-stdio scenario spawns the reference sidecar itself and
// exercises A3/A6, not this package. Everything else runs against the real
// RuntimeCore with frozen reference Canon/blob/tool stand-ins.
const EXCLUDED = new Set<string>(["jsonrpc-stdio-process-boundary"]);

test("frozen v2 conformance scenarios against RuntimeCore", async () => {
  const only = scenarios.filter((scenario) => !EXCLUDED.has(scenario.id)).map((s) => s.id);
  const baseDir = await mkdtemp(join(tmpdir(), "violette-a1-conformance-"));
  const results = await runConformance(runtimeCoreTarget, { only, baseDir });
  const passed = results.filter((result) => result.status === "passed");
  const failed = results.filter((result) => result.status === "failed");
  const skipped = results.filter((result) => result.status === "skipped");

  const summary = {
    total: results.length,
    passed: passed.length,
    failed: failed.length,
    skipped: skipped.map((result) => result.id),
  };
  console.log(JSON.stringify(summary, null, 2));
  for (const failure of failed) {
    console.log(`FAILED ${failure.id}: ${failure.error}`);
  }

  // Machine-readable evidence for the implementation report.
  await writeFile(
    join(baseDir, "results.json"),
    JSON.stringify({ target: runtimeCoreTarget.name, summary, results }, null, 2),
    "utf8",
  );
  console.log(`evidence: ${join(baseDir, "results.json")}`);
  assert.equal(failed.length, 0, `${failed.length} conformance scenario(s) failed`);
  assert.equal(skipped.length, 0, "no scenario should be skipped by this target");
});
