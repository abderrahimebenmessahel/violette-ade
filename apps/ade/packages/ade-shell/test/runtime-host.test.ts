import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AdeRuntimeHost } from "../src/node/runtime/host";

const sidecar = path.resolve(process.cwd(), "test-runtime", "novaade-test-runtime.cjs");

function project(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "novaade-host-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "greeter.ts"), "export const greeting = 'hello';\n", "utf8");
  return root;
}

function hostFor(root: string): AdeRuntimeHost {
  return new AdeRuntimeHost({
    project: {
      root,
      projectId: "test-project",
      taskId: "main",
      branchId: "main",
      displayName: "test-project",
    },
    sidecarPath: sidecar,
    stateDir: path.join(root, ".state"),
    restartDelayMs: 150,
    maxRestartDelayMs: 1000,
    maxRestartAttempts: 20,
  });
}

async function waitFor<T>(description: string, read: () => T | null | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function startRun(host: AdeRuntimeHost, message: string): Promise<void> {
  const outcome = await host.command("command.task.start", { objective: message, message }, null);
  assert.equal(outcome.ok, true, outcome.ok ? "" : `${outcome.error.code}: ${outcome.error.message}`);
}

async function approveAndExecute(host: AdeRuntimeHost): Promise<void> {
  const approval = await waitFor("pending approval", () => host.snapshot().pendingApprovals[0]);
  const runId = host.snapshot().currentRunId;
  assert.ok(runId !== null);
  const decided = await host.command(
    "command.tool.decide",
    {
      toolCallId: approval.toolCallId,
      proposalHash: approval.proposalHash,
      decision: "approve",
      approvalId: null,
      reason: null,
    },
    runId,
  );
  assert.equal(decided.ok, true, decided.ok ? "" : `${decided.error.code}: ${decided.error.message}`);
  const executed = await host.command(
    "command.tool.execute",
    { toolCallId: approval.toolCallId, proposalHash: approval.proposalHash },
    runId,
  );
  assert.equal(executed.ok, true, executed.ok ? "" : `${executed.error.code}: ${executed.error.message}`);
}

test("host starts the test sidecar and completes a write with a review artifact", { timeout: 60_000 }, async () => {
  const root = project();
  const host = hostFor(root);
  try {
    await host.start();
    assert.equal(host.connectionInfo.status, "ready");
    assert.equal(host.connectionInfo.contractVersion, "2.0.0");
    assert.equal(host.connectionInfo.protocolVersion, "2.0");

    await startRun(host, "[write] update the greeting");
    await approveAndExecute(host);
    const snapshot = await waitFor("completed run", () => {
      const current = host.snapshot().currentRun;
      return current?.phase === "completed" ? host.snapshot() : undefined;
    });
    const tool = Object.values(snapshot.tools)[0];
    assert.equal(tool?.phase, "succeeded");
    assert.equal(tool?.directorySync, "unsupported_platform");
    assert.match(fs.readFileSync(path.join(root, "src", "greeter.ts"), "utf8"), /greetingUpdated/);

    const reviewFile = path.join(root, ".novaade-test-review", `${tool?.toolCallId}.json`);
    assert.equal(fs.existsSync(reviewFile), true);
    const review = JSON.parse(fs.readFileSync(reviewFile, "utf8"));
    assert.match(review.before.text, /greeting = 'hello'/);
    assert.match(review.after.text, /greetingUpdated/);
    assert.equal(snapshot.runs.length, 1);
  } finally {
    await host.stop();
  }
});

test("cancellation produces exactly one terminal event and no duplicate", { timeout: 60_000 }, async () => {
  const root = project();
  const host = hostFor(root);
  try {
    await host.start();
    await startRun(host, "[cancel] wait for Stop");
    await waitFor("provider turn", () =>
      host.snapshot().events.some(event => event.type === "provider.started"),
    );
    const runId = host.snapshot().currentRunId;
    assert.ok(runId !== null);
    const cancelled = await host.command("command.run.cancel", { reason: "test" }, runId);
    assert.equal(cancelled.ok, true);
    const snapshot = await waitFor("cancelled run", () => {
      const current = host.snapshot().currentRun;
      return current?.phase === "cancelled" ? host.snapshot() : undefined;
    });
    const terminal = snapshot.events.filter(
      event =>
        event.runId === runId &&
        (event.type === "run.completed" ||
          event.type === "run.cancelled" ||
          event.type === "run.failed"),
    );
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.type, "run.cancelled");
  } finally {
    await host.stop();
  }
});

test("two concurrent approvals produce one typed loser and one mutation", { timeout: 60_000 }, async () => {
  const root = project();
  const host = hostFor(root);
  try {
    await host.start();
    await startRun(host, "[race] update the greeting");
    const approval = await waitFor("pending approval", () => host.snapshot().pendingApprovals[0]);
    const runId = host.snapshot().currentRunId;
    assert.ok(runId !== null);
    const decide = (): Promise<Awaited<ReturnType<AdeRuntimeHost["command"]>>> =>
      host.command(
        "command.tool.decide",
        {
          toolCallId: approval.toolCallId,
          proposalHash: approval.proposalHash,
          decision: "approve",
          approvalId: null,
          reason: null,
        },
        runId,
      );
    const [left, right] = await Promise.all([decide(), decide()]);
    const outcomes = [left, right];
    assert.equal(outcomes.filter(outcome => outcome.ok).length, 1);
    const loser = outcomes.find(outcome => !outcome.ok);
    assert.equal(loser?.ok, false);
    if (loser?.ok === false) {
      assert.equal(loser.error.code, "TOOL_NOT_APPROVED");
    }
    const executed = await host.command(
      "command.tool.execute",
      { toolCallId: approval.toolCallId, proposalHash: approval.proposalHash },
      runId,
    );
    assert.equal(executed.ok, true);
    const snapshot = await waitFor("completed race run", () => {
      const current = host.snapshot().currentRun;
      return current?.phase === "completed" ? host.snapshot() : undefined;
    });
    const finished = snapshot.events.filter(
      event => event.type === "tool.finished" && event.payload.toolCallId === approval.toolCallId,
    );
    assert.equal(finished.length, 1);
    const content = fs.readFileSync(path.join(root, "src", "greeter.ts"), "utf8");
    assert.equal((content.match(/updated by the test runtime/g) ?? []).length, 1);
  } finally {
    await host.stop();
  }
});

test("unknown outcome blocks, remains task-scoped, and reconciliation unblocks", { timeout: 60_000 }, async () => {
  const root = project();
  const host = hostFor(root);
  try {
    await host.start();
    await startRun(host, "[unknown] update the greeting");
    await approveAndExecute(host);
    let snapshot = await waitFor("unknown outcome", () => {
      const current = host.snapshot().currentRun;
      return current?.phase === "blocked" && host.snapshot().unresolvedOutcomes.length === 1
        ? host.snapshot()
        : undefined;
    });
    const unresolved = snapshot.unresolvedOutcomes[0];
    assert.ok(unresolved !== undefined);
    assert.equal(unresolved.evidence.targetPath, "src/greeter.ts");

    const reconciled = await host.command(
      "command.tool.reconcile",
      {
        toolCallId: unresolved.toolCallId,
        resolution: "applied",
        decisionId: "decision-1",
        note: "verified on disk",
      },
      unresolved.runId,
    );
    assert.equal(reconciled.ok, true);
    snapshot = await waitFor("unblocked run", () => {
      const current = host.snapshot().currentRun;
      return current?.phase === "completed" ? host.snapshot() : undefined;
    });
    assert.equal(snapshot.unresolvedOutcomes.length, 0);
    assert.equal(
      snapshot.events.some(event => event.type === "run.unblocked"),
      true,
    );
    const reconciledEvent = snapshot.events.find(event => event.type === "tool.reconciled");
    assert.equal(reconciledEvent?.payload.decidedBy, "user");
  } finally {
    await host.stop();
  }
});

test("stale base is rejected before mutation and the external bytes survive", { timeout: 60_000 }, async () => {
  const root = project();
  const host = hostFor(root);
  try {
    await host.start();
    await startRun(host, "[stale] update the greeting");
    await approveAndExecute(host);
    const snapshot = await waitFor("stale failure", () => {
      const tool = Object.values(host.snapshot().tools)[0];
      return tool?.phase === "failed" ? host.snapshot() : undefined;
    });
    const tool = Object.values(snapshot.tools)[0];
    assert.equal(tool?.error?.code, "STALE_BASE");
    assert.equal(tool?.sideEffectPossible, false);
    assert.equal(fs.readFileSync(path.join(root, "src", "greeter.ts"), "utf8"), "// external change\n");
  } finally {
    await host.stop();
  }
});

test("a wrong proposal hash is typed and leaves the approval pending", { timeout: 60_000 }, async () => {
  const root = project();
  const host = hostFor(root);
  try {
    await host.start();
    await startRun(host, "[write] update the greeting");
    const approval = await waitFor("pending approval", () => host.snapshot().pendingApprovals[0]);
    const runId = host.snapshot().currentRunId;
    assert.ok(runId !== null);
    const outcome = await host.command(
      "command.tool.decide",
      {
        toolCallId: approval.toolCallId,
        proposalHash: "0".repeat(64),
        decision: "approve",
        approvalId: null,
        reason: null,
      },
      runId,
    );
    assert.equal(outcome.ok, false);
    if (outcome.ok === false) assert.equal(outcome.error.code, "APPROVAL_MISMATCH");
    assert.equal(host.snapshot().pendingApprovals.length, 1);
  } finally {
    await host.stop();
  }
});

test("cancelling while an approval is pending makes the run terminal", { timeout: 60_000 }, async () => {
  const root = project();
  const host = hostFor(root);
  try {
    await host.start();
    await startRun(host, "[write] update the greeting");
    const approval = await waitFor("pending approval", () => host.snapshot().pendingApprovals[0]);
    const runId = host.snapshot().currentRunId;
    assert.ok(runId !== null);
    const cancelled = await host.command("command.run.cancel", { reason: "review" }, runId);
    assert.equal(cancelled.ok, true);
    const snapshot = await waitFor("cancelled write", () => {
      const current = host.snapshot().currentRun;
      return current?.phase === "cancelled" ? host.snapshot() : undefined;
    });
    assert.equal(snapshot.pendingApprovals.length, 0);
    const late = await host.command(
      "command.tool.decide",
      {
        toolCallId: approval.toolCallId,
        proposalHash: approval.proposalHash,
        decision: "approve",
        approvalId: null,
        reason: null,
      },
      runId,
    );
    assert.equal(late.ok, false);
    if (late.ok === false) assert.equal(late.error.code, "RUN_TERMINAL");
    assert.equal(
      snapshot.events.filter(
        event =>
          (event.type === "run.cancelled" ||
            event.type === "run.completed" ||
            event.type === "run.failed") &&
          event.runId === runId,
      ).length,
      1,
    );
  } finally {
    await host.stop();
  }
});

test("a missing sidecar fails closed and non-task-start commands require runId", { timeout: 30_000 }, async () => {
  const root = project();
  const host = new AdeRuntimeHost({
    project: {
      root,
      projectId: "test-project",
      taskId: "main",
      branchId: "main",
      displayName: "test-project",
    },
    sidecarPath: path.join(root, "missing-sidecar.js"),
    stateDir: path.join(root, ".state"),
  });
  await assert.rejects(host.start());
  assert.equal(host.connectionInfo.status, "failed");
  const noRun = await host.command("command.run.cancel", { reason: null }, null);
  assert.equal(noRun.ok, false);
  if (noRun.ok === false) assert.equal(noRun.error.code, "INVALID_PARAMS");
  await host.stop();
});

test("a killed sidecar restarts, resumes seq, and emits runtime.restarted", { timeout: 90_000 }, async () => {
  const root = project();
  const host = hostFor(root);
  try {
    await host.start();
    await startRun(host, "hello");
    const completed = await waitFor("completed run", () => {
      const current = host.snapshot().currentRun;
      return current?.phase === "completed" ? host.snapshot() : undefined;
    });
    const before = completed.lastSeq;
    const pid = host.connectionInfo.pid;
    assert.ok(pid !== null);
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGKILL");
    }
    const restarted = await waitFor(
      "runtime restart",
      () => {
        const snapshot = host.snapshot();
        return snapshot.runtime.restarted && host.connectionInfo.status === "ready"
          ? snapshot
          : undefined;
      },
      40_000,
    );
    assert.ok(restarted.lastSeq > before);
    const restartEvent = restarted.events.find(event => event.type === "runtime.restarted");
    assert.ok(restartEvent !== undefined);
    assert.notEqual(restartEvent.payload.runtimeId, null);
    assert.notEqual(host.connectionInfo.pid, pid);
    // Seq is never reused or allocated by the shell.
    assert.equal(host.snapshot().events.every((event, index) => event.seq === index), true);
  } finally {
    await host.stop();
  }
});
