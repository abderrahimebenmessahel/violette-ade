import assert from "node:assert/strict";
import { join } from "node:path";
import { compileWithDefaults, expectNovaError, scenario, startRun } from "../kit/helpers.ts";

export const malformedCanonTailScenario = scenario(
  "malformed-and-truncated-canon-tail",
  "Malformed or truncated Canon tails fail closed and are never silently skipped",
  ["CANON-2", "CANON-3", "CMP-7", "REC-10"],
  async (ctx) => {
    let system = await ctx.newSystem();
    await startRun(system);
    assert.ok(system.hooks.appendCanonBytes, "reference target exposes the corruption hook");

    // A crash-truncated tail: valid prefix, no final newline.
    await system.hooks.appendCanonBytes?.('{"canonVersion":"1.0.0","rowIndex":5');
    const truncated = await system.verifyCanon();
    assert.equal(truncated.ok, false);
    if (truncated.ok) throw new Error("expected verification failure");
    assert.equal(truncated.failures[0]?.kind, "truncated_tail");

    await expectNovaError(
      compileWithDefaults(system, "should not compile"),
      "COMPILE_UNVERIFIED_CANON",
    );

    await system.dispose();
    await assert.rejects(
      ctx.newSystem(),
      (error: unknown) => (error as { code?: string }).code === "CANON_INTEGRITY",
    );

    // A complete but malformed row is also rejected, not skipped.
    const malformedDir = join(ctx.dir, "malformed-complete");
    const malformed = await ctx.target.create({ dir: malformedDir });
    await startRun(malformed);
    await malformed.hooks.appendCanonBytes?.('{"not":"a canon row"}\n');
    const malformedResult = await malformed.verifyCanon();
    assert.equal(malformedResult.ok, false);
    if (malformedResult.ok) throw new Error("expected verification failure");
    assert.equal(malformedResult.failures[0]?.kind, "malformed_row");
    await malformed.dispose();
  },
  { canonCorruptionHook: true },
);

export const tamperedHashScenario = scenario(
  "tampered-canon-row-hash",
  "Editing any Canon row breaks hash verification at that row",
  ["CANON-2"],
  async (ctx) => {
    const system = await ctx.newSystem();
    await startRun(system);
    const events = await system.events();
    assert.ok(events.length > 0);

    // Rewrite the first row's payload hash chain by modifying the file through
    // the corruption hook is not enough (append-only); use the Canon file
    // directly via a second system after dispose.
    await system.dispose();
    const { readFile, writeFile } = await import("node:fs/promises");
    const canonPath = join(ctx.dir, ".novaade", "canon", "main.jsonl");
    const raw = await readFile(canonPath, "utf8");
    const [firstLine, ...rest] = raw.split("\n");
    assert.ok(firstLine !== undefined);
    const row = JSON.parse(firstLine) as {
      envelope: { payload: Record<string, unknown> };
    };
    row.envelope.payload = { tampered: true };
    await writeFile(canonPath, `${JSON.stringify(row)}\n${rest.join("\n")}`, "utf8");

    const restarted = await ctx.newSystem().catch((error: unknown) => error);
    assert.equal((restarted as { code?: string }).code, "CANON_INTEGRITY");
  },
);
