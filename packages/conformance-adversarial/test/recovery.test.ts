import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { referenceTarget } from "@novaade/conformance";
import { RACE_DOCTRINE, sha256Hex } from "@novaade/contracts";
import { CONFIG, appendRow, newDir } from "./util.ts";

const canonPath = (root: string) => join(root, ".novaade", "canon", "main.jsonl");

/**
 * Finding R5: REC-6 says a run leaves `blocked` when the unresolved set is
 * empty, but `run.unblocked` is emitted only from `afterReconciliation`, which
 * runs after the durable `tool.reconciled`. A crash in that window leaves a run
 * that is `blocked` with zero unresolved outcomes. There is no API that emits
 * `run.unblocked` for that state, and `completeRun()` requires `running`.
 */
test("REC-6/REC-10: a crash between tool.reconciled and run.unblocked is re-entrant and recovers", async () => {
  const dir = await newDir("reconcile-window");
  let system = await referenceTarget.create({ dir, crashAt: "tool.after_started_persist" });
  const base = "base\n";
  await writeFile(join(system.root, "doc.txt"), base);
  await system.startTask(CONFIG);
  const baseHash = sha256Hex(Buffer.from(base, "utf8"));
  const proposal = await system.propose({
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: baseHash },
  });
  await system.decide({
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    decision: "approve",
  });
  await system
    .execute({ toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash })
    .catch(() => undefined);
  await writeFile(join(system.root, "doc.txt"), "external interference\n");

  // Restart: the outcome is ambiguous, so the run is blocked and unresolved.
  system = await referenceTarget.create({ dir });
  assert.equal(system.runState(), "blocked");
  const events = await system.events();
  const unknown = events.find((event) => event.type === "tool.outcome_unknown");
  assert.ok(unknown !== undefined);
  await system.dispose();

  // Model the crash: the reconciling decision is durable, the run event is not.
  await appendRow(
    (bytes) => appendFile(canonPath(dir), bytes, "utf8"),
    canonPath(dir),
    "tool.reconciled",
    {
      toolCallId: proposal.toolCallId,
      mode: "user_decision",
      resolution: "not_applied",
      evidence: unknown.payload.evidence,
      decidedBy: "user",
      decisionId: "crash-window-decision",
    },
    unknown.runId as string,
  );

  system = await referenceTarget.create({ dir });
  try {
    assert.equal(
      system.toolState(proposal.toolCallId),
      "reconciled_not_applied",
      "the reconciliation row replayed",
    );
    assert.equal(
      system.runState(),
      "running",
      "REC-6: with zero unresolved outcomes the run must not remain blocked",
    );
    await system.completeRun();
  } finally {
    await system.dispose();
  }
});

/**
 * Finding R6: REC-1 says any tool with a durable `tool.started` and no terminal
 * outcome becomes `outcome_unknown`. That includes `read`, which has no side
 * effect and no base/planned hashes, so neither hash can decide it and a human
 * must reconcile a no-op. RUN-7 meanwhile advertises reads as always available.
 */
test("REC-1: a read that started but never finished does not require a human side-effect decision", async () => {
  const dir = await newDir("read-crash");
  const system = await referenceTarget.create({ dir });
  const content = "readable\n";
  await writeFile(join(system.root, "doc.txt"), content);
  await system.startTask(CONFIG);
  const proposal = await system.propose({ toolName: "read", args: { path: "doc.txt" } });
  await system.decide({
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    decision: "approve",
  });
  const runId = (await system.events()).find((event) => event.type === "run.started")?.runId;
  if (typeof runId !== "string") throw new Error("run.started is missing");
  await appendRow(
    (bytes) => appendFile(canonPath(dir), bytes, "utf8"),
    canonPath(dir),
    "tool.started",
    {
      toolCallId: proposal.toolCallId,
      commandId: "99999999-9999-4999-8999-999999999999",
      toolName: "read",
      proposalHash: proposal.proposalHash,
      targetPath: "doc.txt",
      baseContentHash: null,
      plannedPostContentHash: null,
      preImageRef: null,
      tempFileName: null,
      raceDoctrine: RACE_DOCTRINE,
    },
    runId,
  );
  await system.dispose();

  const restarted = await referenceTarget.create({ dir });
  try {
    assert.notEqual(
      restarted.runState(),
      "blocked",
      "a crashed read has no side effect and must not block the run",
    );
    assert.equal(
      (await restarted.events()).filter((event) => event.type === "tool.outcome_unknown").length,
      0,
      "a read must not produce tool.outcome_unknown",
    );
  } finally {
    await restarted.dispose();
  }
});
