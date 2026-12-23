/**
 * Packaged automation E2E cases.
 *
 * These cases drive the actual packaged application exclusively through the
 * canonical `@violette/automation-api` client/CLI (local named pipe + capability
 * token). They verify:
 *   - automation is disabled by default in the normal package;
 *   - the normal package exposes only read-only diagnostics and rejects every
 *     control method;
 *   - the designated E2E package exposes E2E control through the real Theia
 *     backend adapter → real A3 sidecar and produces real durable Canon rows;
 *   - event waiting is server-pushed and deterministic;
 *   - responses/errors are sanitized (no tokens, raw provider text, tool
 *     arguments, or file content);
 *   - normal and E2E automation surfaces are separated in the packaged asar.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AutomationClient,
  AutomationClientError,
  READ_ONLY_METHODS,
  type AutomationEvent,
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
import type { VerificationCase } from "@violette/verification";

const REQUIREMENT = "AUTOMATION_API — deterministic sanitized inspection and E2E control";
const CONTROL_METHODS = [
  "startTask",
  "cancelRun",
  "decideTool",
  "executeTool",
  "reconcileTool",
  "restartBackend",
  "restartSidecar",
  "armNamedFault",
] as const;
const CAPABILITY_FILE = path.join("automation", "capability-token");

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

function packagedAsarFor(executable: string): string {
  return path.join(path.dirname(executable), "resources", "app.asar");
}

function waitForBoot(driver: PackagedAppDriver, timeoutMs = 60_000): Promise<boolean> {
  return waitFor(async () => {
    const page = await driver.page();
    const booted = await page.evaluate(() => {
      const global = globalThis as unknown as Record<string, unknown>;
      return global["__violetteAdeBoot"] !== undefined;
    }, undefined);
    return booted === true ? true : null;
  }, timeoutMs).then(value => value === true);
}

async function connectWhenReady(
  stateDir: string,
  timeoutMs = 60_000,
): Promise<AutomationClient> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      return await AutomationClient.connect({ stateDir, connectTimeoutMs: 1_000 });
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("automation endpoint did not become ready");
}

async function expectClientError(
  promise: Promise<unknown>,
  code: string,
): Promise<AutomationClientError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(
      error instanceof AutomationClientError,
      `expected AutomationClientError ${code}, got ${error instanceof Error ? error.message : String(error)}`,
    );
    assert.equal(error.code, code, `expected error code ${code}, got ${error.code}`);
    return error;
  }
  throw new Error(`expected automation error ${code} but the call succeeded`);
}

function findCanonFile(stateDir: string): string | null {
  const projects = path.join(stateDir, "projects");
  if (!existsSync(projects)) return null;
  const stack = [projects];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(absolute);
      } else if (entry.name.endsWith(".branch")) {
        return absolute;
      }
    }
  }
  return null;
}

function readToken(stateDir: string): string {
  const file = path.join(stateDir, CAPABILITY_FILE);
  assert.equal(existsSync(file), true, "capability token must exist when automation is enabled");
  const token = readFileSync(file, "utf8").trim();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/, "capability token must be 256-bit base64url");
  return token;
}

function assertTokenAbsent(files: readonly string[], token: string): void {
  for (const file of files) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    assert.equal(
      text.includes(token),
      false,
      `capability token leaked into ${path.basename(file)}`,
    );
  }
}

async function withPackagedApp(
  ctx: Parameters<VerificationCase["run"]>[0],
  options: {
    executable: string;
    e2e: boolean;
    automation?: "read-only" | "e2e";
    deterministicProvider?: boolean;
    projectRoot?: string;
  },
  run: (driver: PackagedAppDriver) => Promise<void>,
): Promise<void> {
  if (process.platform !== "win32") {
    throw new CaseNotApplicable(`packaged Windows E2E is not applicable on ${process.platform}`);
  }
  const driver = await PackagedAppDriver.launch({
    executable: options.executable,
    runDir: ctx.tempDir,
    e2e: options.e2e,
    ...(options.automation === undefined ? {} : { automation: options.automation }),
    ...(options.deterministicProvider === true ? { deterministicProvider: true } : {}),
    ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
  });
  try {
    await run(driver);
  } finally {
    await driver.close();
  }
}

export const automationCases: VerificationCase[] = [
  {
    id: "E2E-AUTO-01",
    title: "Normal package automation is disabled by default (no token, no endpoint, fail closed)",
    layer: "e2e",
    requirement: `${REQUIREMENT} — disabled by default`,
    owners: ["A5", "A6"],
    async run(ctx) {
      const executable = normalExecutable(ctx.workspaceRoot);
      if (executable === null) {
        throw new CaseNotRun("normal package executable is not present");
      }
      const projectRoot = path.join(ctx.tempDir, "automation-project");
      await withPackagedApp(
        ctx,
        { executable, e2e: false, projectRoot },
        async driver => {
          const booted = await waitForBoot(driver);
          assert.equal(booted, true, "the normal app backend did not start");
          const stateDir = driver.stateDirectory;
          assert.equal(
            existsSync(path.join(stateDir, CAPABILITY_FILE)),
            false,
            "automation must not create a capability token when disabled by default",
          );
          assert.equal(
            existsSync(path.join(stateDir, "automation", "endpoint.json")),
            false,
            "automation must not write an endpoint record when disabled by default",
          );
          const error = await expectClientError(
            AutomationClient.connect({ stateDir, connectTimeoutMs: 1_000 }),
            "AUTH_REQUIRED",
          );
          assert.ok(error.message.length > 0, "fail-closed error is sanitized and descriptive");
        },
      );
    },
  },

  {
    id: "E2E-AUTO-02",
    title: "Normal package read-only diagnostics: token auth, sanitized read surface, no control methods",
    layer: "e2e",
    requirement: `${REQUIREMENT} — read-only profile in a normal build`,
    owners: ["A5", "A6"],
    async run(ctx) {
      const executable = normalExecutable(ctx.workspaceRoot);
      if (executable === null) {
        throw new CaseNotRun("normal package executable is not present");
      }
      const projectRoot = path.join(ctx.tempDir, "automation-project");
      await withPackagedApp(
        ctx,
        { executable, e2e: false, automation: "read-only", projectRoot },
        async driver => {
          const booted = await waitForBoot(driver);
          assert.equal(booted, true, "the normal app backend did not start");
          const stateDir = driver.stateDirectory;
          const client = await connectWhenReady(stateDir);
          try {
            const token = readToken(stateDir);
            const wrongToken = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
            await expectClientError(
              AutomationClient.connect({ stateDir, token: wrongToken }),
              "AUTH_FAILED",
            );

            const status = await client.getStatus();
            assert.equal(status.profile, "read-only");
            assert.equal(status.build.e2e, false);
            assert.equal(status.adapter, "violette-automation-adapter-readonly");
            assert.equal(status.runtime.state, "ready");
            assert.equal(status.runtime.contractVersion, "2.0.0");
            assert.ok(status.runtime.backendPid > 0);
            assert.ok((status.runtime.sidecarPid ?? 0) > 0);
            assert.notEqual(status.runtime.sidecarPid, status.runtime.backendPid);
            assert.deepEqual([...status.methods].sort(), [...READ_ONLY_METHODS].sort());

            const processes = await client.getRuntimeProcesses();
            assert.equal(processes.backend.pid, status.runtime.backendPid);
            assert.equal(processes.sidecar.pid, status.runtime.sidecarPid);
            assert.equal(processes.sidecar.running, true);
            assert.equal(isProcessAlive(processes.backend.pid), true);
            assert.equal(isProcessAlive(processes.sidecar.pid ?? 0), true);

            const provider = await client.getProviderStatus();
            assert.equal(provider.configured, false);
            assert.equal(provider.provider, null);
            const providerJson = JSON.stringify(provider);
            assert.equal(providerJson.includes("secret-ref"), false);
            assert.equal(providerJson.includes("credentialHandle"), false);

            const events = await client.listEvents(-1);
            assert.ok(events.events.some(event => event.type === "runtime.started"));
            for (const event of events.events) {
              if (event.type === "user.message" || event.type === "provider.message_completed") {
                assert.equal("text" in event.payload, false, "raw text must never cross automation");
              }
              if (event.type === "tool.proposed") {
                assert.equal("arguments" in event.payload, false, "raw arguments must never cross automation");
                assert.equal(event.payload["argumentsOmitted"], true);
              }
              if (event.type === "tool.result_projected") {
                assert.equal("summary" in event.payload, false, "tool content must never cross automation");
              }
            }

            const task = await client.getTask();
            assert.ok(task.task !== null);
            assert.equal(task.task?.projectId, status.project?.projectId);

            await expectClientError(client.getRun("missing-run"), "RUN_NOT_FOUND");
            await expectClientError(
              client.getReview("missing-tool"),
              "TOOL_NOT_FOUND",
            );

            const headBefore = status.task?.lastSeq ?? -1;
            for (const method of CONTROL_METHODS) {
              await expectClientError(client.call(method, {}), "METHOD_FORBIDDEN");
            }
            const afterCalls = await client.listEvents(headBefore);
            assert.equal(afterCalls.count, 0, "read-only rejections must not write durable events");

            await expectClientError(
              client.waitForEvent({
                predicate: event => event.type === "run.failed",
                afterSeq: headBefore,
                timeoutMs: 150,
              }),
              "TIMEOUT",
            );

            const serialized = JSON.stringify({
              status,
              processes,
              provider,
              events,
              task,
              afterCalls,
            });
            assert.equal(serialized.includes(token), false, "token must never appear in responses");
            assertTokenAbsent(
              [
                path.join(stateDir, "automation", "endpoint.json"),
                path.join(stateDir, "backend.log"),
                path.join(stateDir, "lifecycle.jsonl"),
              ],
              token,
            );

            // CLI contract: stdout JSON only, exit 0, never prints the token.
            const cli = path.join(
              ctx.workspaceRoot,
              "packages",
              "automation-api",
              "dist",
              "cli.js",
            );
            const result = spawnSync(
              process.execPath,
              [cli, "status", "--state-dir", stateDir, "--json"],
              { encoding: "utf8", windowsHide: true },
            );
            assert.equal(result.status, 0, result.stderr);
            const parsed = JSON.parse(result.stdout) as { profile?: string; server?: { pid?: number } };
            assert.equal(parsed.profile, "read-only");
            assert.equal(parsed.server?.pid, status.server.pid);
            assert.equal(result.stdout.includes(token), false);
            assert.equal(result.stderr.includes(token), false);
          } finally {
            client.close();
          }
        },
      );
    },
  },

  {
    id: "E2E-AUTO-03",
    title: "Designated E2E automation control drives the real sidecar and durable Canon",
    layer: "e2e",
    requirement: `${REQUIREMENT} — E2E control profile through the real backend/sidecar`,
    owners: ["A5", "A6"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E requires a real composition");
      const discovery = discoverPackagedApp({
        workspaceRoot: ctx.workspaceRoot,
        composition: ctx.composition,
      });
      if (discovery.app === null) throw new CaseNotRun(discovery.reason);
      await withPackagedApp(
        ctx,
        {
          executable: discovery.app.executable,
          e2e: true,
          automation: "e2e",
          deterministicProvider: true,
        },
        async driver => {
          const stateDir = driver.stateDirectory;
          const client = await connectWhenReady(stateDir);
          try {
            const token = readToken(stateDir);
            const status = await client.getStatus();
            assert.equal(status.profile, "e2e");
            assert.equal(status.build.e2e, true);
            assert.equal(status.adapter, "violette-automation-adapter-readonly");
            for (const method of READ_ONLY_METHODS) assert.ok(status.methods.includes(method));
            for (const method of CONTROL_METHODS) assert.ok(status.methods.includes(method));

            // Deterministic server-pushed wait for the sidecar lifecycle row.
            const startedLifecycle = await client.waitForEvent({
              predicate: event =>
                event.type === "runtime.started" || event.type === "runtime.restarted",
              afterSeq: -1,
              timeoutMs: 60_000,
            });
            assert.ok(startedLifecycle.seq >= 0);
            const readyStatus = await waitFor(async () => {
              const current = await client.getStatus();
              return current.runtime.state === "ready" ? current : null;
            }, 60_000);
            assert.notEqual(readyStatus, null, "the E2E sidecar did not become ready");
            const initial = await client.getStatus();
            assert.ok(initial.runtime.backendPid > 0);
            assert.ok((initial.runtime.sidecarPid ?? 0) > 0);
            assert.equal(initial.runtime.provider.configured, true);
            assert.equal(initial.runtime.provider.providerId, "violette-e2e-local");
            assert.equal(initial.runtime.provider.transport, "fake");

            const provider = await client.getProviderStatus();
            assert.equal(provider.configured, true);
            assert.equal(provider.runtime.configured, true);
            assert.equal(JSON.stringify(provider).includes("secret-ref"), false);

            const target = path.join(driver.rootDirectory, "review-target.txt");
            writeFileSync(target, "alpha\nbeta\n", "utf8");
            const headBeforeStart = initial.task?.lastSeq ?? -1;
            const started = await client.startTask({
              message: "Update review-target.txt from its current content",
              objective: "automation E2E control flow",
            });
            assert.equal(started.ok, true, JSON.stringify(started));
            const runId = started.runId ?? (typeof started.result?.["runId"] === "string" ? started.result["runId"] : null);
            assert.ok(runId !== null && runId.length > 0, "startTask must return the runId");

            const proposalEvent = await client.waitForEvent({
              afterSeq: headBeforeStart,
              timeoutMs: 60_000,
              predicate: event =>
                event.type === "tool.proposed" &&
                event.runId === runId &&
                event.payload["toolName"] === "write",
            });
            const toolCallId = proposalEvent.payload["toolCallId"];
            const proposalHash = proposalEvent.payload["proposalHash"];
            assert.equal(typeof toolCallId, "string");
            assert.equal(typeof proposalHash, "string");
            const safeToolCallId = toolCallId as string;
            const safeProposalHash = proposalHash as string;
            assert.equal(proposalEvent.payload["providerToolCallId"], "e2e-write-1");
            assert.equal(proposalEvent.payload["argumentsOmitted"], true);
            assert.equal("arguments" in proposalEvent.payload, false);
            assert.equal(readFileSync(target, "utf8"), "alpha\nbeta\n");

            const task = await client.getTask();
            assert.equal(task.task?.currentRunId, runId);
            const taskJson = JSON.stringify(task);
            assert.equal(taskJson.includes("alpha\nbeta"), false, "task snapshot must not leak file content");
            assert.equal(taskJson.includes(token), false);

            const run = await client.getRun(runId);
            assert.equal(run.run.runId, runId);
            assert.ok(run.providerTurns.length >= 2, "provider turns are observed");
            assert.ok(run.tools.some(tool => tool.toolCallId === toolCallId && tool.toolName === "write"));
            assert.equal(run.errors.length, 0);
            assert.equal(JSON.stringify(run).includes("alpha\nbeta"), false);
            assert.equal(JSON.stringify(run).includes(token), false);
            for (const event of run.events) {
              if (event.type === "provider.message_completed") {
                assert.equal("text" in event.payload, false);
                assert.equal(event.payload["textOmitted"], true);
              }
            }

            const approved = await client.decideTool({
              toolCallId: safeToolCallId,
              proposalHash: safeProposalHash,
              decision: "approve",
            });
            assert.equal(approved.ok, true, JSON.stringify(approved));
            assert.equal(
              readFileSync(target, "utf8"),
              "alpha\nbeta\n",
              "decideTool alone must not execute the mutation",
            );

            const beforeExecute = await client.getStatus();
            const preExecuteSeq = beforeExecute.task?.lastSeq ?? -1;
            const executed = await client.executeTool({
              toolCallId: safeToolCallId,
              proposalHash: safeProposalHash,
            });
            assert.equal(executed.ok, true, JSON.stringify(executed));
            await client.waitForEvent({
              afterSeq: preExecuteSeq,
              timeoutMs: 60_000,
              predicate: event => event.type === "run.completed" && event.runId === runId,
            });
            assert.equal(readFileSync(target, "utf8"), "alpha\nBETA\ngamma\n");

            const reviewMetadata = await client.getReview(safeToolCallId);
            assert.equal(reviewMetadata.source, "runtime-host");
            assert.equal(reviewMetadata.contentAuthorized, false);
            assert.equal(reviewMetadata.before.contentIncluded, false);
            assert.equal(reviewMetadata.before.text, null);
            assert.equal(reviewMetadata.before.hash !== null, true);
            assert.equal(reviewMetadata.after.hash !== null, true);
            const reviewContent = await client.getReview(safeToolCallId, { includeContent: true });
            assert.equal(reviewContent.contentAuthorized, true);
            assert.equal(reviewContent.contentLimitBytes, 65_536);
            assert.equal(reviewContent.before.text, "alpha\nbeta\n");
            assert.equal(reviewContent.after.text, "alpha\nBETA\ngamma\n");
            assert.ok(reviewContent.diff !== null && (reviewContent.diff.text ?? "").length > 0);
            assert.equal(JSON.stringify(reviewMetadata).includes("alpha"), false);

            const allEvents = await client.listEvents(-1);
            assert.equal(JSON.stringify(allEvents).includes("alpha\nBETA\ngamma"), false);
            assert.equal(JSON.stringify(allEvents).includes(token), false);
            const completedEvents = allEvents.events.filter(
              event => event.type === "run.completed" && event.runId === runId,
            );
            assert.equal(completedEvents.length, 1, "exactly one run.completed is durable");

            const canonFile = findCanonFile(stateDir);
            assert.notEqual(canonFile, null, "a real Canon branch file must exist");
            if (canonFile !== null) {
              const stored = readStoredCanonRows(canonFile);
              assert.equal(stored.unparsedLines, 0);
              assert.ok(stored.rows.length >= allEvents.events.length);
              for (let index = 0; index < stored.rows.length; index += 1) {
                assert.equal(stored.rows[index]?.seq, index, "Canon seq must be contiguous from 0");
              }
              assert.ok(
                stored.rows.some(row => row.type === "run.completed" && row.runId === runId),
                "run.completed is a real stored Canon row",
              );
              assert.equal(
                readFileSync(canonFile, "utf8").includes(token),
                false,
                "capability token must never enter Canon",
              );
            }

            const errors = await client.getRecentErrors();
            assert.equal(errors.errors.length, 0);
            assert.equal(errors.runtime.state, "ready");

            await expectClientError(
              client.armNamedFault({ name: "no-such-fault" }),
              "FAULT_UNKNOWN",
            );

            // Fault adapter: kill the real sidecar after the arm response.
            const beforeCrash = await client.getStatus();
            const crashPid = beforeCrash.runtime.sidecarPid;
            const crashHead = beforeCrash.task?.lastSeq ?? -1;
            assert.ok((crashPid ?? 0) > 0);
            const armed = await client.armNamedFault({
              name: "sidecar.crash",
              trigger: "after-response",
            });
            assert.equal(armed["armed"], true);
            const restartedEvent = await client.waitForEvent({
              afterSeq: crashHead,
              timeoutMs: 60_000,
              predicate: event => event.type === "runtime.restarted",
            });
            assert.ok(restartedEvent.seq > crashHead);
            const recovered = await waitFor(async () => {
              const current = await client.getStatus();
              if (current.runtime.state !== "ready") return null;
              if (current.runtime.sidecarPid === null || current.runtime.sidecarPid === crashPid) {
                return null;
              }
              return current;
            }, 60_000);
            assert.notEqual(recovered, null, "the sidecar did not recover after the armed fault");
            if (recovered !== null) {
              assert.notEqual(recovered.runtime.sidecarPid, crashPid);
              assert.equal(isProcessAlive(recovered.runtime.sidecarPid ?? 0), true);
            }

            // Explicit product restart method.
            const beforeRestart = await client.getStatus();
            const restartPid = beforeRestart.runtime.sidecarPid;
            const restartHead = beforeRestart.task?.lastSeq ?? -1;
            const restartResult = await client.restartSidecar();
            assert.equal(restartResult["restarted"], true);
            await client.waitForEvent({
              afterSeq: restartHead,
              timeoutMs: 60_000,
              predicate: event => event.type === "runtime.restarted",
            });
            const afterRestart = await waitFor(async () => {
              const current = await client.getStatus();
              if (current.runtime.state !== "ready") return null;
              if (current.runtime.sidecarPid === restartPid) return null;
              return current;
            }, 60_000);
            assert.notEqual(afterRestart, null, "restartSidecar did not produce a new ready sidecar");
            if (afterRestart !== null) {
              assert.notEqual(afterRestart.runtime.sidecarPid, restartPid);
              assert.equal(isProcessAlive(afterRestart.runtime.sidecarPid ?? 0), true);
            }

            const finalStatus = await client.getStatus();
            assert.equal(
              JSON.stringify(finalStatus).includes(token),
              false,
              "the status snapshot never includes the capability token",
            );
            const allAfter = await client.listEvents(-1);
            const seen = new Set<string>();
            let previous = -1;
            for (const event of allAfter.events) {
              assert.equal(seen.has(event.eventId), false, "duplicate durable event after restart");
              seen.add(event.eventId);
              assert.ok(event.seq > previous, "durable seq stays strictly increasing");
              previous = event.seq;
            }
            assertTokenAbsent(
              [
                path.join(stateDir, "automation", "endpoint.json"),
                path.join(stateDir, "backend.log"),
                path.join(stateDir, "lifecycle.jsonl"),
              ],
              token,
            );
          } finally {
            client.close();
          }
        },
      );
    },
  },

  {
    id: "E2E-AUTO-04",
    title: "restartBackend keeps the capability token and replays the durable transcript",
    layer: "e2e",
    requirement: `${REQUIREMENT} — backend restart through the E2E control adapter`,
    owners: ["A5", "A6"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E requires a real composition");
      const discovery = discoverPackagedApp({
        workspaceRoot: ctx.workspaceRoot,
        composition: ctx.composition,
      });
      if (discovery.app === null) throw new CaseNotRun(discovery.reason);
      await withPackagedApp(
        ctx,
        {
          executable: discovery.app.executable,
          e2e: true,
          automation: "e2e",
        },
        async driver => {
          const stateDir = driver.stateDirectory;
          const first = await connectWhenReady(stateDir);
          let before: Awaited<ReturnType<AutomationClient["getStatus"]>>;
          let head = -1;
          try {
            const token = readToken(stateDir);
            await first.waitForEvent({
              predicate: event => event.type === "runtime.started" || event.type === "runtime.restarted",
              afterSeq: -1,
              timeoutMs: 60_000,
            });
            before = await waitFor(async () => {
              const current = await first.getStatus();
              return current.runtime.state === "ready" ? current : null;
            }, 60_000).then(value => {
              assert.notEqual(value, null, "the first backend never became ready");
              return value as Awaited<ReturnType<AutomationClient["getStatus"]>>;
            });
            head = before.task?.lastSeq ?? -1;
            // Calling restartBackend terminates the backend after its response.
            await first.restartBackend().catch(() => undefined);
            assert.equal(readToken(stateDir), token, "the capability token survives a backend restart");
          } finally {
            first.close();
          }
          const second = await connectWhenReady(stateDir, 90_000);
          try {
            const after = await waitFor(async () => {
              const current = await second.getStatus();
              if (current.runtime.backendPid === before.runtime.backendPid) return null;
              if (current.server.pid === before.server.pid) return null;
              if (current.runtime.state !== "ready") return null;
              return current;
            }, 90_000);
            assert.notEqual(after, null, "the supervisor did not restart the backend");
            if (after === null) return;
            assert.notEqual(after.server.bootId, before.server.bootId);
            assert.notEqual(after.runtime.backendPid, before.runtime.backendPid);
            await second.waitForEvent({
              afterSeq: head,
              timeoutMs: 90_000,
              predicate: event => event.type === "runtime.restarted" || event.type === "runtime.started",
            });
            const events = await second.listEvents(-1);
            const seen = new Set<string>();
            let previous = -1;
            for (const event of events.events) {
              assert.equal(seen.has(event.eventId), false, "restart must not duplicate a durable row");
              seen.add(event.eventId);
              assert.ok(event.seq > previous, "restart replay keeps seq contiguous and increasing");
              previous = event.seq;
            }
            const rolled = await second.getStatus();
            const revivedSidecar = rolled.runtime.sidecarPid ?? 0;
            assert.ok(revivedSidecar > 0);
            assert.equal(isProcessAlive(revivedSidecar), true);
          } finally {
            second.close();
          }
        },
      );
    },
  },

  {
    id: "E2E-AUTO-05",
    title: "Normal package refuses the E2E automation launch gate (fail closed, no token/endpoint)",
    layer: "e2e",
    requirement: `${REQUIREMENT} — E2E control requires the designated E2E build`,
    owners: ["A5", "A6"],
    async run(ctx) {
      const executable = normalExecutable(ctx.workspaceRoot);
      if (executable === null) {
        throw new CaseNotRun("normal package executable is not present");
      }
      const projectRoot = path.join(ctx.tempDir, "automation-project");
      await withPackagedApp(
        ctx,
        { executable, e2e: false, automation: "e2e", projectRoot },
        async driver => {
          const booted = await waitForBoot(driver);
          assert.equal(booted, true, "the normal app backend did not start");
          const stateDir = driver.stateDirectory;
          assert.equal(
            existsSync(path.join(stateDir, CAPABILITY_FILE)),
            false,
            "a normal build must not create an automation token for VIOLETTE_AUTOMATION=e2e",
          );
          assert.equal(
            existsSync(path.join(stateDir, "automation", "endpoint.json")),
            false,
            "a normal build must not expose an automation endpoint for VIOLETTE_AUTOMATION=e2e",
          );
          await expectClientError(
            AutomationClient.connect({ stateDir, connectTimeoutMs: 1_000 }),
            "AUTH_REQUIRED",
          );
        },
      );
    },
  },

  {
    id: "E2E-AUTO-ARTIFACT",
    title: "Normal and designated E2E artifacts separate read-only and E2E automation surfaces",
    layer: "e2e",
    requirement: `${REQUIREMENT} — artifact surface separation`,
    owners: ["A5", "A6"],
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
      const e2eAsarPath = packagedAsarFor(discovery.app.executable);
      const normalAsarPath = packagedAsarFor(normal);
      if (!existsSync(e2eAsarPath) || !existsSync(normalAsarPath)) {
        throw new CaseNotRun("one of the packaged app.asar files is missing");
      }
      assert.ok(statSync(e2eAsarPath).size > 0);
      assert.ok(statSync(normalAsarPath).size > 0);

      const normalResult = inspectAutomationArtifactMarkers(
        readFileSync(normalAsarPath),
        "production",
        normalAsarPath,
      );
      assert.deepEqual(
        normalResult.findings,
        [],
        "normal artifact must carry only the read-only automation surface",
      );
      assert.equal(normalResult.surface.readOnlyAdapterMarker, true);
      assert.equal(normalResult.surface.e2eControlMarker, false);
      assert.equal(normalResult.surface.e2eFaultMethodMarker, false);

      const e2eResult = inspectAutomationArtifactMarkers(
        readFileSync(e2eAsarPath),
        "e2e",
        e2eAsarPath,
      );
      assert.deepEqual(e2eResult.findings, []);
      assert.equal(e2eResult.surface.readOnlyAdapterMarker, true);
      assert.equal(e2eResult.surface.e2eControlMarker, true);
    },
  },
];
