import assert from "node:assert/strict";
import test from "node:test";
import { referenceTarget } from "@novaade/conformance";
import { EMPTY_CONTENT_HASH } from "@novaade/contracts";
import { CONFIG, newDir, tryReopen } from "./util.ts";

/**
 * Finding R1 / R2: command state is checked before an await, but the durable
 * row is appended before the state machine is applied. Two commands that race
 * therefore both append, and the second transition throws *after* the row is
 * durable. The branch then fails replay.
 *
 * These tests assert the contract, not the reference: each failure is the
 * evidence for the review.
 */

test("TOOL-5: concurrent decisions approve a tool at most once and keep the branch replayable", async () => {
  const dir = await newDir("double-approve");
  let system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const proposal = await system.propose({
      toolName: "write",
      args: { path: "a.txt", content: "x\n", baseContentHash: EMPTY_CONTENT_HASH },
    });

    const decisions = await Promise.allSettled([
      system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      }),
      system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      }),
    ]);

    const events = await system.events();
    const approvals = events.filter((event) => event.type === "tool.approved");
    assert.equal(
      approvals.length,
      1,
      `TOOL-5 requires exactly one durable tool.approved; saw ${approvals.length}`,
    );
    assert.equal(
      decisions.filter((result) => result.status === "fulfilled").length,
      1,
      "exactly one decision may succeed",
    );
  } finally {
    await system.dispose();
  }

  // CANON-2/TRANS-6: a branch written by the runtime must verify and replay.
  const reopened = await tryReopen(dir);
  assert.equal(
    reopened.ok,
    true,
    `two racing approvals must not leave a branch that fails replay: ${reopened.ok ? "" : reopened.code}`,
  );
  if (!reopened.ok) return;
  assert.equal((await reopened.system.events()).length > 0, true);
  await reopened.system.dispose();
});

test("RUN-5/CAN-4: concurrent cancellation with distinct commandIds appends one terminal event and stays replayable", async () => {
  const dir = await newDir("double-cancel");
  let system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const proposal = await system.propose({
      toolName: "write",
      args: { path: "b.txt", content: "x\n", baseContentHash: EMPTY_CONTENT_HASH },
    });
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });

    const cancels = await Promise.allSettled([
      system.cancel({ reason: "one" }),
      system.cancel({ reason: "two" }),
    ]);
    const events = await system.events();
    const terminal = events.filter((event) => event.type === "run.cancelled");
    const requests = events.filter((event) => event.type === "run.cancel_requested");
    assert.equal(
      terminal.length,
      1,
      `RUN-5 requires exactly one run.cancelled; saw ${terminal.length}`,
    );
    assert.equal(
      requests.length,
      1,
      `CAN-4 requires one cancel request; saw ${requests.length}`,
    );
    assert.equal(
      cancels.filter((result) => result.status === "fulfilled").length,
      cancels.length,
      "a duplicate cancel is absorbed, not rejected with an internal error",
    );
  } finally {
    await system.dispose();
  }

  const reopened = await tryReopen(dir);
  assert.equal(
    reopened.ok,
    true,
    `racing cancellations must not leave a branch that fails replay: ${reopened.ok ? "" : reopened.code}`,
  );
  if (reopened.ok) await reopened.system.dispose();
});

/**
 * Same root cause as the two failures above, on the reconciliation path: both
 * handlers observe `outcome_unknown`, both append `tool.reconciled`, and the
 * second transition throws after the row is durable. REC-4 requires the two
 * evidence modes to stay distinct; the durable log can instead contain two
 * contradictory resolutions.
 */
test("REC-4/REC-5: concurrent reconciliations resolve a tool exactly once", async () => {
  const { referenceTarget } = await import("@novaade/conformance");
  const { writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { sha256Hex } = await import("@novaade/contracts");
  const dir = await newDir("double-reconcile");
  let system = await referenceTarget.create({ dir, crashAt: "tool.after_started_persist" });
  await writeFile(join(system.root, "doc.txt"), "base\n");
  await system.startTask(CONFIG);
  const proposal = await system.propose({
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: sha256Hex(Buffer.from("base\n")) },
  });
  await system.decide({
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    decision: "approve",
  });
  await system
    .execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash })
    .catch(() => undefined);
  await writeFile(join(system.root, "doc.txt"), "external\n");
  system = await referenceTarget.create({ dir, reconcilePolicy: "always_ask" });
  assert.equal(system.runState(), "blocked");

  const both = await Promise.allSettled([
    system.reconcile({
      toolCallId: proposal.toolCallId,
      resolution: "applied",
      decisionId: "decision-a",
    }),
    system.reconcile({
      toolCallId: proposal.toolCallId,
      resolution: "not_applied",
      decisionId: "decision-b",
    }),
  ]);
  const reconciled = (await system.events()).filter((event) => event.type === "tool.reconciled");
  assert.equal(reconciled.length, 1, `REC-4 requires one resolution; saw ${reconciled.length}`);
  assert.equal(both.filter((result) => result.status === "fulfilled").length, 1);
  await system.dispose();

  const reopened = await tryReopen(dir);
  assert.equal(
    reopened.ok,
    true,
    `contradictory reconciliation rows must not break replay: ${reopened.ok ? "" : reopened.code}`,
  );
  if (reopened.ok) await reopened.system.dispose();
});
