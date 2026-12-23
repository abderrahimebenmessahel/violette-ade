import assert from "node:assert/strict";
import test from "node:test";
import { sha256Hex } from "@violette/contracts";
import {
  classifyHashEvidence,
  collectReconciliationEvidence,
} from "../src/index.ts";
import {
  boundaryAction,
  createFixture,
  executeProposal,
  makeProposal,
  makeWorkspace,
  readProjectFile,
  writeProjectFile,
} from "./helpers/fixture.ts";

test("an external write while approval is pending is rejected as stale with no start record", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "notes.txt", "original\n");
  const baseHash = sha256Hex(Buffer.from("original\n", "utf8"));

  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "notes.txt", content: "approved content\n", baseContentHash: baseHash },
  });
  await writeProjectFile(workspace, "notes.txt", "external change\n");

  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "STALE_BASE");
  assert.equal(outcome.sideEffectPossible, false);
  assert.equal(fixture.host.started.length, 0);
  assert.equal(await readProjectFile(workspace, "notes.txt"), "external change\n");
});

test("an external write after the temp fsync aborts before rename and removes the temp", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: boundaryAction("after_temp_fsynced", async () => {
      await writeProjectFile(workspace, "doc.txt", "external during execution\n");
    }),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: baseHash },
  });
  const outcome = await executeProposal(fixture, proposal);

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "STALE_BASE");
  assert.equal(outcome.stage, "pre_start");
  assert.equal(outcome.sideEffectPossible, false);
  assert.equal(fixture.host.started.length, 1, "start was durable before the rejected mutation");
  assert.equal(await readProjectFile(workspace, "doc.txt"), "external during execution\n");
  assert.equal(await fixture.gateway.mutator.tempPresent("doc.txt", proposal.toolCallId), false);
});

test("a post-rename external write produces outcome_unknown with ambiguous evidence", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: boundaryAction("after_rename", async () => {
      await writeProjectFile(workspace, "doc.txt", "tampered after rename\n");
    }),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: baseHash },
  });
  const outcome = await executeProposal(fixture, proposal);

  assert.equal(outcome.status, "outcome_unknown");
  assert.equal(outcome.error?.code, "POST_HASH_MISMATCH");
  assert.equal(outcome.sideEffectPossible, true);
  assert.equal(outcome.stage, "post_start");
  assert.ok(outcome.outcomeUnknown !== null);
  assert.equal(outcome.outcomeUnknown?.reason, "post_verify_mismatch");
  const evidence = outcome.outcomeUnknown?.evidence;
  assert.ok(evidence !== undefined);
  assert.equal(
    evidence.observedContentHash,
    sha256Hex(Buffer.from("tampered after rename\n", "utf8")),
  );
  assert.equal(classifyHashEvidence(evidence), "ambiguous");
  assert.equal(await readProjectFile(workspace, "doc.txt"), "tampered after rename\n");
});

test("a missing target after a post-rename failure stays outcome_unknown", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: boundaryAction("after_rename", async () => {
      const { rm } = await import("node:fs/promises");
      await rm(`${workspace.projectRoot}/doc.txt`, { force: true });
    }),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: baseHash },
  });
  const outcome = await executeProposal(fixture, proposal);

  assert.equal(outcome.status, "outcome_unknown");
  assert.equal(outcome.sideEffectPossible, true);
  assert.equal(outcome.stage, "post_start");
  assert.equal(outcome.error?.code, "TARGET_NOT_FILE");
  assert.ok(outcome.outcomeUnknown !== null);
  const evidence = outcome.outcomeUnknown?.evidence;
  assert.ok(evidence !== undefined);
  assert.equal(evidence.observedContentHash, null);
  assert.equal(classifyHashEvidence(evidence), "ambiguous");
  assert.equal(fixture.host.finished.length, 0);
});

test("a missing target after a crash is never decisive evidence", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "gone.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: boundaryAction("after_started_persist", async () => {
      const { rm } = await import("node:fs/promises");
      await rm(`${workspace.projectRoot}/gone.txt`, { force: true });
    }),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "gone.txt", content: "planned\n", baseContentHash: baseHash },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "STALE_BASE");

  const started = fixture.host.started[0];
  assert.ok(started !== undefined);
  const evidence = await collectReconciliationEvidence(fixture.gateway.mutator, {
    toolCallId: proposal.toolCallId,
    targetPath: started.targetPath,
    baseContentHash: started.baseContentHash,
    plannedPostContentHash: started.plannedPostContentHash,
    preImageRef: started.preImageRef,
    tempFileName: started.tempFileName,
  });
  assert.equal(evidence.observedContentHash, null);
  assert.equal(classifyHashEvidence(evidence), "ambiguous");
});
