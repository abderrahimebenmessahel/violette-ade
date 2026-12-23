import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildEventDraft,
  computeSnapshotDigest,
  sha256Hex,
  type DurableEventDraft,
  type EventPayloads,
  type EventType,
} from "@violette/contracts";
import { CanonStore } from "@violette/canon";
import { PureCompiler } from "../dist/index.js";
import {
  COMPILE_ID,
  PROJECT_ID,
  RUN_ID,
  TASK_ID,
  baseRequest,
  selection,
} from "./support/helpers.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "violette-a2-compile-canon-"));
}

function event<T extends EventType>(
  type: T,
  payload: EventPayloads[T],
  options: { taskId?: string | null; runId?: string | null } = {},
): DurableEventDraft {
  return buildEventDraft<T>({
    type,
    payload,
    eventId: randomUUID(),
    projectId: PROJECT_ID,
    taskId: options.taskId === undefined ? TASK_ID : options.taskId,
    runId: options.runId === undefined ? RUN_ID : options.runId,
    timestamp: new Date().toISOString(),
  }) as DurableEventDraft;
}

test("the runtime attestor and the pure compiler compose over a real Canon branch", async () => {
  const dir = await tempDir();
  const store = new CanonStore({ dir, branchId: "main" });
  await store.init();
  try {
    await store.append(
      event(
        "runtime.started",
        {
          runtimeId: randomUUID(),
          contractVersion: "2.0.0",
          platform: "other",
          nodeVersion: process.version,
          pid: process.pid,
        },
        { taskId: null, runId: null },
      ),
    );
    const runStarted = await store.append(
      event("run.started", {
        objective: "integrated compile",
        policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
      }),
    );
    const userMessage = await store.append(
      event("user.message", {
        text: "please proceed",
        textHash: sha256Hex(Buffer.from("please proceed", "utf8")),
        bytes: Buffer.byteLength("please proceed", "utf8"),
      }),
    );
    const summary = await store.append(
      event("session.summary_appended", {
        summary: "durable summary",
        summaryHash: sha256Hex(Buffer.from("durable summary", "utf8")),
        bytes: Buffer.byteLength("durable summary", "utf8"),
      }),
    );

    const before = await store.verify();
    assert.equal(before.ok, true);
    if (!before.ok) throw new Error("expected verification");

    const snapshot = await store.attestSnapshot();
    assert.equal(snapshot.snapshotDigest, computeSnapshotDigest(snapshot.rows));
    assert.equal(snapshot.lastRowHash, before.lastRowHash);

    const compiler = new PureCompiler();
    const result = compiler.compile(
      baseRequest({
        compileId: COMPILE_ID,
        projectId: PROJECT_ID,
        taskId: TASK_ID,
        runId: RUN_ID,
        canon: snapshot,
        userMessage: "next step",
        selection: selection([userMessage.seq, summary.seq]),
        unresolvedSideEffects: [],
      }),
    );
    assert.equal(result.provenance.canonSnapshotDigest, snapshot.snapshotDigest);
    assert.equal(result.provenance.canonRowCount, snapshot.rowCount);
    assert.match(result.prompt, /USER: please proceed/);
    assert.match(result.prompt, /SESSION SUMMARY: durable summary/);
    assert.match(result.prompt, /ACTIVE INTENT:\nintegrated compile/);
    assert.equal(result.provenance.mandatoryRowIndices.includes(runStarted.seq), true);

    // Compile appended nothing and did not change the head.
    const after = await store.verify();
    assert.equal(after.ok, true);
    if (!after.ok) throw new Error("expected verification");
    assert.equal(after.lastRowHash, before.lastRowHash);
    assert.equal(after.rows, before.rows);

    // Editing the attested rows after attestation is caught by the digest.
    const tampered = {
      ...snapshot,
      rows: snapshot.rows.slice(0, -1),
      rowCount: snapshot.rowCount - 1,
    };
    assert.throws(
      () => compiler.compile(baseRequest({ canon: tampered })),
      (error: unknown) => (error as { code?: string }).code === "COMPILE_UNVERIFIED_CANON",
    );
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("attestation over a torn branch refuses to produce a compile snapshot", async () => {
  const dir = await tempDir();
  const store = new CanonStore({ dir, branchId: "main" });
  await store.init();
  await store.append(
    event(
      "runtime.started",
      {
        runtimeId: randomUUID(),
        contractVersion: "2.0.0",
        platform: "other",
        nodeVersion: process.version,
        pid: process.pid,
      },
      { taskId: null, runId: null },
    ),
  );
  await store.close();
  const { appendFile } = await import("node:fs/promises");
  await appendFile(join(dir, "main.branch"), "VIOLETTE-CANON-FRAME 2 12 ", "utf8");

  const reader = new CanonStore({ dir, branchId: "main", lock: false });
  try {
    await assert.rejects(
      reader.attestSnapshot(),
      (error: unknown) => (error as { code?: string }).code === "COMPILE_UNVERIFIED_CANON",
    );
  } finally {
    await reader.close();
    await rm(dir, { recursive: true, force: true });
  }
});
