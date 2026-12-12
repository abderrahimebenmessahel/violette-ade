import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { referenceTarget } from "@novaade/conformance";
import {
  EVENT_TYPES,
  sha256Hex,
  type ToolArguments,
} from "@novaade/contracts";
import { CONFIG, newDir } from "./util.ts";

const selection = { mode: "provided" as const, rowIndices: [], sessionSummary: null, selectionHash: null };

/**
 * Adjudication 1 (approval expiry) is not implemented in v1. The event has a
 * null `expiresAt`, there is no `permission.expired` event, and no command can
 * express "approve until". The reference is explicit about this (§5, Q3); the
 * adjudication states the opposite.
 */
test("adjudication 1 observation: approvals do not expire and no permission.expired event exists", async () => {
  const dir = await newDir("no-expiry");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const proposal = await system.propose({
      toolName: "write",
      args: { path: "a.txt", content: "x", baseContentHash: sha256Hex(Buffer.from("")) },
    });
    const requested = (await system.events()).find((event) => event.type === "tool.approval_requested");
    assert.ok(requested !== undefined);
    assert.equal(requested.payload.expiresAt, null);
    assert.equal(
      (EVENT_TYPES as readonly string[]).includes("permission.expired"),
      false,
      "the closed v1 catalog has no permission.expired event",
    );
  } finally {
    await system.dispose();
  }
});

/**
 * Adjudication 2 (only mutations_only exists) is the reverse of the shipped
 * default and of the traceability row: `RunPolicy` declares both modes, the
 * default is "all", and a read proposal is still `awaiting_approval`.
 */
test("adjudication 2 observation: the only implemented mode is all, and it is the default", async () => {
  const dir = await newDir("approval-mode");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const started = (await system.events()).find((event) => event.type === "run.started");
    assert.ok(started !== undefined);
    assert.equal(started.payload.policy.approvalMode, "all");

    await writeFile(join(system.root, "readme.md"), "hello\n");
    const proposal = await system.propose({ toolName: "read", args: { path: "readme.md" } });
    assert.equal(
      proposal.state,
      "awaiting_approval",
      "reads are not auto-approved under 'all'",
    );
  } finally {
    await system.dispose();
  }
});

/**
 * Adjudication 3 (no blob store; 64 KB truncation; redaction before
 * persistence) and adjudication 4 (256 KB / 2000-line reads) are not v1
 * behaviour. v1 stores blobs and has no read cap or offset/limit.
 */
test("adjudication 3/4 observation: read returns an untruncated blob and has no range arguments", async () => {
  const dir = await newDir("read-size");
  const payload = `${"line\n".repeat(60_000)}`;
  const system = await referenceTarget.create({ dir });
  try {
    await writeFile(join(system.root, "large.txt"), payload);
    await system.startTask(CONFIG);
    const proposal = await system.propose({ toolName: "read", args: { path: "large.txt" } });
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

    const finished = (await system.events()).find(
      (event) => event.type === "tool.finished" && event.payload.toolCallId === proposal.toolCallId,
    );
    assert.ok(finished !== undefined && finished.type === "tool.finished");
    const stored = finished.payload.result;
    assert.ok(stored !== null);
    assert.equal(stored.bytes, Buffer.byteLength(payload), "read stores the whole file");
    assert.equal(
      stored.bytes > 256 * 1024,
      true,
      "the 256 KB read cap in adjudication 4 does not exist",
    );
    const blob = await readFile(join(system.root, ".novaade", "blobs", stored.ref));
    assert.equal(sha256Hex(blob), stored.hash, "the blob store exists in v1");

    const args = { path: "large.txt", offset: 0, limit: 100 } as unknown as ToolArguments;
    const ranged = await system.propose({ toolName: "read", args });
    assert.equal(
      (ranged as unknown as { error?: string }).error,
      undefined,
      "sanity: the call shape is accepted; range fields are ignored",
    );
  } finally {
    await system.dispose();
  }
});

/**
 * Adjudication 9: bytes are normative, tokens advisory. CMP-2 enforces
 * `maxEstimatedTokens` as a hard cap when it is non-null, so the token metric
 * is a second budget, not advice.
 */
test("adjudication 9 observation: maxEstimatedTokens is enforced as a hard cap", async () => {
  const dir = await newDir("token-cap");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    await assert.rejects(
      system.compile({
        userMessage: "x".repeat(100),
        budget: { maxPromptBytes: 1_000_000, maxEstimatedTokens: 1 },
        selection,
      }),
      (error: unknown) => (error as { code?: string }).code === "COMPILE_BUDGET_EXCEEDED",
    );
  } finally {
    await system.dispose();
  }
});

/**
 * Adjudication 7: the lease is PID-only. `startedAt` is a wall-clock string,
 * not an OS process creation time, and there is no boot id. A restart that
 * inherits the same PID cannot take over: the lock looks live even though the
 * owner is gone. This test models that exactly by writing a lock owned by the
 * current PID before any writer exists.
 */
test("adjudication 7 observation: a PID-reuse lock is treated as live forever", async () => {
  const dir = await newDir("pid-reuse");
  await mkdir(join(dir, ".novaade", "canon"), { recursive: true });
  const lockPath = join(dir, ".novaade", "canon", "main.lock");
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
  const lock = JSON.parse(await readFile(lockPath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(lock).sort(), ["branchId", "pid", "startedAt"]);
  assert.equal("creationTime" in lock, false);
  assert.equal("bootId" in lock, false);
});

/**
 * Adjudication 6: on Windows the reference records `unsupported_platform`
 * and does not claim a directory fsync. This is the honest part of §9/FS-6.
 */
test("adjudication 6 observation: Windows records unsupported_platform for directory durability", async () => {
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

/** Adjudication 8: RUN-7 refuses provider turns while blocked (implemented). */
test("adjudication 8 observation: a blocked run refuses provider turns", async () => {
  const dir = await newDir("blocked-turn");
  const system = await referenceTarget.create({ dir, crashAt: "tool.after_started_persist" });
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

