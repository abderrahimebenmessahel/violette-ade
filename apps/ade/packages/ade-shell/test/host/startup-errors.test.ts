import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { AdeRuntimeHost } from "../../src/node/runtime/host";
import { createTaskRuntimeHost } from "../../src/node/runtime/task-host";
import { parseStartupDiagnostic } from "../../src/node/runtime/startup-error";
import {
  TaskHostError,
  isTaskHostError,
  sanitizeErrorMessage,
  startupFailureFromError,
  taskHostErrorFromStartupFailure,
} from "../../src/node/tasks/errors";
import { TaskSupervisor } from "../../src/node/tasks/task-supervisor";
import { createGitFixture } from "./support/git-fixture";
import { FakeHostRegistry } from "./support/fake-host";

function findRepoRoot(start: string): string {
  let dir = start;
  for (let index = 0; index < 12; index += 1) {
    if (fs.existsSync(path.join(dir, "packages", "runtime-host", "dist", "bin", "sidecar.js"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(start);
}

const repoRoot = findRepoRoot(__dirname);
const sidecarPath = path.join(repoRoot, "packages", "runtime-host", "dist", "bin", "sidecar.js");
const normalCompositionPath = path.join(
  repoRoot,
  "packages",
  "skeleton-composition",
  "dist",
  "index.js",
);

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function leasePid(canonDir: string, branchId: string): number | null {
  const lock = path.join(canonDir, `${encodeURIComponent(branchId)}.lock`);
  if (!fs.existsSync(lock)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" ? parsed.pid : null;
  } catch {
    return null;
  }
}

async function createSupervisor(
  fixture: ReturnType<typeof createGitFixture>,
  registry: FakeHostRegistry,
  overrides: Partial<Parameters<typeof TaskSupervisor.create>[0]> = {},
): Promise<TaskSupervisor> {
  return TaskSupervisor.create({
    stateDir: fixture.stateDir,
    projectId: fixture.projectId,
    projectRoot: fixture.root,
    hostFactory: input => registry.create(input),
    ...overrides,
  });
}

test("startup diagnostics: parse only the typed JSON line and sanitize code/message", () => {
  assert.equal(parseStartupDiagnostic(["noise", "another log line"]), null);
  assert.equal(parseStartupDiagnostic(["{not json"]), null);
  assert.equal(parseStartupDiagnostic([JSON.stringify({ error: { code: "bad", message: "x" } })]), null);
  assert.equal(parseStartupDiagnostic([JSON.stringify({ error: { code: "CANON_LOCKED" } })]), null);
  assert.equal(
    parseStartupDiagnostic([JSON.stringify({ error: { code: "lowercase", message: "x" } })]),
    null,
  );
  const parsed = parseStartupDiagnostic([
    "stderr chatter",
    JSON.stringify({
      error: {
        code: "CANON_LOCKED",
        message: "Canon lease ownership is ambiguous; a human override is required",
        retryable: false,
      },
    }),
    "trailing noise",
  ]);
  assert.deepEqual(parsed, {
    code: "CANON_LOCKED",
    message: "Canon lease ownership is ambiguous; a human override is required",
    retryable: false,
  });

  const long = "prefix \u001b[31mBearer abcdef1234567890\napi_key=supersecretvalue " + "x".repeat(900);
  const sanitized = sanitizeErrorMessage(long);
  assert.equal(sanitized.includes("\n"), false);
  assert.equal(sanitized.includes("\u001b"), false);
  assert.equal(sanitized.includes("abcdef1234567890"), false);
  assert.equal(sanitized.includes("supersecretvalue"), false);
  assert.equal(sanitized.includes("[redacted]"), true);
  assert.ok(sanitized.length <= 512, `sanitized message too long: ${sanitized.length}`);

  const locked = taskHostErrorFromStartupFailure({
    code: "CANON_LOCKED",
    message: "Canon lease ownership is ambiguous; a human override is required",
  });
  assert.equal(locked instanceof TaskHostError, true);
  assert.equal(locked.code, "TASK_CANON_LOCKED");
  assert.equal(locked.causeCode, "CANON_LOCKED");
  assert.deepEqual(locked.cause, {
    code: "CANON_LOCKED",
    message: "Canon lease ownership is ambiguous; a human override is required",
  });
  assert.deepEqual(startupFailureFromError(locked), {
    code: "CANON_LOCKED",
    message: "Canon lease ownership is ambiguous; a human override is required",
  });

  const provider = taskHostErrorFromStartupFailure({
    code: "PROVIDER_CONFIG_REQUIRED",
    message: "provider credential token=secretvalue",
  });
  assert.equal(provider.code, "TASK_STARTUP_FAILED");
  assert.equal(provider.causeCode, "PROVIDER_CONFIG_REQUIRED");
  assert.equal(provider.cause?.message.includes("secretvalue"), false);
  assert.equal(provider.cause?.message.includes("[redacted]"), true);
});

test("supervisor: typed startup refusals surface sanitized lastError without runtime_failed or run events", async () => {
  const fixture = createGitFixture("startup-fake");
  try {
    const registry = new FakeHostRegistry();
    const sup = await createSupervisor(fixture, registry);
    const locked = await sup.createTask({ title: "Locked fake" });
    registry.behaviors.set(locked.record.taskId, {
      failStart: taskHostErrorFromStartupFailure({
        code: "CANON_LOCKED",
        message: "Canon lease ownership is ambiguous; a human override is required",
      }),
    });
    const activation = await sup.activate(locked.record.taskId, "focus");
    assert.equal(activation.state, "blocked");
    if (activation.state === "blocked") {
      assert.equal(activation.conditions.includes("canon_locked"), true);
      assert.equal(activation.conditions.includes("runtime_failed"), false);
    }
    const view = await sup.getTask(locked.record.taskId);
    assert.equal(view?.runtime.slot, "failed");
    assert.equal(view?.conditions.includes("canon_locked"), true);
    assert.equal(view?.conditions.includes("runtime_failed"), false);
    const summary = await sup.getTaskSummary(locked.record.taskId);
    assert.deepEqual(summary?.lastError, {
      code: "CANON_LOCKED",
      message: "Canon lease ownership is ambiguous; a human override is required",
    });
    assert.equal(summary?.effectiveState, "unavailable");
    assert.equal(sup.getTaskSnapshot(locked.record.taskId), null, "no run event or snapshot was created");
    assert.equal(registry.current(locked.record.taskId)?.startCount, 1, "no retry loop in the supervisor");

    const providerTask = await sup.createTask({ title: "Provider missing" });
    registry.behaviors.set(providerTask.record.taskId, {
      failStart: taskHostErrorFromStartupFailure({
        code: "PROVIDER_CONFIG_REQUIRED",
        message: "missing provider config Bearer abcdef1234567890",
      }),
    });
    const providerActivation = await sup.activate(providerTask.record.taskId, "focus");
    assert.equal(providerActivation.state, "blocked");
    if (providerActivation.state === "blocked") {
      assert.equal(providerActivation.conditions.includes("runtime_failed"), false);
    }
    const providerSummary = await sup.getTaskSummary(providerTask.record.taskId);
    assert.equal(providerSummary?.lastError?.code, "PROVIDER_CONFIG_REQUIRED");
    assert.equal(providerSummary?.lastError?.message.includes("abcdef1234567890"), false);
    assert.equal(providerSummary?.lastError?.message.includes("[redacted]"), true);
    assert.equal(providerSummary?.effectiveState, "unavailable");

    await assert.rejects(
      sup.startRun(locked.record.taskId, "objective", "message"),
      (error: unknown) =>
        isTaskHostError(error) &&
        error.code === "TASK_CANON_LOCKED" &&
        error.causeCode === "CANON_LOCKED",
    );
    await sup.stopAll();
  } finally {
    fixture.cleanup();
  }
});

test("real sidecar: held Canon lease surfaces canon_locked typed error, keeps lease and does not retry", async () => {
  assert.ok(fs.existsSync(sidecarPath), `missing sidecar at ${sidecarPath}; run root build`);
  assert.ok(fs.existsSync(normalCompositionPath), `missing composition at ${normalCompositionPath}`);
  const fixture = createGitFixture("startup-canon-lock");
  let sup: TaskSupervisor | null = null;
  let external: ReturnType<typeof createTaskRuntimeHost> | null = null;
  try {
    let hostCreationCount = 0;
    sup = await TaskSupervisor.create({
      stateDir: fixture.stateDir,
      projectId: fixture.projectId,
      projectRoot: fixture.root,
      sidecarPath,
      compositionPath: normalCompositionPath,
      restartDelayMs: 50,
      maxRestartDelayMs: 250,
      maxRestartAttempts: 3,
      hostFactory: input => {
        hostCreationCount += 1;
        return createTaskRuntimeHost(input);
      },
    });
    const task = await sup.createTask({ title: "Locked real" });
    const paths = sup.layout.pathsFor(task.record);
    external = createTaskRuntimeHost({
      projectId: fixture.projectId,
      task: task.record,
      paths,
      stateDir: fixture.stateDir,
      sidecarPath,
      compositionPath: normalCompositionPath,
    });
    await external.start();
    const externalPid = external.connectionInfo.pid;
    assert.ok(typeof externalPid === "number" && externalPid > 0);
    assert.equal(leasePid(paths.canonDir, task.record.taskId), externalPid);

    // Direct host rejection is a typed TaskHostError carrying the sanitized cause.
    const duplicate = createTaskRuntimeHost({
      projectId: fixture.projectId,
      task: task.record,
      paths,
      stateDir: fixture.stateDir,
      sidecarPath,
      compositionPath: normalCompositionPath,
    });
    await assert.rejects(
      duplicate.start(),
      (error: unknown) =>
        isTaskHostError(error) &&
        error.code === "TASK_CANON_LOCKED" &&
        error.causeCode === "CANON_LOCKED" &&
        error.message.includes("CANON_LOCKED"),
    );
    assert.equal(duplicate.connectionInfo.status, "failed");
    assert.match(duplicate.connectionInfo.lastError ?? "", /^CANON_LOCKED: /);
    assert.equal(duplicate.connectionInfo.stderrTail.join("\n").includes("CANON_LOCKED"), true);

    const blocked = await sup.activate(task.record.taskId, "focus");
    assert.equal(blocked.state, "blocked");
    if (blocked.state === "blocked") {
      assert.equal(blocked.conditions.includes("canon_locked"), true);
      assert.equal(blocked.conditions.includes("runtime_failed"), false);
    }
    const view = await sup.getTask(task.record.taskId);
    assert.equal(view?.runtime.slot, "failed");
    assert.equal(view?.conditions.includes("canon_locked"), true);
    assert.equal(view?.conditions.includes("runtime_failed"), false);
    const summary = await sup.getTaskSummary(task.record.taskId);
    assert.equal(summary?.effectiveState, "unavailable");
    assert.deepEqual(summary?.lastError, {
      code: "CANON_LOCKED",
      message: "Canon lease ownership is ambiguous; a human override is required",
    });
    assert.equal(sup.getTaskSnapshot(task.record.taskId), null, "no run event was emitted");
    assert.equal(leasePid(paths.canonDir, task.record.taskId), externalPid, "lease not stolen");
    assert.equal(isProcessAlive(externalPid), true, "external writer untouched");
    assert.equal(hostCreationCount, 1, "supervisor created only one attempt");
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(hostCreationCount, 1, "no automatic retry loop");
    assert.equal(leasePid(paths.canonDir, task.record.taskId), externalPid);
    await sup.stopAll();
    sup = null;
    await external.stop();
    external = null;
  } finally {
    if (external !== null) await external.stop().catch(() => undefined);
    if (sup !== null) await sup.stopAll().catch(() => undefined);
    fixture.cleanup();
  }
});

test("real sidecar: PROVIDER_CONFIG_REQUIRED propagates sanitized and typed from startup stderr", async () => {
  assert.ok(fs.existsSync(sidecarPath), `missing sidecar at ${sidecarPath}; run root build`);
  assert.ok(fs.existsSync(normalCompositionPath), `missing composition at ${normalCompositionPath}`);
  const fixture = createGitFixture("startup-provider");
  let sup: TaskSupervisor | null = null;
  try {
    sup = await TaskSupervisor.create({
      stateDir: fixture.stateDir,
      projectId: fixture.projectId,
      projectRoot: fixture.root,
      sidecarPath,
      compositionPath: normalCompositionPath,
      provider: {
        providerId: "violette-e2e-local",
        model: "deterministic-local",
        transport: "fake",
      },
      restartDelayMs: 50,
      maxRestartDelayMs: 250,
      maxRestartAttempts: 3,
    });
    const task = await sup.createTask({ title: "Provider missing real" });
    const blocked = await sup.activate(task.record.taskId, "focus");
    assert.equal(blocked.state, "blocked");
    if (blocked.state === "blocked") {
      assert.equal(blocked.conditions.includes("runtime_failed"), false);
    }
    const summary = await sup.getTaskSummary(task.record.taskId);
    assert.equal(summary?.effectiveState, "unavailable");
    assert.deepEqual(summary?.lastError, {
      code: "PROVIDER_CONFIG_REQUIRED",
      message: "deterministic provider is not available in this build",
    });
    const view = await sup.getTask(task.record.taskId);
    assert.equal(view?.runtime.slot, "failed");
    assert.equal(view?.runtime.sidecarPid, null);
    assert.equal(sup.getTaskSnapshot(task.record.taskId), null);
    await assert.rejects(
      sup.startRun(task.record.taskId, "objective", "message"),
      (error: unknown) =>
        isTaskHostError(error) &&
        error.code === "TASK_STARTUP_FAILED" &&
        error.causeCode === "PROVIDER_CONFIG_REQUIRED",
    );
    await sup.stopAll();
    sup = null;
  } finally {
    if (sup !== null) await sup.stopAll().catch(() => undefined);
    fixture.cleanup();
  }
});

test("crafted sidecar startup diagnostic is sanitized and never retried", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-fake-sidecar-"));
  try {
    const logPath = path.join(dir, "spawns.log");
    const scriptPath = path.join(dir, "fake-sidecar.cjs");
    const diagnosticMessage =
      "bad \u001b[31msecret Bearer abcdef1234567890\napi_key=supersecretvalue " + "x".repeat(900);
    fs.writeFileSync(
      scriptPath,
      [
        "const fs = require('node:fs');",
        `fs.appendFileSync(${JSON.stringify(logPath)}, 'spawn\\n');`,
        `process.stderr.write(${JSON.stringify(
          `${JSON.stringify({
            error: {
              code: "PROVIDER_CONFIG_REQUIRED",
              message: diagnosticMessage,
              retryable: false,
            },
          })}\n`,
        )});`,
        "process.exit(1);",
        "",
      ].join("\n"),
      "utf8",
    );
    const projectRoot = path.join(dir, "project");
    fs.mkdirSync(projectRoot, { recursive: true });
    const host = new AdeRuntimeHost({
      project: {
        root: projectRoot,
        projectId: "fake-sidecar-project",
        taskId: "main",
        branchId: "main",
        displayName: "fake",
      },
      stateDir: path.join(dir, "state"),
      sidecarPath: scriptPath,
      compositionPath: normalCompositionPath,
    });
    await assert.rejects(
      host.start(),
      (error: unknown) => {
        if (!isTaskHostError(error)) return false;
        assert.equal(error.code, "TASK_STARTUP_FAILED");
        assert.equal(error.causeCode, "PROVIDER_CONFIG_REQUIRED");
        assert.equal(error.cause?.code, "PROVIDER_CONFIG_REQUIRED");
        assert.equal(error.cause?.message.includes("\n"), false);
        assert.equal(error.cause?.message.includes("\u001b"), false);
        assert.equal(error.cause?.message.includes("abcdef1234567890"), false);
        assert.equal(error.cause?.message.includes("supersecretvalue"), false);
        assert.equal(error.cause?.message.includes("[redacted]"), true);
        assert.ok((error.cause?.message.length ?? 0) <= 512);
        assert.equal(error.message.includes("PROVIDER_CONFIG_REQUIRED"), true);
        return true;
      },
    );
    assert.equal(host.connectionInfo.status, "failed");
    assert.match(host.connectionInfo.lastError ?? "", /^PROVIDER_CONFIG_REQUIRED: /);
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).length, 1, "no retry");
    await host.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
