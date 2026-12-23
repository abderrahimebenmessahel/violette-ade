import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CompositionAudit,
  assertProductionStorage,
  openCanon,
  StorageLayoutError,
} from "../dist/index.js";

function draft() {
  return {
    schemaVersion: "2.0.0",
    eventId: randomUUID(),
    commandId: null,
    seq: null,
    projectId: "violette-project",
    taskId: null,
    runId: null,
    causationId: null,
    correlationId: null,
    timestamp: new Date().toISOString(),
    canonRef: null,
    type: "runtime.started",
    payload: {
      runtimeId: randomUUID(),
      contractVersion: "2.0.0",
      platform: "win32",
      nodeVersion: "v22.24.0",
      pid: process.pid,
    },
  };
}

class PostFrameFailureAudit extends CompositionAudit {
  constructor() {
    super();
    this.fired = false;
  }

  record(op, target, detail = null) {
    if (op === "log.fsync" && !this.fired) {
      this.fired = true;
      throw new Error("injected post-frame audit failure");
    }
    super.record(op, target, detail);
  }
}

test("an uncertain append degrades the writer and never duplicates the frame", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-append-"));
  try {
    const clock = () => new Date().toISOString();
    const failing = new PostFrameFailureAudit();
    const first = await openCanon(
      {
        canonDir: dir,
        branchId: "main",
        now: clock,
        newId: randomUUID,
        repair: null,
        leaseOverride: null,
      },
      { faults: null, audit: failing },
    );
    await assert.rejects(first.canon.append(draft()), /injected post-frame audit failure/);
    assert.equal(first.canon.degraded, true, "the writer is degraded after an uncertain append");
    await assert.rejects(
      first.canon.append(draft()),
      (error) => error.code === "CANON_INTEGRITY",
      "a degraded writer refuses to retry the append",
    );
    await first.canon.close();

    // Reopen and recover: exactly one frame reached the media.
    const recoveredAudit = new CompositionAudit();
    const second = await openCanon(
      {
        canonDir: dir,
        branchId: "main",
        now: clock,
        newId: randomUUID,
        repair: null,
        leaseOverride: null,
      },
      { faults: null, audit: recoveredAudit },
    );
    const rows = await second.canon.readAll();
    assert.equal(rows.length, 1, "the frame was written once");
    assert.equal(rows[0]?.type, "runtime.started");
    const verified = await second.canon.verify();
    assert.equal(verified.ok, true);
    assert.equal(verified.ok === true ? verified.rows : -1, 1);
    await second.canon.close();
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("the production layout refuses Canon and blobs inside the project root", () => {
  const root = path.resolve("C:/projects/example");
  assert.throws(
    () =>
      assertProductionStorage({
        storageRoot: root,
        canonDir: path.join(root, ".violette", "canon"),
        blobDir: path.join(root, ".violette", "blobs"),
        projectRoot: root,
      }),
    StorageLayoutError,
  );
  assert.doesNotThrow(() =>
    assertProductionStorage({
      storageRoot: "C:/Users/example/AppData/Local/Violette ADE",
      canonDir: "C:/Users/example/AppData/Local/Violette ADE/canon",
      blobDir: "C:/Users/example/AppData/Local/Violette ADE/blobs",
      projectRoot: root,
    }),
  );
});
