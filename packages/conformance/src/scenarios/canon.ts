import assert from "node:assert/strict";
import { join } from "node:path";
import { compileWithDefaults, expectVioletteError, scenario, startRun } from "../kit/helpers.ts";

export const malformedCanonTailScenario = scenario(
  "malformed-and-truncated-canon-tail",
  "An incomplete final frame fails closed with a repair-required code; non-tail corruption is fatal",
  ["CANON-2", "CANON-3", "CANON-10", "CMP-7", "REC-10"],
  async (ctx) => {
    let system = await ctx.newSystem();
    await startRun(system);
    assert.ok(system.hooks.appendCanonBytes, "reference target exposes the corruption hook");

    // A crash inside the final append: a partial frame header.
    await system.hooks.appendCanonBytes?.('{"canonVersion":"2.0.0","rowIndex":5');
    const truncated = await system.verifyCanon();
    assert.equal(truncated.ok, false);
    if (truncated.ok) throw new Error("expected verification failure");
    assert.equal(truncated.failures[0]?.kind, "incomplete_final_frame");
    assert.equal(truncated.repairable, true);

    await expectVioletteError(
      compileWithDefaults(system, "should not compile"),
      "COMPILE_UNVERIFIED_CANON",
    );

    await system.dispose();
    await assert.rejects(
      ctx.newSystem(),
      (error: unknown) => (error as { code?: string }).code === "CANON_TRUNCATED_TAIL",
    );

    // A complete but malformed frame is fatal and not repairable.
    const malformedDir = join(ctx.dir, "malformed-complete");
    const malformed = await ctx.target.create({ dir: malformedDir });
    await startRun(malformed);
    await malformed.hooks.appendCanonBytes?.('{"not":"a canon frame"}\n');
    const malformedResult = await malformed.verifyCanon();
    assert.equal(malformedResult.ok, false);
    if (malformedResult.ok) throw new Error("expected verification failure");
    assert.equal(malformedResult.failures[0]?.kind, "malformed_frame");
    assert.equal(malformedResult.repairable, false);
    await malformed.dispose();
    await assert.rejects(
      ctx.target.create({ dir: malformedDir }),
      (error: unknown) => (error as { code?: string }).code === "CANON_MALFORMED_ROW",
    );
  },
  { canonCorruptionHook: true },
);

export const tamperedHashScenario = scenario(
  "tampered-canon-row-hash",
  "Editing a Canon frame payload breaks verification at that frame",
  ["CANON-2", "CANON-10"],
  async (ctx) => {
    const system = await ctx.newSystem();
    await startRun(system);

    await system.dispose();
    const { readFile, writeFile } = await import("node:fs/promises");
    const canonPath = join(ctx.dir, ".violette", "canon", "main.branch");
    const raw = await readFile(canonPath, "utf8");
    const lines = raw.split("\n");
    // Frame layout: header, payload, COMMIT, header, payload, COMMIT, ...
    assert.ok(lines.length >= 6, "expected at least two complete frames");
    const payloadIndex = lines.findIndex((line) => /"text":"[^"]+"/.test(line));
    assert.ok(payloadIndex >= 0, "a payload with conversation text must exist");
    const payloadLine = lines[payloadIndex] as string;
    // Change one character of the payload without changing its byte length, so
    // the failure is the payload digest (tampering), not the length prefix.
    const tamperedPayload = payloadLine.replace(/"text":"([^"]+)"/, (_match, text: string) => {
      const last = text.slice(-1);
      return `"text":"${text.slice(0, -1)}${last === "e" ? "f" : "e"}"`;
    });
    assert.notEqual(tamperedPayload, payloadLine, "the payload must contain a text field");
    lines[payloadIndex] = tamperedPayload;
    await writeFile(canonPath, lines.join("\n"), "utf8");

    const restarted = await ctx.newSystem().catch((error: unknown) => error);
    assert.equal((restarted as { code?: string }).code, "CANON_HASH_MISMATCH");
  },
);
