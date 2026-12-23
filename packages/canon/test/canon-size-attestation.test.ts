import assert from "node:assert/strict";
import test from "node:test";
import { computeSnapshotDigest } from "@violette/contracts";
import {
  appendRaw,
  disposeDir,
  errorCode,
  newStore,
  openStore,
  seedRows,
  tempDir,
  userMessageDraft,
} from "./support/helpers.ts";

test("the size metric warns once per crossing, writes no event, and leaves the branch intact", async () => {
  const dir = await tempDir();
  const store = await openStore(dir, { sizeWarningBytes: 1 });
  try {
    await seedRows(store);
    const before = (await store.readAll()).length;
    const first = await store.sizeMetric();
    assert.equal(first.warning, true);
    assert.equal(first.warningThresholdBytes, 1);
    assert.ok(first.bytes > 0);
    assert.equal(first.rows, before);

    const second = await store.sizeMetric();
    assert.equal(second.warning, false, "one warning per crossing, not one per call");
    assert.equal((await store.readAll()).length, before, "the metric appends nothing");
    assert.equal((await store.verify()).ok, true);
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("the size metric does not warn below the threshold", async () => {
  const dir = await tempDir();
  const store = await openStore(dir, { sizeWarningBytes: 1024 * 1024 * 1024 });
  try {
    await seedRows(store);
    const metric = await store.sizeMetric();
    assert.equal(metric.warning, false);
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("attestation binds the verified rows with snapshotDigest and the real head", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  try {
    await seedRows(store);
    const verified = await store.verify();
    assert.equal(verified.ok, true);
    if (!verified.ok) throw new Error("expected verification");

    const snapshot = await store.attestSnapshot();
    assert.equal(snapshot.verified, true);
    assert.equal(snapshot.branchId, "main");
    assert.equal(snapshot.rowCount, 3);
    assert.equal(snapshot.rows.length, 3);
    assert.equal(snapshot.lastRowHash, verified.lastRowHash);
    assert.equal(snapshot.snapshotDigest, computeSnapshotDigest(snapshot.rows));

    // The returned rows are a frozen copy: mutating the array is refused.
    assert.equal(Object.isFrozen(snapshot.rows), true);

    // Attestation reads the file, so an external append is reflected.
    const beforeHead = snapshot.lastRowHash;
    const next = await store.append(userMessageDraft("external-ish append"));
    const second = await store.attestSnapshot();
    assert.equal(second.rowCount, 4);
    assert.notEqual(second.lastRowHash, beforeHead);
    assert.equal(second.rows[3]?.eventId, next.eventId);
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("attestation refuses a torn branch with COMPILE_UNVERIFIED_CANON", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();
  await appendRaw(dir, "VIOLETTE-CANON-FRAME 2 10 deadbeef", "main");

  const reader = newStore(dir);
  try {
    await assert.rejects(
      reader.attestSnapshot(),
      (error: unknown) => errorCode(error) === "COMPILE_UNVERIFIED_CANON",
    );
  } finally {
    await reader.close();
  }
  await disposeDir(dir);
});
