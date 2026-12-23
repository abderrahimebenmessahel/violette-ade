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
import { createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { FileBlobStore } from "@violette/execution";
import { mutationRecordFrom, ReviewService as A4ReviewService } from "@violette/review";
import { deriveProjectId } from "../src/node/project-store";
import type { ProjectInfo } from "../src/common/rpc";
import type { StreamFrame } from "../src/common/contracts";
import { AdeRuntimeHost } from "../src/node/runtime/host";
import {
  createSidecarLaunchSpec,
  type RuntimeProviderConfig,
} from "../src/node/runtime/client-sdk-adapter";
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
const e2eCompositionPath = path.join(
  repoRoot,
  "packages",
  "skeleton-composition",
  "dist-e2e",
  "index.js",
);
const e2eProvider: RuntimeProviderConfig = {
  providerId: "violette-e2e-local",
  model: "deterministic-local",
  transport: "fake",
  maxOutputBytes: 65_536,
};

interface Fixture {
  dir: string;
  project: ProjectInfo;
  host: AdeRuntimeHost;
  cleanup(): Promise<void>;
}

interface FixtureOptions {
  provider?: RuntimeProviderConfig | null;
  compositionPath?: string;
  files?: Record<string, string>;
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const selectedComposition = options.compositionPath ?? compositionPath;
  assert.ok(fs.existsSync(sidecarPath), `missing real sidecar at ${sidecarPath}`);
  assert.ok(
    fs.existsSync(selectedComposition),
    `missing real composition at ${selectedComposition}`,
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-shell-"));
  const projectRoot = path.join(dir, "project");
  fs.mkdirSync(projectRoot, { recursive: true });
  const files = options.files ?? { "notes.txt": "notes\n" };
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(projectRoot, ...name.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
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
    compositionPath: selectedComposition,
    ...(options.provider === undefined || options.provider === null
      ? {}
      : { provider: options.provider }),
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
  assert.equal(spec.env.VIOLETTE_PARENT_PID, undefined, "EOF is the lifetime signal, not a pid env hack");
});

test("production storage is outside the project root and stable per project", () => {
  const projectRoot = path.resolve(os.tmpdir(), "violette-storage-project");
  const first = resolveProductionStorage({
    stateDir: path.resolve(os.tmpdir(), "violette-state"),
    projectRoot,
    projectId: "app-0123456789ab",
  });
  const second = resolveProductionStorage({
    stateDir: path.resolve(os.tmpdir(), "violette-state"),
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-shell-"));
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

test("real sidecar: explicit provider drives the background loop, streams, pauses for approval, resumes and completes", async () => {
  const fixture = makeFixture({
    compositionPath: e2eCompositionPath,
    provider: e2eProvider,
    files: { "review-target.txt": "alpha\nbeta\n", "notes.txt": "notes\n" },
  });
  const frames: StreamFrame[] = [];
  fixture.host.addListener({
    onEvent: () => undefined,
    onStream: frame => frames.push(frame),
    onConnection: () => undefined,
  });
  try {
    await fixture.host.start();
    const connection = fixture.host.connectionInfo;
    assert.equal(connection.status, "ready", connection.lastError ?? "");
    assert.equal(connection.provider.configured, true);
    assert.equal(connection.provider.providerId, "violette-e2e-local");
    assert.equal(connection.provider.model, "deterministic-local");
    assert.equal(connection.provider.transport, "fake");

    const started = await fixture.host.command(
      "command.task.start",
      { objective: "update review target", message: "update review-target.txt" },
      null,
    );
    assert.equal(started.ok, true, JSON.stringify(started));
    const runId = (started as { ok: true; result: { runId: string } }).result.runId;
    assert.equal(typeof runId, "string");

    const writeProposal = await waitFor(async () => {
      const event = fixture.host
        .snapshot()
        .events.find(
          candidate =>
            candidate.type === "tool.proposed" &&
            candidate.runId === runId &&
            (candidate.payload as { toolName?: string }).toolName === "write",
        );
      if (event === undefined) return null;
      const payload = event.payload as {
        toolCallId?: unknown;
        proposalHash?: unknown;
        providerToolCallId?: unknown;
        origin?: unknown;
      };
      if (
        typeof payload.toolCallId !== "string" ||
        typeof payload.proposalHash !== "string"
      ) {
        return null;
      }
      return {
        toolCallId: payload.toolCallId,
        proposalHash: payload.proposalHash,
        providerToolCallId: payload.providerToolCallId,
        origin: payload.origin,
      };
    }, 30_000);
    assert.notEqual(writeProposal, null, "the provider did not reach a write proposal");
    if (writeProposal === null) return;
    assert.equal(writeProposal.origin, "provider");
    assert.equal(writeProposal.providerToolCallId, "e2e-write-1");

    const beforeApproval = fixture.host.snapshot().events;
    const readProposal = beforeApproval.find(
      event =>
        event.type === "tool.proposed" &&
        event.runId === runId &&
        (event.payload as { toolName?: string }).toolName === "read",
    );
    assert.ok(readProposal !== undefined, "the provider did not call read first");
    const readToolCallId = (readProposal.payload as { toolCallId: string }).toolCallId;
    assert.ok(
      beforeApproval.some(
        event =>
          event.type === "tool.finished" &&
          (event.payload as { toolCallId?: string }).toolCallId === readToolCallId,
      ),
      "the read tool did not finish",
    );
    const readProjection = beforeApproval.find(
      event =>
        event.type === "tool.result_projected" &&
        (event.payload as { toolCallId?: string }).toolCallId === readToolCallId,
    );
    assert.ok(readProjection !== undefined, "the bounded read projection was not recorded");
    assert.equal(
      (readProjection.payload as { status?: string }).status,
      "succeeded",
    );

    const target = path.join(fixture.project.root, "review-target.txt");
    assert.equal(fs.readFileSync(target, "utf8"), "alpha\nbeta\n", "no mutation before approval");

    const approved = await fixture.host.command(
      "command.tool.decide",
      {
        toolCallId: writeProposal.toolCallId,
        proposalHash: writeProposal.proposalHash,
        decision: "approve",
        approvalId: null,
        reason: null,
      },
      runId,
    );
    assert.equal(approved.ok, true, JSON.stringify(approved));
    assert.equal(
      fs.readFileSync(target, "utf8"),
      "alpha\nbeta\n",
      "decide alone must never mutate",
    );

    const executed = await fixture.host.command(
      "command.tool.execute",
      { toolCallId: writeProposal.toolCallId, proposalHash: writeProposal.proposalHash },
      runId,
    );
    assert.equal(executed.ok, true, JSON.stringify(executed));
    assert.equal(
      (executed as { ok: true; result: { status: string } }).result.status,
      "succeeded",
    );
    assert.equal(fs.readFileSync(target, "utf8"), "alpha\nBETA\ngamma\n");

    const completed = await waitFor(async () => {
      const events = fixture.host.snapshot().events;
      return events.some(event => event.type === "run.completed" && event.runId === runId)
        ? events
        : null;
    }, 30_000);
    assert.notEqual(completed, null, "the driver did not complete the run");
    const events = fixture.host.snapshot().events;
    const runEvents = events.filter(event => event.runId === runId);
    assert.equal(runEvents.filter(event => event.type === "run.completed").length, 1);
    assert.equal(
      runEvents.filter(
        event =>
          event.type === "tool.started" &&
          (event.payload as { toolCallId?: string }).toolCallId === writeProposal.toolCallId,
      ).length,
      1,
    );
    assert.equal(
      runEvents.filter(
        event =>
          event.type === "tool.finished" &&
          (event.payload as { toolCallId?: string }).toolCallId === writeProposal.toolCallId,
      ).length,
      1,
    );
    assert.equal(
      runEvents.filter(event => event.type === "tool.result_projected").length,
      2,
      "read and write both have a bounded projection",
    );
    const providerMessages = runEvents.filter(
      event => event.type === "provider.message_completed",
    );
    assert.equal(providerMessages.length, 3);
    const finalMessage = providerMessages[providerMessages.length - 1];
    assert.equal((finalMessage?.payload as { finishReason?: string }).finishReason, "stop");
    assert.equal(
      (finalMessage?.payload as { text?: string }).text,
      "Updated the review target.",
    );

    assert.ok(frames.length > 0, "no ephemeral stream frames reached the shell");
    for (const frame of frames) {
      assert.equal(frame.durable, false);
      assert.equal("seq" in frame, false, "a stream frame must not carry a durable seq");
      assert.equal(frame.runId, runId);
    }
    assert.ok(frames.some(frame => frame.type === "provider.delta"));
    assert.ok(frames.some(frame => frame.type === "provider.tool_call"));
    assert.ok(
      frames.some(
        frame =>
          frame.type === "provider.delta" &&
          (frame.payload as { text?: string }).text === "Reading ",
      ),
    );

    const info = fixture.host.runtimeInfo();
    assert.equal(info.provider.configured, true);
    const sidecarPid = connection.pid;
    assert.ok(sidecarPid !== null);
    assert.ok(
      info.events.every(event => event.writerPid === sidecarPid),
      "a durable row in the product loop was not written by the sidecar",
    );
  } finally {
    await fixture.cleanup();
  }
});

test("real sidecar: a provider turn cancelled mid-stream emits one run.cancelled and never run.completed", async () => {
  const fixture = makeFixture({
    compositionPath: e2eCompositionPath,
    provider: e2eProvider,
    files: { "review-target.txt": "alpha\nbeta\n" },
  });
  const frames: StreamFrame[] = [];
  fixture.host.addListener({
    onEvent: () => undefined,
    onStream: frame => frames.push(frame),
    onConnection: () => undefined,
  });
  try {
    await fixture.host.start();
    const started = await fixture.host.command(
      "command.task.start",
      { objective: "cancel provider turn", message: "[cancel-provider-turn] stream" },
      null,
    );
    assert.equal(started.ok, true, JSON.stringify(started));
    const runId = (started as { ok: true; result: { runId: string } }).result.runId;

    const streaming = await waitFor(async () => {
      const events = fixture.host.snapshot().events;
      const providerStarted = events.some(
        event => event.type === "provider.started" && event.runId === runId,
      );
      const delta = frames.some(
        frame => frame.runId === runId && frame.type === "provider.delta",
      );
      return providerStarted && delta ? true : null;
    }, 20_000);
    assert.notEqual(streaming, null, "the provider turn did not start streaming");

    const cancelled = await fixture.host.command(
      "command.run.cancel",
      { reason: "test cancel during provider turn" },
      runId,
    );
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    const terminal = await waitFor(async () => {
      const events = fixture.host.snapshot().events;
      return events.some(event => event.type === "run.cancelled" && event.runId === runId)
        ? events
        : null;
    }, 20_000);
    assert.notEqual(terminal, null, "no run.cancelled row");
    await pause(500);
    const events = fixture.host.snapshot().events.filter(event => event.runId === runId);
    assert.equal(events.filter(event => event.type === "run.cancelled").length, 1);
    assert.equal(events.filter(event => event.type === "run.completed").length, 0);
    assert.equal(events.filter(event => event.type === "tool.proposed").length, 0);
    assert.equal(fixture.host.snapshot().currentRun?.phase, "cancelled");
  } finally {
    await fixture.cleanup();
  }
});

test("real sidecar: denying a provider write never executes or completes the run", async () => {
  const fixture = makeFixture({
    compositionPath: e2eCompositionPath,
    provider: e2eProvider,
    files: { "review-target.txt": "alpha\nbeta\n" },
  });
  try {
    await fixture.host.start();
    const started = await fixture.host.command(
      "command.task.start",
      { objective: "deny write", message: "update review-target.txt" },
      null,
    );
    assert.equal(started.ok, true, JSON.stringify(started));
    const runId = (started as { ok: true; result: { runId: string } }).result.runId;
    const proposal = await waitFor(async () => {
      const event = fixture.host
        .snapshot()
        .events.find(
          candidate =>
            candidate.type === "tool.proposed" &&
            candidate.runId === runId &&
            (candidate.payload as { toolName?: string }).toolName === "write",
        );
      if (event === undefined) return null;
      const payload = event.payload as { toolCallId?: unknown; proposalHash?: unknown };
      if (
        typeof payload.toolCallId !== "string" ||
        typeof payload.proposalHash !== "string"
      ) {
        return null;
      }
      return { toolCallId: payload.toolCallId, proposalHash: payload.proposalHash };
    }, 30_000);
    assert.notEqual(proposal, null);
    if (proposal === null) return;
    const denied = await fixture.host.command(
      "command.tool.decide",
      {
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "deny",
        approvalId: null,
        reason: "not wanted",
      },
      runId,
    );
    assert.equal(denied.ok, true, JSON.stringify(denied));
    await pause(400);
    const events = fixture.host.snapshot().events.filter(event => event.runId === runId);
    assert.equal(
      events.filter(
        event =>
          event.type === "tool.denied" &&
          (event.payload as { toolCallId?: string }).toolCallId === proposal.toolCallId,
      ).length,
      1,
    );
    assert.equal(
      events.some(
        event =>
          event.type === "tool.started" &&
          (event.payload as { toolCallId?: string }).toolCallId === proposal.toolCallId,
      ),
      false,
      "a denied proposal must never execute",
    );
    assert.equal(events.some(event => event.type === "run.completed"), false);
    assert.equal(
      fs.readFileSync(path.join(fixture.project.root, "review-target.txt"), "utf8"),
      "alpha\nbeta\n",
    );
    assert.equal(fixture.host.snapshot().currentRun?.phase, "running");
  } finally {
    await fixture.cleanup();
  }
});

test("real sidecar: HTTP provider resolves SecretRef from the test keychain adapter with no secret in argv or Canon", async () => {
  const secret = ["sk", "real", "sidecar", crypto.randomUUID().replace(/-/g, "")].join("-");
  const handle = `provider-${crypto.createHash("sha256").update(handleSource()).digest("hex").slice(0, 32)}`;
  const keychainDir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-keychain-"));
  const keychainFile = path.join(keychainDir, "keychain.json");
  fs.writeFileSync(
    keychainFile,
    `${JSON.stringify(
      {
        version: 1,
        entries: [
          { service: "violette.ade.provider", account: handle, secret },
        ],
      },
      undefined,
      2,
    )}\n`,
    "utf8",
  );
  const previousHooks = process.env.VIOLETTE_TEST_HOOKS;
  const previousFile = process.env.VIOLETTE_TEST_KEYCHAIN_FILE;
  process.env.VIOLETTE_TEST_HOOKS = "1";
  process.env.VIOLETTE_TEST_KEYCHAIN_FILE = keychainFile;

  const NL = String.fromCharCode(10);
  const SEP = NL + NL;
  let requests = 0;
  const authorizations: string[] = [];
  const server = createServer((req, res) => {
    requests += 1;
    const auth = req.headers.authorization;
    authorizations.push(typeof auth === "string" ? auth : "");
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", chunk => {
      raw += chunk;
    });
    req.on("end", () => {
      let body: { messages?: Array<{ role?: string; content?: string }> } = {};
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        // reported by the test assertion below
      }
      void body;
      const send = (payload: unknown): void => {
        res.write("data: " + JSON.stringify(payload) + SEP);
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (requests === 1) {
        send({ choices: [{ index: 0, delta: { content: "Reading " } }] });
        send({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "http-read",
                    function: { name: "read", arguments: JSON.stringify({ path: "review-target.txt" }) },
                  },
                ],
              },
            },
          ],
        });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
        res.end();
        return;
      }
      if (requests === 2) {
        const baseContentHash = crypto
          .createHash("sha256")
          .update(Buffer.from("alpha\nbeta\n", "utf8"))
          .digest("hex");
        send({ choices: [{ index: 0, delta: { content: "Updating " } }] });
        send({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "http-write",
                    function: {
                      name: "write",
                      arguments: JSON.stringify({
                        path: "review-target.txt",
                        content: "alpha\nBETA\ngamma\n",
                        baseContentHash,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
        res.end();
        return;
      }
      send({ choices: [{ index: 0, delta: { content: "Updated " } }] });
      send({ choices: [{ index: 0, delta: { content: "the review target." } }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const provider: RuntimeProviderConfig = {
    providerId: "openai-compatible",
    model: "mock-model",
    transport: "http",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    credential: { kind: "secret-ref", handle },
    maxOutputBytes: 65_536,
    networkEnabled: true,
    allowLoopbackHttp: true,
    timeoutMs: 15_000,
  };
  const fixture = makeFixture({
    compositionPath,
    provider,
    files: { "review-target.txt": "alpha\nbeta\n" },
  });
  try {
    const spec = createSidecarLaunchSpec({
      sidecarPath,
      compositionPath,
      storageRoot: path.join(fixture.dir, "state", "projects", "p"),
      canonDir: path.join(fixture.dir, "state", "projects", "p", "canon"),
      blobDir: path.join(fixture.dir, "state", "projects", "p", "blobs"),
      projectRoot: fixture.project.root,
      projectId: fixture.project.projectId,
      taskId: "main",
      branchId: "main",
      provider,
    });
    const serializedSpec = JSON.stringify({ args: spec.args, env: spec.env });
    assert.equal(serializedSpec.includes(secret), false, "the secret must not enter argv or env");
    assert.equal(spec.args.join(" ").includes("secret-ref"), true);
    assert.equal(spec.args.join(" ").includes(handle), true);

    await fixture.host.start();
    assert.equal(fixture.host.connectionInfo.status, "ready", fixture.host.connectionInfo.lastError ?? "");
    assert.equal(fixture.host.connectionInfo.provider.configured, true);
    assert.equal(fixture.host.connectionInfo.provider.transport, "http");
    assert.equal(fixture.host.connectionInfo.provider.providerId, "openai-compatible");

    const started = await fixture.host.command(
      "command.task.start",
      { objective: "update target", message: "update review-target.txt" },
      null,
    );
    assert.equal(started.ok, true, JSON.stringify(started));
    const runId = (started as { ok: true; result: { runId: string } }).result.runId;
    const proposal = await waitFor(async () => {
      const event = fixture.host
        .snapshot()
        .events.find(
          candidate =>
            candidate.type === "tool.proposed" &&
            candidate.runId === runId &&
            (candidate.payload as { toolName?: string }).toolName === "write",
        );
      if (event === undefined) return null;
      const payload = event.payload as { toolCallId?: unknown; proposalHash?: unknown };
      if (typeof payload.toolCallId !== "string" || typeof payload.proposalHash !== "string") {
        return null;
      }
      return { toolCallId: payload.toolCallId, proposalHash: payload.proposalHash };
    }, 20_000);
    assert.notEqual(proposal, null, "the HTTP provider did not reach a write proposal");
    if (proposal === null) return;

    const approved = await fixture.host.command(
      "command.tool.decide",
      {
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
        approvalId: null,
        reason: null,
      },
      runId,
    );
    assert.equal(approved.ok, true, JSON.stringify(approved));
    const executed = await fixture.host.command(
      "command.tool.execute",
      { toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash },
      runId,
    );
    assert.equal(executed.ok, true, JSON.stringify(executed));
    const completed = await waitFor(async () => {
      const events = fixture.host.snapshot().events;
      return events.some(event => event.type === "run.completed" && event.runId === runId)
        ? events
        : null;
    }, 20_000);
    assert.notEqual(completed, null, "the HTTP-provider run did not complete");
    assert.equal(
      fs.readFileSync(path.join(fixture.project.root, "review-target.txt"), "utf8"),
      "alpha\nBETA\ngamma\n",
    );
    assert.equal(requests >= 3, true);
    assert.equal(
      authorizations.every(value => value === `Bearer ${secret}`),
      true,
      "the secret must only appear in the outbound Authorization header",
    );
    const serializedEvents = JSON.stringify(fixture.host.snapshot().events);
    assert.equal(serializedEvents.includes(secret), false);
    const canon = fs.readFileSync(fixture.host.canonPath ?? "", "utf8");
    assert.equal(canon.includes(secret), false, "secret leaked into Canon");
    assert.equal(JSON.stringify(fixture.host.runtimeInfo()).includes(secret), false);
    assert.equal(fixture.host.connectionInfo.stderrTail.join("\n").includes(secret), false);
  } finally {
    await fixture.cleanup();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (previousHooks === undefined) delete process.env.VIOLETTE_TEST_HOOKS;
    else process.env.VIOLETTE_TEST_HOOKS = previousHooks;
    if (previousFile === undefined) delete process.env.VIOLETTE_TEST_KEYCHAIN_FILE;
    else process.env.VIOLETTE_TEST_KEYCHAIN_FILE = previousFile;
    fs.rmSync(keychainDir, { recursive: true, force: true });
  }
});

function handleSource(): string {
  return "openai-compatible\nhttp://127.0.0.1/v1\nmock-model";
}
