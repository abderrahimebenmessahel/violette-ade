import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { referenceTarget } from "@violette/conformance";
import { EVENT_TYPES, sha256Hex, type ToolArguments } from "@violette/contracts";
import { CONFIG, newDir } from "./util.ts";

const selection = {
  mode: "provided" as const,
  rowIndices: [],
  sessionSummary: null,
  selectionHash: null,
};
const compileId = "90909090-9090-4090-8090-909090909090";

/**
 * Adjudication 1 is DEFERRED in v2 (§6): approvals do not expire, `expiresAt`
 * stays null, and no expiry event is added to the catalog.
 */
test("adjudication 1: approvals do not expire and no expiry event exists", async () => {
  const dir = await newDir("no-expiry");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    await system.propose({
      toolName: "write",
      args: { path: "a.txt", content: "x", baseContentHash: sha256Hex(Buffer.from("")) },
    });
    const requested = (await system.events()).find(
      (event) => event.type === "tool.approval_requested",
    );
    assert.ok(requested !== undefined && requested.type === "tool.approval_requested");
    assert.equal(requested.payload.expiresAt, null);
    for (const forbidden of ["tool.approval_expired", "permission.expired"]) {
      assert.equal(
        (EVENT_TYPES as readonly string[]).includes(forbidden),
        false,
        `the closed v2 catalog has no ${forbidden} event`,
      );
    }
  } finally {
    await system.dispose();
  }
});

/**
 * Adjudication 2 is ADOPTED: `mutations_only` is the only and default mode.
 * A read is policy-approved with a durable row; a write still needs a user.
 */
test("adjudication 2: mutations_only is the only mode and reads are policy-approved", async () => {
  const dir = await newDir("approval-mode");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const started = (await system.events()).find((event) => event.type === "run.started");
    assert.ok(started !== undefined && started.type === "run.started");
    assert.equal(started.payload.policy.approvalMode, "mutations_only");

    await writeFile(join(system.root, "readme.md"), "hello\n");
    const read = await system.propose({ toolName: "read", args: { path: "readme.md" } });
    assert.equal(read.state, "approved", "reads do not demand a click");
    const readApproval = (await system.events()).find(
      (event) => event.type === "tool.approved" && event.payload.toolCallId === read.toolCallId,
    );
    assert.ok(readApproval !== undefined && readApproval.type === "tool.approved");
    assert.equal(readApproval.payload.approvedBy, "policy");
    await system.execute({ toolCallId: read.toolCallId, proposalHash: read.proposalHash });

    const write = await system.propose({
      toolName: "write",
      args: { path: "new.txt", content: "x\n", baseContentHash: sha256Hex(Buffer.from("")) },
    });
    assert.equal(write.state, "awaiting_approval");
  } finally {
    await system.dispose();
  }
});

/**
 * Adjudication 3 is SPLIT: canonical blobs stay exact (pre-images and hashes
 * must survive), while provider-bound projections are the redacted copy. The
 * blob for a read is byte-exact; redaction is exercised by the agent loop.
 */
test("adjudication 3: canonical blobs are exact and separate from provider projections", async () => {
  const dir = await newDir("blob-exact");
  const syntheticKey = ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("-");
  const system = await referenceTarget.create({ dir });
  try {
    await writeFile(join(system.root, "credential.txt"), `token=${syntheticKey}\n`);
    await system.startTask(CONFIG);
    const read = await system.propose({ toolName: "read", args: { path: "credential.txt" } });
    const result = await system.execute({
      toolCallId: read.toolCallId,
      proposalHash: read.proposalHash,
    });
    assert.equal(result.status, "succeeded");
    const finished = (await system.events()).find((event) => event.type === "tool.finished");
    assert.ok(finished !== undefined && finished.type === "tool.finished");
    assert.ok(finished.payload.result !== null);
    const blob = await readFile(join(system.root, ".violette", "blobs", finished.payload.result.ref));
    assert.equal(
      blob.toString("utf8"),
      `token=${syntheticKey}\n`,
      "the canonical blob is byte-exact; redaction does not rewrite pre-images",
    );
    const canonText = JSON.stringify(await system.events());
    assert.equal(canonText.includes(syntheticKey), false, "Canon stores hashes, not content");
  } finally {
    await system.dispose();
  }
});

/**
 * Adjudication 4 is SUPERSEDED: byte ranges, 64 KiB default, 256 KiB hard
 * maximum, explicit totals and truncation. There is no line-range API.
 */
test("adjudication 4: reads are byte-ranged with a 256 KiB hard maximum", async () => {
  const dir = await newDir("read-size");
  const payload = `${"line\n".repeat(60_000)}`;
  const system = await referenceTarget.create({ dir });
  try {
    await writeFile(join(system.root, "large.txt"), payload);
    await system.startTask(CONFIG);
    const proposal = await system.propose({
      toolName: "read",
      args: { path: "large.txt", offset: 0, limit: 100 },
    });
    const result = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
    });
    assert.equal(result.status, "succeeded");
    const finished = (await system.events()).find((event) => event.type === "tool.finished");
    assert.ok(finished !== undefined && finished.type === "tool.finished");
    assert.ok(finished.payload.read !== null);
    assert.equal(finished.payload.read?.returnedBytes, 100);
    assert.equal(finished.payload.read?.totalBytes, Buffer.byteLength(payload));
    assert.equal(finished.payload.read?.truncated, true);
    assert.equal(finished.payload.read?.nextOffset, 100);

    const oversized = await system.propose({
      toolName: "read",
      args: { path: "large.txt", offset: 0, limit: 400_000 } as unknown as ToolArguments,
    });
    const oversizedResult = await system.execute({
      toolCallId: oversized.toolCallId,
      proposalHash: oversized.proposalHash,
    });
    assert.equal(oversizedResult.status, "succeeded");
    const clamped = (await system.events()).at(-1);
    assert.ok(clamped !== undefined && clamped.type === "command.completed");
    const readFinished = [...(await system.events())]
      .reverse()
      .find((event) => event.type === "tool.finished");
    assert.ok(readFinished !== undefined && readFinished.type === "tool.finished");
    assert.ok((readFinished.payload.read?.returnedBytes ?? 0) <= 256 * 1024);
  } finally {
    await system.dispose();
  }
});

/**
 * Adjudication 9 is ADOPTED: bytes are normative; tokens are advisory and
 * never reject a packet.
 */
test("adjudication 9: maxEstimatedTokens is advisory and never enforced", async () => {
  const dir = await newDir("token-cap");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const result = await system.compile({
      compileId,
      userMessage: "x".repeat(100),
      budget: { maxPromptBytes: 1_000_000, maxEstimatedTokens: 1 },
      selection,
    });
    assert.ok(result.estimatedTokens > 1);
    assert.equal(result.provenance.budget.maxEstimatedTokens, 1, "recorded as provenance");
  } finally {
    await system.dispose();
  }
});

/**
 * Adjudication 7 is ADOPTED with a fencing token and human override: the lease
 * records owner, creation identity, boot identity, and a fencing token; a
 * legacy lock requires an explicit override and records canon.lease_broken.
 */
test("adjudication 7: the lease carries ownership identity and requires an override for legacy locks", async () => {
  const dir = await newDir("pid-reuse");
  await mkdir(join(dir, ".violette", "canon"), { recursive: true });
  const lockPath = join(dir, ".violette", "canon", "main.lock");
  await writeFile(
    lockPath,
    JSON.stringify({ pid: process.pid, branchId: "main", startedAt: new Date().toISOString() }),
    "utf8",
  );

  const error = await referenceTarget.create({ dir }).then(
    () => null,
    (reason: unknown) => reason as { code?: string },
  );
  assert.equal(error?.code, "CANON_LOCKED");

  const system = await referenceTarget.create({
    dir,
    leaseOverride: { decisionId: "human-adjudication-7", confirmed: true },
  });
  try {
    const lease = JSON.parse(await readFile(lockPath, "utf8")) as Record<string, unknown>;
    for (const field of ["ownerId", "pid", "processCreationTime", "bootId", "fencingToken"]) {
      assert.equal(field in lease, true, `lease records ${field}`);
    }
    const broken = (await system.events()).find((event) => event.type === "canon.lease_broken");
    assert.ok(broken !== undefined && broken.type === "canon.lease_broken");
    assert.equal(broken.payload.reason, "legacy_lock");
  } finally {
    await system.dispose();
  }
});

/** Adjudication 6: Windows records unsupported_platform, with no stronger claim. */
test("adjudication 6: Windows records unsupported_platform for directory durability", async () => {
  const dir = await newDir("dir-durability");
  const system = await referenceTarget.create({ dir });
  try {
    await writeFile(join(system.root, "doc.txt"), "old\n");
    await system.startTask(CONFIG);
    const proposal = await system.propose({
      toolName: "write",
      args: {
        path: "doc.txt",
        content: "new\n",
        baseContentHash: sha256Hex(Buffer.from("old\n")),
      },
    });
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    const result = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
    });
    assert.equal(result.status, "succeeded");
    const finished = (await system.events()).find((event) => event.type === "tool.finished");
    assert.ok(finished !== undefined && finished.type === "tool.finished");
    if (process.platform === "win32") {
      assert.equal(finished.payload.directorySync, "unsupported_platform");
    } else {
      assert.equal(finished.payload.directorySync, "fsynced");
    }
  } finally {
    await system.dispose();
  }
});

/** Adjudication 8: RUN-7 refuses provider turns while blocked. */
test("adjudication 8: a blocked run refuses provider turns", async () => {
  const dir = await newDir("blocked-turn");
  const system = await referenceTarget.create({ dir, crashAt: "tool.after_started_persist" });
  await writeFile(join(system.root, "doc.txt"), "base\n");
  await system.startTask(CONFIG);
  const proposal = await system.propose({
    toolName: "write",
    args: {
      path: "doc.txt",
      content: "planned\n",
      baseContentHash: sha256Hex(Buffer.from("base\n")),
    },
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
  await system.dispose();

  const restarted = await referenceTarget.create({ dir, reconcilePolicy: "always_ask" });
  try {
    assert.equal(restarted.runState(), "blocked");
    await assert.rejects(
      restarted.startTurn({
        providerId: "blocked",
        model: "m",
        async *stream() {
          yield { type: "delta" as const, text: "x" };
          yield { type: "completed" as const, message: "x", frameCount: 1 };
        },
      }),
      (error: unknown) => (error as { code?: string }).code === "RUN_BLOCKED",
    );
  } finally {
    await restarted.dispose();
  }
});
