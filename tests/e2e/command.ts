/**
 * Packaged command-tool E2E cases (E2E-CMD-01..E2E-CMD-06).
 *
 * These drive the designated E2E packaged application through the real Theia
 * shell, real multi-task backend, real A3 sidecars and the deterministic E2E
 * provider, plus one normal-package negotiation/artifact check. The E2E build
 * only adds the deterministic provider and the window control surface; the
 * normal package carries the same production composition with command support.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { AutomationClient, type AutomationEvent } from "@violette/automation-api";
import {
  CaseNotApplicable,
  CaseNotRun,
  PackagedAppDriver,
  discoverPackagedApp,
  killPid,
  waitFor,
} from "@violette/verification";
import type {
  E2ECommandTranscript,
  E2EMultiTaskSummary,
  VerificationCase,
} from "@violette/verification";

const REQUIREMENT =
  "E2E-CMD-01..E2E-CMD-06 — packaged command tool E2E (designated E2E build + normal package)";

const E2E_COMMAND_TEXT = "node -e \"process.stdout.write('command-ok')\"";
const E2E_COMMAND_MARKER = "[command-tool]";
const E2E_PROGRESS_MARKER = "[command-progress]";
const PROGRESS_COMMAND =
  "node -e \"var nl=String.fromCharCode(10);process.stdout.write('live-tick'+nl);setTimeout(function(){var s='sk'+'-'+'A'.repeat(24);process.stdout.write(s+nl+'y'.repeat(9000));},2500);\"";
const TIMEOUT_COMMAND = "node -e \"setTimeout(function(){},30000)\"";
const CANCEL_COMMAND =
  "node -e \"require('fs').writeFileSync('e2e-cancel.pid',String(process.pid));setTimeout(function(){},30000)\"";
const CRASH_COMMAND =
  "node -e \"require('fs').writeFileSync('e2e-crash.pid',String(process.pid));setTimeout(function(){},10000)\"";

interface StoredEnvelope {
  seq: number;
  eventId: string;
  type: string;
  runId: string | null;
  schemaVersion: string;
  payload: Record<string, any>;
  [key: string]: unknown;
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${String(result.status)}): ${result.stderr ?? ""}`,
    );
  }
  return (result.stdout ?? "").trim();
}

function prepareGitProject(root: string): string {
  mkdirSync(root, { recursive: true });
  if (!existsSync(path.join(root, ".git"))) {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.email", "cmd-e2e@violette.invalid"]);
    git(root, ["config", "user.name", "Command E2E"]);
    git(root, ["config", "core.autocrlf", "false"]);
    writeFileSync(path.join(root, "README.md"), "initial\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);
  }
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

function pageOf(driver: PackagedAppDriver): Promise<Page> {
  return driver.page() as unknown as Promise<Page>;
}

async function clickTestId(page: Page, testId: string): Promise<void> {
  const locator = page.locator(`[data-testid="${testId}"]`);
  await locator.waitFor({ state: "attached", timeout: 30_000 });
  await locator.evaluate((element: any) => {
    if (element.disabled === true) {
      throw new Error(`element is disabled: ${String(element.getAttribute("data-testid"))}`);
    }
    element.click();
  });
}

async function fillTestId(page: Page, testId: string, value: string): Promise<void> {
  const locator = page.locator(`[data-testid="${testId}"]`);
  await locator.waitFor({ state: "attached", timeout: 30_000 });
  await locator.evaluate(
    (element: any, nextValue: string) => {
      const proto =
        element.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
      descriptor?.set?.call(element, nextValue);
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    },
    value,
  );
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
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function connectWhenReady(stateDir: string, timeoutMs = 90_000): Promise<AutomationClient> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      return await AutomationClient.connect({ stateDir, connectTimeoutMs: 1_000 });
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("automation endpoint did not become ready");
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
  const task = tasks.find((item) => item.record.taskId === result.taskId);
  assert.ok(task, `created task ${result.taskId} is not listed`);
  return task;
}

function taskCanonPath(task: E2EMultiTaskSummary): string {
  return path.join(
    task.record.storageDir,
    "canon",
    `${encodeURIComponent(task.record.canonBranchId)}.branch`,
  );
}

function readStoredEnvelopes(canonPath: string): StoredEnvelope[] {
  const envelopes: StoredEnvelope[] = [];
  const text = readFileSync(canonPath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const candidate = (parsed as Record<string, unknown>)["envelope"];
    const envelope =
      typeof candidate === "object" && candidate !== null
        ? (candidate as Record<string, unknown>)
        : (parsed as Record<string, unknown>);
    if (
      typeof envelope["seq"] !== "number" ||
      typeof envelope["type"] !== "string" ||
      typeof envelope["eventId"] !== "string"
    ) {
      continue;
    }
    envelopes.push({
      seq: envelope["seq"] as number,
      eventId: envelope["eventId"] as string,
      type: envelope["type"] as string,
      runId: typeof envelope["runId"] === "string" ? (envelope["runId"] as string) : null,
      schemaVersion:
        typeof envelope["schemaVersion"] === "string"
          ? (envelope["schemaVersion"] as string)
          : "",
      payload:
        typeof envelope["payload"] === "object" && envelope["payload"] !== null
          ? (envelope["payload"] as Record<string, any>)
          : {},
    });
  }
  envelopes.sort((left, right) => left.seq - right.seq);
  return envelopes;
}

function runEnvelopes(envelopes: readonly StoredEnvelope[], runId: string): StoredEnvelope[] {
  return envelopes.filter((envelope) => envelope.runId === runId);
}

async function listTaskEvents(
  client: AutomationClient,
  taskId: string,
): Promise<AutomationEvent[]> {
  const result = await client.listEvents({ afterSeq: -1, taskId, limit: 1_000 });
  return result.events;
}

async function startRunThroughComposer(
  driver: PackagedAppDriver,
  client: AutomationClient,
  taskId: string,
  message: string,
): Promise<{ runId: string; runStartedSeq: number }> {
  const page = await pageOf(driver);
  const before = await listTaskEvents(client, taskId);
  const afterSeq = before.reduce((highest, event) => Math.max(highest, event.seq), -1);
  await fillTestId(page, "mt-composer", message);
  await clickTestId(page, "mt-start-run");
  const started = await client.waitForEvent({
    taskId,
    afterSeq,
    timeoutMs: 60_000,
    predicate: (event) => event.type === "run.started",
  });
  assert.equal(typeof started.runId, "string");
  assert.ok(String(started.runId).length > 0);
  return { runId: String(started.runId), runStartedSeq: started.seq };
}

async function waitForCommandProposal(
  client: AutomationClient,
  taskId: string,
  runId: string,
  afterSeq = -1,
): Promise<{ toolCallId: string; proposalHash: string; seq: number }> {
  const event = await client.waitForEvent({
    taskId,
    afterSeq,
    timeoutMs: 60_000,
    predicate: (candidate) =>
      candidate.type === "tool.proposed" &&
      candidate.runId === runId &&
      candidate.payload["toolName"] === "command",
  });
  const toolCallId = String(event.payload["toolCallId"] ?? "");
  const proposalHash = String(event.payload["proposalHash"] ?? "");
  assert.ok(toolCallId.length > 0 && proposalHash.length > 0);
  return { toolCallId, proposalHash, seq: event.seq };
}

async function startIdleRunWithDeniedSetup(
  driver: PackagedAppDriver,
  client: AutomationClient,
  page: Page,
  taskId: string,
): Promise<{ runId: string; deniedToolCallId: string }> {
  const { runId } = await startRunThroughComposer(
    driver,
    client,
    taskId,
    `${E2E_COMMAND_MARKER} setup only`,
  );
  const proposal = await waitForCommandProposal(client, taskId, runId);
  const selected = await driver.mtSelectTaskViaUi(taskId);
  assert.equal(selected.selected, true);
  const card = await driver.mtCommandApprovalCard(taskId, proposal.toolCallId);
  assert.equal(card.present, true);
  assert.equal(card.approveDisabled, false);
  const denied = await driver.mtDenyCommandViaUi(taskId, proposal.toolCallId);
  assert.equal(denied.clicked, true);
  await client.waitForEvent({
    taskId,
    afterSeq: proposal.seq,
    timeoutMs: 60_000,
    predicate: (event) =>
      event.type === "tool.denied" &&
      event.runId === runId &&
      event.payload["toolCallId"] === proposal.toolCallId,
  });
  assert.match(String(page.url()), /^file:|^http:/);
  return { runId, deniedToolCallId: proposal.toolCallId };
}

async function launchCommandE2e(
  ctx: Parameters<VerificationCase["run"]>[0],
): Promise<{ driver: PackagedAppDriver; executable: string }> {
  if (process.platform !== "win32") {
    throw new CaseNotApplicable(`packaged Windows E2E is not applicable on ${process.platform}`);
  }
  const discovery = discoverPackagedApp({
    workspaceRoot: ctx.workspaceRoot,
    composition: ctx.composition,
  });
  if (discovery.app === null) throw new CaseNotRun(discovery.reason);
  const e2eRoot = path.join(ctx.tempDir, "e2e-root");
  prepareGitProject(e2eRoot);
  const driver = await PackagedAppDriver.launch({
    executable: discovery.app.executable,
    runDir: ctx.tempDir,
    e2e: true,
    automation: "e2e",
    deterministicProvider: true,
  });
  await waitForE2eSurface(driver);
  const ready = await driver.call<{ ready: boolean }>("ready");
  assert.equal(ready.ready, true, "the designated E2E package did not become ready");
  return { driver, executable: discovery.app.executable };
}

async function waitForTranscript(
  driver: PackagedAppDriver,
  taskId: string,
  toolCallId: string,
  predicate: (transcript: E2ECommandTranscript) => boolean,
  label: string,
  timeoutMs = 30_000,
): Promise<E2ECommandTranscript> {
  const transcript = await waitFor(async () => {
    try {
      const candidate = await driver.mtCommandTranscript(taskId, toolCallId);
      return predicate(candidate) ? candidate : null;
    } catch {
      return null;
    }
  }, timeoutMs, 100);
  assert.notEqual(transcript, null, `timed out waiting for transcript: ${label}`);
  return transcript as E2ECommandTranscript;
}

function readCompositionText(executable: string): string {
  const appDir = path.dirname(executable);
  const resources = path.join(appDir, "resources");
  const manifestPath = path.join(resources, "runtime", "manifest.json");
  assert.equal(existsSync(manifestPath), true, "runtime manifest is missing");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    composition?: { path?: string };
  };
  const compositionRelative = manifest.composition?.path;
  assert.ok(
    typeof compositionRelative === "string" && compositionRelative.length > 0,
    "runtime manifest has no composition path",
  );
  const compositionPath = path.resolve(appDir, compositionRelative);
  assert.equal(existsSync(compositionPath), true, "composition bundle is missing");
  return readFileSync(compositionPath, "utf8");
}

export const packagedCommandCases: VerificationCase[] = [
  {
    id: "E2E-CMD-01",
    title:
      "Packaged composer prompt triggers command call, approval card shows exact command, approve -> execute -> transcript -> run.completed",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["A5", "C4", "C5"],
    async run(ctx) {
      const { driver } = await launchCommandE2e(ctx);
      let client: AutomationClient | null = null;
      try {
        const task = await createTaskThroughUi(driver, "Command E2E Task");
        const taskId = task.record.taskId;
        const selected = await driver.mtSelectTaskViaUi(taskId);
        assert.equal(selected.selected, true);
        client = await connectWhenReady(driver.stateDirectory);

        const runtime = await driver.runtime();
        assert.equal(runtime.kind, "composed");
        assert.equal(runtime.contractVersion, "2.1.0", "the app negotiates LATEST_CONTRACT_VERSION (2.1.0)");
        assert.equal(runtime.tools.includes("command"), true, "the 2.1.0 shell offers the command tool");

        const page = await pageOf(driver);
        const { runId, runStartedSeq } = await startRunThroughComposer(
          driver,
          client,
          taskId,
          `${E2E_COMMAND_MARKER} run the approved command`,
        );
        const proposal = await waitForCommandProposal(client, taskId, runId, runStartedSeq);
        const card = await driver.mtCommandApprovalCard(taskId, proposal.toolCallId);
        assert.equal(card.present, true);
        assert.equal(card.integrity, "verified");
        assert.equal(card.approveDisabled, false);
        assert.equal(card.commandText, E2E_COMMAND_TEXT, "the approval card shows the exact command verbatim");
        assert.match(card.riskNotice, /No sandbox/i);
        assert.match(card.riskNotice, /no CPU\/memory\/disk\/fork quotas/i);
        assert.match(card.riskNotice, /no TTY or stdin/i);

        const cardDetails = await page.evaluate(
          (payload: { taskId: string; toolCallId: string }) => {
            const doc = (globalThis as unknown as { document?: any }).document;
            const node = (testId: string): any =>
              doc?.querySelector(`[data-testid="${testId}"]`) ?? null;
            const shell = node(`mt-command-shell-${payload.taskId}-${payload.toolCallId}`);
            const timeout = node(`mt-command-timeout-${payload.taskId}-${payload.toolCallId}`);
            const base = node(`mt-command-base-${payload.taskId}-${payload.toolCallId}`);
            const cwd = node(`mt-command-cwd-${payload.taskId}-${payload.toolCallId}`);
            const approval = node(`mt-approval-${payload.taskId}-${payload.toolCallId}`);
            return {
              shell: shell?.getAttribute("data-shell") ?? "",
              shellText: shell?.textContent ?? "",
              timeoutText: timeout?.textContent ?? "",
              base: base?.getAttribute("data-base") ?? "",
              cwdText: cwd?.textContent ?? "",
              hash: approval?.getAttribute("data-proposal-hash") ?? "",
              toolName: approval?.getAttribute("data-tool-name") ?? "",
            };
          },
          { taskId, toolCallId: proposal.toolCallId },
        );
        assert.equal(cardDetails.toolName, "command");
        assert.equal(cardDetails.shell, "cmd.exe");
        assert.match(cardDetails.shellText, /cmd\.exe \/d \/s \/c/);
        assert.match(cardDetails.timeoutText, /timeout: 60000 ms/);
        assert.equal(cardDetails.base, "not_applicable");
        assert.match(cardDetails.cwdText, /cwd: \./);
        assert.equal(cardDetails.hash, proposal.proposalHash);

        const beforeApprove = readStoredEnvelopes(taskCanonPath(task));
        assert.equal(
          runEnvelopes(beforeApprove, runId).some((row) => row.type === "tool.started"),
          false,
          "no command starts before the explicit user approval",
        );
        const approved = await driver.mtApproveCommandViaUi(taskId, proposal.toolCallId);
        assert.equal(approved.clicked, true);
        const finishedEvent = await client.waitForEvent({
          taskId,
          afterSeq: proposal.seq,
          timeoutMs: 60_000,
          predicate: (event) =>
            event.type === "tool.finished" &&
            event.runId === runId &&
            event.payload["toolCallId"] === proposal.toolCallId,
        });
        assert.equal(finishedEvent.schemaVersion, "2.1.0");
        await client.waitForEvent({
          taskId,
          afterSeq: finishedEvent.seq,
          timeoutMs: 60_000,
          predicate: (event) => event.type === "run.completed" && event.runId === runId,
        });

        const transcript = await waitForTranscript(
          driver,
          taskId,
          proposal.toolCallId,
          (candidate) =>
            candidate.phase === "succeeded" &&
            candidate.status === "Exited 0" &&
            // The durable excerpt is loaded asynchronously via the trusted
            // backend reader after the terminal row; wait for the card to
            // display it before asserting on its content.
            candidate.stdout.includes("command-ok"),
          "command transcript succeeded",
        );
        assert.equal(transcript.termination, "exited");
        assert.equal(transcript.exitCode, "0");
        assert.ok(transcript.duration.length > 0, "duration is displayed");
        assert.ok(transcript.stdout.includes("command-ok"), "redacted stdout excerpt shows command output");
        assert.equal(/committed|success/i.test(transcript.status), false);
        assert.equal(Array.isArray(transcript.badges), true);

        const canonPath = taskCanonPath(task);
        const rawCanon = readFileSync(canonPath, "utf8");
        assert.equal(rawCanon.includes(E2E_COMMAND_TEXT), false, "raw command text is not in Canon");
        assert.equal(rawCanon.includes("command-ok"), false, "raw output is not in Canon");
        const envelopes = readStoredEnvelopes(canonPath);
        const rows = runEnvelopes(envelopes, runId);
        assert.ok(rows.length > 0);
        for (const row of rows) {
          assert.equal(row.schemaVersion, "2.1.0", `${row.type} is stamped with the 2.1.0 run version`);
        }
        const proposed = rows.find((row) => row.type === "tool.proposed");
        assert.equal(proposed?.payload["toolName"], "command");
        assert.equal(proposed?.payload["origin"], "provider");
        assert.equal(proposed?.payload["providerToolCallId"], "e2e-command-1");
        assert.equal(proposed?.payload["targetPath"], ".");
        assert.equal(proposed?.payload["baseContentHash"], null);
        const approval = rows.find((row) => row.type === "tool.approval_requested");
        assert.equal(approval?.payload["summary"], "command (cwd: ., timeoutMs: 60000)");
        const approvedRow = rows.find((row) => row.type === "tool.approved");
        assert.equal(approvedRow?.payload["approvedBy"], "user");
        const started = rows.find((row) => row.type === "tool.started");
        assert.equal(started?.payload["toolName"], "command");
        const finished = rows.find((row) => row.type === "tool.finished");
        assert.equal(finished?.payload["verification"], "process_exit_observed");
        assert.equal(finished?.payload["command"]?.["exitCode"], 0);
        assert.equal(finished?.payload["command"]?.["termination"], "exited");
        assert.equal(finished?.payload["command"]?.["timeout"], false);
        assert.ok(typeof finished?.payload["command"]?.["durationMs"] === "number");
        assert.ok(finished?.payload["command"]?.["stdout"]?.["blob"]?.["ref"]);
        const projected = rows.find((row) => row.type === "tool.result_projected");
        assert.equal(projected?.payload["toolName"], "command");
        assert.equal(projected?.payload["status"], "succeeded");
        assert.ok((projected?.payload["projectionBytes"] ?? 999_999) <= 4096);
      } finally {
        client?.close();
        await driver.close().catch(() => undefined);
      }
    },
  },

  {
    id: "E2E-CMD-02",
    title: "Packaged command transcript: live progress, redacted/truncated badges, redacted local excerpt",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["A5", "C4", "C5"],
    async run(ctx) {
      const { driver } = await launchCommandE2e(ctx);
      let client: AutomationClient | null = null;
      try {
        const task = await createTaskThroughUi(driver, "Command Progress Task");
        const taskId = task.record.taskId;
        await driver.mtSelectTaskViaUi(taskId);
        client = await connectWhenReady(driver.stateDirectory);
        const page = await pageOf(driver);
        // The progress/redaction command is provider-originated (the E2E
        // deterministic provider's progress marker), so the runtime's
        // provider-bound projection row is produced after the terminal event.
        const { runId, runStartedSeq } = await startRunThroughComposer(
          driver,
          client,
          taskId,
          `${E2E_PROGRESS_MARKER} run the progress command`,
        );
        const proposal = await waitForCommandProposal(client, taskId, runId, runStartedSeq);
        const card = await driver.mtCommandApprovalCard(taskId, proposal.toolCallId);
        assert.equal(card.commandText, PROGRESS_COMMAND);
        const approved = await driver.mtApproveCommandViaUi(taskId, proposal.toolCallId);
        assert.equal(approved.clicked, true);

        const liveTranscript = await waitForTranscript(
          driver,
          taskId,
          proposal.toolCallId,
          (candidate) =>
            typeof candidate.live === "string" && candidate.live.includes("live-tick"),
          "live progress text",
          15_000,
        );
        assert.ok(liveTranscript.live?.includes("live-tick"));

        const finished = await client.waitForEvent({
          taskId,
          afterSeq: -1,
          timeoutMs: 60_000,
          predicate: (event) =>
            event.type === "tool.finished" &&
            event.runId === runId &&
            event.payload["toolCallId"] === proposal.toolCallId,
        });
        assert.equal(finished.schemaVersion, "2.1.0");

        // The durable projection row follows tool.finished in the provider
        // loop; wait for it before reading Canon so the excerpt/badge checks
        // and the Canon row read observe the same terminal state.
        const projectedEvent = await client.waitForEvent({
          taskId,
          afterSeq: finished.seq,
          timeoutMs: 60_000,
          predicate: (event) =>
            event.type === "tool.result_projected" &&
            event.runId === runId &&
            event.payload["toolCallId"] === proposal.toolCallId,
        });
        assert.equal(projectedEvent.schemaVersion, "2.1.0");

        const transcript = await waitForTranscript(
          driver,
          taskId,
          proposal.toolCallId,
          (candidate) =>
            candidate.phase === "succeeded" &&
            candidate.status === "Exited 0" &&
            // Truncation/redaction badges and the redacted excerpt are derived
            // from the asynchronously loaded bounded output excerpt.
            candidate.badges.includes("truncated") &&
            candidate.badges.includes("redacted") &&
            candidate.stdout.includes("[REDACTED:"),
          "finished transcript",
        );
        assert.ok(transcript.badges.includes("truncated"), `expected truncated badge: ${transcript.badges.join(",")}`);
        assert.ok(transcript.badges.includes("redacted"), `expected redacted badge: ${transcript.badges.join(",")}`);
        assert.equal(transcript.live === null || transcript.live === "", true, "live progress clears on terminal");
        assert.ok(transcript.stdout.includes("[REDACTED:"), "excerpt is redacted");
        assert.ok(Buffer.byteLength(transcript.stdout, "utf8") <= 8_192);
        assert.equal(transcript.stdout.includes("sk-AAAA"), false, "secret shape is absent from the excerpt");

        const canonPath = taskCanonPath(task);
        const rawCanon = readFileSync(canonPath, "utf8");
        assert.equal(rawCanon.includes("live-tick"), false);
        assert.equal(rawCanon.includes("sk-AAAA"), false);
        const envelopes = readStoredEnvelopes(canonPath);
        const rows = runEnvelopes(envelopes, runId);
        const finishedRow = rows.find(
          (row) =>
            row.type === "tool.finished" &&
            row.payload["toolCallId"] === proposal.toolCallId,
        );
        const stdoutRef = finishedRow?.payload["command"]?.["stdout"]?.["blob"]?.["ref"];
        assert.ok(typeof stdoutRef === "string" && stdoutRef.length > 0);
        const rawBlob = readFileSync(path.join(task.record.storageDir, "blobs", stdoutRef), "utf8");
        assert.ok(rawBlob.includes("live-tick"), "raw stdout blob is exact");
        assert.ok(rawBlob.includes("sk" + "-" + "A".repeat(24)), "raw stdout blob is unredacted by design");
        const projected = rows.find(
          (row) =>
            row.type === "tool.result_projected" &&
            row.payload["toolCallId"] === proposal.toolCallId,
        );
        assert.ok(
          Array.isArray(projected?.payload["redactions"]) &&
            projected?.payload["redactions"].includes("openai"),
        );
      } finally {
        client?.close();
        await driver.close().catch(() => undefined);
      }
    },
  },

  {
    id: "E2E-CMD-03",
    title: "Packaged command timeout: Timed out transcript + timed_out badge + COMMAND_TIMEOUT failure",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["A5", "C4", "C5"],
    async run(ctx) {
      const { driver } = await launchCommandE2e(ctx);
      let client: AutomationClient | null = null;
      try {
        const task = await createTaskThroughUi(driver, "Command Timeout Task");
        const taskId = task.record.taskId;
        await driver.mtSelectTaskViaUi(taskId);
        client = await connectWhenReady(driver.stateDirectory);
        const page = await pageOf(driver);
        const { runId } = await startIdleRunWithDeniedSetup(driver, client, page, taskId);

        const proposal = await driver.mtProposeCommand(taskId, TIMEOUT_COMMAND, ".", 1_000);
        assert.equal(proposal.state, "awaiting_approval");
        const card = await driver.mtCommandApprovalCard(taskId, proposal.toolCallId);
        assert.equal(card.commandText, TIMEOUT_COMMAND);
        const details = await page.evaluate(
          (payload: { taskId: string; toolCallId: string }) => {
            const doc = (globalThis as unknown as { document?: any }).document;
            return (
              doc?.querySelector(`[data-testid="mt-command-timeout-${payload.taskId}-${payload.toolCallId}"]`)
                ?.textContent ?? ""
            );
          },
          { taskId, toolCallId: proposal.toolCallId },
        );
        assert.match(details, /timeout: 1000 ms/);
        const approved = await driver.mtApproveCommandViaUi(taskId, proposal.toolCallId);
        assert.equal(approved.clicked, true);

        const failed = await client.waitForEvent({
          taskId,
          afterSeq: -1,
          timeoutMs: 60_000,
          predicate: (event) =>
            event.type === "tool.failed" &&
            event.runId === runId &&
            event.payload["toolCallId"] === proposal.toolCallId,
        });
        assert.equal(failed.schemaVersion, "2.1.0");

        const transcript = await waitForTranscript(
          driver,
          taskId,
          proposal.toolCallId,
          (candidate) => candidate.phase === "failed" && candidate.status === "Timed out",
          "timed-out transcript",
        );
        assert.equal(transcript.termination, "timed_out");
        assert.ok(transcript.badges.includes("timed_out"));
        assert.equal(transcript.status.includes("success"), false);

        const envelopes = readStoredEnvelopes(taskCanonPath(task));
        const rows = runEnvelopes(envelopes, runId);
        const failedRow = rows.find(
          (row) =>
            row.type === "tool.failed" &&
            row.payload["toolCallId"] === proposal.toolCallId,
        );
        assert.equal(failedRow?.payload["error"]?.["code"], "COMMAND_TIMEOUT");
        assert.equal(failedRow?.payload["stage"], "post_start");
        assert.equal(failedRow?.payload["sideEffectPossible"], true);
        assert.equal(failedRow?.payload["command"]?.["timeout"], true);
        assert.equal(failedRow?.payload["command"]?.["termination"], "timed_out");
        assert.equal(failedRow?.payload["command"]?.["exitCode"], null);
        assert.equal(
          rows.some((row) => row.type === "tool.outcome_unknown"),
          false,
          "a reaped timeout is a known failed outcome, not unresolved",
        );
        const tasksAfter = await client.listTasks();
        const summary = tasksAfter.tasks.find((item) => item.taskId === taskId);
        assert.equal(summary?.counts.unresolvedOutcomeCount ?? 0, 0);
      } finally {
        client?.close();
        await driver.close().catch(() => undefined);
      }
    },
  },

  {
    id: "E2E-CMD-04",
    title: "Packaged command cancel: Cancelled (COMMAND_CANCELLED), cancelled badge, run.cancelled once, no post-terminal events",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["A5", "C4", "C5"],
    async run(ctx) {
      const { driver } = await launchCommandE2e(ctx);
      let client: AutomationClient | null = null;
      try {
        const task = await createTaskThroughUi(driver, "Command Cancel Task");
        const taskId = task.record.taskId;
        await driver.mtSelectTaskViaUi(taskId);
        client = await connectWhenReady(driver.stateDirectory);
        const page = await pageOf(driver);
        const { runId } = await startIdleRunWithDeniedSetup(driver, client, page, taskId);

        const proposal = await driver.mtProposeCommand(taskId, CANCEL_COMMAND, ".", 60_000);
        assert.equal(proposal.state, "awaiting_approval");
        const card = await driver.mtCommandApprovalCard(taskId, proposal.toolCallId);
        assert.equal(card.commandText, CANCEL_COMMAND);
        const approved = await driver.mtApproveCommandViaUi(taskId, proposal.toolCallId);
        assert.equal(approved.clicked, true);
        await client.waitForEvent({
          taskId,
          afterSeq: -1,
          timeoutMs: 60_000,
          predicate: (event) =>
            event.type === "tool.started" &&
            event.runId === runId &&
            event.payload["toolCallId"] === proposal.toolCallId,
        });
        const pidPath = path.join(task.record.worktreePath, "e2e-cancel.pid");
        const started = await waitFor(
          async () => (existsSync(pidPath) ? true : null),
          15_000,
          50,
        );
        assert.equal(started, true, "the cancelled command started in the task worktree");

        const cancelled = await client.cancelRun({ taskId, reason: "stop command" });
        assert.equal(cancelled.ok, true, `cancelRun failed: ${JSON.stringify(cancelled.error)}`);
        const failed = await client.waitForEvent({
          taskId,
          afterSeq: -1,
          timeoutMs: 60_000,
          predicate: (event) =>
            event.type === "tool.failed" &&
            event.runId === runId &&
            event.payload["toolCallId"] === proposal.toolCallId,
        });
        const runCancelled = await client.waitForEvent({
          taskId,
          afterSeq: failed.seq,
          timeoutMs: 60_000,
          predicate: (event) => event.type === "run.cancelled" && event.runId === runId,
        });
        assert.equal(failed.schemaVersion, "2.1.0");
        assert.equal(runCancelled.schemaVersion, "2.1.0");

        const transcript = await waitForTranscript(
          driver,
          taskId,
          proposal.toolCallId,
          (candidate) => candidate.phase === "failed" && candidate.termination === "cancelled",
          "cancelled transcript",
        );
        assert.match(transcript.status, /Cancelled \(COMMAND_CANCELLED\)/);
        assert.ok(transcript.badges.includes("cancelled"));

        const envelopes = readStoredEnvelopes(taskCanonPath(task));
        const rows = runEnvelopes(envelopes, runId);
        const failedRow = rows.find(
          (row) => row.type === "tool.failed" && row.payload["toolCallId"] === proposal.toolCallId,
        );
        assert.equal(failedRow?.payload["error"]?.["code"], "COMMAND_CANCELLED");
        assert.equal(failedRow?.payload["stage"], "post_start");
        assert.equal(failedRow?.payload["sideEffectPossible"], true);
        assert.equal(failedRow?.payload["command"]?.["termination"], "cancelled");
        assert.equal(failedRow?.payload["command"]?.["exitCode"], null);
        assert.equal(rows.filter((row) => row.type === "run.cancelled").length, 1);
        assert.equal(rows.filter((row) => row.type === "tool.outcome_unknown").length, 0);
        const terminalIndex = rows.findIndex((row) => row.type === "run.cancelled");
        assert.ok(terminalIndex >= 0);
        assert.deepEqual(
          rows
            .slice(terminalIndex + 1)
            .filter((row) => /^(provider|tool|run)\./.test(row.type))
            .map((row) => row.type),
          [],
          "no run-work event follows run.cancelled",
        );
        const eventsAfter = await listTaskEvents(client, taskId);
        const runCancelledEvents = eventsAfter.filter(
          (event) => event.type === "run.cancelled" && event.runId === runId,
        );
        assert.equal(runCancelledEvents.length, 1);
      } finally {
        client?.close();
        await driver.close().catch(() => undefined);
      }
    },
  },

  {
    id: "E2E-CMD-05",
    title: "Packaged command outcome_unknown (sidecar crash after started) + user-only reconciliation UI",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["A5", "C4", "C5"],
    async run(ctx) {
      const { driver } = await launchCommandE2e(ctx);
      let client: AutomationClient | null = null;
      let orphanPidPath: string | null = null;
      try {
        const task = await createTaskThroughUi(driver, "Command Crash Task");
        const taskId = task.record.taskId;
        await driver.mtSelectTaskViaUi(taskId);
        client = await connectWhenReady(driver.stateDirectory);
        const page = await pageOf(driver);
        const { runId } = await startIdleRunWithDeniedSetup(driver, client, page, taskId);

        const proposal = await driver.mtProposeCommand(taskId, CRASH_COMMAND, ".", 60_000);
        assert.equal(proposal.state, "awaiting_approval");
        const card = await driver.mtCommandApprovalCard(taskId, proposal.toolCallId);
        assert.equal(card.commandText, CRASH_COMMAND);
        const approved = await driver.mtApproveCommandViaUi(taskId, proposal.toolCallId);
        assert.equal(approved.clicked, true);
        await client.waitForEvent({
          taskId,
          afterSeq: -1,
          timeoutMs: 60_000,
          predicate: (event) =>
            event.type === "tool.started" &&
            event.runId === runId &&
            event.payload["toolCallId"] === proposal.toolCallId,
        });
        orphanPidPath = path.join(task.record.worktreePath, "e2e-crash.pid");
        const started = await waitFor(
          async () => (existsSync(orphanPidPath!) ? true : null),
          15_000,
          50,
        );
        assert.equal(started, true, "the command started before the sidecar crash");

        const tasksBefore = await driver.mtListTasks();
        const beforeTask = tasksBefore.find((item) => item.record.taskId === taskId);
        const sidecarPid = beforeTask?.runtime.sidecarPid;
        assert.ok(typeof sidecarPid === "number" && sidecarPid > 0, "task sidecar pid is reported");
        killPid(sidecarPid);

        const unknown = await client.waitForEvent({
          taskId,
          afterSeq: -1,
          timeoutMs: 90_000,
          predicate: (event) =>
            event.type === "tool.outcome_unknown" && event.runId === runId,
        });
        assert.equal(unknown.schemaVersion, "2.1.0");
        const recovered = await waitFor(async () => {
          const tasks = await driver.mtListTasks();
          const current = tasks.find((item) => item.record.taskId === taskId);
          if (current === undefined) return null;
          if (current.runtime.sidecarPid === sidecarPid) return null;
          return current;
        }, 90_000, 250);
        assert.notEqual(recovered, null, "the task sidecar restarted after the crash");

        const transcript = await waitForTranscript(
          driver,
          taskId,
          proposal.toolCallId,
          (candidate) =>
            candidate.phase === "outcome_unknown" && candidate.status === "Outcome unknown",
          "outcome_unknown transcript",
          60_000,
        );
        assert.ok(transcript.badges.includes("outcome_unknown"));
        assert.ok(transcript.reconciliation !== null, "reconciliation panel is rendered");
        assert.match(transcript.reconciliation ?? "", /Outcome unknown/i);
        assert.match(transcript.reconciliation ?? "", /no automatic retry/i);
        assert.equal(transcript.reconciledResolution, null);

        const envelopesBefore = readStoredEnvelopes(taskCanonPath(task));
        const rowsBefore = runEnvelopes(envelopesBefore, runId);
        const unknownRow = rowsBefore.find(
          (row) => row.type === "tool.outcome_unknown" && row.payload["toolCallId"] === proposal.toolCallId,
        );
        assert.equal(unknownRow?.payload["reason"], "crash_after_started");
        assert.deepEqual(unknownRow?.payload["evidence"], {
          targetPath: ".",
          baseContentHash: null,
          plannedPostContentHash: null,
          observedContentHash: null,
          tempPresent: false,
          preImageRef: null,
        });

        const reconciled = await driver.mtReconcileCommandViaUi(
          taskId,
          proposal.toolCallId,
          "applied",
          "user confirmed effects",
        );
        assert.equal(reconciled.clicked, true);
        await client.waitForEvent({
          taskId,
          afterSeq: unknown.seq,
          timeoutMs: 60_000,
          predicate: (event) =>
            event.type === "tool.reconciled" &&
            event.runId === runId &&
            event.payload["toolCallId"] === proposal.toolCallId,
        });
        const resolvedTranscript = await waitForTranscript(
          driver,
          taskId,
          proposal.toolCallId,
          (candidate) => candidate.reconciledResolution === "applied",
          "reconciled transcript",
        );
        assert.equal(resolvedTranscript.reconciledResolution, "applied");

        const envelopesAfter = readStoredEnvelopes(taskCanonPath(task));
        const rowsAfter = runEnvelopes(envelopesAfter, runId);
        const reconciledRow = rowsAfter.find(
          (row) => row.type === "tool.reconciled" && row.payload["toolCallId"] === proposal.toolCallId,
        );
        assert.equal(reconciledRow?.payload["mode"], "user_decision");
        assert.equal(reconciledRow?.payload["resolution"], "applied");
        assert.equal(reconciledRow?.payload["decidedBy"], "user");
        assert.deepEqual(reconciledRow?.payload["evidence"], {
          targetPath: ".",
          baseContentHash: null,
          plannedPostContentHash: null,
          observedContentHash: null,
          tempPresent: false,
          preImageRef: null,
        });
        const tasksAfter = await client.listTasks();
        const summary = tasksAfter.tasks.find((item) => item.taskId === taskId);
        assert.equal(summary?.counts.unresolvedOutcomeCount ?? 0, 0);
      } finally {
        if (orphanPidPath !== null && existsSync(orphanPidPath)) {
          const pid = Number(readFileSync(orphanPidPath, "utf8"));
          if (Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid);
            } catch {
              // the process may already have exited
            }
          }
        }
        client?.close();
        await driver.close().catch(() => undefined);
      }
    },
  },

  {
    id: "E2E-CMD-06",
    title:
      "Normal package negotiates 2.1.0 and ships command support; deterministic provider/E2E surface exist only in the E2E build",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["A5", "C4", "C5"],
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

      const normalComposition = readCompositionText(normal);
      const e2eComposition = readCompositionText(discovery.app.executable);
      assert.ok(
        normalComposition.includes("@violette/command-exec"),
        "normal composition includes the command executor package",
      );
      assert.ok(
        normalComposition.includes("COMMAND_TIMEOUT"),
        "normal composition includes the 2.1.0 command tool surface",
      );
      for (const forbidden of [
        "violette-e2e-local",
        "DeterministicLocalProvider",
        "[command-tool]",
        "command-ok",
      ]) {
        assert.equal(
          normalComposition.includes(forbidden),
          false,
          `normal composition must not include E2E-only marker ${forbidden}`,
        );
      }
      for (const marker of ["violette-e2e-local", "[command-tool]", "@violette/command-exec"]) {
        assert.equal(
          e2eComposition.includes(marker),
          true,
          `E2E composition carries ${marker}`,
        );
      }

      const projectRoot = path.join(ctx.tempDir, "normal-project");
      prepareGitProject(projectRoot);
      const driver = await PackagedAppDriver.launch({
        executable: normal,
        runDir: ctx.tempDir,
        e2e: false,
        automation: "read-only",
        projectRoot,
      });
      let client: AutomationClient | null = null;
      try {
        client = await connectWhenReady(driver.stateDirectory);
        const status = await waitFor(async () => {
          const current = await client!.getStatus();
          if (current.apiVersion !== "1.1") return null;
          if (current.profile !== "read-only" || current.build.e2e !== false) return null;
          return current;
        }, 60_000);
        assert.notEqual(status, null, "normal package read-only Automation did not become ready");
        for (const forbidden of ["proposeCommand", "startTask", "decideTool", "executeTool"]) {
          assert.equal(
            status!.methods.includes(forbidden),
            false,
            `normal read-only automation never exposes ${forbidden}`,
          );
        }
        const page = await pageOf(driver);
        const e2eSurface = await page.evaluate(() => {
          const global = globalThis as unknown as Record<string, unknown>;
          return typeof global["__violetteE2E"];
        }, undefined);
        assert.equal(e2eSurface, "undefined", "normal package exposes no E2E control surface");

        // Create a task through the product UI; the normal package has no E2E
        // hooks, so this is real DOM interaction.
        await clickTestId(page, "new-task-button");
        await fillTestId(page, "create-title-input", "Normal Command Capability Task");
        await clickTestId(page, "create-submit");
        const created = await waitFor(async () => {
          const snapshot = await page.evaluate(() => {
            const doc = (globalThis as unknown as { document?: any }).document;
            const progress = doc?.querySelector('[data-testid="create-progress"]');
            if (progress === null || progress === undefined) return null;
            const kind = progress.getAttribute("data-progress") ?? "";
            if (kind !== "ready" && kind !== "failed") return null;
            return { kind, text: progress.textContent ?? "" };
          }, undefined);
          return snapshot;
        }, 90_000, 250);
        assert.notEqual(created, null, "normal UI task creation did not settle");
        assert.equal(
          created!.kind,
          "ready",
          `normal package task creation failed: ${created!.text}`,
        );
        const listed = await waitFor(async () => {
          const tasks = await client!.listTasks();
          const task = tasks.tasks.find((item) => item.title === "Normal Command Capability Task");
          if (task === undefined) return null;
          if (task.runtime.sidecarPid === null) return null;
          return task;
        }, 90_000, 250);
        assert.notEqual(listed, null, "the UI-created task was listed with a live sidecar");
        const taskStatus = await waitFor(async () => {
          const current = await client!.getStatus({ taskId: listed!.taskId });
          if (current.runtime.contractVersion !== "2.1.0") return null;
          return current;
        }, 60_000, 250);
        assert.notEqual(
          taskStatus,
          null,
          "the normal package task sidecar negotiated contract 2.1.0",
        );
        assert.equal(taskStatus!.runtime.contractVersion, "2.1.0");
        assert.ok((taskStatus!.runtime.sidecarPid ?? 0) > 0);
      } finally {
        client?.close();
        await driver.close().catch(() => undefined);
        rmSync(projectRoot, { recursive: true, force: true });
      }
    },
  },
];
