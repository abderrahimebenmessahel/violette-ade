import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  GENESIS_ROW_HASH,
  sha256Hex,
  validateEventEnvelope,
} from "@violette/contracts";
import {
  disposeDir,
  errorCode,
  newStore,
  openStore,
  readRaw,
  seedRows,
  tempDir,
  userMessageDraft,
} from "./support/helpers.ts";

test("a fresh branch verifies as empty and append assigns contiguous seq and canonRef", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  try {
    const empty = await store.verify();
    assert.equal(empty.ok, true);
    if (!empty.ok) throw new Error("expected empty verification");
    assert.equal(empty.rows, 0);
    assert.equal(empty.lastSeq, -1);
    assert.equal(empty.lastRowHash, GENESIS_ROW_HASH);

    await seedRows(store);
    const events = await store.readAll();
    assert.equal(events.length, 3);
    for (const [index, event] of events.entries()) {
      assert.equal(event.seq, index);
      assert.deepEqual(event.canonRef, { branchId: "main", rowIndex: index });
      assert.equal(validateEventEnvelope(event).ok, true);
    }
    assert.equal(await store.headSeq(), 2);
    assert.deepEqual(
      (await store.readAfter(0)).map((event) => event.seq),
      [1, 2],
    );

    const verified = await store.verify();
    assert.equal(verified.ok, true);
    if (!verified.ok) throw new Error("expected verification");
    assert.equal(verified.rows, 3);
    assert.equal(verified.lastSeq, 2);
    assert.match(verified.lastRowHash, /^[0-9a-f]{64}$/);
    assert.ok(verified.fileBytes > 0);
  } finally {
    await store.close();
    await disposeDir(dir);
  }
});

test("tampering a complete frame payload is detected at that frame and is not repairable", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();

  const raw = await readRaw(dir);
  const text = raw.toString("utf8");
  const lines = text.split("\n");
  const payloadIndex = lines.findIndex((line) => line.includes('"text":"make the requested change"'));
  assert.ok(payloadIndex >= 0, "user.message payload must exist");
  const originalLine = lines[payloadIndex] ?? "";
  lines[payloadIndex] = originalLine.replace(
    '"text":"make the requested change"',
    '"text":"make the requested changf"',
  );
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(dir, "main.branch"), lines.join("\n"), "utf8");

  const reader = newStore(dir);
  try {
    const verified = await reader.verify();
    assert.equal(verified.ok, false);
    if (verified.ok) throw new Error("expected verification failure");
    assert.equal(verified.failures[0]?.kind, "payload_digest_mismatch");
    assert.equal(verified.repairable, false);
  } finally {
    await reader.close();
  }
  await assert.rejects(
    openStore(dir),
    (error: unknown) => errorCode(error) === "CANON_HASH_MISMATCH",
  );
  await disposeDir(dir);
});

test("a complete malformed frame is fatal and repair is refused", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();
  const { appendFile } = await import("node:fs/promises");
  await appendFile(join(dir, "main.branch"), '{"not":"a canon frame"}\n', "utf8");

  const reader = newStore(dir);
  try {
    const verified = await reader.verify();
    assert.equal(verified.ok, false);
    if (verified.ok) throw new Error("expected verification failure");
    assert.equal(verified.failures[0]?.kind, "malformed_frame");
    assert.equal(verified.repairable, false);
  } finally {
    await reader.close();
  }
  await assert.rejects(
    openStore(dir, { repair: { decisionId: "human-repair-non-tail", confirmed: true } }),
    (error: unknown) => errorCode(error) === "CANON_MALFORMED_ROW",
  );
  await disposeDir(dir);
});

test("an incomplete final frame reports CANON_TRUNCATED_TAIL and is repairable only with a decision", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();
  const { appendFile } = await import("node:fs/promises");
  await appendFile(join(dir, "main.branch"), "VIOLETTE-CANON-FRAME 2 42 ", "utf8");

  const reader = newStore(dir);
  try {
    const verified = await reader.verify();
    assert.equal(verified.ok, false);
    if (verified.ok) throw new Error("expected verification failure");
    assert.equal(verified.failures[0]?.kind, "incomplete_final_frame");
    assert.equal(verified.repairable, true);
    assert.ok(verified.tailBytes > 0);
  } finally {
    await reader.close();
  }
  await assert.rejects(
    openStore(dir),
    (error: unknown) => errorCode(error) === "CANON_TRUNCATED_TAIL",
  );
  await assert.rejects(
    openStore(dir, { repair: { decisionId: "", confirmed: true } }),
    (error: unknown) => errorCode(error) === "CANON_REPAIR_REFUSED",
  );
  await disposeDir(dir);
});

test("oversized and wrong-version drafts are rejected with the named codes and write no row", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  try {
    const huge = userMessageDraft("x".repeat(300 * 1024));
    await assert.rejects(
      store.append(huge),
      (error: unknown) => errorCode(error) === "EVENT_TOO_LARGE",
    );

    const wrongVersion = userMessageDraft("hi");
    const tampered = { ...wrongVersion, schemaVersion: "1.0.0" };
    await assert.rejects(
      store.append(tampered as typeof wrongVersion),
      (error: unknown) => errorCode(error) === "SCHEMA_VERSION_UNSUPPORTED",
    );

    const verified = await store.verify();
    assert.equal(verified.ok, true);
    if (!verified.ok) throw new Error("expected verification");
    assert.equal(verified.rows, 0, "rejected drafts never reach Canon");
  } finally {
    await store.close();
    await disposeDir(dir);
  }
});

test("a branch changed outside the writer makes append fail closed", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  try {
    await seedRows(store);
    const { appendFile } = await import("node:fs/promises");
    await appendFile(join(dir, "main.branch"), "external bytes\n", "utf8");
    await assert.rejects(
      store.append(userMessageDraft("after external write")),
      (error: unknown) => errorCode(error) === "CANON_INTEGRITY",
    );
  } finally {
    await store.close();
    await disposeDir(dir);
  }
});

test("only the <branchId>.branch file is verified; sibling branch files are ignored", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(dir, "other.branch"), "not a frame at all\n", "utf8");
  await writeFile(join(dir, "main.branch.bak"), "garbage\n", "utf8");

  const reopened = await openStore(dir);
  try {
    const verified = await reopened.verify();
    assert.equal(verified.ok, true);
    assert.equal(verified.rows, 3);
    const digest = sha256Hex(await readRaw(dir));
    assert.match(digest, /^[0-9a-f]{64}$/);
  } finally {
    await reopened.close();
    await disposeDir(dir);
  }
});
