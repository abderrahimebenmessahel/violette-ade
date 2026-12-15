/**
 * Real-runtime integration tests: the shell adapter + host against the real A3
 * sidecar binary loading the real skeleton-composition module.
 *
 * These are not unit fakes. Each test spawns the packaged runtime entry points
 * from the built `packages` tree, opens a real Canon under a temp storage root
 * outside the project, and drives frozen RPC commands end to end.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { FileBlobStore } from "@novaade/execution";
import { mutationRecordFrom, ReviewService as A4ReviewService } from "@novaade/review";
import { deriveProjectId } from "../src/node/project-store";
import type { ProjectInfo } from "../src/common/rpc";
import { AdeRuntimeHost } from "../src/node/runtime/host";
import { createSidecarLaunchSpec } from "../src/node/runtime/client-sdk-adapter";
import { ReviewService, RuntimeHostReviewSource } from "../src/node/review-service";
import { resolveProductionStorage, storageKeyFor } from "../src/node/runtime/storage";

const repoRoot = path.resolve(process.cwd(), "..", "..");
const sidecarPath = path.join(repoRoot, "packages", "runtime-host", "dist", "bin", "sidecar.js");
const compositionPath = path.join(
  repoRoot,
  "packages",
  "skeleton-composition",
  "dist",
  "index.js",
);

interface Fixture {
  dir: string;
  project: ProjectInfo;
  host: AdeRuntimeHost;
  cleanup(): Promise<void>;
}

function makeFixture(): Fixture {
  assert.ok(fs.existsSync(sidecarPath), `missing real sidecar at ${sidecarPath}`);
  assert.ok(fs.existsSync(compositionPath), `missing real composition at ${compositionPath}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "novaade-shell-"));
  const projectRoot = path.join(dir, "project");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.writeFileSync(path.join(projectRoot, "notes.txt"), "notes\n", "utf8");
  const project: ProjectInfo = {
    root: fs.realpathSync(projectRoot),
    projectId: deriveProjectId("fixture", fs.realpathSync(projectRoot)),
    taskId: "main",
    branchId: "main",
    displayName: "fixture",
  };
  const host = new AdeRuntimeHost({
    project,
    stateDir: path.join(dir, "state"),
    sidecarPath,
    compositionPath,
    restartDelayMs: 50,
    maxRestartDelayMs: 200,
    maxRestartAttempts: 20,
  });
  return {
    dir,
    project,
    host,
    async cleanup() {
      await host.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function pause(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs = 20_000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe().catch(() => null);
    if (value !== null) return value;
    await pause(100);
  }
  return null;
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function reviewSourceFor(host: AdeRuntimeHost, projectRoot: string): ReviewService {
  return new ReviewService({
    sources: [
      new RuntimeHostReviewSource(toolCallId => {
        const blobDir = host.blobDir;
        if (blobDir === null) return null;
        let started: unknown = null;
        let finished: unknown = null;
        for (const event of host.snapshot().events) {
          const payload = event.payload as { toolCallId?: unknown } | null;
          if (payload?.toolCallId !== toolCallId) continue;
          if (event.type === "tool.started") started = event.payload;
          if (event.type === "tool.finished") finished = event.payload;
        }
        if (started === null || finished === null) return null;
        return { projectRoot, blobDir, started, finished };
      }),
    ],
  });
}

test("normative sidecar argv: no --dir, packaged composition, no provider", () => {
  const spec = createSidecarLaunchSpec({
    sidecarPath,
    compositionPath,
    storageRoot: path.join(os.tmpdir(), "s"),
    canonDir: path.join(os.tmpdir(), "s", "canon"),
    blobDir: path.join(os.tmpdir(), "s", "blobs"),
    projectRoot: path.resolve(os.tmpdir(), "p"),
    projectId: "project-1",
    taskId: "main",
    branchId: "main",
  });
  assert.equal(spec.args[0], sidecarPath);
  assert.equal(spec.args.includes("--dir"), false, "the old --dir launch contract must not exist");
  assert.equal(spec.args[spec.args.indexOf("--composition") + 1], compositionPath);
  assert.equal(spec.args.includes("--provider"), false, "no provider is configured by default");
  assert.equal(path.isAbsolute(spec.args[spec.args.indexOf("--storage-root") + 1]), true);
  assert.equal(spec.env.NOVAADE_PARENT_PID, undefined, "EOF is the lifetime signal, not a pid env hack");
});

test("production storage is outside the project root and stable per project", () => {
  const projectRoot = path.resolve(os.tmpdir(), "novaade-storage-project");
  const first = resolveProductionStorage({
    stateDir: path.resolve(os.tmpdir(), "novaade-state"),
    projectRoot,
    projectId: "app-0123456789ab",
  });
  const second = resolveProductionStorage({
    stateDir: path.resolve(os.tmpdir(), "novaade-state"),
    projectRoot,
    projectId: "app-0123456789ab",
  });
  assert.equal(first.storageRoot, second.storageRoot);
  assert.equal(first.storageRoot.toLowerCase().startsWith(projectRoot.toLowerCase()), false);
  assert.ok(first.canonDir.includes("canon"));
  assert.ok(first.blobDir.includes("blobs"));
  assert.throws(() =>
    resolveProductionStorage({
      stateDir: path.join(projectRoot, "state"),
      projectRoot,
      projectId: "app-0123456789ab",
    }),
  );
  const sanitized = storageKeyFor("nodename:with.colon");
  assert.ok(sanitized.startsWith("nodename_with.colon-"), sanitized);
  assert.equal(sanitized, storageKeyFor("nodename:with.colon"), "the mapping is stable");
  assert.ok(sanitized.length <= 160);
});

test("real sidecar: initialize, subscribe, startTask, exactly one approved mutation, exact review", async () => {
  const fixture = makeFixture();
  try {
    await fixture.host.start();
    const connection = fixture.host.connectionInfo;
    assert.equal(connection.status, "ready", connection.lastError ?? "");
    assert.equal(connection.contractVersion, "2.0.0");
    assert.equal(connection.protocolVersion, "2.0");
    assert.ok((connection.headSeq ?? -1) >= 0, "a durable startup row exists");
    assert.ok(fixture.host.canonPath !== null && fs.existsSync(fixture.host.canonPath));

    const started = await fixture.host.command("command.task.start", {
      objective: "integration",
      message: "write a file",
    }, null);
    assert.equal(started.ok, true, JSON.stringify(started));
    const runId = (started as { ok: true; result: { runId: string } }).result.runId;
    assert.equal(typeof runId, "string");

    const baseContentHash = sha256Hex(Buffer.from("base\n", "utf8"));
    fs.writeFileSync(path.join(fixture.project.root, "target.txt"), "base\n", "utf8");
    const proposal = await fixture.host.command(
      "command.tool.propose",
      { toolName: "write", arguments: { path: "target.txt", content: "after\n", baseContentHash } },
      runId,
    );
    assert.equal(proposal.ok, true, JSON.stringify(proposal));
    const proposalResult = (proposal as { ok: true; result: { toolCallId: string; proposalHash: string; state: string } }).result;
    assert.equal(proposalResult.state, "awaiting_approval");

    const approved = await fixture.host.command(
      "command.tool.decide",
      {
        toolCallId: proposalResult.toolCallId,
        proposalHash: proposalResult.proposalHash,
        decision: "approve",
        approvalId: null,
        reason: null,
      },
      runId,
    );
    assert.equal(approved.ok, true, JSON.stringify(approved));
    assert.equal(fs.readFileSync(path.join(fixture.project.root, "target.txt"), "utf8"), "base\n", "decide must not mutate");

    const executed = await fixture.host.command(
      "command.tool.execute",
      { toolCallId: proposalResult.toolCallId, proposalHash: proposalResult.proposalHash },
      runId,
    );
    assert.equal(executed.ok, true, JSON.stringify(executed));
    assert.equal(
      (executed as { ok: true; result: { status: string } }).result.status,
      "succeeded",
    );
    assert.equal(fs.readFileSync(path.join(fixture.project.root, "target.txt"), "utf8"), "after\n");

    const duplicate = await fixture.host.command(
      "command.tool.execute",
      { toolCallId: proposalResult.toolCallId, proposalHash: proposalResult.proposalHash },
      runId,
    );
    assert.equal(duplicate.ok, false);
    assert.equal((duplicate as { ok: false; error: { code: string } }).error.code, "TOOL_ALREADY_FINISHED");

    // Exactly one durable finish, and exact A4 review data from the blob store.
    const events = fixture.host.snapshot().events;
    assert.equal(
      events.filter(event => event.type === "tool.finished" && (event.payload as { toolCallId?: string }).toolCallId === proposalResult.toolCallId).length,
      1,
    );
    const document = await reviewSourceFor(fixture.host, fixture.project.root).getReview({
      projectRoot: fixture.project.root,
      tool: fixture.host.snapshot().tools[proposalResult.toolCallId]!,
    });
    assert.equal(document.source, "runtime-host");
    assert.equal(document.before.text, "base\n");
    assert.equal(document.after.text, "after\n");
    assert.equal(document.verification, "content_hash");
    assert.equal(typeof document.preImageRef, "string");
    assert.equal(document.diff === null || document.diff === undefined ? "none" : "diff", "diff");
  } finally {
    await fixture.cleanup();
  }
});

test("real sidecar: cancellation is exactly one terminal run row", async () => {
  const fixture = makeFixture();
  try {
    await fixture.host.start();
    await fixture.host.command("command.task.start", { objective: "cancel", message: "cancel" }, null);
    const outcome = await fixture.host.command("command.run.cancel", { reason: "test" }, fixture.host.snapshot().currentRunId);
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    const cancelled = fixture.host.snapshot().events.filter(event => event.type === "run.cancelled");
    assert.equal(cancelled.length, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("real sidecar: kill and restart releases the lease, continues seq, no duplicate rows", async () => {
  const fixture = makeFixture();
  try {
    await fixture.host.start();
    const before = fixture.host.connectionInfo;
    const headBefore = fixture.host.snapshot().lastSeq;
    const pid = before.pid;
    assert.ok(pid !== null);
    // Hard kill: the sidecar cannot shut down gracefully.
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    const recovered = await waitFor(async () => {
      const info = fixture.host.connectionInfo;
      if (info.pid === null || info.pid === pid) return null;
      return info.status === "ready" ? info : null;
    }, 30_000);
    assert.notEqual(recovered, null, `sidecar did not recover: ${fixture.host.connectionInfo.lastError ?? ""}`);
    const after = fixture.host.snapshot();
    assert.ok(after.events.some(event => event.type === "runtime.restarted" && event.seq > headBefore));
    assert.equal(new Set(after.events.map(event => event.eventId)).size, after.events.length);
    for (let index = 1; index < after.events.length; index += 1) {
      assert.ok(after.events[index].seq > after.events[index - 1].seq, "seq is strictly increasing");
    }
    const canonicalRoot = resolveProductionStorage({
      stateDir: path.join(fixture.dir, "state"),
      projectRoot: fixture.project.root,
      projectId: fixture.project.projectId,
    });
    assert.equal(fs.existsSync(path.join(canonicalRoot.canonDir, "main.lock")), true, "the new writer holds the lease");
  } finally {
    await fixture.cleanup();
  }
});

test("real sidecar: the old test runtime is gone and the real resources are required", async () => {
  const fixture = makeFixture();
  try {
    await fixture.host.start();
    assert.match(fixture.host.connectionInfo.sidecarPath ?? "", /runtime-host[\\/]dist[\\/]bin[\\/]sidecar\.js$/);
    assert.match(fixture.host.compositionPath ?? "", /skeleton-composition[\\/]dist[\\/]index\.js$/);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), "test-runtime")), false);
  } finally {
    await fixture.cleanup();
  }
});

test("a missing real composition resource fails closed and spawns nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "novaade-shell-"));
  try {
    const projectRoot = path.join(dir, "project");
    fs.mkdirSync(projectRoot, { recursive: true });
    const project: ProjectInfo = {
      root: fs.realpathSync(projectRoot),
      projectId: deriveProjectId("fixture", fs.realpathSync(projectRoot)),
      taskId: "main",
      branchId: "main",
      displayName: "fixture",
    };
    const host = new AdeRuntimeHost({
      project,
      stateDir: path.join(dir, "state"),
      sidecarPath,
      compositionPath: path.join(dir, "missing-composition.js"),
    });
    await assert.rejects(host.start());
    assert.equal(host.connectionInfo.status, "failed");
    assert.equal(host.connectionInfo.pid, null, "no sidecar process was spawned");
    assert.match(host.connectionInfo.lastError ?? "", /does not exist|composition module is missing/i);
    await host.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Keep the A4 import used so the type surface is exercised by the test build.
void A4ReviewService;
void FileBlobStore;
void mutationRecordFrom;
