/**
 * Packaged multi-task E2E cases (E2E-MT-01..E2E-MT-04).
 *
 * These drive the designated E2E package through the real Theia backend,
 * Automation API 1.1 (taskId-scoped) and the M2 multi-task E2E hooks. The
 * project root is a real temporary Git repository placed at the E2E root so
 * task worktrees can be created by the host. No test runtime or in-process
 * runtime/model loop is used anywhere: all durable rows come from the real A3
 * sidecars.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AutomationClient,
  AutomationClientError,
  type AutomationEvent,
  type AutomationTaskSummary,
} from "@violette/automation-api";
import {
  CaseNotApplicable,
  CaseNotRun,
  PackagedAppDriver,
  discoverPackagedApp,
  inspectAutomationArtifactMarkers,
  isProcessAlive,
  readStoredCanonRows,
  waitFor,
} from "@violette/verification";
import type { E2EMultiTaskSummary, VerificationCase } from "@violette/verification";

const REQUIREMENT = "MT packaged E2E — designated E2E build, real A1-A4 sidecars, multi-task isolation";

const INITIAL_CONTENT = "alpha\nbeta\ngamma\n";
const UPDATED_CONTENT = "alpha\nBETA\ngamma\n";

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${String(result.status)}): ${result.stderr ?? ""} ${result.stdout ?? ""}`,
    );
  }
  return (result.stdout ?? "").trim();
}

function prepareGitProject(root: string): string {
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "mt-e2e@violette.invalid"]);
  git(root, ["config", "user.name", "MT E2E"]);
  git(root, ["config", "core.autocrlf", "false"]);
  writeFileSync(path.join(root, "README.md"), "initial\n", "utf8");
  writeFileSync(path.join(root, "review-target.txt"), INITIAL_CONTENT, "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "initial"]);
  return git(root, ["rev-parse", "HEAD"]);
}

function normalExecutable(workspaceRoot: string): string | null {
  const declared = process.env["VIOLETTE_NORMAL_APP"];
  if (declared !== undefined && declared.length > 0 && existsSync(declared)) {
    return path.resolve(declared);
  }
  const candidate = path.join(
    workspaceRoot,
    "apps",
    "ade",
    "dist-release2",
    "win-unpacked",
    "Violette ADE.exe",
  );
  return existsSync(candidate) ? candidate : null;
}

async function connectWhenReady(stateDir: string, timeoutMs = 90_000): Promise<AutomationClient> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      return await AutomationClient.connect({ stateDir, connectTimeoutMs: 1_000 });
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("automation endpoint did not become ready");
}

async function captureScreenshot(
  driver: PackagedAppDriver,
  ctx: Parameters<VerificationCase["run"]>[0],
  name: string,
): Promise<void> {
  try {
    const page = await driver.page();
    if (typeof page.screenshot !== "function") return;
    const directory = path.join(ctx.artifactsDir, "e2e-multitask");
    mkdirSync(directory, { recursive: true });
    await page.screenshot({ path: path.join(directory, `${name}.png`) });
  } catch {
    // A screenshot is supplemental evidence; it must not fail a case.
  }
}

async function launchE2e(
  ctx: Parameters<VerificationCase["run"]>[0],
  executable: string,
): Promise<PackagedAppDriver> {
  const e2eRoot = path.join(ctx.tempDir, "e2e-root");
  prepareGitProject(e2eRoot);
  const driver = await PackagedAppDriver.launch({
    executable,
    runDir: ctx.tempDir,
    e2e: true,
    automation: "e2e",
    deterministicProvider: true,
  });
  return driver;
}

async function waitForE2eSurface(driver: PackagedAppDriver, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const page = await driver.page();
    const present = await page
      .evaluate(() => {
        const global = globalThis as unknown as Record<string, unknown>;
        return typeof global["__violetteE2E"] !== "undefined";
      }, undefined)
      .catch(() => false);
    if (present === true) return;
    if (Date.now() >= deadline) {
      throw new Error("packaged application did not install window.__violetteE2E");
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

async function createTaskThroughUi(
  driver: PackagedAppDriver,
  title: string,
): Promise<E2EMultiTaskSummary> {
  const result = await driver.mtCreateTaskViaUi(title);
  assert.equal(
    result.created,
    true,
    `creating task via UI failed: progress=${result.progress} error=${String(result.error)}`,
  );
  assert.equal(result.progress, "ready");
  assert.ok(typeof result.taskId === "string" && result.taskId.length > 0);
  const tasks = await driver.mtListTasks();
  const task = tasks.find(item => item.record.taskId === result.taskId);
  assert.ok(task, `created task ${result.taskId} is not listed`);
  return task;
}

async function createTaskThroughAutomation(
  client: AutomationClient,
  title: string,
): Promise<E2EMultiTaskSummary> {
  const created = await client.createTask({ title });
  assert.equal(created.apiVersion, "1.1");
  // Automation 1.1 returns the flat AutomationTaskSummary (MULTITASK_INTERFACE
  // §4.1); wrap it into the nested UI DTO shape used by the other E2E hooks.
  const task: AutomationTaskSummary = created.task;
  assert.equal(typeof task.taskId, "string");
  assert.ok(task.taskId.length > 0);
  return {
    record: {
      taskId: task.taskId,
      title: task.title,
      state: task.state,
      baseCommit: task.baseCommit,
      branchName: task.branchName,
      worktreePath: task.worktreePath,
      canonBranchId: task.canonBranchId,
      storageDir: task.storageDir,
      createdAt: task.createdAt,
      lastActiveAt: task.lastActiveAt,
      archivedAt: task.archivedAt,
    },
    runtime: {
      slot: task.runtime.slot,
      state: task.runtime.state,
      sidecarPid: task.runtime.sidecarPid,
      headSeq: task.runtime.headSeq,
    },
    conditions: [...task.conditions],
    counts: { ...task.counts },
    metrics: { ...task.metrics },
  };
}

function startRunOutcome(outcome: Awaited<ReturnType<AutomationClient["startTask"]>>): string {
  assert.equal(outcome.ok, true, `startTask failed: ${JSON.stringify(outcome.error)}`);
  const runId =
    typeof outcome.runId === "string"
      ? outcome.runId
      : typeof outcome.result?.["runId"] === "string"
        ? (outcome.result["runId"] as string)
        : "";
  assert.ok(runId.length > 0, `startTask returned no runId: ${JSON.stringify(outcome)}`);
  return runId;
}

async function waitForWriteProposal(
  client: AutomationClient,
  taskId: string,
  runId: string,
  afterSeq = -1,
): Promise<{ toolCallId: string; proposalHash: string; baseContentHash: string | null }> {
  const event = await client.waitForEvent({
    taskId,
    afterSeq,
    timeoutMs: 60_000,
    predicate: event =>
      event.type === "tool.proposed" &&
      event.runId === runId &&
      event.payload["toolName"] === "write",
  });
  const toolCallId = String(event.payload["toolCallId"] ?? "");
  const proposalHash = String(event.payload["proposalHash"] ?? "");
  const baseContentHash =
    typeof event.payload["baseContentHash"] === "string"
      ? (event.payload["baseContentHash"] as string)
      : null;
  assert.ok(toolCallId.length > 0 && proposalHash.length > 0);
  return { toolCallId, proposalHash, baseContentHash };
}

async function listTaskEvents(client: AutomationClient, taskId: string): Promise<AutomationEvent[]> {
  const result = await client.listEvents({ afterSeq: -1, taskId, limit: 1_000 });
  return result.events;
}

function assertTaskEventsIntegrity(events: readonly AutomationEvent[], taskId: string, label: string): void {
  const ids = new Set<string>();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    assert.ok(event, `${label}: missing event at ${index}`);
    assert.equal(event.seq, index, `${label}: seq ${event.seq} at index ${index}`);
    assert.equal(ids.has(event.eventId), false, `${label}: duplicate eventId ${event.eventId}`);
    ids.add(event.eventId);
    assert.ok(
      event.taskId === null || event.taskId === taskId,
      `${label}: foreign taskId ${String(event.taskId)}`,
    );
    assert.equal(event.canonRef.branchId, taskId, `${label}: canonRef branch mismatch`);
    // The app negotiates LATEST_CONTRACT_VERSION (2.1.0) and creates 2.1.0
    // runs; runtime-scoped rows (runtime.*/canon.*) remain 2.0.0-schema rows.
    const runtimeScoped =
      event.type.startsWith("runtime.") || event.type.startsWith("canon.");
    assert.equal(
      event.schemaVersion,
      runtimeScoped ? "2.0.0" : "2.1.0",
      `${label}: ${event.type} carries the expected contract version`,
    );
  }
}

function canonPathFor(task: E2EMultiTaskSummary): string {
  return path.join(task.record.storageDir, "canon", `${encodeURIComponent(task.record.canonBranchId)}.branch`);
}

function withPackaged(
  ctx: Parameters<VerificationCase["run"]>[0],
  caseId: string,
  run: (driver: PackagedAppDriver, executable: string) => Promise<void>,
): Promise<void> {
  return (async () => {
    if (process.platform !== "win32") {
      throw new CaseNotApplicable(`packaged Windows E2E is not applicable on ${process.platform}`);
    }
    const discovery = discoverPackagedApp({
      workspaceRoot: ctx.workspaceRoot,
      composition: ctx.composition,
    });
    if (discovery.app === null) throw new CaseNotRun(discovery.reason);
    const driver = await launchE2e(ctx, discovery.app.executable);
    try {
      await waitForE2eSurface(driver);
      await driver.call<{ ready: boolean }>("ready");
      await run(driver, discovery.app.executable);
    } catch (error) {
      await captureScreenshot(driver, ctx, `${caseId}-failure`);
      throw error;
    } finally {
      await driver.close().catch(() => undefined);
    }
  })();
}

export const packagedMultitaskCases: VerificationCase[] = [
  {
    id: "E2E-MT-01",
    title: "Packaged multi-task: two tasks, switching/background, same-path edits, approval binding",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["M1", "M2", "M3"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E requires a real composition");
      await withPackaged(ctx, "E2E-MT-01", async driver => {
        const client = await connectWhenReady(driver.stateDirectory);
        try {
          // Fail closed with a clear message if the backend is still the
          // legacy single-task shape (server wiring missing).
          const state0 = await driver.mtState();
          assert.equal(Array.isArray(state0.tasks), true, "multi-task shell state must expose tasks");
          assert.equal(state0.tasks.length, 0, "a fresh project starts with no tasks");

          // Create both tasks through the UI create dialog; Automation 1.1 drives
          // the task-scoped runs/approvals below.
          const taskA = await createTaskThroughUi(driver, "Packaged Task A");
          const taskB = await createTaskThroughUi(driver, "Packaged Task B");
          const idA = taskA.record.taskId;
          const idB = taskB.record.taskId;
          assert.match(idA, /^task-[0-9a-f]{16}$/);
          assert.match(idB, /^task-[0-9a-f]{16}$/);
          assert.notEqual(idA, idB);
          assert.match(taskA.record.branchName, /^violette\/task-[0-9a-f]{16}$/);
          assert.equal(taskA.record.canonBranchId, idA);
          assert.equal(taskB.record.canonBranchId, idB);
          assert.notEqual(taskA.record.worktreePath, taskB.record.worktreePath);
          assert.equal(existsSync(taskA.record.worktreePath), true);
          assert.equal(existsSync(taskB.record.worktreePath), true);
          assert.equal(
            path.resolve(taskA.record.worktreePath).toLowerCase().startsWith(
              `${path.resolve(driver.rootDirectory).toLowerCase()}${path.sep}`,
            ),
            false,
            "task A worktree is outside the project root",
          );
          assert.equal(
            git(taskA.record.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]),
            taskA.record.branchName,
          );
          assert.equal(
            git(taskB.record.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]),
            taskB.record.branchName,
          );
          const targetA = path.join(taskA.record.worktreePath, "review-target.txt");
          const targetB = path.join(taskB.record.worktreePath, "review-target.txt");
          assert.equal(readFileSync(targetA, "utf8"), INITIAL_CONTENT);
          assert.equal(readFileSync(targetB, "utf8"), INITIAL_CONTENT);

          // Select A via the UI, start A, then switch to B before A completes.
          const selectedA = await driver.mtSelectTaskViaUi(idA);
          assert.equal(selectedA.selected, true);
          const startA = await client.startTask({
            taskId: idA,
            message: "Update review-target.txt from its current content",
            objective: "packaged multi-task A",
          });
          const runA = startRunOutcome(startA);
          const proposalA = await waitForWriteProposal(client, idA, runA, -1);
          assert.equal(readFileSync(targetA, "utf8"), INITIAL_CONTENT);

          const selectedB = await driver.mtSelectTaskViaUi(idB);
          assert.equal(selectedB.selected, true);
          const stateAfterSwitch = await driver.mtState();
          assert.equal(stateAfterSwitch.selectedTaskId, idB);
          const summaryABackground = stateAfterSwitch.tasks.find(item => item.record.taskId === idA);
          assert.ok(summaryABackground, "A remains in the sidebar while B is selected");
          assert.equal(summaryABackground.counts.pendingApprovalCount, 1, "A remains awaiting approval while backgrounded");
          const processesA = await client.getRuntimeProcesses({ taskId: idA });
          assert.ok((processesA.sidecar.pid ?? 0) > 0, "A sidecar stays live in the background");
          assert.equal(isProcessAlive(processesA.sidecar.pid ?? 0), true);

          // Run B too; both tasks have active runs.
          const startB = await client.startTask({
            taskId: idB,
            message: "Update review-target.txt from its current content",
            objective: "packaged multi-task B",
          });
          const runB = startRunOutcome(startB);
          assert.notEqual(runA, runB);
          const proposalB = await waitForWriteProposal(client, idB, runB, -1);
          const processesB = await client.getRuntimeProcesses({ taskId: idB });
          assert.ok((processesB.sidecar.pid ?? 0) > 0);
          assert.notEqual(processesA.sidecar.pid, processesB.sidecar.pid, "one sidecar process per task");

          // Approval binding: cross-task and stale decisions never apply.
          const crossDecision = await client.decideTool({
            taskId: idB,
            toolCallId: proposalA.toolCallId,
            proposalHash: proposalA.proposalHash,
            decision: "approve",
          });
          assert.equal(crossDecision.ok, false, "a B-targeted decision cannot approve A's proposal");
          assert.ok(
            crossDecision.error?.code === "APPROVAL_MISMATCH" ||
              crossDecision.error?.code === "TOOL_NOT_APPROVED" ||
              crossDecision.error?.code === "TOOL_NOT_FOUND",
            `unexpected cross-task error: ${JSON.stringify(crossDecision.error)}`,
          );
          const staleDecision = await client.decideTool({
            taskId: idA,
            toolCallId: proposalA.toolCallId,
            proposalHash: `${proposalA.proposalHash}0`,
            decision: "approve",
          });
          assert.equal(staleDecision.ok, false);
          assert.equal(staleDecision.error?.code, "APPROVAL_MISMATCH");
          assert.equal(readFileSync(targetA, "utf8"), INITIAL_CONTENT);
          assert.equal(readFileSync(targetB, "utf8"), INITIAL_CONTENT);
          const summariesBefore = await driver.mtListTasks();
          for (const id of [idA, idB]) {
            const summary = summariesBefore.find(item => item.record.taskId === id);
            assert.equal(summary?.counts.pendingApprovalCount, 1, `${id} still awaits its own approval`);
          }

          // Approve A; decide alone does not mutate; execute once in A only.
          const approvedA = await client.decideTool({
            taskId: idA,
            toolCallId: proposalA.toolCallId,
            proposalHash: proposalA.proposalHash,
            decision: "approve",
          });
          assert.equal(approvedA.ok, true, JSON.stringify(approvedA.error));
          assert.equal(readFileSync(targetA, "utf8"), INITIAL_CONTENT, "approval alone does not write");
          const executedA = await client.executeTool({
            taskId: idA,
            toolCallId: proposalA.toolCallId,
            proposalHash: proposalA.proposalHash,
          });
          assert.equal(executedA.ok, true, JSON.stringify(executedA.error));
          await client.waitForEvent({
            taskId: idA,
            afterSeq: 0,
            timeoutMs: 60_000,
            predicate: event => event.type === "run.completed" && event.runId === runA,
          });
          assert.equal(readFileSync(targetA, "utf8"), UPDATED_CONTENT, "A worktree updated by A's sidecar");
          assert.equal(readFileSync(targetB, "utf8"), INITIAL_CONTENT, "A's mutation never touches B's worktree");
          const summaryBAfterA = (await driver.mtListTasks()).find(item => item.record.taskId === idB);
          assert.equal(summaryBAfterA?.counts.pendingApprovalCount, 1, "B approval unaffected by A");

          // B's own approval still works.
          const approvedB = await client.decideTool({
            taskId: idB,
            toolCallId: proposalB.toolCallId,
            proposalHash: proposalB.proposalHash,
            decision: "approve",
          });
          assert.equal(approvedB.ok, true, JSON.stringify(approvedB.error));
          assert.equal(readFileSync(targetB, "utf8"), INITIAL_CONTENT);
          const executedB = await client.executeTool({
            taskId: idB,
            toolCallId: proposalB.toolCallId,
            proposalHash: proposalB.proposalHash,
          });
          assert.equal(executedB.ok, true, JSON.stringify(executedB.error));
          await client.waitForEvent({
            taskId: idB,
            afterSeq: 0,
            timeoutMs: 60_000,
            predicate: event => event.type === "run.completed" && event.runId === runB,
          });
          assert.equal(readFileSync(targetB, "utf8"), UPDATED_CONTENT, "B worktree updated independently");
          assert.equal(readFileSync(targetA, "utf8"), UPDATED_CONTENT, "A worktree unchanged by B");

          // Task-scoped transcripts are independent and intact; both complete.
          const eventsA = await listTaskEvents(client, idA);
          const eventsB = await listTaskEvents(client, idB);
          assertTaskEventsIntegrity(eventsA, idA, "packaged A");
          assertTaskEventsIntegrity(eventsB, idB, "packaged B");
          assert.equal(eventsA.filter(event => event.type === "run.completed").length, 1);
          assert.equal(eventsB.filter(event => event.type === "run.completed").length, 1);
          assert.equal(eventsA.some(event => event.runId === runB), false);
          assert.equal(eventsB.some(event => event.runId === runA), false);
          assert.equal(new Set(eventsA.map(event => event.eventId)).size, eventsA.length);
          assert.equal(new Set(eventsB.map(event => event.eventId)).size, eventsB.length);
          const canonA = readStoredCanonRows(canonPathFor(taskA));
          const canonB = readStoredCanonRows(canonPathFor(taskB));
          assert.equal(canonA.unparsedLines, 0);
          assert.equal(canonB.unparsedLines, 0);
          assert.ok(canonA.rows.length >= eventsA.length);
          assert.ok(canonB.rows.length >= eventsB.length);
          assert.equal(readFileSync(canonPathFor(taskA), "utf8").includes(runB), false);
          assert.equal(readFileSync(canonPathFor(taskB), "utf8").includes(runA), false);

          const finalState = await driver.mtState();
          assert.equal(finalState.selectedTaskId, idB);
          assert.equal(finalState.tasks.length, 2);
          for (const taskId of [idA, idB]) {
            const item = finalState.tasks.find(task => task.record.taskId === taskId);
            assert.ok(item);
            assert.equal(item.counts.activeRunId, null, "run finished");
            assert.ok(item.counts.lastSeq > 0);
          }
          await captureScreenshot(driver, ctx, "E2E-MT-01-completed");
        } finally {
          client.close();
        }
      });
    },
  },

  {
    id: "E2E-MT-02",
    title: "Packaged multi-task backend restart: both tasks restore, replay without duplicates, interrupted run fails",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["M1", "M2", "M3"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E requires a real composition");
      await withPackaged(ctx, "E2E-MT-02", async driver => {
        const first = await connectWhenReady(driver.stateDirectory);
        let taskA: E2EMultiTaskSummary;
        let taskB: E2EMultiTaskSummary;
        let idA: string;
        let idB: string;
        let runA: string;
        let bEventIds: string[];
        let bLastSeq: number;
        try {
          const state = await driver.mtState();
          assert.equal(Array.isArray(state.tasks), true);
          taskA = await createTaskThroughAutomation(first, "Restart Task A");
          taskB = await createTaskThroughAutomation(first, "Restart Task B");
          idA = taskA.record.taskId;
          idB = taskB.record.taskId;
          const targetA = path.join(taskA.record.worktreePath, "review-target.txt");
          const targetB = path.join(taskB.record.worktreePath, "review-target.txt");

          // B completes a full run so its transcript is durable before restart.
          const startB = await first.startTask({
            taskId: idB,
            message: "Update review-target.txt from its current content",
            objective: "restart B",
          });
          const runB = startRunOutcome(startB);
          const proposalB = await waitForWriteProposal(first, idB, runB, -1);
          assert.equal(
            (await first.decideTool({
              taskId: idB,
              toolCallId: proposalB.toolCallId,
              proposalHash: proposalB.proposalHash,
              decision: "approve",
            })).ok,
            true,
          );
          assert.equal(
            (await first.executeTool({
              taskId: idB,
              toolCallId: proposalB.toolCallId,
              proposalHash: proposalB.proposalHash,
            })).ok,
            true,
          );
          await first.waitForEvent({
            taskId: idB,
            afterSeq: 0,
            timeoutMs: 60_000,
            predicate: event => event.type === "run.completed" && event.runId === runB,
          });
          assert.equal(readFileSync(targetB, "utf8"), UPDATED_CONTENT);

          // A starts a run and waits on its write approval when the backend is
          // restarted (in-flight mutation interrupted).
          const startA = await first.startTask({
            taskId: idA,
            message: "Update review-target.txt from its current content",
            objective: "restart A",
          });
          runA = startRunOutcome(startA);
          await waitForWriteProposal(first, idA, runA, -1);
          assert.equal(readFileSync(targetA, "utf8"), INITIAL_CONTENT);
          const eventsBBefore = await listTaskEvents(first, idB);
          assertTaskEventsIntegrity(eventsBBefore, idB, "pre-restart B");
          bEventIds = eventsBBefore.map(event => event.eventId);
          bLastSeq = eventsBBefore.at(-1)?.seq ?? -1;
          const token = readFileSync(
            path.join(driver.stateDirectory, "automation", "capability-token"),
            "utf8",
          ).trim();
          const beforePid = (await first.getStatus()).server.pid;
          await first.restartBackend().catch(() => undefined);
          assert.equal(
            readFileSync(path.join(driver.stateDirectory, "automation", "capability-token"), "utf8").trim(),
            token,
            "capability token survives backend restart",
          );
          first.close();

          // Reconnect to the restarted backend; both tasks restore.
          const second = await connectWhenReady(driver.stateDirectory, 120_000);
          try {
            const restored = await waitFor(async () => {
              const listed = await second.listTasks();
              if (listed.tasks.length !== 2) return null;
              const status = await second.getStatus({ taskId: idB });
              if (status.server.pid === beforePid) return null;
              const bothLive = listed.tasks.every(task => task.runtime.slot === "live");
              if (!bothLive) return null;
              return listed;
            }, 90_000);
            assert.notEqual(restored, null, "both tasks did not restore after backend restart");
            const listedA = restored!.tasks.find(task => task.taskId === idA);
            const listedB = restored!.tasks.find(task => task.taskId === idB);
            assert.ok(listedA && listedB);
            assert.equal(listedA.state, "active");
            assert.equal(listedB.state, "active");
            assert.equal(listedA.worktreePath, taskA.record.worktreePath);
            assert.equal(listedB.worktreePath, taskB.record.worktreePath);

            // A's interrupted run is terminalized as failed and not resumed.
            const failedA = await second.waitForEvent({
              taskId: idA,
              afterSeq: -1,
              timeoutMs: 90_000,
              predicate: event => event.type === "run.failed" && event.runId === runA,
            });
            assert.equal(failedA.seq >= 0, true);
            const errorObj = failedA.payload["error"] as Record<string, unknown> | undefined;
            if (errorObj !== undefined) {
              assert.equal(errorObj["code"], "INTERNAL_ERROR");
              const details = errorObj["details"] as Record<string, unknown> | undefined;
              if (details !== undefined) assert.equal(details["reason"], "app_closed");
            }
            const eventsA = await listTaskEvents(second, idA);
            assertTaskEventsIntegrity(eventsA, idA, "post-restart A");
            assert.equal(eventsA.filter(event => event.type === "run.failed" && event.runId === runA).length, 1);
            assert.equal(eventsA.filter(event => event.type === "run.started" && event.runId === runA).length, 1);
            assert.equal(
              eventsA.filter(event => event.type === "run.started").length,
              1,
              "interrupted run was not silently resumed",
            );
            const summaryA = restored!.tasks.find(task => task.taskId === idA);
            assert.equal(summaryA?.counts.pendingApprovalCount, 0, "interrupted approval cleared");
            assert.equal(summaryA?.counts.activeRunId, null, "run is terminal");
            assert.equal(readFileSync(path.join(taskA.record.worktreePath, "review-target.txt"), "utf8"), INITIAL_CONTENT);

            // B's transcript replays with the same seq/eventIds and no duplicates.
            const eventsBAfter = await listTaskEvents(second, idB);
            assertTaskEventsIntegrity(eventsBAfter, idB, "post-restart B");
            for (const eventId of bEventIds) {
              const matches = eventsBAfter.filter(event => event.eventId === eventId);
              assert.equal(matches.length, 1, `pre-restart B event ${eventId} replayed exactly once`);
            }
            assert.deepEqual(
              eventsBAfter.slice(0, bEventIds.length).map(event => event.eventId),
              bEventIds,
              "B transcript prefix is intact",
            );
            assert.ok((eventsBAfter.at(-1)?.seq ?? -1) >= bLastSeq);
            assert.equal(
              eventsBAfter.some(event => event.runId === runA),
              false,
              "A's run never appears in B's transcript",
            );
            assert.equal(readFileSync(path.join(taskB.record.worktreePath, "review-target.txt"), "utf8"), UPDATED_CONTENT);
            const canonA = readStoredCanonRows(canonPathFor(taskA));
            const canonB = readStoredCanonRows(canonPathFor(taskB));
            assert.equal(canonA.unparsedLines, 0);
            assert.equal(canonB.unparsedLines, 0);
            assert.equal(new Set(canonB.rows.map(row => row.eventId)).size, canonB.rows.length);
            assert.equal(new Set(canonA.rows.map(row => row.eventId)).size, canonA.rows.length);
            await captureScreenshot(driver, ctx, "E2E-MT-02-restored");
          } finally {
            second.close();
          }
        } finally {
          // first may already be closed after restart.
        }
      });
    },
  },

  {
    id: "E2E-MT-03",
    title: "Packaged multi-task merge: fast-forward one task, diverged task requires manual merge",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["M1", "M2", "M3"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E requires a real composition");
      await withPackaged(ctx, "E2E-MT-03", async driver => {
        const client = await connectWhenReady(driver.stateDirectory);
        try {
          const state = await driver.mtState();
          assert.equal(Array.isArray(state.tasks), true);
          const taskA = await createTaskThroughUi(driver, "Merge Task A");
          const taskB = await createTaskThroughUi(driver, "Merge Task B");
          const idA = taskA.record.taskId;
          const idB = taskB.record.taskId;
          const root = driver.rootDirectory;

          // Commit a task-side change on each branch (simulates the human
          // committing in the task terminal).
          writeFileSync(path.join(taskA.record.worktreePath, "feature-a.txt"), "feature A\n", "utf8");
          git(taskA.record.worktreePath, ["add", "feature-a.txt"]);
          git(taskA.record.worktreePath, ["commit", "-m", "task A feature"]);
          const taskHeadA = git(taskA.record.worktreePath, ["rev-parse", "HEAD"]);
          writeFileSync(path.join(taskB.record.worktreePath, "feature-b.txt"), "feature B\n", "utf8");
          git(taskB.record.worktreePath, ["add", "feature-b.txt"]);
          git(taskB.record.worktreePath, ["commit", "-m", "task B feature"]);
          const taskHeadB = git(taskB.record.worktreePath, ["rev-parse", "HEAD"]);
          const baseHead0 = git(root, ["rev-parse", "HEAD"]);

          // Merge A through the UI merge confirmation (fast-forward only).
          assert.equal((await driver.mtSelectTaskViaUi(idA)).selected, true);
          const tasksBefore = await driver.mtListTasks();
          const summaryA = tasksBefore.find(task => task.record.taskId === idA);
          assert.equal(summaryA?.merge?.ready, true, `A should be merge-ready: ${JSON.stringify(summaryA?.merge)}`);
          assert.equal(summaryA?.merge?.baseHead, baseHead0);
          assert.equal(summaryA?.merge?.taskHead, taskHeadA);
          const opened = await driver.mtOpenMergeConfirm();
          assert.equal(opened.opened, true);
          const outcomeA = await driver.mtConfirmMerge();
          assert.equal(outcomeA.kind, "fast_forwarded");
          assert.equal(git(root, ["rev-parse", "HEAD"]), taskHeadA, "base branch fast-forwarded to task head");
          assert.equal(git(root, ["rev-list", "--merges", `${baseHead0}..HEAD`]), "", "no merge commit");
          assert.equal(existsSync(taskA.record.worktreePath), true, "task A worktree remains");
          assert.equal(git(root, ["rev-parse", `refs/heads/${taskA.record.branchName}`]), taskHeadA);

          // Advance the base branch independently so task B diverges.
          writeFileSync(path.join(root, "base-advance.txt"), "base advance\n", "utf8");
          git(root, ["add", "base-advance.txt"]);
          git(root, ["commit", "-m", "base advance after A merge"]);
          const baseHead1 = git(root, ["rev-parse", "HEAD"]);

          const readyForB = await waitFor(async () => {
            const tasks = await driver.mtListTasks();
            const item = tasks.find(task => task.record.taskId === idB);
            if (item?.merge?.ready !== false) return null;
            if (item.merge.reason !== "manual_merge_required") return null;
            return item;
          }, 30_000);
          assert.notEqual(readyForB, null, "B merge readiness never reported manual_merge_required");
          assert.equal(readyForB!.merge?.reason, "manual_merge_required");
          assert.equal((await driver.mtSelectTaskViaUi(idB)).selected, true);
          const blockerVisible = await waitFor(async () => {
            const text = await driver.mtText("merge-blockers");
            return text.length > 0 && /manual/i.test(text) ? text : null;
          }, 15_000);
          assert.notEqual(blockerVisible, null, "UI does not surface manual merge required");
          assert.equal(
            await driver.mtHas("merge-blocker-manual_merge_required"),
            true,
            "manual_merge_required blocker is rendered",
          );
          // No merge commit, rebase, or conflict resolution happened for B.
          assert.equal(git(root, ["rev-parse", "HEAD"]), baseHead1);
          assert.equal(git(root, ["rev-parse", `refs/heads/${taskB.record.branchName}`]), taskHeadB);
          assert.equal(existsSync(path.join(root, ".git", "MERGE_HEAD")), false);
          assert.equal(existsSync(path.join(root, ".git", "rebase-merge")), false);
          assert.equal(git(taskB.record.worktreePath, ["status", "--porcelain"]), "");
          assert.equal(readFileSync(path.join(taskB.record.worktreePath, "feature-b.txt"), "utf8"), "feature B\n");
          assert.equal(existsSync(path.join(taskB.record.worktreePath, "base-advance.txt")), false);
          await captureScreenshot(driver, ctx, "E2E-MT-03-diverged");
        } finally {
          client.close();
        }
      });
    },
  },

  {
    id: "E2E-MT-04",
    title: "Normal package uses the multi-task shell; no test runtime or in-process loop anywhere",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["A5", "M1", "M2", "M3"],
    async run(ctx) {
      if (process.platform !== "win32") {
        throw new CaseNotApplicable(`packaged Windows E2E is not applicable on ${process.platform}`);
      }
      const discovery = discoverPackagedApp({
        workspaceRoot: ctx.workspaceRoot,
        composition: ctx.composition,
      });
      if (discovery.app === null) throw new CaseNotRun(discovery.reason);
      const normal = normalExecutable(ctx.workspaceRoot);
      if (normal === null) throw new CaseNotRun("normal package executable is not present");

      // Artifact scan: no test runtime, no in-process model loop, and the
      // normal/E2E automation surfaces stay separated in both packages.
      for (const [label, executable, variant] of [
        ["normal", normal, "production"],
        ["e2e", discovery.app.executable, "e2e"],
      ] as const) {
        const appDir = path.dirname(executable);
        const resources = path.join(appDir, "resources");
        const asarPath = path.join(resources, "app.asar");
        assert.equal(existsSync(asarPath), true, `${label} app.asar is missing`);
        const asar = readFileSync(asarPath);
        for (const marker of [
          "in-process-real-composition",
          "runPackagedModelLoop",
          "violette-test-runtime",
        ]) {
          assert.equal(
            asar.includes(Buffer.from(marker, "utf8")),
            false,
            `${label} package contains forbidden marker ${marker}`,
          );
        }
        assert.equal(
          existsSync(path.join(resources, "test-resources", "test-runtime")),
          false,
          `${label} ships the old test runtime`,
        );
        assert.equal(
          existsSync(path.join(resources, "test-resources")),
          false,
          `${label} ships a test-resources directory`,
        );
        const manifestPath = path.join(resources, "runtime", "manifest.json");
        assert.equal(existsSync(manifestPath), true, `${label} runtime manifest is missing`);
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { variant?: string };
        assert.equal(manifest.variant, variant);
        const markerResult = inspectAutomationArtifactMarkers(asar, variant, asarPath);
        assert.deepEqual(markerResult.findings, [], `${label} automation marker separation failed`);
        if (variant === "production") {
          assert.equal(markerResult.surface.readOnlyAdapterMarker, true);
          assert.equal(markerResult.surface.e2eControlMarker, false);
          assert.equal(markerResult.surface.e2eFaultMethodMarker, false);
        } else {
          assert.equal(markerResult.surface.readOnlyAdapterMarker, true);
          assert.equal(markerResult.surface.e2eControlMarker, true);
        }
      }

      // The normal package runs the multi-task shell for a Git project with
      // read-only Automation 1.1 (no task-mutating/control methods) and no
      // E2E window surface.
      const projectRoot = path.join(ctx.tempDir, "normal-project");
      prepareGitProject(projectRoot);
      const driver = await PackagedAppDriver.launch({
        executable: normal,
        runDir: ctx.tempDir,
        e2e: false,
        automation: "read-only",
        projectRoot,
      });
      try {
        const client = await connectWhenReady(driver.stateDirectory);
        try {
          const readyStatus = await waitFor(async () => {
            const status = await client.getStatus();
            if (status.apiVersion !== "1.1") return null;
            if (status.profile !== "read-only" || status.build.e2e !== false) return null;
            if (!status.methods.includes("listTasks")) return null;
            return status;
          }, 60_000);
          assert.notEqual(readyStatus, null, "normal package read-only Automation 1.1 did not become ready");
          assert.equal(readyStatus!.profile, "read-only");
          assert.equal(readyStatus!.build.e2e, false);
          assert.ok(readyStatus!.runtime.backendPid > 0);
          // Task-mode backend: no legacy focused "main" task is synthesized.
          assert.equal(readyStatus!.task, null, "normal package has no legacy 'main' task");
          assert.equal(readyStatus!.runtime.state, "not-started");
          assert.equal(readyStatus!.runtime.sidecarPid, null);
          assert.equal(readyStatus!.methods.includes("listTasks"), true);
          for (const forbidden of [
            "createTask",
            "archiveTask",
            "startTask",
            "cancelRun",
            "decideTool",
            "executeTool",
          ]) {
            assert.equal(readyStatus!.methods.includes(forbidden), false, `normal read-only advertised ${forbidden}`);
          }
          const page = await driver.page();
          const e2eSurface = await page.evaluate(() => {
            const global = globalThis as unknown as Record<string, unknown>;
            return typeof global["__violetteE2E"];
          }, undefined);
          assert.equal(e2eSurface, "undefined", "normal package exposes no E2E control surface");
          // Multi-task read-only Automation lists the real supervisor tasks
          // (empty fresh project) with the default host limits.
          const list = await client.listTasks();
          assert.equal(list.apiVersion, "1.1");
          assert.deepEqual(list.tasks, []);
          assert.equal(list.limits.maxLiveSidecars, 2);
          assert.equal(list.limits.maxActiveTasks, 20);
          assert.equal(list.limits.maxTotalTasks, 100);

          // The rendered UI is the multi-task shell (task sidebar + create
          // control), not the legacy single-task console.
          const ui = await waitFor(async () => {
            const snapshot = await page.evaluate(() => {
              const doc = (
                globalThis as unknown as {
                  document?: {
                    querySelector(selector: string): { textContent?: string | null } | null;
                  };
                }
              ).document;
              const node = (selector: string): { textContent?: string | null } | null =>
                doc?.querySelector(selector) ?? null;
              const consoleNode = node('[data-testid="mt-console"]');
              const sidebar = node('[data-testid="task-sidebar"]');
              const newTask = node('[data-testid="new-task-button"]');
              const empty = node('[data-testid="mt-empty-state"]');
              const projectPath = node('[data-testid="mt-project-path"]');
              const legacyShell = node('[data-testid="violette-shell"]');
              const text = consoleNode?.textContent ?? "";
              return {
                hasConsole: consoleNode !== null,
                hasSidebar: sidebar !== null,
                hasNewTask: newTask !== null,
                hasEmptyState: empty !== null,
                projectPath: projectPath?.textContent ?? "",
                legacyShell: legacyShell !== null,
                hasMultiTaskLabel: text.includes("multi-task") && text.includes("contract 2.0.0"),
              };
            }, undefined);
            return snapshot.hasConsole &&
              snapshot.hasSidebar &&
              snapshot.hasNewTask &&
              snapshot.hasMultiTaskLabel
              ? snapshot
              : null;
          }, 60_000);
          assert.notEqual(ui, null, "normal package did not render the multi-task shell for a Git project");
          assert.equal(ui!.legacyShell, false, "normal package must not fall back to the legacy single-task shell");
          assert.equal(ui!.hasEmptyState, true, "normal package shows the empty multi-task console for a fresh project");
          assert.equal(ui!.projectPath.includes("base branch main"), true, `unexpected project path: ${ui!.projectPath}`);
        } finally {
          client.close();
        }
      } finally {
        await driver.close();
      }
    },
  },
];
