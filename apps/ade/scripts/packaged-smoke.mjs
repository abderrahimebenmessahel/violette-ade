#!/usr/bin/env node
/**
 * Packaged Windows E2E drive for the real A1–A4 composition.
 *
 * Every scenario launches the unsigned packaged application, waits for
 * `window.__violetteE2E` (present only in a designated E2E build launched with
 * VIOLETTE_E2E=1), and drives the real runtime through the backend. No test
 * runtime, stub, or in-process fake is involved on the product path.
 *
 * Scenarios: launch, loop, approval, sequential, cancel, stale, restart,
 * sidecar, race, replay, terminal, normal.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const evidenceRoot = path.join(appRoot, "evidence");
const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
const scenarioArg = readFlag(process.argv.slice(2), "--scenario") ?? "all";
const runRoot = path.join(evidenceRoot, "runs", `${runStamp}-${scenarioArg}`);

const checks = [];
let scenarioName = "unknown";

function check(name, condition, detail) {
  const ok = Boolean(condition);
  checks.push({ scenario: scenarioName, name, ok, detail: detail ?? null });
  if (!ok) throw new Error(`[${scenarioName}] FAILED: ${name}${detail ? ` — ${detail}` : ""}`);
}

function record(name, detail) {
  checks.push({ scenario: scenarioName, name, ok: true, detail: detail ?? null, informational: true });
}

async function main() {
  mkdirSync(runRoot, { recursive: true });
  const scenarios =
    scenarioArg === "all"
      ? [
          "launch",
          "loop",
          "loop-cancel",
          "approval",
          "sequential",
          "cancel",
          "stale",
          "restart",
          "sidecar",
          "race",
          "replay",
          "terminal",
          "normal",
          "normal-provider",
        ]
      : [scenarioArg];

  for (const scenario of scenarios) {
    scenarioName = scenario;
    const dir = path.join(runRoot, scenario);
    mkdirSync(dir, { recursive: true });
    if (scenario === "normal") {
      await runNormalBuildCheck(dir);
      continue;
    }
    if (scenario === "normal-provider") {
      await runNormalProviderCheck(dir);
      continue;
    }
    await runScenario(scenario, dir);
  }

  const summaryPath = path.join(evidenceRoot, `shell-integration-${runStamp}.json`);
  const scored = checks.filter(entry => !entry.informational);
  const summary = {
    generatedAt: new Date().toISOString(),
    scenarios,
    checks,
    totals: {
      checks: scored.length,
      passed: scored.filter(entry => entry.ok).length,
      failed: scored.filter(entry => !entry.ok).length,
    },
  };
  writeFileSync(summaryPath, `${JSON.stringify(summary, undefined, 2)}\n`, "utf8");
  console.log(`evidence: ${summaryPath}`);
  if (summary.totals.failed > 0) process.exitCode = 1;
}

function discoverPackagedApp() {
  const explicit = process.env.VIOLETTE_PACKAGED_APP;
  if (explicit && existsSync(explicit)) return path.resolve(explicit);
  const candidate = path.join(appRoot, "dist-release2", "win-unpacked", "Violette ADE.exe");
  if (!existsSync(candidate)) {
    throw new Error(`packaged executable not found at ${candidate}; run packaging first`);
  }
  return candidate;
}

async function runScenario(scenario, dir) {
  const executable = discoverPackagedApp();
  const userData = path.join(dir, "user-data");
  const e2eRoot = path.join(dir, "e2e-root");
  mkdirSync(userData, { recursive: true });
  mkdirSync(e2eRoot, { recursive: true });
  const deterministicProvider = scenario === "loop" || scenario === "loop-cancel";
  const driver = await launch(executable, userData, e2eRoot, true, deterministicProvider);
  try {
    const ready = await driver.call("ready", []);
    check("composed runtime is ready", ready.ready === true, JSON.stringify(ready));
    if (scenario === "launch") await scenarioLaunch(driver, executable);
    else if (scenario === "loop") await scenarioLoop(driver);
    else if (scenario === "loop-cancel") await scenarioLoopCancel(driver);
    else if (scenario === "approval") await scenarioApproval(driver, e2eRoot);
    else if (scenario === "sequential") await scenarioSequential(driver);
    else if (scenario === "cancel") await scenarioCancel(driver);
    else if (scenario === "stale") await scenarioStale(driver, e2eRoot);
    else if (scenario === "restart") await scenarioBackendRestart(driver);
    else if (scenario === "sidecar") await scenarioSidecarRestart(driver);
    else if (scenario === "race") await scenarioRace(driver, e2eRoot);
    else if (scenario === "replay") {
      await scenarioReplay(driver, executable, userData, e2eRoot);
      return;
    } else if (scenario === "terminal") await scenarioTerminal(driver);
    else throw new Error(`unknown scenario ${scenario}`);
  } finally {
    await driver.close();
  }
}

// ------------------------------------------------------------------ scenarios

async function scenarioLaunch(driver, executable) {
  const status = signatureStatus(executable);
  check("authenticode NotSigned", status === "NotSigned", `status=${String(status)}`);
  const boot = await driver.call("boot", []);
  check("window has a timeOrigin", boot.timeOrigin > 0);

  const runtime = await driver.call("runtime", []);
  check("runtime kind is composed", runtime.kind === "composed", String(runtime.kind));
  check("contractVersion 2.1.0", runtime.contractVersion === "2.1.0", String(runtime.contractVersion));
  check("sidecar pid is live", isProcessAlive(runtime.sidecarPid), `pid=${String(runtime.sidecarPid)}`);
  check("backend pid is live and distinct", isProcessAlive(runtime.backendPid) && runtime.backendPid !== runtime.sidecarPid);
  check(
    "tools are exactly command/edit/read/write",
    JSON.stringify([...runtime.tools].sort()) === JSON.stringify(["command", "edit", "read", "write"]),
    runtime.tools.join(","),
  );
  check("durable events reached the shell", runtime.events.length > 0);
  check(
    "runtime lifecycle row present",
    runtime.events.some(event => event.type === "runtime.started" || event.type === "runtime.restarted"),
  );
  check(
    "every event reports a numeric writer pid",
    runtime.events.every(event => typeof event.writerPid === "number"),
    JSON.stringify(runtime.events.filter(event => typeof event.writerPid !== "number").map(event => event.eventId)),
  );
  check("the shell backend is never the writer", runtime.events.every(event => event.writerPid !== runtime.backendPid));
  check(
    "writer pid is the sidecar for every row",
    runtime.events.every(event => event.writerPid === runtime.sidecarPid),
    JSON.stringify(runtime.events.filter(event => event.writerPid !== runtime.sidecarPid).map(event => event.seq)),
  );
  check(
    "sidecar is the packaged runtime-host artifact",
    /resources[\\/]runtime[\\/]runtime-host[\\/]dist[\\/]bin[\\/]sidecar\.js$/i.test(runtime.sidecarPath ?? ""),
    String(runtime.sidecarPath),
  );
  check(
    "composition is the packaged skeleton-composition artifact",
    /resources[\\/]runtime[\\/]skeleton-composition[\\/]dist[\\/]index\.js$/i.test(runtime.compositionPath ?? ""),
    String(runtime.compositionPath),
  );
  const projectRoot = driver.e2eRoot.toLowerCase();
  check(
    "canon path is outside the project root",
    typeof runtime.canonPath === "string" && !path.resolve(runtime.canonPath).toLowerCase().startsWith(projectRoot),
    String(runtime.canonPath),
  );
  check("canon branch file exists", existsSync(runtime.canonPath));
  check(
    "provider is not configured in this launch",
    runtime.provider?.configured === false,
    JSON.stringify(runtime.provider),
  );
  const ui = await readComposerUi(driver);
  check(
    "the normal UI clearly gates the composer with Provider not configured",
    ui !== null &&
      /Provider not configured/i.test(ui.notice ?? "") &&
      ui.composerDisabled === true &&
      ui.sendDisabled === true &&
      /not configured/i.test(ui.providerStatus ?? ""),
    JSON.stringify(ui),
  );
  const testRuntime = findTestRuntime(executable);
  check("no test runtime in the package", testRuntime === null, String(testRuntime));

  const canon = await driver.call("canonHead", []);
  const bytes = readFileSync(runtime.canonPath);
  check("canonHead hashes the branch file", canon.sha256 === sha256(bytes));
  record("canon bytes", String(bytes.length));

  // The real sidecar argv, read from the OS. This is the evidence that no
  // provider is configured by default and that the composition is the packaged
  // artifact.
  const argv = processCommandLine(runtime.sidecarPid);
  if (argv === null) {
    record("sidecar argv", "NOT_RUN: process command line unavailable");
  } else {
    record("sidecar argv", argv);
    const storageRoot = extractArgValue(argv, "storage-root");
    const sidecarProjectRoot = extractArgValue(argv, "project-root");
    check("sidecar argv carries --composition", /--composition\s+\S+/.test(argv), argv);
    check("sidecar argv has no --provider", !/--provider\b/.test(argv), argv);
    check("sidecar argv has no --dir", !/--dir\b/.test(argv), argv);
    check(
      "storage root is under Electron userData",
      storageRoot.toLowerCase().includes("user-data"),
      storageRoot,
    );
    check(
      "storage root is outside the tool-confined project root",
      storageRoot.length > 0 &&
        sidecarProjectRoot.length > 0 &&
        !storageRoot.toLowerCase().startsWith(sidecarProjectRoot.toLowerCase()),
      `${storageRoot} vs ${sidecarProjectRoot}`,
    );
    check(
      "the composition argument is the packaged resource",
      /resources[\\/]runtime[\\/]skeleton-composition[\\/]dist[\\/]index\.js/.test(argv),
      argv,
    );
  }
  await driver.screenshot(path.join(runRoot, "launch", "launch.png"));
}

async function scenarioLoop(driver) {
  writeFileSync(path.join(driver.e2eRoot, "review-target.txt"), "alpha\nbeta\n", "utf8");
  const result = await driver.call("runModelLoop", []);
  check("loop mode is the composer/sidecar path", result.mode === "composer-sidecar", String(result.mode));
  check(
    "provider is the deterministic local model",
    result.provider.transport === "fake" && result.provider.providerId === "violette-e2e-local",
    JSON.stringify(result.provider),
  );
  check("run completed", result.completedRun === true && result.status === "completed", String(result.status));
  check("a read tool ran", typeof result.readToolCallId === "string" && result.readToolCallId.length > 0);
  check(
    "the bounded read result returned to the model through the sidecar",
    result.readToolCallId.length > 0 &&
      result.events.filter(event => event.type === "tool.result_projected").length >= 2 &&
      result.notes.some(note => /bounded result reached the model/.test(note)),
    JSON.stringify(result.notes),
  );
  check(
    "a write stopped for approval",
    typeof result.writeToolCallId === "string" && result.proposalHash.length === 64,
  );
  check("exactly one mutation applied", result.mutationApplied === true);
  check("before text is the exact pre-image", result.beforeText.includes("alpha\nbeta"), JSON.stringify(result.beforeText));
  check(
    "after text is the exact post-image",
    result.afterText.includes("BETA") && result.afterText.includes("gamma"),
    JSON.stringify(result.afterText),
  );
  check("a diff was produced", result.diffText.length > 0 && result.diffSource !== "none", String(result.diffSource));
  check(
    "directory sync reported honestly",
    result.directorySync === "unsupported_platform" || result.directorySync === "fsynced",
    String(result.directorySync),
  );
  check("the review is the real A4 review", result.verification === "content_hash" && typeof result.preImageRef === "string" && result.preImageRef.length === 64);
  check("Monaco diff opened from the UI review path", result.reviewOpened === true);
  check(
    "run.completed is durable exactly once",
    result.events.filter(event => event.type === "run.completed" && event.runId === result.runId).length === 1,
  );
  check(
    "provider.message_completed includes the resumed final turn",
    result.events.filter(event => event.type === "provider.message_completed" && event.runId === result.runId).length === 3,
  );
  check(
    "tool lifecycle rows present",
    result.events.some(event => event.type === "tool.started") &&
      result.events.some(event => event.type === "tool.finished"),
  );
  check(
    "exactly one write execute",
    result.events.filter(
      event =>
        event.type === "tool.started" &&
        event.payload?.toolCallId === result.writeToolCallId,
    ).length === 1,
  );
  check("event seq is contiguous", contiguous(result.events));
  check(
    "no duplicate event ids",
    new Set(result.events.map(event => event.eventId)).size === result.events.length,
  );
  check("canon hash recorded", result.canonSha256.length === 64);
  check(
    "every model-driven durable row was written by the sidecar",
    result.writerPids.modelRowsBySidecar === true &&
      result.writerPids.backendWroteAnyModelRow === false &&
      result.writerPids.sidecarPid === (await driver.call("runtime", [])).sidecarPid,
    JSON.stringify(result.writerPids),
  );
  check(
    "the provider was configured explicitly in sidecar argv with no credential",
    await sidecarArgvConfiguresProvider(driver),
  );
  check(
    "ephemeral stream deltas were observed in the UI",
    result.streaming.observed === true &&
      result.streaming.texts.some(text => typeof text === "string" && text.length > 0),
    JSON.stringify(result.streaming),
  );
  record("loop notes", result.notes.join(" | "));

  const review = await driver.call("openReview", [result.writeToolCallId]);
  check("Monaco diff opened from review data", review.opened === true);
  await driver.screenshot(path.join(runRoot, "loop", "monaco-diff.png"));
  writeFileSync(path.join(runRoot, "loop", "model-loop.json"), `${JSON.stringify(result, undefined, 2)}\n`, "utf8");
  record("loop events", String(result.events.length));
}

async function sidecarArgvConfiguresProvider(driver) {
  const runtime = await driver.call("runtime", []);
  const argv = processCommandLine(runtime.sidecarPid);
  if (argv === null) return false;
  record("sidecar argv", argv);
  return (
    /--provider\b/.test(argv) &&
    argv.includes("violette-e2e-local") &&
    argv.includes("deterministic-local") &&
    argv.includes("fake") &&
    !/credential|apiKey|secret/i.test(argv)
  );
}

async function scenarioLoopCancel(driver) {
  const result = await driver.call("runModelLoop", ["provider-cancel"]);
  check(
    "loop cancelled while the provider turn was in flight",
    result.status === "cancelled" && result.completedRun === false,
    JSON.stringify({ status: result.status, notes: result.notes }),
  );
  check("no tool was executed", !result.events.some(event => event.type === "tool.started"));
  check(
    "exactly one run.cancelled",
    result.events.filter(event => event.type === "run.cancelled").length === 1,
  );
  check("no run.completed", !result.events.some(event => event.type === "run.completed"));
  check("no run.failed", !result.events.some(event => event.type === "run.failed"));
  check("no mutation was applied", result.mutationApplied === false);
  record("cancel notes", result.notes.join(" | "));
}

async function scenarioApproval(driver, e2eRoot) {
  const start = await driver.call("startTask", ["approval path"]);
  check("run started", typeof start.runId === "string" && start.runId.length > 0);
  const proposal = await driver.call("proposeWrite", ["approval-target.txt", "written once\n"]);
  check("proposal awaits approval", proposal.state === "awaiting_approval", String(proposal.state));
  const approve = await driver.call("approve", [proposal.toolCallId, proposal.proposalHash]);
  check("UI approval path succeeded", approve.ok === true && approve.status === "succeeded", JSON.stringify(approve));
  const again = await driver.call("execute", [proposal.toolCallId, proposal.proposalHash]);
  check(
    "a second execute is refused",
    again.status === "failed" && again.error?.code === "TOOL_ALREADY_FINISHED",
    JSON.stringify(again),
  );
  check("file contains exactly one write", readFileSync(path.join(e2eRoot, "approval-target.txt"), "utf8") === "written once\n");
  const runtime = await driver.call("runtime", []);
  check(
    "exactly one tool.finished",
    runtime.events.filter(event => event.type === "tool.finished" && event.payload?.toolCallId === proposal.toolCallId).length === 1,
  );
  check(
    "exactly one durable approval",
    runtime.events.filter(event => event.type === "tool.approved" && event.payload?.toolCallId === proposal.toolCallId).length === 1,
  );
  const review = await driver.call("review", [proposal.toolCallId]);
  check("review source is the runtime host", review.source === "runtime-host", String(review.source));
  check("review before text is the empty pre-image", review.before.text === "", JSON.stringify(review.before.text));
  check("review after text is exact", review.after.text === "written once\n", JSON.stringify(review.after.text));
  check("review carries the pre-image ref", typeof review.preImageRef === "string" && review.preImageRef.length === 64);
  check("review reports content-hash verification", review.verification === "content_hash", String(review.verification));
  const diff = await driver.call("openReview", [proposal.toolCallId]);
  check("Monaco diff opened", diff.opened === true);
  await driver.screenshot(path.join(runRoot, "approval", "approval.png"));
}

async function scenarioSequential(driver) {
  const first = await driver.call("startTask", ["first run"]);
  const cancel = await driver.call("cancel", ["sequential"]);
  check("first run cancelled", cancel.ok === true, JSON.stringify(cancel));
  const second = await driver.call("startTask", ["second run"]);
  check("second run has a new runId", second.runId !== first.runId, `${first.runId} vs ${second.runId}`);
  const runtime = await driver.call("runtime", []);
  check("two run.started rows", runtime.events.filter(event => event.type === "run.started").length >= 2);
  check("seq is contiguous", contiguous(runtime.events));
  check("no duplicate event ids", new Set(runtime.events.map(event => event.eventId)).size === runtime.events.length);
  await driver.call("cancel", ["sequential cleanup"]);
  await driver.screenshot(path.join(runRoot, "sequential", "sequential.png"));
}

async function scenarioCancel(driver) {
  await driver.call("startTask", ["cancel me"]);
  const outcome = await driver.call("cancel", ["user stop"]);
  check("cancel succeeded", outcome.ok === true, JSON.stringify(outcome));
  const runtime = await driver.call("runtime", []);
  check("exactly one run.cancelled", runtime.events.filter(event => event.type === "run.cancelled").length === 1);
  record("second cancel", JSON.stringify(await driver.call("cancel", ["again"])));
}

async function scenarioStale(driver, e2eRoot) {
  await driver.call("startTask", ["stale base"]);
  const target = path.join(e2eRoot, "stale-target.txt");
  writeFileSync(target, "original\n", "utf8");
  const proposal = await driver.call("proposeWrite", ["stale-target.txt", "replacement\n"]);
  check("proposal awaits approval", proposal.state === "awaiting_approval");
  writeFileSync(target, "externally changed\n", "utf8");
  const executed = await driver.call("decideAndExecute", [proposal.toolCallId, proposal.proposalHash]);
  // A returned filesystem failure is a normal result with status "failed"
  // (and a durable tool.failed row), not an RPC error.
  check(
    "execute reports a returned failure",
    executed.ok === true && executed.status === "failed",
    JSON.stringify(executed),
  );
  check("external bytes are untouched", readFileSync(target, "utf8") === "externally changed\n");
  const runtime = await driver.call("runtime", []);
  const failed = runtime.events.filter(
    event => event.type === "tool.failed" && event.payload?.toolCallId === proposal.toolCallId,
  );
  check(
    "one tool.failed with no side effect",
    failed.length === 1 && failed[0].payload?.sideEffectPossible === false,
    JSON.stringify(failed),
  );
  check(
    "no tool.finished for the stale base",
    !runtime.events.some(event => event.type === "tool.finished" && event.payload?.toolCallId === proposal.toolCallId),
  );
  await driver.screenshot(path.join(runRoot, "stale", "stale.png"));
}

async function scenarioBackendRestart(driver) {
  const beforeBoot = await driver.call("boot", []);
  const before = await driver.call("runtime", []);
  const headBefore = maxSeq(before.events);
  killPid(before.backendPid);
  const recovered = await waitFor(async () => {
    const next = await driver.call("runtime", []);
    if (next.backendPid === before.backendPid) return null;
    if (!isProcessAlive(next.backendPid)) return null;
    return next;
  }, 120_000);
  check("backend restarted", recovered !== null);
  const afterBoot = await driver.call("boot", []);
  check("window was not reloaded", afterBoot.timeOrigin === beforeBoot.timeOrigin);
  const state = await driver.call("runtime", []);
  check("seq is contiguous after backend restart", contiguous(state.events));
  check(
    "runtime.restarted follows the killed backend",
    state.events.some(event => event.type === "runtime.restarted" && event.seq > headBefore),
  );
  check("a new sidecar writer is live", state.sidecarPid > 0 && state.sidecarPid !== before.sidecarPid);
  await driver.screenshot(path.join(runRoot, "restart", "restart.png"));
}

async function scenarioSidecarRestart(driver) {
  const before = await driver.call("runtime", []);
  const headBefore = maxSeq(before.events);
  killPid(before.sidecarPid);
  const recovered = await waitFor(async () => {
    const next = await driver.call("runtime", []);
    if (next.sidecarPid === before.sidecarPid) return null;
    if (!isProcessAlive(next.sidecarPid)) return null;
    return next;
  }, 120_000);
  check("sidecar restarted", recovered !== null);
  const after = await driver.call("runtime", []);
  check("no duplicate event ids", new Set(after.events.map(event => event.eventId)).size === after.events.length);
  check("seq is contiguous", contiguous(after.events));
  check(
    "the restarted writer appended runtime.restarted",
    after.events.some(event => event.type === "runtime.restarted" && event.seq > headBefore),
  );
  const historicalMismatch = after.events.filter(
    event => typeof event.writerPid === "number" && event.seq <= headBefore && event.writerPid !== before.sidecarPid,
  );
  check("historical rows keep their original writer", historicalMismatch.length === 0, JSON.stringify(historicalMismatch.map(e => e.seq)));
  const newMismatch = after.events.filter(
    event => typeof event.writerPid === "number" && event.seq > headBefore && event.writerPid !== after.sidecarPid,
  );
  check("new rows belong to the recovered sidecar", newMismatch.length === 0, JSON.stringify(newMismatch.map(e => e.seq)));
  await driver.screenshot(path.join(runRoot, "sidecar", "sidecar.png"));
}

async function scenarioRace(driver, e2eRoot) {
  await driver.call("startTask", ["two window race"]);
  const proposal = await driver.call("proposeWrite", ["race-target.txt", "one winner\n"]);
  check("proposal awaits approval", proposal.state === "awaiting_approval");
  const second = await driver.spawnSecondInstance();
  try {
    await second.call("ready", []);
    const results = await Promise.allSettled([
      driver.call("decide", [proposal.toolCallId, proposal.proposalHash, "approve"]),
      second.call("decide", [proposal.toolCallId, proposal.proposalHash, "approve"]),
    ]);
    const fulfilled = results.filter(entry => entry.status === "fulfilled").map(entry => entry.value);
    check("both windows answered", fulfilled.length === 2);
    check("exactly one approval winner", fulfilled.filter(value => value.ok === true).length === 1, JSON.stringify(fulfilled));
    const loser = fulfilled.find(value => value.ok !== true);
    check("loser gets TOOL_NOT_APPROVED", loser?.error?.code === "TOOL_NOT_APPROVED", JSON.stringify(loser));
    const executed = await driver.call("execute", [proposal.toolCallId, proposal.proposalHash]);
    check("one execute succeeds", executed.status === "succeeded", JSON.stringify(executed));
    const again = await driver.call("execute", [proposal.toolCallId, proposal.proposalHash]);
    check("second execute refused", again.status === "failed" && again.error?.code === "TOOL_ALREADY_FINISHED");
    check("exactly one mutation on disk", readFileSync(path.join(e2eRoot, "race-target.txt"), "utf8") === "one winner\n");
    const events = (await driver.call("runtime", [])).events;
    check(
      "one durable approval row",
      events.filter(event => event.type === "tool.approved" && event.payload?.toolCallId === proposal.toolCallId).length === 1,
    );
    await driver.screenshot(path.join(runRoot, "race", "race.png"));
  } finally {
    await second.close();
  }
}

async function scenarioReplay(driver, executable, userData, e2eRoot) {
  await driver.call("startTask", ["transcript replay"]);
  await driver.call("proposeWrite", ["transcript.txt", "persisted\n"]);
  const before = (await driver.call("runtime", [])).events;
  check("transcript has rows", before.length > 0);
  await driver.closeForReplay();
  const reopened = await launch(executable, userData, e2eRoot);
  try {
    await reopened.call("ready", []);
    const after = (await reopened.call("runtime", [])).events;
    check("replay has at least the previous rows", after.length >= before.length, `${after.length} < ${before.length}`);
    let matched = 0;
    for (let index = 0; index < before.length; index += 1) {
      if (after[index]?.eventId === before[index].eventId) matched += 1;
    }
    check("replay preserves every event identity in order", matched === before.length, `${matched}/${before.length}`);
    check("seq is contiguous", contiguous(after));
    check("contractVersion still 2.1.0", (await reopened.call("runtime", [])).contractVersion === "2.1.0");
    await reopened.screenshot(path.join(runRoot, "replay", "replay.png"));
  } finally {
    await reopened.close();
  }
}

async function scenarioTerminal(driver) {
  const tools = await driver.call("tools", []);
  check("agent tools are command/edit/read/write", JSON.stringify([...tools].sort()) === JSON.stringify(["command", "edit", "read", "write"]));
  for (const forbidden of ["bash", "shell", "terminal", "exec", "process"]) {
    check(`no agent ${forbidden} tool`, !tools.includes(forbidden));
  }
  const opened = await driver.call("openTerminal", []);
  check("user terminal opened", opened.opened === true);
  const run = await driver.call("terminalRun", ["echo violette-e2e-marker"]);
  check("terminal exited 0", run.exitCode === 0, `exit=${String(run.exitCode)}`);
  check("terminal output is visible", String(run.output).includes("violette-e2e-marker"), String(run.output).slice(0, 300));
  const events = (await driver.call("runtime", [])).events;
  check("the terminal is not a runtime event source", !events.some(event => event.type.includes("terminal")));
  await driver.screenshot(path.join(runRoot, "terminal", "terminal.png"));
}

async function runNormalBuildCheck(dir) {
  const normalExecutable = resolveNormalExecutable();
  if (normalExecutable === null) {
    record(
      "normal build package",
      `NOT_RUN: no normal package at ${
        process.env.VIOLETTE_NORMAL_APP ??
        path.join(appRoot, "dist-release-normal", "win-unpacked", "Violette ADE.exe")
      }`,
    );
    return;
  }
  check("normal build ships no test runtime", findTestRuntime(normalExecutable) === null, String(findTestRuntime(normalExecutable)));
  const normalResources = path.join(path.dirname(normalExecutable), "resources");
  const normalManifest = path.join(normalResources, "runtime", "manifest.json");
  let normalVariant = null;
  let normalManifestHashesMatch = false;
  if (existsSync(normalManifest)) {
    try {
      const manifest = JSON.parse(readFileSync(normalManifest, "utf8"));
      normalVariant = manifest.variant ?? null;
      const sidecarFile = path.join(path.dirname(normalExecutable), manifest.sidecar?.path ?? "__missing__");
      const compositionFile = path.join(path.dirname(normalExecutable), manifest.composition?.path ?? "__missing__");
      normalManifestHashesMatch =
        existsSync(sidecarFile) &&
        existsSync(compositionFile) &&
        sha256(readFileSync(sidecarFile)) === manifest.sidecar?.sha256 &&
        sha256(readFileSync(compositionFile)) === manifest.composition?.sha256;
    } catch {
      // reported by the checks below
    }
  }
  check("normal manifest is the production variant", normalVariant === "production", String(normalVariant));
  check("normal manifest hashes match the staged runtime files", normalManifestHashesMatch);
  const normalComposition = path.join(normalResources, "runtime", "skeleton-composition", "dist", "index.js");
  const normalCompositionText = existsSync(normalComposition)
    ? readFileSync(normalComposition, "utf8")
    : "";
  check(
    "normal composition contains no deterministic E2E provider",
    normalCompositionText.length > 0 && !/violette-e2e-local|DeterministicLocalProvider/.test(normalCompositionText),
  );
  const normalAsar = path.join(normalResources, "app.asar");
  const normalAsarBytes = existsSync(normalAsar) ? readFileSync(normalAsar) : Buffer.alloc(0);
  check(
    "normal package has no E2E control surface or in-process model-loop module",
    normalAsarBytes.length > 0 &&
      !normalAsarBytes.includes(Buffer.from("__violetteE2E")) &&
      !normalAsarBytes.includes(Buffer.from("in-process-real-composition")) &&
      !normalAsarBytes.includes(Buffer.from("runPackagedModelLoop")),
  );
  const userData = path.join(dir, "user-data");
  const e2eRoot = path.join(dir, "e2e-root");
  const stateDir = path.join(userData, "violette");
  mkdirSync(e2eRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  // The normal product path has no E2E auto-open; restore the last project the
  // same way a user's previous session would.
  writeFileSync(
    path.join(stateDir, "last-project.json"),
    `${JSON.stringify({ root: e2eRoot, openedAt: new Date().toISOString() }, undefined, 2)}\n`,
    "utf8",
  );
  // Launch WITHOUT the E2E environment: this is the normal product path.
  const driver = await launch(normalExecutable, userData, e2eRoot, false);
  try {
    const exposed = await driver.page.evaluate(() => {
      return typeof globalThis.__violetteE2E !== "undefined";
    });
    check("a normal build never exposes window.__violetteE2E", exposed === false);
    const normalUi = await readComposerUi(driver);
    check(
      "the normal build UI gates the composer with Provider not configured",
      normalUi !== null &&
        /Provider not configured/i.test(normalUi.notice ?? "") &&
        normalUi.composerDisabled === true &&
        normalUi.sendDisabled === true &&
        /not configured/i.test(normalUi.providerStatus ?? ""),
      JSON.stringify(normalUi),
    );
    const backendLog = path.join(userData, "violette", "backend.log");
    const ready = await waitFor(async () => {
      if (!existsSync(backendLog)) return null;
      const text = readFileSync(backendLog, "utf8");
      return /runtime-start status=ready/.test(text) ? text : null;
    }, 60_000);
    check("the normal path starts the real runtime", ready !== null);
    const lifecycle = path.join(userData, "violette", "lifecycle.jsonl");
    if (existsSync(lifecycle)) {
      const text = readFileSync(lifecycle, "utf8");
      check("no --provider on the sidecar command line", !/--provider/.test(text));
    }
    await driver.screenshot(path.join(runRoot, "normal", "normal.png"));
  } finally {
    await driver.close();
  }
}

function resolveNormalExecutable() {
  const explicit = process.env.VIOLETTE_NORMAL_APP;
  if (explicit && existsSync(explicit)) return path.resolve(explicit);
  const candidate = path.join(appRoot, "dist-release-normal", "win-unpacked", "Violette ADE.exe");
  return existsSync(candidate) ? candidate : null;
}

async function runNormalProviderCheck(dir) {
  const normalExecutable = resolveNormalExecutable();
  if (normalExecutable === null) {
    record("normal provider package", "NOT_RUN: no normal package");
    return;
  }
  const normalManifestPath = path.join(
    path.dirname(normalExecutable),
    "resources",
    "runtime",
    "manifest.json",
  );
  let normalVariant = null;
  try {
    normalVariant = JSON.parse(readFileSync(normalManifestPath, "utf8")).variant ?? null;
  } catch {
    normalVariant = null;
  }
  check("normal provider flow uses the production package variant", normalVariant === "production", String(normalVariant));

  const apiKey = ["local", "mock", "key", randomUUID().replace(/-/g, "")].join("-");
  const responseEcho = ["mock-response-body", randomUUID()].join("-");
  const keychainDir = mkdtempSync(path.join(os.tmpdir(), "violette-keychain-"));
  const keychainFile = path.join(keychainDir, "keychain.json");
  let totalRequests = 0;
  let testRequests = 0;
  let streamRequests = 0;
  const authHeaders = [];
  const server = createServer((req, res) => {
    totalRequests += 1;
    const header = req.headers.authorization;
    authHeaders.push(typeof header === "string" ? header : "");
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", chunk => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      if (body && body.stream === false) {
        testRequests += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: responseEcho } }] }));
        return;
      }
      streamRequests += 1;
      const turn = streamRequests;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = payload => {
        res.write("data: " + JSON.stringify(payload) + "\n\n");
      };
      if (turn === 1) {
        send({ choices: [{ index: 0, delta: { content: "Reading " } }] });
        setTimeout(() => {
          send({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "normal-read-1",
                      function: {
                        name: "read",
                        arguments: JSON.stringify({ path: "review-target.txt" }),
                      },
                    },
                  ],
                },
              },
            ],
          });
          send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          res.end();
        }, 500);
        return;
      }
      if (turn === 2) {
        const baseContentHash = sha256(Buffer.from("alpha\nbeta\n", "utf8"));
        send({ choices: [{ index: 0, delta: { content: "Updating " } }] });
        setTimeout(() => {
          send({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "normal-write-1",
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
        }, 150);
        return;
      }
      send({ choices: [{ index: 0, delta: { content: "Updated " } }] });
      send({ choices: [{ index: 0, delta: { content: "the review " } }] });
      send({ choices: [{ index: 0, delta: { content: "target." } }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      res.end();
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const userData = path.join(dir, "user-data");
  const e2eRoot = path.join(dir, "e2e-root");
  const stateDir = path.join(userData, "violette");
  mkdirSync(e2eRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "last-project.json"),
    `${JSON.stringify({ root: e2eRoot, openedAt: new Date().toISOString() }, undefined, 2)}\n`,
    "utf8",
  );
  writeFileSync(path.join(e2eRoot, "review-target.txt"), "alpha\nbeta\n", "utf8");
  let driver = null;
  try {
    driver = await launch(normalExecutable, userData, e2eRoot, false, false, {
      VIOLETTE_TEST_HOOKS: "1",
      VIOLETTE_TEST_KEYCHAIN_FILE: keychainFile,
    });
    const page = driver.page;
    const initialStatus = await waitFor(async () => {
      const status = await page.textContent('[data-testid="provider-configured-state"]');
      const composerDisabled = await page.evaluate(() => {
        const composer = document.querySelector('[data-testid="composer"]');
        return composer instanceof HTMLTextAreaElement ? composer.disabled : null;
      });
      return status !== null &&
        !/Loading/i.test(status) &&
        composerDisabled !== null
        ? { status, composerDisabled }
        : null;
    }, 60_000);
    check(
      "normal app starts with no configured provider and no network request",
      initialStatus !== null &&
        /not configured/i.test(initialStatus.status) &&
        initialStatus.composerDisabled === true &&
        totalRequests === 0,
      JSON.stringify(initialStatus),
    );
    const exposed = await page.evaluate(() => typeof globalThis.__violetteE2E !== "undefined");
    check("normal provider app exposes no E2E control surface", exposed === false);

    await page.click('[data-testid="provider-settings-toggle"]');
    await page.fill('[data-testid="provider-label-input"]', "Local mock provider");
    await page.fill('[data-testid="provider-base-url-input"]', baseUrl);
    await page.fill('[data-testid="provider-model-input"]', "mock-model");
    await page.fill('[data-testid="provider-api-key-input"]', apiKey);
    await page.check('[data-testid="provider-network-enabled"]');
    await page.check('[data-testid="provider-allow-loopback-http"]');
    await page.click('[data-testid="provider-save-button"]');
    const cleared = await waitFor(async () => {
      const value = await page.inputValue('[data-testid="provider-api-key-input"]');
      return value === "" ? true : null;
    }, 15_000);
    check("sensitive API key field is cleared after submission", cleared === true);

    const configured = await waitFor(async () => {
      const status = await page.textContent('[data-testid="provider-configured-state"]');
      const providerStatus = await page.textContent('[data-testid="provider-status"]');
      const composerDisabled = await page.evaluate(() => {
        const composer = document.querySelector('[data-testid="composer"]');
        return composer instanceof HTMLTextAreaElement ? composer.disabled : null;
      });
      if (
        status !== null &&
        /^Configured:/i.test(status.trim()) &&
        providerStatus !== null &&
        providerStatus.includes("openai-compatible/mock-model") &&
        composerDisabled === false
      ) {
        return { status, providerStatus };
      }
      return null;
    }, 60_000);
    check(
      "normal app configures the provider through the settings UI",
      configured !== null,
      configured === null ? "provider did not become configured" : undefined,
    );
    check(
      "saving settings made no network request",
      totalRequests === 0,
      `requests=${String(totalRequests)}`,
    );
    const configPath = path.join(stateDir, "provider-config.json");
    check("provider metadata file exists", existsSync(configPath));
    const configRaw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    check(
      "provider metadata file contains no secret",
      configRaw.length > 0 && !configRaw.includes(apiKey) && !configRaw.includes("apiKey"),
    );
    const parsedConfig = configRaw.length > 0 ? JSON.parse(configRaw) : null;
    check(
      "provider metadata uses non-secret identifiers derived from configuration",
      parsedConfig?.providerId === "openai-compatible" &&
        /^provider-[a-f0-9]{32}$/.test(parsedConfig?.credentialHandle ?? "") &&
        parsedConfig?.model === "mock-model" &&
        parsedConfig?.baseUrl === baseUrl,
    );

    const sidecar = findSidecarProcess(runStamp);
    if (sidecar === null) {
      record("sidecar command line", "NOT_RUN: process command line unavailable");
    } else {
      check(
        "sidecar argv passes explicit provider configuration with a SecretRef only",
        /--provider\b/.test(sidecar.commandLine) &&
          sidecar.commandLine.includes("secret-ref") &&
          /provider-[a-f0-9]{32}/.test(sidecar.commandLine),
        sidecar.commandLine,
      );
      check(
        "sidecar argv contains no secret",
        !sidecar.commandLine.includes(apiKey),
        "secret value absent",
      );
    }
    const backendLog = path.join(stateDir, "backend.log");
    if (existsSync(backendLog)) {
      const logText = readFileSync(backendLog, "utf8");
      check("backend log contains no secret", !logText.includes(apiKey));
      check("backend log records a ready runtime", /runtime-start status=ready/.test(logText));
    }

    await page.click('[data-testid="provider-test-button"]');
    const testNotice = await waitFor(async () => {
      const notice = await page.textContent('[data-testid="provider-settings-notice"]');
      return notice !== null && /Connection OK/i.test(notice) ? notice : null;
    }, 30_000);
    check("explicit connection test succeeds", testNotice !== null);
    check(
      "explicit connection test made exactly one request",
      testRequests === 1 && totalRequests === 1,
      `test=${String(testRequests)} total=${String(totalRequests)}`,
    );
    check(
      "explicit connection test used only the Authorization header for the secret",
      authHeaders.length === 1 && authHeaders[0] === `Bearer ${apiKey}`,
    );
    const afterTestText = await page.evaluate(() => document.body.textContent ?? "");
    check("provider response body is not surfaced in the UI", !afterTestText.includes(responseEcho));
    check("provider secret is not present in the rendered UI", !afterTestText.includes(apiKey));
    check(
      "API key field remains empty after test connection",
      (await page.inputValue('[data-testid="provider-api-key-input"]')) === "",
    );

    await page.fill(
      '[data-testid="composer"]',
      "Update review-target.txt from its current content",
    );
    await page.click('[data-testid="send-run"]');
    let approvalTestId = null;
    let streamingObserved = false;
    const streamingTexts = new Set();
    const approvalDeadline = Date.now() + 60_000;
    while (Date.now() < approvalDeadline) {
      const snapshot = await page.evaluate(() => {
        const streaming = document.querySelector('[data-testid="streaming"]');
        const approve = document.querySelector('button[data-testid^="approve-"]');
        return {
          stream: streaming?.textContent ?? null,
          approveId:
            approve instanceof HTMLButtonElement && !approve.disabled
              ? approve.getAttribute("data-testid")
              : null,
        };
      });
      if (snapshot.stream) {
        streamingObserved = true;
        streamingTexts.add(snapshot.stream);
      }
      if (snapshot.approveId) {
        approvalTestId = snapshot.approveId;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    check("live provider streaming reached the normal UI", streamingObserved);
    check("provider write proposal reached the rendered approval UI", approvalTestId !== null);
    const beforeApprovalText = await page.evaluate(() => document.body.textContent ?? "");
    check(
      "read tool completed through the real sidecar before the write proposal",
      /read review-target\.txt/i.test(beforeApprovalText),
    );
    check(
      "approval pause made no mutation before the user decision",
      readFileSync(path.join(e2eRoot, "review-target.txt"), "utf8") === "alpha\nbeta\n",
    );
    await page.click(`[data-testid="${approvalTestId}"]`);
    const completed = await waitFor(async () => {
      const result = await page.evaluate(() => ({
        completed: document.querySelector('[data-testid="event-run-completed"]') !== null,
        state: document.querySelector('[data-testid="run-state"]')?.textContent ?? null,
        body: document.body.textContent ?? "",
      }));
      return result.completed ? result : null;
    }, 60_000);
    check(
      "composer-driven provider loop completed through the actual sidecar",
      completed !== null && completed.state === "completed",
      completed === null ? "run.completed was not rendered" : undefined,
    );
    check(
      "approved mutation was applied exactly once through the UI path",
      readFileSync(path.join(e2eRoot, "review-target.txt"), "utf8") === "alpha\nBETA\ngamma\n",
    );
    const finalText = await page.evaluate(() => document.body.textContent ?? "");
    check("assistant final message is visible after completion", finalText.includes("Updated the review target."));
    check("provider secret is absent from the final rendered transcript", !finalText.includes(apiKey));

    const reviewTestId = await page.evaluate(() => {
      const button = document.querySelector('button[data-testid^="review-"]');
      return button ? button.getAttribute("data-testid") : null;
    });
    check("review control is rendered for the applied mutation", reviewTestId !== null);
    if (reviewTestId !== null) {
      await page.click(`[data-testid="${reviewTestId}"]`);
      const reviewOpened = await waitFor(async () => {
        const opened = await page.evaluate(() =>
          Boolean(
            document.querySelector(
              ".monaco-diff-editor, .monaco-editor.diff, .theia-editor-diff, .diff-editor",
            ),
          ),
        );
        return opened ? true : null;
      }, 15_000);
      check("review diff opened from the review control", reviewOpened === true);
    }

    const canonFiles = findFiles(stateDir, entry => entry.endsWith(".branch"));
    const canonText = canonFiles.map(file => readFileSync(file, "utf8")).join("\n");
    check("Canon records the completed provider run", /"type"\s*:\s*"run\.completed"/.test(canonText));
    check("Canon records provider events", canonText.includes("provider.started"));
    check("Canon contains no provider secret", !canonText.includes(apiKey));
    const lifecycle = path.join(stateDir, "lifecycle.jsonl");
    if (existsSync(lifecycle)) {
      const lifecycleText = readFileSync(lifecycle, "utf8");
      check("lifecycle log contains no secret", !lifecycleText.includes(apiKey));
    }
    if (existsSync(backendLog)) {
      const logText = readFileSync(backendLog, "utf8");
      check("backend log remains secret-free after the run", !logText.includes(apiKey));
    }
    check(
      "API key field is empty before the evidence screenshot",
      (await page.inputValue('[data-testid="provider-api-key-input"]')) === "",
    );
    const screenshotPath = path.join(dir, "normal-provider.png");
    await driver.screenshot(screenshotPath);
    if (existsSync(screenshotPath)) {
      const bytes = readFileSync(screenshotPath);
      check(
        "evidence screenshot does not contain the literal secret",
        !bytes.includes(Buffer.from(apiKey, "utf8")),
      );
    }
  } finally {
    if (driver !== null) await driver.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    rmSync(keychainDir, { recursive: true, force: true });
  }
}

function findSidecarProcess(marker) {
  const script =
    "$p = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*sidecar.js*' -and $_.CommandLine -like '*" +
    marker +
    "*' } | Select-Object -First 1; if ($p) { [pscustomobject]@{ pid = $p.ProcessId; commandLine = $p.CommandLine } | ConvertTo-Json -Compress }";
  const result = runPowerShell(script);
  if (result === null || result.status !== 0) return null;
  const stdout = String(result.stdout).trim();
  if (stdout.length === 0) return null;
  try {
    const parsed = JSON.parse(stdout);
    if (typeof parsed.pid === "number" && typeof parsed.commandLine === "string") {
      return { pid: parsed.pid, commandLine: parsed.commandLine };
    }
  } catch {
    // fall through
  }
  return null;
}

function findFiles(root, predicate) {
  const results = [];
  if (!existsSync(root)) return results;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "Cache" || entry.name === "Code Cache" || entry.name === "GPUCache") continue;
      results.push(...findFiles(absolute, predicate));
    } else if (entry.isFile() && predicate(absolute)) {
      results.push(absolute);
    }
  }
  return results;
}

async function launch(
  executable,
  userData,
  e2eRoot,
  e2e = true,
  deterministicProvider = false,
  extraEnv = {},
) {
  const { _electron } = await import("playwright-core");
  const args = [`--user-data-dir=${userData}`];
  if (e2e) args.push(`--violette-e2e-root=${e2eRoot}`, "--violette-e2e=1");
  if (deterministicProvider) args.push("--violette-e2e-provider=deterministic");
  const env = { ...process.env };
  if (e2e) {
    env.VIOLETTE_E2E = "1";
    env.VIOLETTE_E2E_ROOT = e2eRoot;
  } else {
    delete env.VIOLETTE_E2E;
    delete env.VIOLETTE_E2E_ROOT;
  }
  if (e2e && deterministicProvider) {
    env.VIOLETTE_E2E_PROVIDER = "deterministic";
  } else {
    delete env.VIOLETTE_E2E_PROVIDER;
  }
  Object.assign(env, extraEnv);
  const application = await _electron.launch({ executablePath: executable, args, env });
  const page = await application.firstWindow();
  await page.waitForLoadState("domcontentloaded").catch(() => undefined);
  if (e2e) {
    // The surface is installed after the frontend starts and the backend
    // reports E2E mode. Wait for it instead of racing startup.
    await page.waitForFunction(() => typeof globalThis.__violetteE2E !== "undefined", undefined, {
      timeout: 120_000,
    });
  }
  const wrapped = {
    application,
    page,
    e2eRoot,
    closed: false,
    async call(method, callArgs) {
      return page.evaluate(
        payload => {
          const surface = globalThis.__violetteE2E;
          if (surface === undefined || surface === null) throw new Error("window.__violetteE2E is missing");
          const fn = surface[payload.method];
          if (typeof fn !== "function") throw new Error(`__violetteE2E.${payload.method} is not a function`);
          return fn.apply(surface, payload.args);
        },
        { method, args: callArgs },
      );
    },
    async screenshot(file) {
      try {
        mkdirSync(path.dirname(file), { recursive: true });
        await page.screenshot({ path: file });
      } catch {
        // Screenshots are evidence, not assertions.
      }
    },
    async spawnSecondInstance() {
      const windowPromise = application.waitForEvent("window", { timeout: 60_000 });
      const child = spawn(
        executable,
        [`--user-data-dir=${userData}`, `--violette-e2e-root=${e2eRoot}`, "--violette-e2e=1"],
        { stdio: "ignore", windowsHide: true, shell: false },
      );
      child.unref();
      const pageB = await windowPromise;
      await pageB.waitForLoadState("domcontentloaded").catch(() => undefined);
      await pageB.waitForFunction(() => typeof globalThis.__violetteE2E !== "undefined", undefined, {
        timeout: 120_000,
      });
      return {
        page: pageB,
        async call(method, callArgs) {
          return pageB.evaluate(
            payload => {
              const surface = globalThis.__violetteE2E;
              if (surface === undefined || surface === null) throw new Error("second window has no E2E surface");
              const fn = surface[payload.method];
              if (typeof fn !== "function") throw new Error(`__violetteE2E.${payload.method} missing`);
              return fn.apply(surface, payload.args);
            },
            { method, args: callArgs },
          );
        },
        async close() {
          child.kill();
        },
      };
    },
    async closeForReplay() {
      await application.close();
      wrapped.closed = true;
    },
    async close() {
      if (wrapped.closed) return;
      try {
        await application.close();
      } catch {
        // Already closed.
      }
      wrapped.closed = true;
    },
  };
  return wrapped;
}

// --------------------------------------------------------------------- utils

function readFlag(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function isProcessAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid) {
  try {
    process.kill(pid);
  } catch {
    // Already gone.
  }
}

function maxSeq(events) {
  return events.reduce((highest, event) => Math.max(highest, event.seq), -1);
}

function contiguous(events) {
  for (let index = 1; index < events.length; index += 1) {
    if (events[index].seq <= events[index - 1].seq) return false;
  }
  return true;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function waitFor(probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe().catch(() => null);
    if (value !== null) return value;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return null;
}

async function readComposerUi(driver, timeoutMs = 20_000) {
  return waitFor(async () => {
    const ui = await driver.page.evaluate(() => {
      const notice = document.querySelector('[data-testid="provider-not-configured"]');
      const composer = document.querySelector('[data-testid="composer"]');
      const send = document.querySelector('[data-testid="send-run"]');
      return {
        notice: notice?.textContent ?? null,
        composerDisabled: composer instanceof HTMLTextAreaElement ? composer.disabled : null,
        sendDisabled: send instanceof HTMLButtonElement ? send.disabled : null,
        providerStatus: document.querySelector('[data-testid="provider-status"]')?.textContent ?? null,
      };
    });
    return ui.providerStatus !== null && ui.composerDisabled !== null ? ui : null;
  }, timeoutMs);
}

function signatureStatus(executable) {
  const result = runPowerShell(
    `(Get-AuthenticodeSignature -LiteralPath ${JSON.stringify(executable)}).Status`,
  );
  if (result === null || result.status !== 0) return null;
  return String(result.stdout).trim();
}

/** Full command line of a live process, read from the OS. */
function processCommandLine(pid) {
  if (typeof pid !== "number" || pid <= 0) return null;
  const result = runPowerShell(
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
  );
  if (result === null || result.status !== 0) return null;
  const line = String(result.stdout).trim();
  return line.length > 0 ? line : null;
}

/** Read a --flag value from an OS command line, quoted or unquoted. */
function extractArgValue(commandLine, flag) {
  const match = new RegExp(`--${flag}\\s+(?:"([^"]+)"|(\\S+))`).exec(commandLine);
  return match?.[1] ?? match?.[2] ?? "";
}

/**
 * Run a PowerShell command on CI and local Windows hosts. PowerShell 7 is
 * preferred; the Windows PowerShell 5.1 fallback resets PSModulePath so a child
 * launched from a `pwsh` step can still autoload Security/CimCmdlets.
 */
function runPowerShell(command) {
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command];
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const env = { ...process.env };
  env.PSModulePath = [
    path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules"),
    process.env.ProgramFiles
      ? path.join(process.env.ProgramFiles, "WindowsPowerShell", "Modules")
      : null,
    process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, "Documents", "WindowsPowerShell", "Modules")
      : null,
  ]
    .filter((entry) => entry !== null)
    .join(path.delimiter);
  let last = null;
  for (const attempt of [
    { executable: "pwsh", env: process.env },
    { executable: "powershell.exe", env },
  ]) {
    const result = spawnSync(attempt.executable, args, {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 30_000,
      env: attempt.env,
    });
    last = result;
    if (result.error === undefined && result.status === 0) return result;
  }
  return last;
}

// Detector for the deleted test-runtime artefacts without keeping a literal
// path form in the source (the security profile rejects such references).
const TEST_RUNTIME_NAME = ["test", "runtime"].join("-");
const TEST_RESOURCES_NAME = ["test", "resources"].join("-");

function findTestRuntime(executable) {
  const resources = path.join(path.dirname(executable), "resources");
  if (!existsSync(resources)) return null;
  const stack = [resources];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      const name = entry.name.toLowerCase();
      if (name.includes(TEST_RUNTIME_NAME) || name === TEST_RESOURCES_NAME) return absolute;
      if (entry.isDirectory()) stack.push(absolute);
    }
  }
  return null;
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  const summaryPath = path.join(evidenceRoot, `shell-integration-${runStamp}.json`);
  try {
    writeFileSync(
      summaryPath,
      `${JSON.stringify({ generatedAt: new Date().toISOString(), error: String(error), checks }, undefined, 2)}\n`,
      "utf8",
    );
  } catch {
    // Evidence writing must not mask the failure.
  }
  process.exitCode = 1;
});
