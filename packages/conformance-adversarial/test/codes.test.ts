import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FsAudit, JsonlCanon, referenceTarget } from "@novaade/conformance";
import {
  buildEventDraft,
  sha256Hex,
  type DurableEventDraft,
} from "@novaade/contracts";
import { CONFIG, newDir } from "./util.ts";

/**
 * ENV-6 says an oversized event is rejected with EVENT_TOO_LARGE. The only
 * producer of that code is the schema description; `append` reports
 * ENVELOPE_INVALID. The traceability row for ENV-6 only asserts `ok === false`,
 * so it cannot fail on the wrong code.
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
 * ENV-2 says an unsupported schemaVersion is rejected with
 * SCHEMA_VERSION_UNSUPPORTED. The reference reports ENVELOPE_INVALID.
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
      schemaVersion: "2.0.0",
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
 * CANON-3 names CANON_TRUNCATED_TAIL and CANON_MALFORMED_ROW as the explicit
 * failures. `init()` collapses both into CANON_INTEGRITY. A caller cannot
 * distinguish "torn tail" (potentially repairable) from "hash mismatch"
 * (tampered) by code.
 */
test("CANON-3: a truncated tail reports CANON_TRUNCATED_TAIL", async () => {
  const dir = await newDir("tail-code");
  const system = await referenceTarget.create({ dir });
  await system.startTask(CONFIG);
  await system.hooks.appendCanonBytes?.('{"canonVersion":"1.0.0","branchId":"main","rowIndex":9');
  await system.dispose();

  const error = await referenceTarget.create({ dir }).then(
    () => null,
    (reason: unknown) => reason as { code?: string },
  );
  assert.equal(error?.code, "CANON_TRUNCATED_TAIL");
});

/**
 * Observation for the durability chapter: a torn append is fatal and there is
 * no repair entry point. This test passes and records the behaviour; the
 * review explains why a crash during `tool.started` makes recovery
 * unreachable.
 */
test("durability observation: a torn append is fatal with no repair API", async () => {
  const dir = await newDir("torn-tail");
  const system = await referenceTarget.create({ dir });
  await system.startTask(CONFIG);
  await system.hooks.appendCanonBytes?.("{\"canonVersion\":\"1.0.0\",");
  await system.dispose();

  const error = await referenceTarget.create({ dir }).then(
    () => null,
    (reason: unknown) => reason as { code?: string },
  );
  assert.equal(error?.code, "CANON_INTEGRITY");

  // The directory still has the torn file and no sidecar repair file.
  const text = await readFile(join(dir, ".novaade", "canon", "main.jsonl"), "utf8");
  assert.equal(text.endsWith("\n"), false);
});

