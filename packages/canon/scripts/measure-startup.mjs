/**
 * Startup-verification observation for Canon (CANON-12).
 *
 * This is a single-host measurement, not a benchmark claim. It builds synthetic
 * branches of representative sizes, opens each with the real CanonStore (lease
 * acquisition + full frame/chain/envelope verification + row load), and reports
 * elapsed time and process memory deltas. Run:
 *
 *   node packages/canon/scripts/measure-startup.mjs [rows...]
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  CANON_VERSION,
  computeCanonRowHash,
  encodeCanonFrame,
} from "@violette/contracts";
import { CanonStore } from "../dist/index.js";

const sizes = process.argv.slice(2).map((value) => Number(value)).filter((value) => value > 0);
const rowCounts = sizes.length > 0 ? sizes : [1_000, 10_000, 50_000];

function envelope(index) {
  const runtimeScoped = index === 0;
  const text = `synthetic row ${index} ${"x".repeat(96)}`;
  return {
    schemaVersion: CONTRACT_VERSION,
    eventId: randomUUID(),
    commandId: null,
    seq: index,
    projectId: "measure-project",
    taskId: runtimeScoped ? null : "measure-task",
    runId: runtimeScoped ? null : "measure-run",
    causationId: null,
    correlationId: null,
    timestamp: "2026-12-14T00:00:00.000Z",
    type: runtimeScoped ? "runtime.started" : "user.message",
    canonRef: { branchId: "main", rowIndex: index },
    payload: runtimeScoped
      ? {
          runtimeId: randomUUID(),
          contractVersion: CONTRACT_VERSION,
          platform: "other",
          nodeVersion: process.version,
          pid: process.pid,
        }
      : {
          text,
          textHash: "0".repeat(64),
          bytes: Buffer.byteLength(text, "utf8"),
        },
  };
}

function buildBranchBytes(count) {
  const parts = [];
  let prevRowHash = null;
  for (let index = 0; index < count; index += 1) {
    const value = envelope(index);
    const rowHash = computeCanonRowHash(CANON_VERSION, "main", index, prevRowHash, value);
    const frame = encodeCanonFrame({
      canonVersion: CANON_VERSION,
      branchId: "main",
      rowIndex: index,
      prevRowHash,
      rowHash,
      envelope: value,
    });
    parts.push(frame.text);
    prevRowHash = rowHash;
  }
  return Buffer.from(parts.join(""), "utf8");
}

const observations = [];
for (const count of rowCounts) {
  const dir = await mkdtemp(join(tmpdir(), `violette-canon-measure-${count}-`));
  try {
    const bytes = buildBranchBytes(count);
    await writeFile(join(dir, "main.branch"), bytes);
    const before = process.memoryUsage();
    const started = process.hrtime.bigint();
    const store = new CanonStore({ dir, branchId: "main" });
    await store.init();
    const initMs = Number(process.hrtime.bigint() - started) / 1_000_000;

    const verifyStarted = process.hrtime.bigint();
    const verified = await store.verify();
    const verifyMs = Number(process.hrtime.bigint() - verifyStarted) / 1_000_000;

    const attestStarted = process.hrtime.bigint();
    const snapshot = await store.attestSnapshot();
    const attestMs = Number(process.hrtime.bigint() - attestStarted) / 1_000_000;
    const after = process.memoryUsage();
    await store.close();

    observations.push({
      rows: count,
      bytes: bytes.length,
      initMs: Number(initMs.toFixed(1)),
      verifyMs: Number(verifyMs.toFixed(1)),
      attestMs: Number(attestMs.toFixed(1)),
      rssDeltaMiB: Number(((after.rss - before.rss) / 1024 / 1024).toFixed(1)),
      heapUsedDeltaMiB: Number(((after.heapUsed - before.heapUsed) / 1024 / 1024).toFixed(1)),
      verified: verified.ok,
      attestedRows: snapshot.rowCount,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

process.stdout.write(
  JSON.stringify(
    {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      note: "single observation on this host; not a performance guarantee",
      observations,
    },
    null,
    2,
  ) + "\n",
);
