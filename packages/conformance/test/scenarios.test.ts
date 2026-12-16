import assert from "node:assert/strict";
import test from "node:test";
import { runScenario } from "../src/kit/harness.ts";
import { referenceTarget } from "../src/reference/target.ts";
import { scenarios } from "../src/scenarios/index.ts";

for (const scenario of scenarios) {
  test(`${scenario.id}: ${scenario.title}`, async (t) => {
    const result = await runScenario(scenario, referenceTarget);
    if (result.status === "skipped") {
      t.skip(result.reason ?? "unsupported by target");
      return;
    }
    assert.equal(result.status, "passed", result.error ?? "scenario failed");
    assert.ok(result.durationMs >= 0);
  });
}
