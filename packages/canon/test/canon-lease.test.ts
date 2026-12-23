import assert from "node:assert/strict";
import test from "node:test";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateEventEnvelope } from "@violette/contracts";
import {
  disposeDir,
  draft,
  errorCode,
  openStore,
  tempDir,
  userMessageDraft,
  writeLock,
} from "./support/helpers.ts";
import type { CanonAuditEntry, CanonAuditOperation } from "../dist/index.js";

class RecordingAudit {
  readonly entries: Array<{ op: CanonAuditOperation; path: string; detail: string | null }> = [];
  record(op: CanonAuditOperation, path: string, detail?: string | null): void {
    this.entries.push({ op, path, detail: detail ?? null });
  }
  has(op: CanonAuditOperation, detail?: string): boolean {
    return this.entries.some(
      (entry) => entry.op === op && (detail === undefined || entry.detail === detail),
    );
  }
}

function leaseBrokenDraft(ticket: {
  decisionId: string;
  previous: unknown;
  reason: "ambiguous_ownership" | "legacy_lock";
  newOwnerId: string;
  newFencingToken: string;
}): ReturnType<typeof draft> {
  return draft(
    "canon.lease_broken",
    {
      decisionId: ticket.decisionId,
      previous: ticket.previous as never,
      newOwnerId: ticket.newOwnerId,
      newFencingToken: ticket.newFencingToken,
      reason: ticket.reason,
    },
    { taskId: null, runId: null },
  );
}

test("one writer per branch: a second opener is CANON_LOCKED and a clean close releases", async () => {
  const dir = await tempDir();
  const first = await openStore(dir);
  try {
    await assert.rejects(
      openStore(dir),
      (error: unknown) => errorCode(error) === "CANON_LOCKED",
    );
  } finally {
    await first.close();
  }
  const second = await openStore(dir);
  try {
    await second.append(userMessageDraft("after reopen"));
    assert.equal((await second.readAll()).length, 1);
  } finally {
    await second.close();
  }
  await disposeDir(dir);
});

test("a legacy lock requires a human override and records a normalized previous lease", async () => {
  const dir = await tempDir();
  await writeLock(dir, {
    pid: process.pid,
    branchId: "main",
    startedAt: "2026-12-14T00:00:00.000Z",
  });

  await assert.rejects(openStore(dir), (error: unknown) => {
    assert.equal(errorCode(error), "CANON_LOCKED");
    const details = (error as { details?: { requiresHumanOverride?: boolean; status?: string } })
      .details;
    assert.equal(details?.requiresHumanOverride, true);
    assert.equal(details?.status, "legacy");
    return true;
  });

  const audit = new RecordingAudit();
  const store = await openStore(dir, {
    leaseOverride: { decisionId: "human-unlock-1", confirmed: true },
    audit,
  });
  try {
    const ticket = store.takeLeaseBreak();
    assert.ok(ticket !== null, "the break is journaled before any append");
    assert.equal(ticket.decisionId, "human-unlock-1");
    assert.equal(ticket.reason, "legacy_lock");
    assert.equal(ticket.previous?.pid, process.pid);
    assert.match(ticket.previous?.ownerId ?? "", /^legacy-owner-[0-9a-f]{16}$/);
    assert.match(ticket.previous?.fencingToken ?? "", /^legacy-fence-[0-9a-f]{16}$/);
    assert.equal(ticket.newOwnerId.length > 0, true);
    assert.equal(ticket.newFencingToken.length > 0, true);

    // Nothing but the matching durable lease break may be appended first.
    await assert.rejects(
      store.append(userMessageDraft("too early")),
      (error: unknown) => errorCode(error) === "CANON_LOCKED",
    );
    await assert.rejects(
      store.append(leaseBrokenDraft({ ...ticket, decisionId: "other-decision" })),
      (error: unknown) => errorCode(error) === "CANON_LOCKED",
    );

    const appended = await store.append(leaseBrokenDraft(ticket));
    assert.equal(appended.type, "canon.lease_broken");
    assert.equal(appended.seq, 0);
    assert.equal(validateEventEnvelope(appended).ok, true);
    assert.equal(store.takeLeaseBreak(), null, "the ticket is consumed once");
    assert.equal(audit.has("lock.break", "human-unlock-1"), true);

    await store.append(userMessageDraft("normal operation"));
    assert.equal((await store.readAll()).length, 2);
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("a full lease with no boot/creation identity is ambiguous, never dead", async () => {
  const dir = await tempDir();
  await writeLock(dir, {
    ownerId: "previous-owner",
    pid: process.pid,
    processCreationTime: null,
    bootId: null,
    fencingToken: "previous-fence",
    acquiredAt: "2026-12-14T00:00:00.000Z",
  });

  await assert.rejects(openStore(dir), (error: unknown) => {
    assert.equal(errorCode(error), "CANON_LOCKED");
    assert.equal(
      (error as { details?: { requiresHumanOverride?: boolean } }).details
        ?.requiresHumanOverride,
      true,
    );
    return true;
  });

  const store = await openStore(dir, {
    leaseOverride: { decisionId: "human-unlock-2", confirmed: true },
  });
  try {
    const ticket = store.takeLeaseBreak();
    assert.ok(ticket !== null);
    assert.equal(ticket.reason, "ambiguous_ownership");
    assert.equal(ticket.previous?.ownerId, "previous-owner");
    await store.append(leaseBrokenDraft(ticket));
    await store.append(userMessageDraft("resumed"));
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("a demonstrably live lease is never overridden, even with a human decisionId", async () => {
  const dir = await tempDir();
  const first = await openStore(dir);
  try {
    await assert.rejects(
      openStore(dir, { leaseOverride: { decisionId: "human-unlock-live", confirmed: true } }),
      (error: unknown) => {
        assert.equal(errorCode(error), "CANON_LOCKED");
        assert.equal(
          (error as { details?: { requiresHumanOverride?: boolean } }).details
            ?.requiresHumanOverride,
          false,
        );
        return true;
      },
    );
  } finally {
    await first.close();
  }
  await disposeDir(dir);
});

test("a demonstrably dead owner is taken over automatically and the break is audited", async () => {
  const dir = await tempDir();
  await writeLock(dir, {
    ownerId: "dead-owner",
    pid: 999999,
    processCreationTime: null,
    bootId: null,
    fencingToken: "dead-fence",
    acquiredAt: "2026-12-14T00:00:00.000Z",
  });

  const audit = new RecordingAudit();
  const store = await openStore(dir, { audit });
  try {
    assert.equal(audit.has("lock.break", "stale_dead_owner"), true);
    await store.append(userMessageDraft("after takeover"));
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("a differing derived boot id with a live PID is ambiguous, not dead", async () => {
  const dir = await tempDir();
  await writeLock(dir, {
    ownerId: "clock-jump-owner",
    pid: process.pid,
    processCreationTime: null,
    bootId: "derived-0",
    fencingToken: "clock-jump-fence",
    acquiredAt: "2026-12-14T00:00:00.000Z",
  });

  // A derived boot id is uptime-based; a clock jump or VM suspend can move it
  // without a reboot. It must not authorize an automatic takeover.
  await assert.rejects(openStore(dir), (error: unknown) => {
    assert.equal(errorCode(error), "CANON_LOCKED");
    assert.equal(
      (error as { details?: { requiresHumanOverride?: boolean } }).details
        ?.requiresHumanOverride,
      true,
    );
    return true;
  });

  const store = await openStore(dir, {
    leaseOverride: { decisionId: "human-unlock-clock-jump", confirmed: true },
  });
  try {
    const ticket = store.takeLeaseBreak();
    assert.ok(ticket !== null);
    assert.equal(ticket.reason, "ambiguous_ownership");
    await store.append(leaseBrokenDraft(ticket));
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("a differing boot id with a dead PID is taken over automatically", async () => {
  const dir = await tempDir();
  await writeLock(dir, {
    ownerId: "dead-boot-owner",
    pid: 999999,
    processCreationTime: null,
    bootId: "derived-0",
    fencingToken: "dead-boot-fence",
    acquiredAt: "2026-12-14T00:00:00.000Z",
  });

  const store = await openStore(dir);
  try {
    await store.append(userMessageDraft("new boot"));
    assert.equal((await store.readAll()).length, 1);
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("fencing is verified before every append: a replaced or removed lease fails closed", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  try {
    const lockPath = join(dir, "main.lock");
    const original = JSON.parse(await (await import("node:fs/promises")).readFile(lockPath, "utf8"));
    await writeFile(
      lockPath,
      JSON.stringify({ ...original, fencingToken: "replaced-token" }),
      "utf8",
    );
    await assert.rejects(
      store.append(userMessageDraft("after replacement")),
      (error: unknown) => errorCode(error) === "CANON_LOCKED",
    );

    await writeFile(lockPath, JSON.stringify(original), "utf8");
    await unlink(lockPath);
    await assert.rejects(
      store.append(userMessageDraft("after deletion")),
      (error: unknown) => errorCode(error) === "CANON_LOCKED",
    );
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("the lease-break journal is re-entrant across a crash before canon.lease_broken", async () => {
  const dir = await tempDir();
  await writeLock(dir, { pid: process.pid, branchId: "main", startedAt: new Date().toISOString() });

  const first = await openStore(dir, {
    leaseOverride: { decisionId: "human-unlock-reentrant", confirmed: true },
  });
  const firstTicket = first.takeLeaseBreak();
  assert.ok(firstTicket !== null);
  await first.close(); // models death before the durable record

  const second = await openStore(dir);
  try {
    const secondTicket = second.takeLeaseBreak();
    assert.ok(secondTicket !== null, "the journal re-surfaces the break");
    assert.equal(secondTicket.decisionId, "human-unlock-reentrant");
    assert.equal(secondTicket.reason, "legacy_lock");
    await assert.rejects(
      second.append(userMessageDraft("still gated")),
      (error: unknown) => errorCode(error) === "CANON_LOCKED",
    );
    await second.append(leaseBrokenDraft(secondTicket));
  } finally {
    await second.close();
  }

  const third = await openStore(dir);
  try {
    assert.equal(third.takeLeaseBreak(), null);
    const events = await third.readAll();
    assert.equal(events.filter((event) => event.type === "canon.lease_broken").length, 1);
  } finally {
    await third.close();
  }
  await disposeDir(dir);
});

test("lease-break audit entries are ordered before the later append", async () => {
  const dir = await tempDir();
  await writeLock(dir, { pid: process.pid, branchId: "main", startedAt: new Date().toISOString() });
  const audit = new RecordingAudit();
  const store = await openStore(dir, {
    leaseOverride: { decisionId: "human-order", confirmed: true },
    audit,
  });
  try {
    await store.append(leaseBrokenDraft(store.takeLeaseBreak() as never));
    const breakIndex = audit.entries.findIndex((entry) => entry.op === "lock.break");
    const appendIndex = audit.entries.findIndex((entry) => entry.op === "log.append");
    assert.ok(breakIndex >= 0);
    assert.ok(appendIndex > breakIndex);
    assert.equal(audit.entries[appendIndex]?.detail, "canon.lease_broken@0");
    const types = audit.entries.map((entry: CanonAuditEntry) => entry.op);
    assert.ok(types.includes("lock.acquire"));
    assert.ok(types.includes("log.fsync"));
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});
