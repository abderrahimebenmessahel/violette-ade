import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { sha256Hex } from "../src/node/command-blob";
import {
  CommandProposalReaderImpl,
  canonicalProposalJson,
  computeCommandProposalHash,
  requestHasCallerTaskId,
} from "../src/node/command-proposal-reader";
import type { CommandProposalTaskScope } from "../src/node/command-proposal-reader";

const PROJECT_ID = "project-cmd";
const CREATED_AT = "2026-12-24T10:00:00.000Z";

interface ProposalFixture {
  taskId?: string;
  projectId?: string;
  toolCallId?: string;
  command?: string;
  cwd?: string;
  timeoutMs?: number;
  runId?: string;
}

function makeStored(overrides: ProposalFixture = {}) {
  const core = {
    kind: "violette.tool-proposal" as const,
    contractVersion: "2.1.0" as const,
    projectId: overrides.projectId ?? PROJECT_ID,
    taskId: overrides.taskId ?? "task-a",
    runId: overrides.runId ?? "run-1",
    toolName: "command" as const,
    arguments: {
      command: overrides.command ?? "echo hello world",
      cwd: overrides.cwd ?? ".",
      timeoutMs: overrides.timeoutMs ?? 120_000,
    },
    baseContentHash: null as null,
  };
  const proposalHash = computeCommandProposalHash(core);
  const stored = {
    ...core,
    proposalHash,
    toolCallId: overrides.toolCallId ?? "tool-1",
    createdAt: CREATED_AT,
  };
  return { core, stored, proposalHash };
}

function writeStored(
  blobDir: string,
  stored: unknown,
): { ref: string; bytes: Buffer } {
  fs.mkdirSync(blobDir, { recursive: true });
  const bytes = Buffer.from(canonicalProposalJson(stored), "utf8");
  const ref = sha256Hex(bytes);
  fs.writeFileSync(path.join(blobDir, ref), bytes);
  return { ref, bytes };
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "violette-cmd-proposal-"));
  const blobA = path.join(root, "task-a", "blobs");
  const blobB = path.join(root, "task-b", "blobs");
  const scopes: Record<string, CommandProposalTaskScope> = {
    "task-a": { projectId: PROJECT_ID, taskId: "task-a", blobDir: blobA },
    "task-b": { projectId: PROJECT_ID, taskId: "task-b", blobDir: blobB },
  };
  const reader = new CommandProposalReaderImpl(id => scopes[id] ?? null);
  return { root, blobA, blobB, reader, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("command proposal reader returns only the verified display detail for the selected task", async () => {
  const { blobA, reader, cleanup } = setup();
  try {
    const { stored, proposalHash } = makeStored({ command: "npm test -- --runInBand" });
    const { ref } = writeStored(blobA, stored);
    const result = await reader.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      proposalRef: ref,
      expectedProposalHash: proposalHash,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.proposalRef, ref);
    assert.deepEqual(result.detail, {
      taskId: "task-a",
      toolCallId: "tool-1",
      proposalHash,
      toolName: "command",
      contractVersion: "2.1.0",
      normalizedArguments: {
        command: "npm test -- --runInBand",
        cwd: ".",
        timeoutMs: 120_000,
      },
      baseContentHash: null,
      createdAt: CREATED_AT,
    });
    assert.equal("runId" in result.detail, false);
    assert.equal("projectId" in result.detail, false);
  } finally {
    cleanup();
  }
});

test("missing blob and malformed reference fail closed with typed codes", async () => {
  const { reader, cleanup } = setup();
  try {
    const { proposalHash } = makeStored();
    const missing = await reader.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      proposalRef: "a".repeat(64),
      expectedProposalHash: proposalHash,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error.code, "PROPOSAL_NOT_FOUND");

    for (const ref of ["../escape", "not-a-sha256", "a".repeat(63), "g".repeat(64)]) {
      const result = await reader.readCommandProposal({
        sessionTaskId: "task-a",
        toolCallId: "tool-1",
        proposalRef: ref,
        expectedProposalHash: proposalHash,
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "PATH_ESCAPE", ref);
    }
  } finally {
    cleanup();
  }
});

test("tampered blob bytes, wrong expected hash and tampered proposal fields are PROPOSAL_HASH_MISMATCH", async () => {
  const { blobA, reader, cleanup } = setup();
  try {
    const { stored, proposalHash } = makeStored();
    const { ref } = writeStored(blobA, stored);

    // Wrong expected hash.
    const wrongHash = await reader.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      proposalRef: ref,
      expectedProposalHash: "f".repeat(64),
    });
    assert.equal(wrongHash.ok, false);
    if (!wrongHash.ok) assert.equal(wrongHash.error.code, "PROPOSAL_HASH_MISMATCH");

    // Content-address mismatch: bytes at the ref path no longer hash to ref.
    fs.writeFileSync(path.join(blobA, ref), Buffer.from("tampered", "utf8"));
    const tamperedBytes = await reader.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      proposalRef: ref,
      expectedProposalHash: proposalHash,
    });
    assert.equal(tamperedBytes.ok, false);
    if (!tamperedBytes.ok) assert.equal(tamperedBytes.error.code, "PROPOSAL_HASH_MISMATCH");

    // Valid self-consistent blob whose command no longer matches proposalHash.
    const altered = {
      ...stored,
      arguments: { ...stored.arguments, command: "echo altered" },
    };
    const { ref: alteredRef } = writeStored(blobA, altered);
    const alteredResult = await reader.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      proposalRef: alteredRef,
      expectedProposalHash: proposalHash,
    });
    assert.equal(alteredResult.ok, false);
    if (!alteredResult.ok) assert.equal(alteredResult.error.code, "PROPOSAL_HASH_MISMATCH");

    // Recomputed hash mismatch even with a matching stored proposalHash field.
    const mismatchedHash = {
      ...makeStored({ command: "echo first" }).stored,
      proposalHash: computeCommandProposalHash(
        makeStored({ command: "echo second" }).core,
      ),
    };
    const { ref: mismatchRef } = writeStored(blobA, mismatchedHash);
    const mismatchResult = await reader.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      proposalRef: mismatchRef,
      expectedProposalHash: mismatchedHash.proposalHash,
    });
    assert.equal(mismatchResult.ok, false);
    if (!mismatchResult.ok) assert.equal(mismatchResult.error.code, "PROPOSAL_HASH_MISMATCH");
  } finally {
    cleanup();
  }
});

test("proposal reader never reads or accepts another task's proposal", async () => {
  const { blobA, blobB, reader, cleanup } = setup();
  try {
    const taskB = makeStored({ taskId: "task-b", toolCallId: "tool-b" });
    const { ref: refB } = writeStored(blobB, taskB.stored);

    // The selected task is A; B's blob is never searched even with its real ref.
    const crossStore = await reader.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-b",
      proposalRef: refB,
      expectedProposalHash: taskB.proposalHash,
    });
    assert.equal(crossStore.ok, false);
    if (!crossStore.ok) assert.equal(crossStore.error.code, "PROPOSAL_NOT_FOUND");

    // A blob copied into A's store still fails the stored taskId scope check.
    const { ref: copiedRef } = writeStored(blobA, taskB.stored);
    const crossScope = await reader.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-b",
      proposalRef: copiedRef,
      expectedProposalHash: taskB.proposalHash,
    });
    assert.equal(crossScope.ok, false);
    if (!crossScope.ok) assert.equal(crossScope.error.code, "PROPOSAL_HASH_MISMATCH");

    // A resolver returning a mismatched task for the session task is refused.
    const badResolver = new CommandProposalReaderImpl(id => ({
      projectId: PROJECT_ID,
      taskId: id === "task-a" ? "task-b" : id,
      blobDir: id === "task-a" ? blobA : blobB,
    }));
    const taskA = makeStored({ taskId: "task-a" });
    const { ref: refA } = writeStored(blobA, taskA.stored);
    const spoofed = await badResolver.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      proposalRef: refA,
      expectedProposalHash: taskA.proposalHash,
    });
    assert.equal(spoofed.ok, false);
    if (!spoofed.ok) assert.equal(spoofed.error.code, "PROPOSAL_NOT_FOUND");

    // A caller-supplied taskId field is detected by the server request guard.
    assert.equal(requestHasCallerTaskId({ taskId: "task-b" }), true);
    assert.equal(
      requestHasCallerTaskId({
        toolCallId: "tool-1",
        proposalRef: refA,
        expectedProposalHash: taskA.proposalHash,
      }),
      false,
    );
  } finally {
    cleanup();
  }
});

test("non-normalized command arguments are rejected as mismatch", async () => {
  const { blobA, reader, cleanup } = setup();
  try {
    for (const bad of [
      { command: "echo one\necho two" },
      { command: "" },
      { command: "echo " + "a".repeat(8200) },
      { cwd: "../outside" },
      { cwd: "C:/absolute" },
      { timeoutMs: 999 },
      { timeoutMs: 600_001 },
    ]) {
      const { stored, proposalHash } = makeStored(bad);
      const { ref } = writeStored(blobA, stored);
      const result = await reader.readCommandProposal({
        sessionTaskId: "task-a",
        toolCallId: "tool-1",
        proposalRef: ref,
        expectedProposalHash: proposalHash,
      });
      assert.equal(result.ok, false, JSON.stringify(bad));
      if (!result.ok) assert.equal(result.error.code, "PROPOSAL_HASH_MISMATCH");
    }
    // Unknown extra stored field is rejected too.
    const { stored, proposalHash } = makeStored();
    const { ref } = writeStored(blobA, { ...stored, extra: "not allowed" });
    const extra = await reader.readCommandProposal({
      sessionTaskId: "task-a",
      toolCallId: "tool-1",
      proposalRef: ref,
      expectedProposalHash: proposalHash,
    });
    assert.equal(extra.ok, false);
    if (!extra.ok) assert.equal(extra.error.code, "PROPOSAL_HASH_MISMATCH");
  } finally {
    cleanup();
  }
});
