import assert from "node:assert/strict";
import test from "node:test";
import { CONTRACT_VERSION, sha256Hex, type ToolName } from "@violette/contracts";
import {
  ExecutionAudit,
  ToolProtocolFailure,
  buildProposalCore,
  computeProposalHash,
  normalizeArguments,
} from "../src/index.ts";
import {
  approvalFor,
  createFixture,
  executeProposal,
  makeProposal,
  makeWorkspace,
  readProjectFile,
  writeProjectFile,
} from "./helpers/fixture.ts";

function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<void> {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ToolProtocolFailure, `expected ToolProtocolFailure, got ${String(error)}`);
    assert.equal(error.error.code, code);
    return true;
  });
}

test("only read/write/edit are accepted; a forged shell proposal is refused", async (t) => {
  const fixture = await createFixture();
  t.after(async () => fixture.workspace.cleanup());
  const proposal = {
    kind: "violette.tool-proposal" as const,
    contractVersion: CONTRACT_VERSION,
    projectId: fixture.scope.projectId,
    taskId: fixture.scope.taskId,
    runId: fixture.scope.runId,
    toolName: "bash" as unknown as ToolName,
    arguments: { path: "x", command: "rm -rf /" },
    baseContentHash: null,
    proposalHash: "f".repeat(64),
    toolCallId: "forged-bash",
    createdAt: "2026-12-14T00:00:00.000Z",
  };
  await rejectsWithCode(
    fixture.gateway.execute({
      scope: { ...fixture.scope, commandId: "cmd-bash" },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: {
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        approvalId: "a",
        approvedBy: "user",
      },
    }),
    "TOOL_NOT_ALLOWED",
  );
});

test("the proposal hash is recomputed; a tampered proposal is refused", async (t) => {
  const fixture = await createFixture();
  t.after(async () => fixture.workspace.cleanup());
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "a.txt", content: "one\n", baseContentHash: "0".repeat(64) },
  });
  const tampered = {
    ...proposal,
    arguments: { ...proposal.arguments, content: "tampered\n" },
  };
  await rejectsWithCode(
    fixture.gateway.execute({
      scope: { ...fixture.scope, commandId: "cmd-tamper" },
      toolCallId: tampered.toolCallId,
      proposalHash: tampered.proposalHash,
      proposal: tampered,
      approval: approvalFor(tampered, "user"),
    }),
    "PROPOSAL_HASH_MISMATCH",
  );
});

test("approvals are bound to the exact (toolCallId, proposalHash) pair", async (t) => {
  const fixture = await createFixture();
  t.after(async () => fixture.workspace.cleanup());
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "a.txt", content: "one\n", baseContentHash: "0".repeat(64) },
  });

  await rejectsWithCode(
    fixture.gateway.execute({
      scope: { ...fixture.scope, commandId: "cmd-hash-mismatch" },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: { ...approvalFor(proposal, "user"), proposalHash: "e".repeat(64) },
    }),
    "APPROVAL_MISMATCH",
  );

  await rejectsWithCode(
    fixture.gateway.execute({
      scope: { ...fixture.scope, commandId: "cmd-call-mismatch" },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: { ...approvalFor(proposal, "user"), toolCallId: "other-call" },
    }),
    "APPROVAL_MISMATCH",
  );
});

test("mutations_only is enforced: policy may not approve a write and users may not approve a read", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "readme.txt", "hello\n");
  const fixture = await createFixture({ workspace });

  const write = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "readme.txt", content: "x", baseContentHash: sha256Hex(Buffer.from("hello\n", "utf8")) },
  });
  await rejectsWithCode(
    executeProposal(fixture, write, { approvedBy: "policy" }),
    "TOOL_NOT_APPROVED",
  );

  const read = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "readme.txt" },
  });
  await rejectsWithCode(
    executeProposal(fixture, read, { approvedBy: "user" }),
    "TOOL_NOT_APPROVED",
  );
});

test("scope is part of the proposal hash: a different run cannot execute it", async (t) => {
  const fixture = await createFixture();
  t.after(async () => fixture.workspace.cleanup());
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "x.txt" },
  });
  await rejectsWithCode(
    executeProposal(fixture, proposal, {
      scope: { ...fixture.scope, runId: "another-run" },
      approvedBy: "policy",
    }),
    "PROPOSAL_HASH_MISMATCH",
  );
});

test("toolCallId must be a safe file-name component and match the proposal", async (t) => {
  const fixture = await createFixture();
  t.after(async () => fixture.workspace.cleanup());
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "x.txt" },
  });

  await rejectsWithCode(
    fixture.gateway.execute({
      scope: { ...fixture.scope, commandId: "cmd-unsafe-id" },
      toolCallId: "../../evil",
      proposalHash: proposal.proposalHash,
      proposal,
      approval: approvalFor(proposal, "policy"),
    }),
    "INVALID_PARAMS",
  );

  const otherId = "33333333-3333-4333-8333-333333333333";
  await rejectsWithCode(
    fixture.gateway.execute({
      scope: { ...fixture.scope, commandId: "cmd-id-mismatch" },
      toolCallId: otherId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: { ...approvalFor(proposal, "policy"), toolCallId: otherId },
    }),
    "PROPOSAL_HASH_MISMATCH",
  );
});

test("a read succeeds through the gateway and reports its stored slice", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "readme.txt", "hello\n");
  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "readme.txt" },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  assert.equal(outcome.read?.totalBytes, 6);
  assert.equal(outcome.read?.returnedBytes, 6);
  assert.equal(fixture.host.started.length, 1);
  assert.equal(fixture.host.finished.length, 1);
  const finished = fixture.host.finished[0];
  assert.ok(finished !== undefined);
  assert.equal(finished.verification, "read_completed");
  assert.equal(finished.directorySync, "not_applicable");
  assert.ok(finished.result !== null);
  assert.equal(finished.result.hash, sha256Hex(Buffer.from("hello\n", "utf8")));
});

test("the gateway is not the command ledger: a duplicate call is a second attempt", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));
  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "next\n", baseContentHash: baseHash },
  });

  const first = await executeProposal(fixture, proposal, { commandId: "same-command" });
  assert.equal(first.status, "succeeded");

  // The runtime's durable command ledger must absorb the duplicate by
  // commandId (TEX-2); the gateway deliberately performs no such dedupe.
  const second = await executeProposal(fixture, proposal, { commandId: "same-command" });
  assert.equal(second.status, "failed");
  assert.equal(second.error?.code, "STALE_BASE");
  assert.equal(await readProjectFile(workspace, "doc.txt"), "next\n");
});

test("an audit sink records the callback boundary in order", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const audit = new ExecutionAudit();
  const fixture = await createFixture({ workspace, audit });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: {
      path: "doc.txt",
      content: "next\n",
      baseContentHash: sha256Hex(Buffer.from("base\n", "utf8")),
    },
  });
  await executeProposal(fixture, proposal);
  const started = audit.indexOf("tool.started.persisted");
  const temp = audit.indexOf("temp.write");
  const finished = audit.indexOf("tool.finished.persisted");
  assert.ok(started >= 0 && temp > started && finished > temp);
});

test("proposal cores are scope-aware and stable", () => {
  const scope = {
    projectId: "p",
    taskId: "t",
    runId: "r",
  };
  const normalized = normalizeArguments("read", { path: "a.txt" });
  const core = buildProposalCore({ scope, toolName: "read", normalized });
  const hash = computeProposalHash(core);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, computeProposalHash({ ...core, runId: "r" }));
  assert.notEqual(hash, computeProposalHash({ ...core, runId: "other" }));
});
