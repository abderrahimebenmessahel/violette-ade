import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { sha256Hex, validateEventEnvelope } from "@violette/contracts";
import {
  appendRaw,
  disposeDir,
  draft,
  errorCode,
  newStore,
  openStore,
  readRaw,
  seedRows,
  tempDir,
  toolFinishedDraft,
  toolStartedDraft,
  runtimeStartedDraft,
  runStartedDraft,
} from "./support/helpers.ts";

const DECISION = "human-repair-1";

test("repair quarantines exact original bytes, truncates only the torn suffix, and gates the next append", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();
  await appendRaw(dir, "VIOLETTE-CANON-FRAME 2 42 ", "main");
  const originalBytes = await readRaw(dir);
  const rowCountBefore = 3;

  const repaired = await openStore(dir, {
    repair: { decisionId: DECISION, confirmed: true },
  });
  try {
    const ticket = repaired.takeRepairTicket();
    assert.ok(ticket !== null, "a repair ticket is pending");
    assert.equal(ticket.payload.decisionId, DECISION);
    assert.equal(ticket.payload.originalFileDigest, sha256Hex(originalBytes));
    assert.ok(ticket.payload.discardedSuffixBytes > 0);
    assert.match(ticket.payload.discardedSuffixDigest, /^[0-9a-f]{64}$/);
    assert.equal(ticket.payload.lastValidRowIndex, rowCountBefore - 1);
    assert.equal(ticket.payload.repairedFrameCount, rowCountBefore);

    const quarantine = await readdir(join(dir, "quarantine"));
    const frame = quarantine.find((name) => name.endsWith(".frame"));
    assert.ok(frame !== undefined);
    const preserved = await readFile(join(dir, "quarantine", frame));
    assert.deepEqual(preserved, originalBytes, "the original file bytes are preserved");
    assert.equal(
      ticket.payload.quarantineFile,
      frame,
      "the durable record names the quarantine file",
    );
    const metadataRaw = await readFile(join(dir, "quarantine", `${frame}.json`), "utf8");
    const metadata = JSON.parse(metadataRaw) as { decisionId: string; discardedSuffixBytes: number };
    assert.equal(metadata.decisionId, DECISION);
    assert.equal(metadata.discardedSuffixBytes, ticket.payload.discardedSuffixBytes);

    // The durable repair record must be the next append.
    await assert.rejects(
      repaired.append(runStartedDraft("before repair record")),
      (error: unknown) => errorCode(error) === "CANON_REPAIR_REFUSED",
    );
    await assert.rejects(
      repaired.append(
        draft(
          "canon.repaired",
          { ...ticket.payload, decisionId: "someone-else" },
          { taskId: null, runId: null },
        ),
      ),
      (error: unknown) => errorCode(error) === "CANON_REPAIR_REFUSED",
    );

    const appended = await repaired.append(
      draft("canon.repaired", ticket.payload, { taskId: null, runId: null }),
    );
    assert.equal(appended.type, "canon.repaired");
    assert.equal(appended.seq, rowCountBefore);
    assert.equal(validateEventEnvelope(appended).ok, true);
    assert.equal(repaired.takeRepairTicket(), null, "the ticket is consumed once");

    const verified = await repaired.verify();
    assert.equal(verified.ok, true);
    if (!verified.ok) throw new Error("expected verification");
    assert.equal(verified.rows, rowCountBefore + 1);

    // Normal operation resumes.
    await repaired.append(runStartedDraft("normal operation"));
    const journal = await readdir(dir);
    assert.equal(
      journal.some((name) => name.endsWith(".repair.json")),
      false,
      "the repair journal is removed after the durable record",
    );
  } finally {
    await repaired.close();
  }
  await disposeDir(dir);
});

test("repair startup is re-entrant: a crash before canon.repaired re-surfaces the ticket", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();
  await appendRaw(dir, "VIOLETTE-CANON-FRAME 2 99 deadbeef", "main");

  const first = await openStore(dir, {
    repair: { decisionId: "human-repair-reentrant", confirmed: true },
  });
  const firstTicket = first.takeRepairTicket();
  assert.ok(firstTicket !== null);
  await first.close(); // models death after truncation, before canon.repaired

  const second = await openStore(dir);
  try {
    const verified = await second.verify();
    assert.equal(verified.ok, true, "the truncation itself made the branch verifiable");
    const secondTicket = second.takeRepairTicket();
    assert.ok(secondTicket !== null, "the journal re-surfaces the durable record");
    assert.equal(secondTicket.payload.decisionId, "human-repair-reentrant");
    assert.equal(secondTicket.payload.originalFileDigest, firstTicket.payload.originalFileDigest);

    await assert.rejects(
      second.append(runStartedDraft("still gated")),
      (error: unknown) => errorCode(error) === "CANON_REPAIR_REFUSED",
    );
    await second.append(
      draft("canon.repaired", secondTicket.payload, { taskId: null, runId: null }),
    );
  } finally {
    await second.close();
  }

  const third = await openStore(dir);
  try {
    assert.equal(third.takeRepairTicket(), null, "the completed repair leaves no ticket");
    const repairedRows = (await third.readAll()).filter((event) => event.type === "canon.repaired");
    assert.equal(repairedRows.length, 1);
  } finally {
    await third.close();
  }
  await disposeDir(dir);
});

test("a repair attempt that died before truncation leaves the branch torn and repairable again", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();
  await appendRaw(dir, "VIOLETTE-CANON-FRAME 2 77 ", "main");

  // Model a previous human repair that wrote quarantine evidence but died
  // before truncating. The branch must still be torn, and a fresh decision must
  // repair it without deleting the older evidence.
  const { mkdir: makeDir, writeFile: write } = await import("node:fs/promises");
  await makeDir(join(dir, "quarantine"), { recursive: true });
  const oldEvidence = join(dir, "quarantine", "main-old-attempt.frame");
  await write(oldEvidence, "older attempt", "utf8");

  const torn = newStore(dir);
  const before = await torn.verify();
  assert.equal(before.ok, false);
  if (before.ok) throw new Error("expected a torn branch");
  assert.equal(before.repairable, true);
  await torn.close();

  const repaired = await openStore(dir, {
    repair: { decisionId: "repair-after-failed-attempt", confirmed: true },
  });
  try {
    const ticket = repaired.takeRepairTicket();
    assert.ok(ticket !== null);
    await repaired.append(
      draft("canon.repaired", ticket.payload, { taskId: null, runId: null }),
    );
    assert.equal((await repaired.verify()).ok, true);
    const files = await readdir(join(dir, "quarantine"));
    assert.equal(files.includes("main-old-attempt.frame"), true, "old evidence is retained");
    assert.ok(
      files.some((name) => name.endsWith(".frame") && name !== "main-old-attempt.frame"),
      "the new attempt adds its own quarantine evidence",
    );
  } finally {
    await repaired.close();
  }
  await disposeDir(dir);
});

test("a read-only store refuses a repair request", async () => {
  const dir = await tempDir();
  await assert.rejects(
    openStore(dir, { lock: false, repair: { decisionId: "no-lock", confirmed: true } }),
    (error: unknown) => errorCode(error) === "CANON_LOCKED",
  );
  await disposeDir(dir);
});

test("a torn append after tool.started keeps tool.started durable and never invents tool.finished", async () => {
  const dir = await tempDir();
  const toolCallId = "11111111-1111-4111-8111-111111111111";
  const store = await openStore(dir);
  await store.append(runtimeStartedDraft());
  await store.append(runStartedDraft());
  await store.append(toolStartedDraft(toolCallId));
  await store.close();

  await appendRaw(dir, "VIOLETTE-CANON-FRAME 2 128 ", "main");
  assert.ok((await readRaw(dir)).length > 0);

  const repaired = await openStore(dir, {
    repair: { decisionId: "repair-torn-finished", confirmed: true },
  });
  try {
    const ticket = repaired.takeRepairTicket();
    assert.ok(ticket !== null);
    await repaired.append(
      draft("canon.repaired", ticket.payload, { taskId: null, runId: null }),
    );
    const events = await repaired.readAll();
    assert.equal(events.filter((event) => event.type === "tool.started").length, 1);
    assert.equal(events.filter((event) => event.type === "tool.finished").length, 0);
    assert.equal(events.filter((event) => event.type === "canon.repaired").length, 1);
  } finally {
    await repaired.close();
  }
  await disposeDir(dir);
});

test("a torn append of tool.started itself leaves no tool.started row after repair", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await store.append(runtimeStartedDraft());
  await store.append(runStartedDraft());
  await store.close();

  await appendRaw(dir, "VIOLETTE-CANON-FRAME 2 4096 abcd", "main");

  const repaired = await openStore(dir, {
    repair: { decisionId: "repair-torn-started", confirmed: true },
  });
  try {
    const ticket = repaired.takeRepairTicket();
    assert.ok(ticket !== null);
    await repaired.append(
      draft("canon.repaired", ticket.payload, { taskId: null, runId: null }),
    );
    const events = await repaired.readAll();
    assert.equal(events.filter((event) => event.type === "tool.started").length, 0);
    assert.equal(events.filter((event) => event.type === "runtime.started").length, 1);
    assert.equal(events.filter((event) => event.type === "run.started").length, 1);
  } finally {
    await repaired.close();
  }
  await disposeDir(dir);
});

test("a torn tool.finished append is not durable and leaves the prior tool.started row", async () => {
  const dir = await tempDir();
  const toolCallId = "22222222-2222-4222-8222-222222222222";
  const store = await openStore(dir);
  await store.append(runtimeStartedDraft());
  await store.append(runStartedDraft());
  await store.append(toolStartedDraft(toolCallId));
  await store.append(toolFinishedDraft(toolCallId));
  await store.close();

  // A later torn append (for example a second tool.finished) must not remove the
  // durable rows before it.
  await appendRaw(dir, "VIOLETTE-CANON-FRAME 2 7 ", "main");
  const repaired = await openStore(dir, {
    repair: { decisionId: "repair-after-finished", confirmed: true },
  });
  try {
    const ticket = repaired.takeRepairTicket();
    assert.ok(ticket !== null);
    await repaired.append(
      draft("canon.repaired", ticket.payload, { taskId: null, runId: null }),
    );
    const events = await repaired.readAll();
    assert.equal(events.filter((event) => event.type === "tool.finished").length, 1);
  } finally {
    await repaired.close();
  }
  await disposeDir(dir);
});
