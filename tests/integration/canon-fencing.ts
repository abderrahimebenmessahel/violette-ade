import assert from "node:assert/strict";
import { eventsOfType, expectVioletteError, startRun } from "@violette/conformance";
import type { VerificationCase } from "@violette/verification";

/**
 * CANON-1c: the fencing token is verified before appends. The frozen pack
 * implements re-reading the lease but has no test that mutates the lock under a
 * live writer; this case supplies exactly that evidence.
 */
export const canonFencingCases: VerificationCase[] = [
  {
    id: "INT-16",
    title: "A stolen lease fencing token is rejected before the next append",
    layer: "integration",
    requirement: "A6 objective 2 — close frozen CANON-1c (fencing under a live writer)",
    invariants: ["CANON-1", "CANON-1c"],
    closes: ["CANON-1c"],
    async run(ctx) {
      const steal = ctx.composition.extensions?.stealWriterLease;
      if (steal === undefined) {
        const { CaseNotRun } = await import("@violette/verification");
        throw new CaseNotRun(
          "composition does not expose extensions.stealWriterLease(); the on-disk lease format is implementation-defined",
        );
      }
      const system = await ctx.target.create({ dir: ctx.tempDir });
      let restore: (() => Promise<void>) | null = null;
      try {
        await startRun(system);
        const before = await system.events();
        const stolen = await steal(system.root);
        restore = stolen.restore;
        assert.ok(stolen.stolenToken.length > 0);
        await expectVioletteError(
          system.appendSessionSummary({ summary: "must not be written" }),
          "CANON_LOCKED",
        );
        const after = await system.events();
        assert.equal(after.length, before.length, "a rejected append writes no row");
        assert.equal(
          eventsOfType(after, "session.summary_appended").length,
          eventsOfType(before, "session.summary_appended").length,
        );
        assert.equal((await system.verifyCanon()).ok, true);
      } finally {
        if (restore !== null) await restore().catch(() => undefined);
        await system.dispose();
      }
    },
  },
];
