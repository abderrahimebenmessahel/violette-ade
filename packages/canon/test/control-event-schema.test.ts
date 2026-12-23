import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Ajv2020Module from "ajv/dist/2020.js";
import type { EventEnvelope } from "@violette/contracts";
import {
  appendRaw,
  disposeDir,
  draft,
  openStore,
  seedRows,
  tempDir,
  writeLock,
} from "./support/helpers.ts";

interface SchemaValidator {
  (data: unknown): boolean;
  errors?: unknown;
}

interface AjvInstance {
  addSchema(schema: object, key?: string): void;
  getSchema(key: string): SchemaValidator | undefined;
}

const Ajv2020 = Ajv2020Module as unknown as new (
  options?: Record<string, unknown>,
) => AjvInstance;

const schemaDir = fileURLToPath(new URL("../../contracts/schemas/v2/", import.meta.url));
const ajv = new Ajv2020({ allErrors: true, strict: true });
for (const name of ["common", "event", "errors", "command", "ports"]) {
  const schema = JSON.parse(
    await readFile(join(schemaDir, `${name}.schema.json`), "utf8"),
  ) as object;
  ajv.addSchema(schema, `${name}.schema.json`);
}
const validateEvent: SchemaValidator = (() => {
  const validator = ajv.getSchema("event.schema.json");
  if (validator === undefined) throw new Error("the frozen event schema must compile");
  return validator;
})();

function assertValidEvent(event: EventEnvelope): void {
  assert.equal(
    validateEvent(event),
    true,
    `event ${event.type} failed the frozen schema: ${JSON.stringify(validateEvent.errors)}`,
  );
}

test("normal emitted events validate against the frozen v2 event schema", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  try {
    await seedRows(store);
    const events = await store.readAll();
    assert.ok(events.length >= 3);
    for (const event of events) assertValidEvent(event);
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("a normalized canon.lease_broken payload validates against the frozen schema", async () => {
  const dir = await tempDir();
  await writeLock(dir, {
    pid: process.pid,
    branchId: "main",
    startedAt: "2026-12-14T00:00:00.000Z",
  });
  const store = await openStore(dir, {
    leaseOverride: { decisionId: "human-schema-lease", confirmed: true },
  });
  try {
    const ticket = store.takeLeaseBreak();
    assert.ok(ticket !== null);
    const event = await store.append(
      draft(
        "canon.lease_broken",
        {
          decisionId: ticket.decisionId,
          previous: ticket.previous,
          newOwnerId: ticket.newOwnerId,
          newFencingToken: ticket.newFencingToken,
          reason: ticket.reason,
        },
        { taskId: null, runId: null },
      ),
    );
    assertValidEvent(event);
  } finally {
    await store.close();
  }
  await disposeDir(dir);
});

test("a canon.repaired payload validates against the frozen schema", async () => {
  const dir = await tempDir();
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();
  await appendRaw(dir, "VIOLETTE-CANON-FRAME 2 12 ", "main");

  const repairer = await openStore(dir, {
    repair: { decisionId: "human-schema-repair", confirmed: true },
  });
  try {
    const ticket = repairer.takeRepairTicket();
    assert.ok(ticket !== null);
    const event = await repairer.append(
      draft("canon.repaired", ticket.payload, { taskId: null, runId: null }),
    );
    assertValidEvent(event);
  } finally {
    await repairer.close();
  }
  await disposeDir(dir);
});
