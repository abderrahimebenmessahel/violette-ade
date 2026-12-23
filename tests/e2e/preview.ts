/// <reference lib="dom" />
/**
 * Packaged preview E2E cases (E2E-PV-01..E2E-PV-05).
 *
 * These drive the designated E2E package (and the normal package for
 * E2E-PV-04) through the real Theia shell, real multi-task backend and real A3
 * sidecars. The preview fixture pages are disposable loopback pages served by
 * the test process; no test runtime or in-process model loop is used.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import {
  AutomationClient,
  type AutomationEvent,
  type AutomationTaskSummary,
} from "@violette/automation-api";
import {
  CaseNotApplicable,
  CaseNotRun,
  PackagedAppDriver,
  discoverPackagedApp,
  inspectAutomationArtifactMarkers,
  readStoredCanonRows,
  waitFor,
} from "@violette/verification";
import type { E2EMultiTaskSummary, VerificationCase } from "@violette/verification";
import { startFixtureServer, type FixtureServer } from "../support/preview.js";

const REQUIREMENT =
  "E2E-PV-01..E2E-PV-05 — packaged preview E2E (designated E2E build, real sidecars, normal package)";
const INITIAL_CONTENT = "alpha\nbeta\ngamma\n";
const UPDATED_CONTENT = "alpha\nBETA\ngamma\n";

const PAGE_A = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<main>
  <h1>Preview Fixture A</h1>
  <button data-testid="save" aria-label="Save A">Save A E2E_PV_MARKER_A</button>
  <div id="marker-a">E2E_PV_MARKER_A</div>
</main>
<script>
  window.__pageTicks = 0;
  setInterval(function(){ window.__pageTicks += 1; }, 50);
</script>
</body></html>`;

const PAGE_B = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<main>
  <h1>Preview Fixture B</h1>
  <button data-testid="save" aria-label="Save B">Save B E2E_PV_MARKER_B</button>
  <div id="marker-b">E2E_PV_MARKER_B</div>
</main>
<script>
  window.__pageTicks = 0;
  setInterval(function(){ window.__pageTicks += 1; }, 50);
</script>
</body></html>`;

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
  if (!existsSync(path.join(root, ".git"))) {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.email", "pv-e2e@violette.invalid"]);
    git(root, ["config", "user.name", "PV E2E"]);
    git(root, ["config", "core.autocrlf", "false"]);
    writeFileSync(path.join(root, "README.md"), "initial\n", "utf8");
    writeFileSync(path.join(root, "review-target.txt"), INITIAL_CONTENT, "utf8");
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

async function launchE2e(
  ctx: Parameters<VerificationCase["run"]>[0],
  executable: string,
  runDir = ctx.tempDir,
): Promise<PackagedAppDriver> {
  const e2eRoot = path.join(runDir, "e2e-root");
  prepareGitProject(e2eRoot);
  const driver = await PackagedAppDriver.launch({
    executable,
    runDir,
    e2e: true,
    automation: "e2e",
    deterministicProvider: true,
  });
  await waitForE2eSurface(driver);
  await driver.call<{ ready: boolean }>("ready");
  return driver;
}

async function createTaskThroughAutomation(
  client: AutomationClient,
  title: string,
): Promise<E2EMultiTaskSummary> {
  const created = await client.createTask({ title });
  assert.equal(created.apiVersion, "1.1");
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

function pageOf(driver: PackagedAppDriver): Promise<Page> {
  return driver.page() as unknown as Promise<Page>;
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

function parsePreviewBlocks(text: string): Array<Record<string, any>> {
  const blocks: Array<Record<string, any>> = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] !== '<violette-preview-context version="1" trust="untrusted-data">') continue;
    const jsonLine = lines[index + 1] ?? "";
    try {
      const parsed = JSON.parse(jsonLine) as Record<string, any>;
      if (parsed["attachment"]) blocks.push(parsed);
    } catch {
      // invalid blocks are not provenance
    }
  }
  return blocks;
}

interface StoredUserMessage {
  seq: number;
  runId: string | null;
  text: string;
  textHash: string | null;
  bytes: number | null;
}

/**
 * Read durable user.message rows straight from the stored Canon branch.
 * The Automation API deliberately withholds raw user-authored text (it
 * exposes only textHash/bytes), so Canon is the authority for the composed
 * message bytes.
 */
function readStoredUserMessages(canonPath: string): StoredUserMessage[] {
  const messages: StoredUserMessage[] = [];
  for (const line of readFileSync(canonPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const envelope = (parsed as { envelope?: Record<string, unknown> })?.envelope;
    if (envelope?.["type"] !== "user.message") continue;
    const payload = envelope["payload"] as Record<string, unknown> | undefined;
    if (payload === undefined || typeof payload["text"] !== "string") continue;
    messages.push({
      seq: typeof envelope["seq"] === "number" ? envelope["seq"] : -1,
      runId: typeof envelope["runId"] === "string" ? envelope["runId"] : null,
      text: payload["text"],
      textHash: typeof payload["textHash"] === "string" ? payload["textHash"] : null,
      bytes: typeof payload["bytes"] === "number" ? payload["bytes"] : null,
    });
  }
  return messages.sort((left, right) => left.seq - right.seq);
}

function canonPathForTask(task: {
  record: { storageDir: string; canonBranchId: string };
}): string {
  return path.join(
    task.record.storageDir,
    "canon",
    `${encodeURIComponent(task.record.canonBranchId)}.branch`,
  );
}

function productNameStateFile(stateDir: string): string | null {
  const projects = path.join(stateDir, "projects");
  if (!existsSync(projects)) return null;
  for (const entry of readdirSync(projects)) {
    const candidate = path.join(projects, entry, "preview-state.json");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function walkFiles(directory: string, skip = new Set<string>()): string[] {
  if (!existsSync(directory)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(absolute, skip));
    else if (entry.isFile()) results.push(absolute);
  }
  return results;
}

async function clickTestId(page: Page, testId: string): Promise<void> {
  const selector = `[data-testid="${testId}"]`;
  const locator = page.locator(selector);
  await locator.waitFor({ state: "attached", timeout: 30_000 });
  await locator.evaluate((element: any) => {
    if (element.disabled === true) {
      throw new Error(`element is disabled: ${String(element.getAttribute("data-testid"))}`);
    }
    element.click();
  });
}

async function fillTestId(page: Page, testId: string, value: string): Promise<void> {
  const selector = `[data-testid="${testId}"]`;
  const locator = page.locator(selector);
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

/** Open the Browser tab and fail clearly if the preview bridge is missing. */
async function openBrowserTab(page: Page): Promise<void> {
  await page.locator('[data-testid="mt-tab-browser"]').waitFor({ state: "attached", timeout: 30_000 });
  await clickTestId(page, "mt-tab-browser");
  await page.locator('[data-testid="preview-panel"]').waitFor({ state: "visible", timeout: 15_000 });
  const unavailable = await page.locator('[data-testid="preview-unavailable"]').count();
  assert.equal(
    unavailable,
    0,
    "B1/B2: the packaged preview panel renders 'Browser preview is unavailable in this build (the app-window preview bridge is not present)'; there is no window.violettePreview preload adapter wired to PreviewManager/PreviewIpcService",
  );
}

async function openTaskTab(page: Page): Promise<void> {
  await page.locator('[data-testid="mt-tab-task"]').waitFor({ state: "attached", timeout: 10_000 });
  await clickTestId(page, "mt-tab-task");
}

async function enterPreviewUrl(page: Page, url: string): Promise<void> {
  await page.locator('[data-testid="preview-address"]').waitFor({ state: "attached", timeout: 10_000 });
  await fillTestId(page, "preview-address", url);
  await clickTestId(page, "preview-go");
}

async function waitPreviewReady(page: Page, timeoutMs = 30_000): Promise<void> {
  await page.waitForFunction(
    () => {
      const picker = document.querySelector<HTMLButtonElement>(
        '[data-testid="preview-picker-toggle"]',
      );
      return picker !== null && !picker.disabled;
    },
    undefined,
    { timeout: timeoutMs },
  );
}

async function pickInPreview(
  driver: PackagedAppDriver,
  page: Page,
  baseUrl: string,
  selector: string,
): Promise<void> {
  const toggle = page.locator('[data-testid="preview-picker-toggle"]');
  await toggle.waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await toggle.isDisabled(), false, "picker toggle is enabled when the page is ready");
  await clickTestId(page, "preview-picker-toggle");
  const picked = await waitFor(async () => {
    const clicked = await driver.evaluateMain(
      async ({ webContents }: any, args: { baseUrl: string; selector: string }) => {
        for (const wc of webContents.getAllWebContents()) {
          try {
            const url = wc.getURL();
            if (!url.startsWith(args.baseUrl)) continue;
            const ready = await wc.executeJavaScript(
              "!!document.querySelector('[data-violette-picker-host]')",
              true,
            );
            if (ready !== true) continue;
            const dispatched = await wc.executeJavaScript(
              `(function(){ var el = document.querySelector(${JSON.stringify(args.selector)}); if (!el) return false; el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true })); return true; })()`,
              true,
            );
            if (dispatched === true) return true;
          } catch {
            // WebContents may be navigating or not a preview page.
          }
        }
        return null;
      },
      { baseUrl, selector },
    );
    return clicked === true ? true : null;
  }, 20_000, 150);
  if (picked !== true) {
    const diagnostics = await page
      .evaluate(() => ({
        error: document.querySelector('[data-testid="preview-error"]')?.textContent ?? null,
        notice: document.querySelector('[data-testid="preview-status-notice"]')?.textContent ?? null,
        hint: document.querySelector('[data-testid="preview-picker-hint"]') !== null,
        status: document.querySelector('[data-testid="preview-status"]')?.getAttribute("data-status") ?? null,
      }))
      .catch(() => null);
    assert.fail(
      `preview picker did not select ${selector}: ${JSON.stringify(diagnostics)}`,
    );
  }
  await page
    .locator('[data-testid="preview-selection-card"]')
    .waitFor({ state: "visible", timeout: 15_000 });
}

/** Count staged attachment chip roots (the prefix also matches chip sub-elements). */
async function countStagedChips(page: Page): Promise<number> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid^="preview-chip-"]')).filter(
      element => element.parentElement?.closest('[data-testid^="preview-chip-"]') === null,
    ).length,
  );
}

async function addSelectionAndBackToComposer(page: Page): Promise<void> {
  await clickTestId(page, "preview-add-to-message");
  await openTaskTab(page);
  await page
    .locator('[data-testid="preview-composer-staging"]')
    .waitFor({ state: "visible", timeout: 10_000 });
  const chips = await countStagedChips(page);
  assert.ok(chips >= 1, "composer shows the staged preview chip");
}

async function sendComposer(page: Page, text: string): Promise<void> {
  await openTaskTab(page);
  await page.locator('[data-testid="mt-composer"]').waitFor({ state: "attached", timeout: 10_000 });
  await fillTestId(page, "mt-composer", text);
  const button = page.locator('[data-testid="mt-start-run"]');
  assert.equal(await button.isDisabled(), false, "Start run is enabled once the run is idle");
  await clickTestId(page, "mt-start-run");
}

async function completeDeterministicRun(
  client: AutomationClient,
  taskId: string,
  runId: string,
): Promise<void> {
  const proposal = await waitForWriteProposal(client, taskId, runId, -1);
  const decided = await client.decideTool({
    taskId,
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    decision: "approve",
  });
  assert.equal(decided.ok, true, JSON.stringify(decided.error));
  const executed = await client.executeTool({
    taskId,
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
  });
  assert.equal(executed.ok, true, JSON.stringify(executed.error));
  await client.waitForEvent({
    taskId,
    afterSeq: -1,
    timeoutMs: 60_000,
    predicate: event => event.type === "run.completed" && event.runId === runId,
  });
}

async function withPackagedE2e(
  ctx: Parameters<VerificationCase["run"]>[0],
  run: (driver: PackagedAppDriver, executable: string, fixture: FixtureServer) => Promise<void>,
): Promise<void> {
  if (process.platform !== "win32") {
    throw new CaseNotApplicable(`packaged Windows E2E is not applicable on ${process.platform}`);
  }
  const discovery = discoverPackagedApp({
    workspaceRoot: ctx.workspaceRoot,
    composition: ctx.composition,
  });
  if (discovery.app === null) throw new CaseNotRun(discovery.reason);
  const fixture = await startFixtureServer({
    "/a": { body: PAGE_A },
    "/b": { body: PAGE_B },
  });
  const driver = await launchE2e(ctx, discovery.app.executable);
  try {
    await run(driver, discovery.app.executable, fixture);
  } finally {
    await driver.close().catch(() => undefined);
    await fixture.close();
  }
}

export const packagedPreviewCases: VerificationCase[] = [
  {
    id: "E2E-PV-01",
    title: "Packaged preview element context flows through composer, real sidecar and deterministic provider",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["B1", "B2", "B3"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E requires a real composition");
      await withPackagedE2e(ctx, async (driver, _executable, fixture) => {
        const client = await connectWhenReady(driver.stateDirectory);
        try {
          const taskA = await createTaskThroughUi(driver, "Preview Task A");
          const taskB = await createTaskThroughUi(driver, "Preview Task B");
          const idA = taskA.record.taskId;
          const idB = taskB.record.taskId;
          await driver.mtSelectTaskViaUi(idA);
          const page = await pageOf(driver);
          await openBrowserTab(page);
          const previewUrl = `${fixture.baseUrl}/a`;
          await enterPreviewUrl(page, previewUrl);
          await waitPreviewReady(page);
          await pickInPreview(driver, page, fixture.baseUrl, '[data-testid="save"]');
          const cardSelector = await page
            .locator('[data-testid="preview-card-selector"]')
            .textContent();
          assert.equal(cardSelector?.trim(), '[data-testid="save"]');
          const cardExcerpt = await page.locator('[data-testid="preview-card-excerpt"]').textContent();
          assert.ok((cardExcerpt ?? "").includes("Save A"));
          await addSelectionAndBackToComposer(page);
          const instruction = "Update the save button styling";
          await sendComposer(page, instruction);
          const userMessage = await client.waitForEvent({
            taskId: idA,
            afterSeq: -1,
            timeoutMs: 60_000,
            predicate: event => event.type === "user.message",
          });
          // Automation API events withhold raw user-authored text and expose
          // only textHash/bytes; the durable Canon row carries the message.
          assert.equal(
            Object.prototype.hasOwnProperty.call(userMessage.payload, "text"),
            false,
            "Automation API withholds raw user.message text",
          );
          const canonPath = canonPathForTask(taskA);
          const canon = readStoredCanonRows(canonPath);
          assert.equal(canon.unparsedLines, 0);
          const storedMessages = readStoredUserMessages(canonPath);
          assert.equal(storedMessages.length, 1, "one durable user.message row");
          const storedMessage = storedMessages[0]!;
          assert.equal(storedMessage.runId, String(userMessage.runId ?? ""));
          const text = storedMessage.text;
          assert.ok(text.startsWith(instruction));
          const blocks = parsePreviewBlocks(text);
          assert.equal(blocks.length, 1, "one preview context block in user.message");
          const attachment = blocks[0]!["attachment"];
          assert.equal(attachment["taskId"], idA);
          assert.equal(attachment["url"], previewUrl);
          assert.equal(attachment["selector"], '[data-testid="save"]');
          assert.equal(attachment["kind"], "preview-element");
          assert.ok(typeof attachment["capturedAt"] === "string");
          assert.match(String(attachment["hashes"]?.snippetSha256 ?? ""), /^[0-9a-f]{64}$/);
          for (const forbidden of ["localOnly", "screenshot", "image"]) {
            assert.equal(Object.prototype.hasOwnProperty.call(attachment, forbidden), false);
          }
          assert.equal(
            Object.prototype.hasOwnProperty.call(attachment, "visibleText"),
            false,
            "raw page text is not a top-level attachment field",
          );
          // PREVIEW_DECISIONS §1 permits a bounded excerpt inside `excerpt`;
          // the marker must not appear elsewhere in the message.
          const withoutExcerpt = text.replace(/"excerpt":\{[^}]*\}/g, "");
          assert.equal(withoutExcerpt.includes("E2E_PV_MARKER_A"), false);
          assert.equal(text.includes("screenshot"), false);
          const { createHash } = await import("node:crypto");
          assert.equal(
            userMessage.payload["textHash"],
            createHash("sha256").update(text, "utf8").digest("hex"),
          );
          assert.equal(userMessage.payload["bytes"], Buffer.byteLength(text, "utf8"));
          const runId = String(userMessage.runId ?? "");
          assert.ok(runId.length > 0);
          await completeDeterministicRun(client, idA, runId);
          const canonText = readFileSync(canonPath, "utf8");
          assert.ok(canonText.includes("E2E_PV_MARKER_A"));
          assert.equal(canonText.includes("screenshot"), false);
          const eventsA = await listTaskEvents(client, idA);
          for (const event of eventsA) {
            if (event.type === "user.message") continue;
            assert.equal(
              JSON.stringify(event.payload).includes("E2E_PV_MARKER_A"),
              false,
              `non-message event ${event.type} carries no raw page text`,
            );
          }
          const eventsB = await listTaskEvents(client, idB);
          assert.equal(
            eventsB.filter(
              event =>
                event.type === "user.message" ||
                event.type === "run.started" ||
                event.type === "provider.started",
            ).length,
            0,
            "task B has no message or run state",
          );
          assert.equal(
            eventsB.every(
              event => event.type === "runtime.started" || event.type === "runtime.restarted",
            ),
            true,
            "task B only has its bootstrap runtime row",
          );
          assert.equal(
            JSON.stringify(eventsB).includes("E2E_PV_MARKER_A"),
            false,
            "task B carries no content from task A",
          );
        } finally {
          client.close();
        }
      });
    },
  },
  {
    id: "E2E-PV-02",
    title: "Packaged per-task preview state, view destruction, reload, restart and two windows",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["B1", "B2", "B3"],
    async run(ctx) {
      assert.equal(ctx.composition.kind === "real", true);
      if (process.platform !== "win32") {
        throw new CaseNotApplicable(`packaged Windows E2E is not applicable on ${process.platform}`);
      }
      const discovery = discoverPackagedApp({
        workspaceRoot: ctx.workspaceRoot,
        composition: ctx.composition,
      });
      if (discovery.app === null) throw new CaseNotRun(discovery.reason);
      const fixture = await startFixtureServer({
        "/a": { body: PAGE_A },
        "/b": { body: PAGE_B },
      });
      let driver: PackagedAppDriver | null = null;
      try {
        driver = await launchE2e(ctx, discovery.app.executable);
        const client = await connectWhenReady(driver.stateDirectory);
        let idA: string;
        let idB: string;
        try {
          const taskA = await createTaskThroughUi(driver, "State Task A");
          const taskB = await createTaskThroughUi(driver, "State Task B");
          idA = taskA.record.taskId;
          idB = taskB.record.taskId;
          await driver.mtSelectTaskViaUi(idA);
          const page = await pageOf(driver);
          await openBrowserTab(page);
          await enterPreviewUrl(page, `${fixture.baseUrl}/a`);
          await waitPreviewReady(page);
          await clickTestId(page, "preview-device-mobile");
          await enterPreviewUrl(page, `${fixture.baseUrl}/a/details`);
          await waitPreviewReady(page);
          assert.equal(
            await page.locator('[data-testid="preview-device-mobile"]').getAttribute("data-active"),
            "true",
          );
          // Switching tasks preserves per-task state and destroys the old view.
          await driver.mtSelectTaskViaUi(idB);
          await openBrowserTab(page);
          await enterPreviewUrl(page, `${fixture.baseUrl}/b`);
          await waitPreviewReady(page);
          await clickTestId(page, "preview-device-desktop");
          const liveViews = await driver.evaluateMain(async ({ webContents }: any) => {
            const urls: string[] = [];
            for (const wc of webContents.getAllWebContents()) {
              try {
                const url = wc.getURL();
                if (url.startsWith("http://127.0.0.1")) urls.push(url);
              } catch {
                // ignore destroyed contents
              }
            }
            return urls;
          });
          assert.equal(
            liveViews.some(url => url.includes("/a/")),
            false,
            "switching tasks destroyed task A's preview view",
          );
          await driver.mtSelectTaskViaUi(idA);
          await openBrowserTab(page);
          await waitPreviewReady(page);
          assert.equal(
            await page.locator('[data-testid="preview-address"]').inputValue(),
            `${fixture.baseUrl}/a/details`,
          );
          assert.equal(
            await page.locator('[data-testid="preview-device-mobile"]').getAttribute("data-active"),
            "true",
          );
          await clickTestId(page, "preview-reload");
          await waitPreviewReady(page);
          // Restart restores URL/history/device but not cookies/opt-ins/chips.
          const runDir = ctx.tempDir;
          await driver.close();
          driver = await launchE2e(ctx, discovery.app.executable, runDir);
          const client2 = await connectWhenReady(driver.stateDirectory);
          try {
            await driver.mtSelectTaskViaUi(idA);
            const page2 = await pageOf(driver);
            await openBrowserTab(page2);
            await waitPreviewReady(page2);
            assert.equal(
              await page2.locator('[data-testid="preview-address"]').inputValue(),
              `${fixture.baseUrl}/a/details`,
            );
            assert.equal(
              await page2.locator('[data-testid="preview-device-mobile"]').getAttribute("data-active"),
              "true",
            );
            assert.equal(await page2.locator('[data-testid="preview-optin"]').count(), 0);
            assert.equal(
              await page2.locator('[data-testid="preview-composer-staging"]').count(),
              0,
              "staged chips are not persisted",
            );
            const stateFile = productNameStateFile(driver.stateDirectory);
            if (stateFile !== null) {
              const text = readFileSync(stateFile, "utf8");
              assert.equal(text.includes("E2E_PV_MARKER_A"), false);
              assert.equal(text.includes("E2E_PV_MARKER_B"), false);
              assert.equal(/cookie|externalAllowedOrigins|selection|excerpt/i.test(text), false);
            }
            // Two windows remain task-scoped: the new window has its own
            // per-window selection, so select the task there through the
            // same UI control path used by the first window.
            const secondPage = (await driver.spawnSecondInstance()) as unknown as Page;
            await secondPage.evaluate(async (taskId: string) => {
              const surface = (globalThis as unknown as Record<string, unknown>)["__violetteE2E"] as
                | { mtSelectTaskViaUi?(id: string): Promise<{ selected: boolean }> }
                | undefined;
              if (surface === undefined || typeof surface.mtSelectTaskViaUi !== "function") {
                throw new Error("second window does not expose the E2E control surface");
              }
              await surface.mtSelectTaskViaUi(taskId);
            }, idA);
            await secondPage.locator('[data-testid="mt-tab-browser"]').waitFor({
              state: "visible",
              timeout: 60_000,
            });
            assert.notEqual(page2, secondPage);
          } finally {
            client2.close();
          }
        } finally {
          client.close();
        }
      } finally {
        if (driver !== null) await driver.close().catch(() => undefined);
        await fixture.close();
      }
    },
  },
  {
    id: "E2E-PV-03",
    title: "Packaged navigation negatives and task/session-scoped external HTTPS opt-in",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["B1", "B2", "B3"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E requires a real composition");
      await withPackagedE2e(ctx, async (driver, _executable, fixture) => {
        const client = await connectWhenReady(driver.stateDirectory);
        try {
          const taskA = await createTaskThroughUi(driver, "Negative Task A");
          await driver.mtSelectTaskViaUi(taskA.record.taskId);
          const page = await pageOf(driver);
          await openBrowserTab(page);
          const negatives: Array<[string, string]> = [
            ["file:///C:/Windows/win.ini", "scheme_not_allowed"],
            ["javascript:alert(1)", "scheme_not_allowed"],
            ["data:text/html,<script>alert(1)</script>", "scheme_not_allowed"],
            ["http://example.com/", "external_http_not_allowed"],
            ["https://example.com/", "external_https_requires_opt_in"],
          ];
          for (const [url, reason] of negatives) {
            await enterPreviewUrl(page, url);
            const blocked = page.locator('[data-testid="preview-blocked"]');
            await blocked.waitFor({ state: "visible", timeout: 15_000 });
            assert.equal(await blocked.getAttribute("data-reason"), reason, `${url} reason`);
          }
          const views = await driver.evaluateMain(async ({ BrowserWindow, webContents }: any) => {
            // The trusted app renderer window itself loads the Theia frontend
            // from app.asar over file://; only other WebContents (preview
            // views) must never hold a blocked scheme.
            const appWindowIds = new Set<number>(
              BrowserWindow.getAllWindows().map((win: any) => win.webContents.id),
            );
            const urls: string[] = [];
            for (const wc of webContents.getAllWebContents()) {
              if (appWindowIds.has(wc.id)) continue;
              try {
                const url = wc.getURL();
                if (/^(file|javascript|data):/.test(url)) urls.push(url);
              } catch {
                // ignore
              }
            }
            return urls;
          });
          assert.deepEqual(views, [], "no blocked scheme ever loads");
          const optIn = page.locator('[data-testid="preview-optin"]');
          await optIn.waitFor({ state: "visible", timeout: 15_000 });
          assert.equal(await optIn.getAttribute("data-origin"), "https://example.com");
          await clickTestId(page, "preview-optin-cancel");
          await optIn.waitFor({ state: "detached", timeout: 10_000 });
          assert.equal(await optIn.count(), 0);
          await enterPreviewUrl(page, "https://example.com/");
          await optIn.waitFor({ state: "visible", timeout: 15_000 });
          await clickTestId(page, "preview-optin-allow");
          await optIn.waitFor({ state: "detached", timeout: 10_000 });
          assert.equal(await optIn.count(), 0);
          await page.waitForFunction(
            () =>
              document
                .querySelector('[data-testid="preview-external-indicator"]')
                ?.getAttribute("data-count") === "1",
            undefined,
            { timeout: 10_000 },
          );
          assert.equal(
            await page.locator('[data-testid="preview-external-indicator"]').getAttribute("data-count"),
            "1",
          );
          // Allow never auto-navigates; the user issues a fresh Go.
          const viewsAfterAllow = await driver.evaluateMain(async ({ webContents }: any) =>
            webContents
              .getAllWebContents()
              .map((wc: any) => {
                try {
                  return wc.getURL();
                } catch {
                  return "";
                }
              })
              .filter((url: string) => url === "https://example.com/"),
          );
          assert.deepEqual(viewsAfterAllow, []);
          await clickTestId(page, "preview-reload");
          // Restart requires a fresh opt-in.
          const runDir = ctx.tempDir;
          await driver.close();
          const restarted = await launchE2e(ctx, discoveryOrDefault(ctx), runDir);
          const page2 = await pageOf(restarted);
          try {
            await restarted.mtSelectTaskViaUi(taskA.record.taskId);
            await openBrowserTab(page2);
            await enterPreviewUrl(page2, "https://example.com/");
            const optIn2 = page2.locator('[data-testid="preview-optin"]');
            await optIn2.waitFor({ state: "visible", timeout: 15_000 });
            assert.equal(
              await page2.locator('[data-testid="preview-external-indicator"]').getAttribute("data-count"),
              "0",
            );
          } finally {
            await restarted.close().catch(() => undefined);
          }
          void fixture;
        } finally {
          client.close();
        }
      });
    },
  },
  {
    id: "E2E-PV-04",
    title: "Normal package has no E2E preview hooks and its preview panel works without E2E control methods",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["B1", "B2", "B3"],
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

      for (const [label, executable, variant] of [
        ["normal", normal, "production"],
        ["e2e", discovery.app.executable, "e2e"],
      ] as const) {
        const resources = path.join(path.dirname(executable), "resources");
        const asarPath = path.join(resources, "app.asar");
        assert.equal(existsSync(asarPath), true, `${label} app.asar is missing`);
        const asar = readFileSync(asarPath);
        const markerResult = inspectAutomationArtifactMarkers(asar, variant, asarPath);
        assert.deepEqual(markerResult.findings, [], `${label} automation marker separation`);
        assert.equal(asar.includes(Buffer.from("violette-preview-")), true, `${label} ships preview code`);
        assert.equal(
          asar.includes(Buffer.from("/services/violette/preview")),
          true,
          `${label} ships the preview service path`,
        );
        if (variant === "production") {
          for (const marker of [
            "__violetteE2E",
            "violettePreviewE2E",
            "__violettePreview",
            "VIOLETTE_PREVIEW_E2E",
            "preview-e2e-hook",
          ]) {
            assert.equal(
              asar.includes(Buffer.from(marker, "utf8")),
              false,
              `normal package contains no E2E preview hook marker ${marker}`,
            );
          }
        }
      }

      // Use a short temporary root: the CI artifacts path is long enough that
      // the normal package's task worktree path would exceed git's Windows
      // `$GIT_DIR` length limit and task creation would fail with
      // TASK_WORKTREE_INVALID.
      const shortRoot = mkdtempSync(path.join(os.tmpdir(), "nade-pv04-"));
      const projectRoot = path.join(shortRoot, "p");
      prepareGitProject(projectRoot);
      const fixture = await startFixtureServer({
        "/a": { body: PAGE_A },
        "/b": { body: PAGE_B },
      });
      const driver = await PackagedAppDriver.launch({
        executable: normal,
        runDir: path.join(shortRoot, "r"),
        e2e: false,
        automation: "read-only",
        projectRoot,
      });
      try {
        const page = await pageOf(driver);
        await page.waitForLoadState("domcontentloaded").catch(() => undefined);
        const hasSurface = await page.evaluate(() => {
          const global = globalThis as unknown as Record<string, unknown>;
          return typeof global["__violetteE2E"] !== "undefined";
        }, undefined);
        assert.equal(hasSurface, false, "normal package exposes no E2E control surface");
        const uiReady = await waitFor(async () => {
          const present = await page
            .evaluate(
              () => typeof document.querySelector('[data-testid="task-sidebar"]') !== "undefined" &&
                document.querySelector('[data-testid="task-sidebar"]') !== null,
              undefined,
            )
            .catch(() => false);
          return present === true ? true : null;
        }, 60_000, 250);
        assert.equal(uiReady, true, "normal shell UI became ready");
        // Create a task through the product UI (no E2E hooks).
        await clickTestId(page, "new-task-button");
        await fillTestId(page, "create-title-input", "Normal Preview Task");
        await clickTestId(page, "create-submit");
        const createOutcome = await waitFor(async () => {
          const snapshot = await page
            .evaluate(() => {
              const progress = document.querySelector('[data-testid="create-progress"]');
              if (progress === null) return null;
              const kind = progress.getAttribute("data-progress") ?? "";
              if (kind !== "ready" && kind !== "failed") return null;
              return {
                kind,
                text: progress.textContent ?? "",
                reason:
                  document.querySelector('[data-testid="create-failed-reason"]')?.textContent ?? null,
              };
            })
            .catch(() => null);
          return snapshot;
        }, 90_000, 250);
        assert.ok(createOutcome, "task creation did not settle within 90s");
        assert.equal(
          createOutcome!.kind,
          "ready",
          `task creation failed: ${createOutcome!.text} ${createOutcome!.reason ?? ""}`,
        );
        await openBrowserTab(page);
        await enterPreviewUrl(page, `${fixture.baseUrl}/a`);
        await waitPreviewReady(page);
        await pickInPreview(driver, page, fixture.baseUrl, '[data-testid="save"]');
        assert.equal(
          await page.locator('[data-testid="preview-card-selector"]').textContent(),
          '[data-testid="save"]',
        );
        // No raw page text or screenshot appears in logs or app data.
        const stateDir = driver.stateDirectory;
        const files = walkFiles(path.dirname(driver.runDirectory), new Set(["node_modules"]));
        for (const file of files) {
          if (/\.(png|jpg|jpeg|webp)$/i.test(file)) {
            assert.equal(
              /screenshot|preview/i.test(path.basename(file)),
              false,
              `no preview screenshot file: ${file}`,
            );
          }
          if (file.endsWith("preview-state.json")) {
            const text = readFileSync(file, "utf8");
            assert.equal(text.includes("E2E_PV_MARKER_A"), false);
            assert.equal(text.includes("Save A"), false);
          }
        }
        const stateFile = productNameStateFile(stateDir);
        if (stateFile !== null) {
          const text = readFileSync(stateFile, "utf8");
          assert.equal(text.includes("E2E_PV_MARKER_A"), false);
        }
      } finally {
        await driver.close().catch(() => undefined);
        await fixture.close();
        rmSync(shortRoot, { recursive: true, force: true });
      }
    },
  },
  {
    id: "E2E-PV-05",
    title: "Packaged active run: B preview activity, disabled Send, one explicit send after terminal",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["B1", "B2", "B3"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E requires a real composition");
      await withPackagedE2e(ctx, async (driver, _executable, fixture) => {
        const client = await connectWhenReady(driver.stateDirectory);
        try {
          const taskA = await createTaskThroughUi(driver, "Active Preview Task A");
          const taskB = await createTaskThroughUi(driver, "Active Preview Task B");
          const idA = taskA.record.taskId;
          const idB = taskB.record.taskId;
          const started = await client.startTask({
            taskId: idA,
            objective: "active preview run",
            message: "Update review-target.txt from its current content",
          });
          const runA = startRunOutcome(started);
          await waitForWriteProposal(client, idA, runA, -1);
          await driver.mtSelectTaskViaUi(idA);
          const page = await pageOf(driver);
          await openBrowserTab(page);
          await enterPreviewUrl(page, `${fixture.baseUrl}/a`);
          await waitPreviewReady(page);
          await pickInPreview(driver, page, fixture.baseUrl, '[data-testid="save"]');
          await addSelectionAndBackToComposer(page);
          await fillTestId(page, "mt-composer", "Use the active-run selection");
          const send = page.locator('[data-testid="mt-start-run"]');
          assert.equal(await send.isDisabled(), true, "Send stays disabled during the active run");
          await page
            .locator('[data-testid="start-refusal"]')
            .waitFor({ state: "visible", timeout: 5_000 });
          const eventsBefore = await listTaskEvents(client, idA);
          const runStartsBefore = eventsBefore.filter(event => event.type === "run.started").length;

          // Browse/pick/stage in task B while A's run is active.
          await driver.mtSelectTaskViaUi(idB);
          await openBrowserTab(page);
          await enterPreviewUrl(page, `${fixture.baseUrl}/b`);
          await waitPreviewReady(page);
          await pickInPreview(driver, page, fixture.baseUrl, '[data-testid="save"]');
          await addSelectionAndBackToComposer(page);
          await driver.mtSelectTaskViaUi(idA);
          await openTaskTab(page);
          await page
            .locator(`[data-testid="task-detail"][data-task-id="${idA}"]`)
            .waitFor({ state: "visible", timeout: 10_000 });
          await page
            .locator('[data-testid="preview-composer-staging"]')
            .waitFor({ state: "visible", timeout: 10_000 });
          assert.equal(
            await countStagedChips(page),
            1,
            "task A's staged chip is unchanged by task B preview activity",
          );
          const eventsDuring = await listTaskEvents(client, idA);
          assert.equal(
            eventsDuring.filter(event => event.type === "run.started").length,
            runStartsBefore,
            "preview activity queued no run",
          );
          assert.equal(
            eventsDuring.filter(event => event.type === "user.message").length,
            1,
            "no second user.message was emitted while Send was disabled",
          );
          // Resolve the run, then send exactly once.
          await completeDeterministicRun(client, idA, runA);
          await page.waitForFunction(
            () => {
              const button = document.querySelector<HTMLButtonElement>(
                '[data-testid="mt-start-run"]',
              );
              return button !== null && !button.disabled;
            },
            undefined,
            { timeout: 30_000 },
          );
          await clickTestId(page, "mt-start-run");
          const firstUserMessageSeq =
            eventsDuring.find(event => event.type === "user.message")?.seq ?? -1;
          const userMessage2 = await client.waitForEvent({
            taskId: idA,
            afterSeq: firstUserMessageSeq,
            timeoutMs: 60_000,
            predicate: event => event.type === "user.message",
          });
          const storedAfter = readStoredUserMessages(canonPathForTask(taskA));
          const storedSecond = storedAfter.find(
            message => message.runId === String(userMessage2.runId ?? ""),
          );
          assert.ok(storedSecond, "the explicit send has a durable user.message row");
          const secondText = storedSecond!.text;
          assert.ok(secondText.includes("Use the active-run selection"));
          const blocks = parsePreviewBlocks(secondText);
          assert.equal(blocks.length, 1);
          assert.equal(blocks[0]!["attachment"]["taskId"], idA);
          const eventsAfter = await listTaskEvents(client, idA);
          assert.equal(
            eventsAfter.filter(event => event.type === "run.started").length,
            runStartsBefore + 1,
            "after terminal, exactly one explicit send started one run",
          );
        } finally {
          client.close();
        }
      });
    },
  },
];

function discoveryOrDefault(ctx: Parameters<VerificationCase["run"]>[0]): string {
  const discovery = discoverPackagedApp({
    workspaceRoot: ctx.workspaceRoot,
    composition: ctx.composition,
  });
  if (discovery.app === null) throw new CaseNotRun(discovery.reason);
  return discovery.app.executable;
}
