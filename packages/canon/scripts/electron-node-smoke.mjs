/**
 * Packaged-runtime smoke test.
 *
 * Runs the compiled (bundled, plain-JS) A2 packages under Electron's embedded
 * Node using ELECTRON_RUN_AS_NODE=1. It imports no TypeScript and no
 * `@violette/contracts` source, so success proves the build output does not rely
 * on Node's type stripping.
 *
 * Usage:
 *   ELECTRON_RUN_AS_NODE=1 <electron> packages/canon/scripts/electron-node-smoke.mjs
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CanonStore } from "../dist/index.js";
import { BlobStore } from "../../blob-store/dist/index.js";
import { PureCompiler } from "../../compile/dist/index.js";

function draft(type, payload, taskId, runId) {
  return {
    schemaVersion: "2.0.0",
    eventId: randomUUID(),
    commandId: null,
    seq: null,
    projectId: "smoke-project",
    taskId,
    runId,
    causationId: null,
    correlationId: null,
    timestamp: new Date().toISOString(),
    type,
    canonRef: null,
    payload,
  };
}

const platform =
  process.platform === "win32"
    ? "win32"
    : process.platform === "linux"
      ? "linux"
      : process.platform === "darwin"
        ? "darwin"
        : "other";

const dir = await mkdtemp(join(tmpdir(), "violette-a2-electron-"));
const summary = { ok: false, node: process.version, electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE === "1" };
try {
  const blobs = new BlobStore({ dir: join(dir, "blobs") });
  await blobs.init();
  const exact = Buffer.from([0x00, 0xff, 0x41, 0x0d, 0x0a]);
  const stored = await blobs.put(exact);
  const roundTrip = await blobs.get(stored.ref);
  summary.blobRef = stored.ref;
  summary.blobExact = Buffer.compare(exact, roundTrip) === 0;

  const canon = new CanonStore({ dir: join(dir, "canon"), branchId: "main" });
  await canon.init();
  try {
    await canon.append(
      draft(
        "runtime.started",
        {
          runtimeId: randomUUID(),
          contractVersion: "2.0.0",
          platform,
          nodeVersion: process.version,
          pid: process.pid,
        },
        null,
        null,
      ),
    );
    await canon.append(
      draft(
        "run.started",
        {
          objective: "electron smoke",
          policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
        },
        "smoke-task",
        "smoke-run",
      ),
    );
    await canon.append(
      draft(
        "user.message",
        { text: "hello from electron", textHash: "0".repeat(64), bytes: 19 },
        "smoke-task",
        "smoke-run",
      ),
    );
    const verified = await canon.verify();
    const snapshot = await canon.attestSnapshot();
    const compiled = new PureCompiler().compile({
      compileId: randomUUID(),
      projectId: "smoke-project",
      taskId: "smoke-task",
      runId: "smoke-run",
      canon: snapshot,
      userMessage: "next",
      budget: { maxPromptBytes: 65536, maxEstimatedTokens: null },
      selection: {
        mode: "provided",
        rowIndices: [2],
        sessionSummary: null,
        selectionHash: null,
      },
      unresolvedSideEffects: [],
    });
    summary.verified = verified.ok;
    summary.rows = snapshot.rowCount;
    summary.promptBytes = compiled.promptBytes;
    summary.promptHasUserMessage = compiled.prompt.includes("hello from electron");
    summary.snapshotDigest = snapshot.snapshotDigest;
    summary.ok =
      summary.blobExact === true &&
      verified.ok === true &&
      summary.rows === 3 &&
      summary.promptHasUserMessage === true;
  } finally {
    await canon.close();
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify(summary) + "\n");
if (summary.ok !== true) process.exitCode = 1;
