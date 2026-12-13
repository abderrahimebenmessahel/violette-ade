import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { FsAudit, JsonlCanon, referenceTarget } from "@novaade/conformance";
import {
  buildEventDraft,
  sha256Hex,
  type DurableEventDraft,
} from "@novaade/contracts";
import { CONFIG, newDir } from "./util.ts";

/**
 * F12: ENV-6 names EVENT_TOO_LARGE. v2's `append` classifies the rejection
 * instead of collapsing every envelope failure into ENVELOPE_INVALID.
 */
test("ENV-6: an oversized durable event is rejected with EVENT_TOO_LARGE", async () => {
  const dir = await newDir("oversized-event");
  const canon = new JsonlCanon({ dir, branchId: "main", audit: new FsAudit() });
  await canon.init();
  try {
    const draft = buildEventDraft({
      type: "user.message",
      payload: {
        text: "x".repeat(300 * 1024),
        textHash: sha256Hex(Buffer.from("x")),
        bytes: 300 * 1024,
      },
      eventId: "11111111-1111-4111-8111-111111111111",
      projectId: "review-project",
      taskId: "review-task",
      runId: "run-1",
      timestamp: new Date().toISOString(),
    });
    await assert.rejects(
      canon.append(draft as DurableEventDraft),
      (error: unknown) => (error as { code?: string }).code === "EVENT_TOO_LARGE",
      "ENV-6 requires EVENT_TOO_LARGE",
    );
  } finally {
    await canon.close();
  }
});

/**
 * F12: ENV-2 names SCHEMA_VERSION_UNSUPPORTED. v2 throws that code.
 */
test("ENV-2: an unsupported schemaVersion is rejected with SCHEMA_VERSION_UNSUPPORTED", async () => {
  const dir = await newDir("bad-version");
  const canon = new JsonlCanon({ dir, branchId: "main", audit: new FsAudit() });
  await canon.init();
  try {
    const draft = buildEventDraft({
      type: "user.message",
      payload: { text: "hi", textHash: sha256Hex(Buffer.from("hi")), bytes: 2 },
      eventId: "22222222-2222-4222-8222-222222222222",
      projectId: "review-project",
      taskId: "review-task",
      runId: "run-1",
      timestamp: new Date().toISOString(),
      schemaVersion: "1.0.0",
    });
    await assert.rejects(
      canon.append(draft as DurableEventDraft),
      (error: unknown) => (error as { code?: string }).code === "SCHEMA_VERSION_UNSUPPORTED",
      "ENV-2 requires SCHEMA_VERSION_UNSUPPORTED",
    );
  } finally {
    await canon.close();
  }
});

/**
 * F5/F12: CANON-3 names CANON_TRUNCATED_TAIL for an incomplete final frame. The
 * v2 reopen path refuses without repair and reports that code.
 */
test("CANON-3: a torn final frame reports CANON_TRUNCATED_TAIL and is repairable only by a human", async () => {
  const dir = await newDir("tail-code");
  const system = await referenceTarget.create({ dir });
  await system.startTask(CONFIG);
  await system.hooks.appendCanonBytes?.("NOVAADE-CANON-FRAME 2 40 ");
  await system.dispose();

  const error = await referenceTarget.create({ dir }).then(
    () => null,
    (reason: unknown) => reason as { code?: string; details?: { repairable?: boolean } },
  );
  assert.equal(error?.code, "CANON_TRUNCATED_TAIL");
  assert.equal(error?.details?.repairable, true, "only an incomplete final frame is repairable");

  // A repair without confirmation is refused.
  await assert.rejects(
    referenceTarget.create({ dir, repair: { decisionId: "", confirmed: true } }),
    (reason: unknown) => (reason as { code?: string }).code === "CANON_REPAIR_REFUSED",
  );

  const repaired = await referenceTarget.create({
    dir,
    repair: { decisionId: "human-repair-observation", confirmed: true },
  });
  try {
    assert.equal(
      (await repaired.events()).filter((event) => event.type === "canon.repaired").length,
      1,
    );
    assert.equal((await repaired.verifyCanon()).ok, true);
  } finally {
    await repaired.dispose();
  }
});

/**
 * F5 (was an observation): v1 had no repair API at all. v2 preserves the
 * original bytes in quarantine and appends `canon.repaired` before resuming.
 */
test("CANON-9: repair quarantines the original file and discards only the torn suffix", async () => {
  const dir = await newDir("torn-tail");
  const system = await referenceTarget.create({ dir });
  await system.startTask(CONFIG);
  await system.hooks.appendCanonBytes?.('{"canonVersion":"2.0.0-draft",');
  await system.dispose();

  const branchPath = join(dir, ".novaade", "canon", "main.branch");
  const tornBytes = await readFile(branchPath);
  assert.equal(tornBytes.toString("utf8").endsWith("\n"), false);

  await assert.rejects(
    referenceTarget.create({ dir }),
    (reason: unknown) => (reason as { code?: string }).code === "CANON_TRUNCATED_TAIL",
  );

  const repaired = await referenceTarget.create({
    dir,
    repair: { decisionId: "human-repair-2", confirmed: true },
  });
  try {
    const repairedEvent = (await repaired.events()).find(
      (event) => event.type === "canon.repaired",
    );
    assert.ok(repairedEvent !== undefined && repairedEvent.type === "canon.repaired");
    assert.equal(repairedEvent.payload.originalFileDigest, sha256Hex(tornBytes));
    assert.ok(repairedEvent.payload.discardedSuffixBytes > 0);

    const quarantineDir = join(dir, ".novaade", "canon", "quarantine");
    await mkdir(quarantineDir, { recursive: true });
    const files = await readdir(quarantineDir);
    const frame = files.find((name) => name.endsWith(".frame"));
    assert.ok(frame !== undefined, "original bytes must be preserved");
    const preserved = await readFile(join(quarantineDir, frame));
    assert.deepEqual(preserved, tornBytes);
  } finally {
    await repaired.dispose();
  }
});
