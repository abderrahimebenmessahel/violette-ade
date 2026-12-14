#!/usr/bin/env node
/**
 * Packaged walking-skeleton smoke tests.
 *
 * Runs the unsigned packaged Electron app and drives the real UI over
 * Playwright's Electron driver. The runtime sidecar is the clearly labelled
 * TEST-ONLY deterministic runtime under `resources/test-resources/test-runtime`
 * because A1–A4 are not composed yet. No production claim is made about that
 * runtime.
 *
 * Scenarios: launch, approval, cancel, sequential, restart, race.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const evidenceDir = path.join(appRoot, "evidence");
const unpacked = path.join(appRoot, "dist-release2", "win-unpacked");
const exe = path.join(unpacked, "Nova ADE.exe");
const testRuntime = path.join(
  unpacked,
  "resources",
  "test-resources",
  "test-runtime",
  "novaade-test-runtime.cjs",
);
const require = createRequire(import.meta.url);
const { _electron: electron } = require("playwright-core");

const requested = valueOf("--scenario") ?? "all";
const scenarios =
  requested === "all"
    ? ["launch", "approval", "cancel", "sequential", "unknown", "stale", "restart", "race"]
    : [requested];
for (const scenario of scenarios) {
  if (
    !["launch", "approval", "cancel", "sequential", "unknown", "stale", "restart", "race"].includes(
      scenario,
    )
  ) {
    console.error(`Unknown scenario '${scenario}'.`);
    process.exit(2);
  }
}
if (!fs.existsSync(exe)) {
  console.error(`Packaged executable not found: ${exe}\nRun npm run build:electron:prod && npm run package:win.`);
  process.exit(2);
}
if (!fs.existsSync(testRuntime)) {
  console.error(`Test runtime missing from package: ${testRuntime}`);
  process.exit(2);
}
fs.mkdirSync(evidenceDir, { recursive: true });

const summary = {
  test: "novaade-packaged-walking-skeleton",
  startedAt: new Date().toISOString(),
  exe,
  exeSha256: sha256(exe),
  runtime: { path: testRuntime, label: "TEST ONLY — not A1–A4" },
  scenarios: {},
  passed: false,
};

for (const scenario of scenarios) {
  const runId = `${scenario}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const runDir = path.join(appRoot, ".evidence", runId);
  fs.mkdirSync(runDir, { recursive: true });
  console.log(`\n=== ${scenario} ===`);
  const watchdog = setTimeout(() => {
    console.error(`[${scenario}] watchdog expired after 300s`);
    process.exit(3);
  }, 300_000);
  watchdog.unref?.();
  try {
    const result = await runScenario(scenario, runDir);
    summary.scenarios[scenario] = result;
    console.log(
      JSON.stringify(
        { scenario, passed: result.passed, checks: result.checks, metrics: result.metrics, error: result.error },
        undefined,
        2,
      ),
    );
  } catch (error) {
    summary.scenarios[scenario] = {
      passed: false,
      checks: {},
      error: error instanceof Error ? error.stack ?? error.message : String(error),
    };
    console.error(`[${scenario}] failed`, error);
  } finally {
    clearTimeout(watchdog);
  }
}

summary.passed = Object.values(summary.scenarios).every(result => result.passed === true);
summary.finishedAt = new Date().toISOString();
fs.writeFileSync(
  path.join(evidenceDir, "packaged-smoke.json"),
  `${JSON.stringify(summary, undefined, 2)}\n`,
  "utf8",
);
console.log(`\n[packaged-smoke] ${summary.passed ? "PASS" : "FAIL"}`);
process.exitCode = summary.passed ? 0 : 1;

// ---------------------------------------------------------------------------

async function runScenario(scenario, runDir) {
  const projectRoot = path.join(runDir, "project");
  fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, "src", "greeter.ts"),
    "export const greeting = 'hello';\n",
    "utf8",
  );
  const stateDir = path.join(runDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "last-project.json"),
    `${JSON.stringify({ root: projectRoot, openedAt: new Date().toISOString() }, undefined, 2)}\n`,
    "utf8",
  );
  const result = {
    scenario,
    startedAt: new Date().toISOString(),
    runDir,
    projectRoot,
    checks: {},
    metrics: {},
    evidence: {},
    error: undefined,
  };
  const env = scenarioEnv(runDir, stateDir);
  const pageErrors = [];
  let app;
  let appPid = null;
  try {
    app = await launch(runDir, env);
    appPid = app.process()?.pid ?? null;
    const page = await app.firstWindow({ timeout: 120_000 });
    page.on("pageerror", error => pageErrors.push(String(error)));
    page.on("console", message => {
      if (message.type() === "error") pageErrors.push(message.text());
    });
    await prepare(app, page, result);
    if (scenario === "launch") await launchScenario(page, result, projectRoot);
    else if (scenario === "approval") await approvalScenario(page, result, projectRoot);
    else if (scenario === "cancel") await cancelScenario(page, result);
    else if (scenario === "sequential") await sequentialScenario(page, result);
    else if (scenario === "unknown") await unknownScenario(page, result);
    else if (scenario === "stale") await staleScenario(page, result);
    else if (scenario === "restart") await restartScenario(page, result);
    else await raceScenario(app, page, result, runDir, env);
    result.evidence.bodyText = (await page.evaluate(() => window.__novaAde.bodyText())).slice(0, 12_000);
    result.evidence.bootAfter = await page.evaluate(() => window.__novaAdeBoot);
    result.evidence.pageErrors = pageErrors;
    // A deliberate backend kill tears down every RPC channel. Theia logs the
    // reconnect/teardown noise as console errors; these are expected for this
    // scenario, not evidence of a UI defect. Any other renderer error fails.
    const unexpectedPageErrors = pageErrors.filter(
      message =>
        !(
          scenario === "restart" &&
          (/reconnecting channel/i.test(message) ||
            /ERR_CONNECTION_REFUSED/i.test(message) ||
            /status of 400/i.test(message) ||
            /is already open/i.test(message))
        ),
    );
    result.evidence.unexpectedPageErrors = unexpectedPageErrors;
    if (unexpectedPageErrors.length > 0) result.checks.noRendererErrors = false;
    result.evidence.lifecycle = readJsonl(path.join(runDir, "lifecycle.jsonl"));
    result.evidence.backendLog = readLines(path.join(runDir, "backend.log")).slice(-120);
    await page.screenshot({ path: path.join(evidenceDir, `packaged-${scenario}.png`) });
  } catch (error) {
    result.error = error instanceof Error ? error.stack ?? error.message : String(error);
  } finally {
    if (app !== undefined) {
      try {
        await app.close();
      } catch {
        // The app may already be gone after a deliberate process kill.
      }
    }
    if (appPid !== null) killPid(appPid);
  }
  result.passed =
    result.error === undefined &&
    Object.keys(result.checks).length > 0 &&
    Object.values(result.checks).every(Boolean);
  if (!result.passed && result.error === undefined) {
    result.error = "One or more packaged checks failed.";
  }
  result.finishedAt = new Date().toISOString();
  return result;
}

function scenarioEnv(runDir, stateDir) {
  return {
    ...process.env,
    NOVAADE_STATE_DIR: stateDir,
    NOVAADE_LIFECYCLE_LOG: path.join(runDir, "lifecycle.jsonl"),
    NOVAADE_BACKEND_LOG: path.join(runDir, "backend.log"),
    NOVAADE_RUNTIME_SIDECAR: testRuntime,
    NOVAADE_TEST_RUNTIME: "1",
    NOVAADE_TEST_HOOKS: "1",
    NOVAADE_RESTART_DELAY_MS: "500",
    NOVAADE_BACKEND_READY_TIMEOUT_MS: "120000",
    THEIA_CONFIG_DIR: path.join(runDir, "theia-config"),
    ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
  };
}

async function launch(runDir, env) {
  return electron.launch({
    executablePath: exe,
    args: [
      "--nova-task=main",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      `--user-data-dir=${path.join(runDir, "electron-user-data")}`,
    ],
    cwd: unpacked,
    env,
    timeout: 120_000,
  });
}

async function prepare(app, page, result) {
  await page.waitForFunction(() => Boolean(window.__novaAde?.ready), null, { timeout: 120_000 });
  // `showWindowEarly: false` keeps the window hidden until the frontend says
  // it is ready. Chromium does not mount/paint the workbench while the window
  // is hidden, so the harness explicitly shows and focuses it.
  await showWindows(app);
  await page.bringToFront().catch(() => undefined);
  await page.waitForSelector('[data-testid="nova-shell"]', { timeout: 60_000 });
  await page.evaluate(() => window.__novaAde.acceptWorkspaceTrust());
  await page.waitForTimeout(800);
  await page.waitForFunction(
    () => {
      const state = window.__novaAde.state();
      return Boolean(state?.project) && Boolean(window.__novaAde.snapshot());
    },
    null,
    { timeout: 120_000 },
  );
  result.checks.uiReady = true;
  result.checks.projectRestored = Boolean(
    await page.evaluate(() => window.__novaAde.state()?.project?.root),
  );
  result.checks.runtimeReady = await page
    .waitForFunction(
      () => {
        const state = window.__novaAde.state();
        const snapshot = window.__novaAde.snapshot();
        return state?.connection?.status === "ready" && (snapshot?.lastSeq ?? -1) >= 0;
      },
      null,
      { timeout: 90_000 },
    )
    .then(() => true)
    .catch(() => false);
}

async function launchScenario(page, result, projectRoot) {
  const state = await page.evaluate(() => window.__novaAde.state());
  assertCheck(result, "projectPathRendered", (await page.locator('[data-testid="project-path"]').innerText()).includes(projectRoot));
  assertCheck(result, "runtimeStartedEvent", (await page.evaluate(() => window.__novaAde.eventTypes())).includes("runtime.started"));
  assertCheck(result, "contractVersion", state?.connection?.contractVersion === "2.0.0");
  assertCheck(result, "protocolVersion", state?.connection?.protocolVersion === "2.0");
  const boot = await page.evaluate(() => window.__novaAdeBoot);
  result.evidence.boot = boot;
  const transport = await page.evaluate(() => window.__novaAde.transport());
  result.evidence.transport = transport;
  assertCheck(result, "electronTokenMode", transport?.authMode === "electron-security-token");
  assertCheck(
    result,
    "electronTokenRefreshIsNoOp",
    transport?.lastTokenRefresh?.fetched === false ||
      transport?.lastTokenRefresh === null ||
      transport?.lastTokenRefresh === undefined,
  );
  await page.click('[data-testid="open-terminal"]');
  const terminal = await page
    .waitForSelector(".xterm", { timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  assertCheck(result, "userTerminalOpened", terminal);
  result.checks.noReloadMarker = typeof boot?.timeOrigin === "number";
}

async function approvalScenario(page, result, projectRoot) {
  await page.evaluate(() => window.__novaAde.start("[write] update the greeting"));
  const pending = await waitFor(
    page,
    snapshot => snapshot.pendingApprovals.length === 1,
    60_000,
    "pending approval",
  );
  const approval = pending.pendingApprovals[0];
  assertCheck(result, "approvalPending", Boolean(approval));
  assertCheck(result, "approvalBindsProposalHash", Boolean(approval?.proposalHash));
  assertCheck(result, "approvalBindsBaseHash", Boolean(approval?.baseContentHash));
  const cardText = await page.locator(`[data-testid="approval-${approval.toolCallId}"]`).innerText();
  assertCheck(result, "approvalCardShowsProposal", cardText.includes(approval.proposalHash));
  assertCheck(result, "approvalCardShowsBase", cardText.includes(approval.baseContentHash));
  assertCheck(result, "noApprovalExpiryCopy", cardText.includes("never"));

  await page.click(`[data-testid="approve-${approval.toolCallId}"]`);
  const completed = await waitFor(
    page,
    snapshot => snapshot.currentRun?.phase === "completed",
    90_000,
    "completed write run",
  );
  const tool = completed.tools[approval.toolCallId];
  assertCheck(result, "writeSucceeded", tool?.phase === "succeeded");
  assertCheck(result, "durabilityWording", (await page.evaluate(() => window.__novaAde.bodyText())).includes("committed in the running system"));
  assertCheck(
    result,
    "fileChanged",
    fs.readFileSync(path.join(projectRoot, "src", "greeter.ts"), "utf8").includes("greetingUpdated"),
  );
  assertCheck(result, "directoryDurabilityHonest", tool?.directorySync === "unsupported_platform");

  const review = await page.evaluate(toolCallId => window.__novaAde.getReview(toolCallId), approval.toolCallId);
  result.evidence.review = { source: review.source, before: review.before?.hash, after: review.after?.hash, note: review.note };
  assertCheck(result, "reviewFromTestRuntime", review.source === "test-runtime");
  assertCheck(result, "reviewHasBothSides", Boolean(review.before?.text) && Boolean(review.after?.text));

  await page.click(`[data-testid="review-${approval.toolCallId}"]`);
  const diffOpened = await page
    .waitForSelector(".monaco-diff-editor, .diffEditor", { timeout: 60_000 })
    .then(() => true)
    .catch(() => false);
  assertCheck(result, "monacoDiffOpened", diffOpened);
}

async function cancelScenario(page, result) {
  await page.evaluate(() => window.__novaAde.start("[cancel] wait for Stop"));
  await waitFor(
    page,
    snapshot => snapshot.currentRun?.phase === "running" && snapshot.streams.length > 0,
    60_000,
    "provider turn started",
  );
  await page.click('[data-testid="cancel-run"]');
  const cancelled = await waitFor(
    page,
    snapshot => snapshot.currentRun?.phase === "cancelled",
    60_000,
    "cancelled run",
  );
  const terminal = cancelled.events.filter(
    event =>
      event.type === "run.completed" || event.type === "run.cancelled" || event.type === "run.failed",
  );
  assertCheck(result, "exactlyOneTerminalRunEvent", terminal.length === 1);
  assertCheck(result, "cancelIsDurableCommand", terminal[0]?.type === "run.cancelled");
  const body = await page.evaluate(() => window.__novaAde.bodyText());
  assertCheck(
    result,
    "cancelWordingDoesNotAbsolveUnknown",
    body.toLowerCase().includes("cancellation is not an absolution"),
  );
  assertCheck(result, "noInterruptedError", !body.includes("INTERNAL_ERROR"));
}

async function sequentialScenario(page, result) {
  const bootBefore = await page.evaluate(() => window.__novaAdeBoot);
  await page.evaluate(() => window.__novaAde.start("first sequential run"));
  const first = await waitFor(
    page,
    snapshot => snapshot.currentRun?.phase === "completed" && snapshot.runs.length === 1,
    60_000,
    "first run complete",
  );
  const firstRunId = first.currentRun.runId;
  result.evidence.afterFirst = await page.evaluate(() => ({
    boot: window.__novaAdeBoot,
    body: window.__novaAde.bodyText().slice(0, 4000),
  }));
  await page.evaluate(() => window.__novaAde.start("second sequential run"));
  const second = await waitFor(
    page,
    snapshot => snapshot.currentRun?.phase === "completed" && snapshot.runs.length === 2,
    60_000,
    "second run complete",
  );
  result.evidence.afterSecond = await page.evaluate(() => ({
    boot: window.__novaAdeBoot,
    body: window.__novaAde.bodyText().slice(0, 4000),
  }));
  assertCheck(result, "noPageReloadAcrossRuns", sameBoot(bootBefore, result.evidence.afterSecond.boot));
  assertCheck(result, "twoRunsRetained", second.runs.length === 2);
  assertCheck(result, "newRunId", second.currentRun.runId !== firstRunId);
  assertCheck(result, "firstRunStillTerminal", second.runs[0]?.phase === "completed");
  assertCheck(result, "firstRunRecordRetained", second.runs[0]?.runId === firstRunId);
  assertCheck(result, "taskScopedSeqContiguous", second.events.every((event, index) => event.seq === index));
  const body = await page.evaluate(() => window.__novaAde.bodyText());
  assertCheck(result, "bothUserMessagesRendered", body.includes("first sequential run") && body.includes("second sequential run"));
}

async function unknownScenario(page, result) {
  await page.evaluate(() => window.__novaAde.start("[unknown] update the greeting"));
  const pending = await waitFor(
    page,
    snapshot => snapshot.pendingApprovals.length === 1,
    60_000,
    "pending unknown approval",
  );
  const approval = pending.pendingApprovals[0];
  await page.click(`[data-testid="approve-${approval.toolCallId}"]`);
  const blocked = await waitFor(
    page,
    snapshot =>
      snapshot.currentRun?.phase === "blocked" && snapshot.unresolvedOutcomes.length === 1,
    90_000,
    "blocked with unresolved outcome",
  );
  const unresolved = blocked.unresolvedOutcomes[0];
  assertCheck(result, "runBlocked", blocked.currentRun?.phase === "blocked");
  assertCheck(result, "unresolvedPaneShown", (await page.locator('[data-testid="unresolved-panel"]').count()) === 1);
  const panel = await page.locator(`[data-testid="unresolved-${unresolved.toolCallId}"]`).innerText();
  assertCheck(result, "showsTargetPath", panel.includes("src/greeter.ts"));
  assertCheck(result, "showsBaseHash", panel.includes(unresolved.evidence.baseContentHash));
  assertCheck(result, "showsPlannedHash", panel.includes(unresolved.evidence.plannedPostContentHash));
  assertCheck(result, "showsObservedHash", panel.includes(unresolved.evidence.observedContentHash));
  assertCheck(result, "showsPreImageRef", panel.includes(unresolved.evidence.preImageRef));
  assertCheck(
    result,
    "cancelDoesNotResolveCopy",
    panel.toLowerCase().includes("cancelling the run does not resolve this unknown side effect"),
  );
  const cancelDisabled = await page.locator('[data-testid="cancel-run"]').isDisabled();
  assertCheck(result, "cancelAvailableWhileBlocked", cancelDisabled === false);
  await page.screenshot({ path: path.join(evidenceDir, "packaged-unknown-blocked.png") });
  await page.click(`[data-testid="resolve-applied-${unresolved.toolCallId}"]`);
  const resolved = await waitFor(
    page,
    snapshot => snapshot.currentRun?.phase === "completed" && snapshot.unresolvedOutcomes.length === 0,
    90_000,
    "reconciled and completed",
  );
  const tool = resolved.tools[unresolved.toolCallId];
  assertCheck(result, "userReconciled", tool?.phase === "reconciled");
  assertCheck(result, "reconcileModeUserDecision", tool?.reconciled?.mode === "user_decision");
  assertCheck(
    result,
    "reconcileResolutionApplied",
    tool?.reconciled?.resolution === "applied" && tool?.reconciled?.decidedBy === "user",
  );
  assertCheck(
    result,
    "runUnblockedThenCompleted",
    resolved.events.some(event => event.type === "run.unblocked") &&
      resolved.events.some(event => event.type === "run.completed"),
  );
}

async function staleScenario(page, result) {
  await page.evaluate(() => window.__novaAde.start("[stale] update the greeting"));
  const pending = await waitFor(
    page,
    snapshot => snapshot.pendingApprovals.length === 1,
    60_000,
    "pending stale approval",
  );
  const approval = pending.pendingApprovals[0];
  await page.click(`[data-testid="approve-${approval.toolCallId}"]`);
  const failed = await waitFor(
    page,
    snapshot => snapshot.tools[approval.toolCallId]?.phase === "failed",
    90_000,
    "stale base failure",
  );
  const tool = failed.tools[approval.toolCallId];
  assertCheck(result, "staleBaseCode", tool?.error?.code === "STALE_BASE");
  assertCheck(result, "staleBaseNoSideEffect", tool?.sideEffectPossible === false);
  const body = await page.evaluate(() => window.__novaAde.bodyText());
  assertCheck(result, "staleBaseUiCopy", body.includes("Stale base") && body.includes("Nothing was written"));
  assertCheck(result, "noStartedMutation", failed.events.every(event => event.type !== "tool.started"));
  assertCheck(
    result,
    "externalBytesSurvive",
    fs.readFileSync(path.join(result.projectRoot, "src", "greeter.ts"), "utf8") ===
      "// external change\n",
  );
}

async function restartScenario(page, result) {  const before = await page.evaluate(() => ({
    boot: window.__novaAdeBoot,
    snapshot: window.__novaAde.snapshot(),
    state: window.__novaAde.state(),
    info: window.__novaAde.testInfo(),
  }));
  result.evidence.before = {
    boot: before.boot,
    lastSeq: before.snapshot?.lastSeq,
    backendPid: before.info?.backendPid,
    sidecarPid: before.info?.sidecarPid,
  };
  await page.evaluate(() => window.__novaAde.start("[cancel] run across a backend restart"));
  await waitFor(
    page,
    snapshot => snapshot.currentRun?.phase === "running" && snapshot.streams.length > 0,
    60_000,
    "provider turn before restart",
  );
  const info = await page.evaluate(() => window.__novaAde.testInfo());
  const oldPid = info.backendPid;
  assertCheck(result, "backendPidKnown", typeof oldPid === "number");
  killPid(oldPid);
  const recovered = await page
    .waitForFunction(
      () => {
        const state = window.__novaAde.state();
        const snapshot = window.__novaAde.snapshot();
        return (
          state?.connection?.status === "ready" &&
          snapshot?.runtime?.restarted === true &&
          snapshot?.events?.some(event => event.type === "runtime.restarted") &&
          snapshot?.events?.some(event => event.type === "run.failed")
        );
      },
      null,
      { timeout: 120_000 },
    )
    .then(() => true)
    .catch(() => false);
  const after = await page.evaluate(() => ({
    boot: window.__novaAdeBoot,
    snapshot: window.__novaAde.snapshot(),
    state: window.__novaAde.state(),
    info: window.__novaAde.testInfo(),
  }));
  result.evidence.after = {
    boot: after.boot,
    lastSeq: after.snapshot?.lastSeq,
    backendPid: after.info?.backendPid,
    sidecarPid: after.info?.sidecarPid,
    reconnect: after.state?.connection?.lastExit,
  };
  assertCheck(result, "recovered", recovered);
  assertCheck(result, "noPageReload", before.boot?.at === after.boot?.at && before.boot?.timeOrigin === after.boot?.timeOrigin);
  assertCheck(result, "backendPidChanged", after.info?.backendPid !== oldPid);
  const lifecycle = readJsonl(path.join(result.runDir, "lifecycle.jsonl"));
  const firstReady = lifecycle.find(entry => entry.event === "backend-ready");
  const restartedEntry = lifecycle.find(entry => entry.event === "backend-restarted");
  assertCheck(
    result,
    "samePortBackendSupervision",
    restartedEntry !== undefined && restartedEntry.port === firstReady?.port,
  );
  assertCheck(
    result,
    "supervisorDetectedExit",
    lifecycle.some(entry => entry.event === "backend-exit" && entry.pid === oldPid),
  );
  assertCheck(result, "seqContinued", (after.snapshot?.lastSeq ?? -1) > (before.snapshot?.lastSeq ?? -1));
  assertCheck(result, "runNotResumedBlindly", after.snapshot?.currentRun?.phase === "failed");
  assertCheck(
    result,
    "historyReplayed",
    after.snapshot?.events.some(event => event.type === "user.message" && event.payload.text.includes("backend restart")),
  );
  assertCheck(result, "snapshotContiguous", after.snapshot?.events.every((event, index) => event.seq === index));
}

async function raceScenario(app, pageA, result, runDir, env) {
  await pageA.evaluate(() => window.__novaAde.start("[race] update the greeting"));
  await waitFor(
    pageA,
    snapshot => snapshot.pendingApprovals.length === 1,
    60_000,
    "pending approval in window A",
  );
  const windowPromise = app.waitForEvent("window", { timeout: 60_000 });
  const second = spawn(
    exe,
    ["--nova-task=main", `--user-data-dir=${path.join(runDir, "electron-user-data")}`],
    { cwd: unpacked, env, stdio: "ignore", windowsHide: true },
  );
  second.unref();
  const pageB = await windowPromise;
  await pageB.waitForFunction(() => Boolean(window.__novaAde?.ready), null, { timeout: 120_000 });
  await showWindows(app);
  await pageB.bringToFront().catch(() => undefined);
  await pageB.waitForSelector('[data-testid="nova-shell"]', { timeout: 60_000 });
  await pageB.evaluate(() => window.__novaAde.acceptWorkspaceTrust());
  await pageB.waitForFunction(
    () => Boolean(window.__novaAde.snapshot()?.pendingApprovals?.length),
    null,
    { timeout: 90_000 },
  );
  assertCheck(result, "twoWindows", app.windows().length === 2);
  const stateA = await pageA.evaluate(() => window.__novaAde.state());
  const stateB = await pageB.evaluate(() => window.__novaAde.state());
  assertCheck(result, "bothWindowsRoutedToMainTask", stateA?.project?.taskId === "main" && stateB?.project?.taskId === "main");
  const approval = await pageA.evaluate(() => window.__novaAde.snapshot().pendingApprovals[0]);
  const [left, right] = await Promise.all([
    pageA.evaluate(() => window.__novaAde.approve()),
    pageB.evaluate(() => window.__novaAde.approve()),
  ]);
  result.evidence.outcomes = [left, right];
  assertCheck(result, "oneApprovalWins", [left, right].filter(outcome => outcome?.ok === true).length === 1);
  const loser = [left, right].find(outcome => outcome?.ok === false);
  assertCheck(result, "loserGetsTypedError", loser?.error?.code === "TOOL_NOT_APPROVED");
  const completedA = await waitFor(
    pageA,
    snapshot => snapshot.currentRun?.phase === "completed",
    90_000,
    "window A completed",
  );
  const completedB = await waitFor(
    pageB,
    snapshot => snapshot.currentRun?.phase === "completed",
    90_000,
    "window B completed",
  );
  const finishedA = completedA.events.filter(
    event => event.type === "tool.finished" && event.payload.toolCallId === approval.toolCallId,
  );
  assertCheck(result, "singleMutation", finishedA.length === 1);
  assertCheck(result, "bothWindowsConverge", completedA.lastSeq === completedB.lastSeq);
  const file = fs.readFileSync(path.join(result.projectRoot, "src", "greeter.ts"), "utf8");
  assertCheck(result, "oneWriteOnDisk", (file.match(/updated by the test runtime/g) ?? []).length === 1);
  const bodyA = await pageA.evaluate(() => window.__novaAde.bodyText());
  const bodyB = await pageB.evaluate(() => window.__novaAde.bodyText());
  const loserPage = [left, right][0] === loser ? pageA : pageB;
  const loserBody = loserPage === pageA ? bodyA : bodyB;
  assertCheck(result, "loserSurfaceShowsError", loserBody.includes("TOOL_NOT_APPROVED"));
  await pageA.screenshot({ path: path.join(evidenceDir, "packaged-race-a.png") });
  await pageB.screenshot({ path: path.join(evidenceDir, "packaged-race-b.png") });
}

async function waitFor(page, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await page.evaluate(() => window.__novaAde.snapshot());
      if (predicate(last)) return last;
    } catch {
      // Reconnecting.
    }
    await page.waitForTimeout(200);
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 1200)}`);
}

function assertCheck(result, name, value) {
  result.checks[name] = value === true;
  if (value !== true) console.error(`[check failed] ${name}`);
}

function sameBoot(left, right) {
  return Boolean(left?.at) && left?.at === right?.at && left?.timeOrigin === right?.timeOrigin;
}

async function showWindows(app) {
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.show();
      window.focus();
    }
  });
}

function killPid(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(line => line.trim().length > 0)
    .flatMap(line => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/);
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function valueOf(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
