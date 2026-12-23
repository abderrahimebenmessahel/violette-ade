import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "@violette/contracts";
import {
  ExecutionGateway,
  FileBlobStore,
  classifyHashEvidence,
  cleanupTempForNotApplied,
  collectReconciliationEvidence,
  hashEvidenceDecision,
  type RecoverableMutation,
  type ToolExecutionHost,
} from "../src/index.ts";
import {
  SimulatedCrash,
  TestHost,
  approvalFor,
  crashAt,
  createFixture,
  executeProposal,
  makeProposal,
  makeScope,
  makeWorkspace,
  readProjectFile,
  writeProjectFile,
} from "./helpers/fixture.ts";

function mutationFromStarted(
  started: {
    toolCallId: string;
    targetPath: string;
    baseContentHash: string | null;
    plannedPostContentHash: string | null;
    preImageRef: string | null;
    tempFileName: string | null;
  },
): RecoverableMutation {
  return {
    toolCallId: started.toolCallId,
    targetPath: started.targetPath,
    baseContentHash: started.baseContentHash,
    plannedPostContentHash: started.plannedPostContentHash,
    preImageRef: started.preImageRef,
    tempFileName: started.tempFileName,
  };
}

test("a crash before tool.started leaves no durable start and no side effect", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "safe.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: crashAt("before_started_persist"),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "safe.txt", content: "mutated\n", baseContentHash: baseHash },
  });
  await assert.rejects(executeProposal(fixture, proposal), SimulatedCrash);

  assert.equal(fixture.host.started.length, 0);
  assert.equal(fixture.host.finished.length, 0);
  assert.equal(await readProjectFile(workspace, "safe.txt"), "base\n");
  assert.equal(await fixture.gateway.mutator.tempPresent("safe.txt", proposal.toolCallId), false);
});

test("a crash after tool.started but before mutation reconciles not_applied from base evidence", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: crashAt("after_started_persist"),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: baseHash },
  });
  await assert.rejects(executeProposal(fixture, proposal), SimulatedCrash);

  assert.equal(fixture.host.started.length, 1);
  assert.equal(fixture.host.finished.length, 0);
  assert.equal(await readProjectFile(workspace, "doc.txt"), "base\n");

  const started = fixture.host.started[0];
  assert.ok(started !== undefined);
  const evidence = await collectReconciliationEvidence(
    fixture.gateway.mutator,
    mutationFromStarted(started),
  );
  assert.equal(evidence.observedContentHash, baseHash);
  assert.equal(evidence.tempPresent, false);
  assert.equal(classifyHashEvidence(evidence), "not_applied");
  const decision = hashEvidenceDecision(evidence);
  assert.deepEqual(decision, {
    mode: "hash_evidence",
    resolution: "not_applied",
    decidedBy: "runtime",
    decisionId: null,
  });
});

test("a crash after the temp fsync leaves a temp file; not_applied cleanup removes it", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: crashAt("after_temp_fsynced"),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: baseHash },
  });
  await assert.rejects(executeProposal(fixture, proposal), SimulatedCrash);

  assert.equal(fixture.host.started.length, 1);
  assert.equal(await readProjectFile(workspace, "doc.txt"), "base\n");
  assert.equal(await fixture.gateway.mutator.tempPresent("doc.txt", proposal.toolCallId), true);

  const started = fixture.host.started[0];
  assert.ok(started !== undefined);
  const evidence = await collectReconciliationEvidence(
    fixture.gateway.mutator,
    mutationFromStarted(started),
  );
  assert.equal(classifyHashEvidence(evidence), "not_applied");
  assert.equal(evidence.tempPresent, true);

  await cleanupTempForNotApplied(
    fixture.gateway.mutator,
    "doc.txt",
    proposal.toolCallId,
    "not_applied",
  );
  assert.equal(await fixture.gateway.mutator.tempPresent("doc.txt", proposal.toolCallId), false);
  assert.equal(await readProjectFile(workspace, "doc.txt"), "base\n");
});

test("a crash after the rename reconciles applied and never rewrites the file", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "before\n");
  const baseHash = sha256Hex(Buffer.from("before\n", "utf8"));
  const next = "after\n";

  const fixture = await createFixture({ workspace, hooks: crashAt("after_rename") });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: next, baseContentHash: baseHash },
  });
  await assert.rejects(executeProposal(fixture, proposal), SimulatedCrash);

  assert.equal(fixture.host.started.length, 1);
  assert.equal(fixture.host.finished.length, 0);
  assert.equal(await readProjectFile(workspace, "doc.txt"), next);
  assert.equal(await fixture.gateway.mutator.tempPresent("doc.txt", proposal.toolCallId), false);

  const started = fixture.host.started[0];
  assert.ok(started !== undefined);
  const evidence = await collectReconciliationEvidence(
    fixture.gateway.mutator,
    mutationFromStarted(started),
  );
  assert.equal(evidence.observedContentHash, sha256Hex(Buffer.from(next, "utf8")));
  assert.equal(classifyHashEvidence(evidence), "applied");
});

test("ambiguous evidence never decides: a third-party change stays unknown", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({ workspace, hooks: crashAt("after_rename") });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "planned\n", baseContentHash: baseHash },
  });
  await assert.rejects(executeProposal(fixture, proposal), SimulatedCrash);
  await writeProjectFile(workspace, "doc.txt", "third party\n");

  const started = fixture.host.started[0];
  assert.ok(started !== undefined);
  const evidence = await collectReconciliationEvidence(
    fixture.gateway.mutator,
    mutationFromStarted(started),
  );
  assert.equal(classifyHashEvidence(evidence), "ambiguous");
  assert.equal(hashEvidenceDecision(evidence), null);
});

test("a host persistStarted failure propagates before any mutation attempt", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const blobs = new FileBlobStore({ directory: workspace.blobDir });
  await blobs.init();
  const failingHost: ToolExecutionHost = {
    persistStarted: async () => {
      throw new Error("durable append failed");
    },
    persistFinished: async () => undefined,
  };
  const gateway = new ExecutionGateway({
    projectRoot: workspace.projectRoot,
    blobs,
    host: failingHost,
  });
  const scope = makeScope();
  const proposal = makeProposal({
    scope,
    toolName: "write",
    args: { path: "doc.txt", content: "next\n", baseContentHash: baseHash },
  });
  await assert.rejects(
    gateway.execute({
      scope: { ...scope, commandId: "cmd-host-fail" },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: approvalFor(proposal, "user"),
    }),
    /durable append failed/,
  );
  assert.equal(await readProjectFile(workspace, "doc.txt"), "base\n");
  assert.equal(
    await gateway.mutator.tempPresent("doc.txt", proposal.toolCallId),
    false,
  );
});

test("a crashed read has a durable start but no external side effect", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "readme.txt", "hello\n");

  const blobs = new FileBlobStore({ directory: workspace.blobDir });
  await blobs.init();
  const logHost = new TestHost(workspace.logPath);
  const crashingHost: ToolExecutionHost = {
    persistStarted: async (payload, scope) => {
      await logHost.persistStarted(payload, scope);
      throw new SimulatedCrash("after_started_persist");
    },
    persistFinished: async (payload, scope) => logHost.persistFinished(payload, scope),
  };
  const gateway = new ExecutionGateway({
    projectRoot: workspace.projectRoot,
    blobs,
    host: crashingHost,
  });
  const scope = makeScope();
  const proposal = makeProposal({
    scope,
    toolName: "read",
    args: { path: "readme.txt" },
  });

  await assert.rejects(
    gateway.execute({
      scope: { ...scope, commandId: "cmd-read-crash" },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: approvalFor(proposal, "policy"),
    }),
    SimulatedCrash,
  );

  assert.equal(logHost.started.length, 1);
  assert.equal(logHost.finished.length, 0);
  const started = logHost.started[0];
  assert.ok(started !== undefined);
  assert.equal(started.toolName, "read");
  assert.equal(started.plannedPostContentHash, null);
  assert.equal(started.tempFileName, null);
  assert.equal(await readProjectFile(workspace, "readme.txt"), "hello\n");
});

// ---------------------------------------------------------------- real crash

const workerPath = join(dirname(fileURLToPath(import.meta.url)), "helpers", "crash-worker.js");

interface WorkerResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

function runCrashWorker(input: unknown): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath, JSON.stringify(input)], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`crash worker timed out: ${stderr}`));
    }, 20_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
}

async function realCrashScenario(
  t: { after: (fn: () => Promise<void>) => void },
  boundary: "before_started_persist" | "after_started_persist" | "after_rename",
): Promise<{
  workspace: Awaited<ReturnType<typeof makeWorkspace>>;
  log: Awaited<ReturnType<TestHost["readLog"]>>;
  result: WorkerResult;
  base: string;
  next: string;
}> {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  const base = "child base\n";
  const next = "child next\n";
  await writeProjectFile(workspace, "child.txt", base);
  const scope = makeScope({
    commandId: "11111111-1111-4111-8111-111111111111",
    projectId: "project-real-crash",
    taskId: "task-real-crash",
    runId: "run-real-crash",
  });
  const result = await runCrashWorker({
    projectRoot: workspace.projectRoot,
    blobDir: workspace.blobDir,
    logPath: workspace.logPath,
    scope,
    proposal: {
      toolCallId: "22222222-2222-4222-8222-222222222222",
      toolName: "write",
      args: {
        path: "child.txt",
        content: next,
        baseContentHash: sha256Hex(Buffer.from(base, "utf8")),
      },
    },
    crashBoundary: boundary,
  });
  assert.notEqual(result.code, 0, `worker must die abnormally: ${result.stderr}`);
  const log = await new TestHost(workspace.logPath).readLog();
  return { workspace, log, result, base, next };
}

test("real process kill before tool.started: no durable start, original bytes", async (t) => {
  const { workspace, log } = await realCrashScenario(t, "before_started_persist");
  assert.equal(log.length, 0);
  assert.equal(await readProjectFile(workspace, "child.txt"), "child base\n");
});

test("real process kill after tool.started: hash evidence reconciles not_applied", async (t) => {
  const { workspace, log } = await realCrashScenario(t, "after_started_persist");
  const startedEvents = log.filter((entry) => entry.type === "tool.started");
  assert.equal(startedEvents.length, 1);
  const started = startedEvents[0]?.payload as ReturnType<typeof mutationFromStarted>;
  const fixture = await createFixture({ workspace });
  const evidence = await collectReconciliationEvidence(
    fixture.gateway.mutator,
    mutationFromStarted(started),
  );
  assert.equal(classifyHashEvidence(evidence), "not_applied");
  assert.equal(
    await readProjectFile(workspace, "child.txt"),
    "child base\n",
  );
});

test("real process kill after rename: hash evidence reconciles applied", async (t) => {
  const { workspace, log } = await realCrashScenario(t, "after_rename");
  const startedEvents = log.filter((entry) => entry.type === "tool.started");
  assert.equal(startedEvents.length, 1);
  const started = startedEvents[0]?.payload as ReturnType<typeof mutationFromStarted>;
  const fixture = await createFixture({ workspace });
  const evidence = await collectReconciliationEvidence(
    fixture.gateway.mutator,
    mutationFromStarted(started),
  );
  assert.equal(classifyHashEvidence(evidence), "applied");
  assert.equal(await readProjectFile(workspace, "child.txt"), "child next\n");
});
