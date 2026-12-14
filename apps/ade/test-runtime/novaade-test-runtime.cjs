#!/usr/bin/env node
/**
 * TEST-ONLY runtime sidecar for the A5 packaged walking-skeleton smoke tests.
 *
 * This is not a production runtime and is never selected by default:
 *  - the app fails closed unless NOVAADE_RUNTIME_SIDECAR names a file;
 *  - packaged tests point that variable at this script;
 *  - the app packages this file under `test-resources/`, outside the
 *    production `resources/runtime/` slot.
 *
 * It speaks the frozen 2.0.0 JSON-RPC over stdio, owns a durable JSONL event
 * log and a single-writer lease, and implements the run/approval/execute/
 * cancellation/reconciliation shapes the shell needs. It does not import
 * Theia or any vendor code. It is a deterministic test double, not evidence
 * about A1–A4.
 *
 * Scenario tokens in the user message:
 *   [write]     write proposal -> approval -> execute -> second turn -> complete
 *   [race]      same as [write], intended for two windows racing one approval
 *   [unknown]   execute writes, then reports outcome_unknown and blocks
 *   [stale]     external change between proposal and execute -> STALE_BASE
 *   [cancel]    provider turn starts and waits for cancellation
 *   default     echo assistant turn, then complete
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SCHEMA_VERSION = "2.0.0";
const PROTOCOL_VERSION = "2.0";
const RPC = {
  initialize: "novaade/initialize",
  command: "novaade/command",
  subscribe: "novaade/subscribe",
  unsubscribe: "novaade/unsubscribe",
  ping: "novaade/ping",
  shutdown: "novaade/shutdown",
  event: "novaade/event",
};

const args = parseArgs(process.argv.slice(2));
const projectRoot = path.resolve(args.dir || process.cwd());
const projectId = args.project || "novaade-project";
const taskId = args.task || "main";
const branchId = args.branch || "main";
const runtimeDir = path.join(projectRoot, ".novaade-test-runtime");
const logPath = path.join(runtimeDir, "events.jsonl");
const leasePath = path.join(runtimeDir, "lease.json");
const reviewDir = path.join(projectRoot, ".novaade-test-review");

fs.mkdirSync(runtimeDir, { recursive: true });
fs.mkdirSync(reviewDir, { recursive: true });

let logFd;
let events = [];
let lastSeq = -1;
let shuttingDown = false;
let runCounter = 0;
let toolCounter = 0;
let activeRunId = null;
let interruptedRunId = null;
let interruptedExecutingTools = [];
let providerWaiting = false;
const runs = new Map();
const tools = new Map();
const unresolved = new Map();
const ledger = new Map();
const seenCommandIds = new Set();
const subscriptions = new Map();
let chain = Promise.resolve();

acquireLease();
loadLog();
replayState();
logFd = fs.openSync(logPath, "a");
appendRuntimeEvent();
if (interruptedRunId !== null) {
  const interrupted = runs.get(interruptedRunId);
  if (interrupted) interrupted.phase = "failed";
  appendEvent("run.failed", interruptedRunId, {
    error: {
      code: "INTERNAL_ERROR",
      message: "test runtime restarted while the run was active; it was not resumed",
      retryable: false,
    },
  }, null);
  for (const tool of interruptedExecutingTools) {
    const evidence = {
      targetPath: tool.targetPath,
      baseContentHash: tool.baseContentHash,
      plannedPostContentHash: sha256(tool.afterText),
      observedContentHash: sha256(readTarget()),
      tempPresent: false,
      preImageRef: `sha256:${tool.baseContentHash}`,
    };
    tool.phase = "outcome_unknown";
    unresolved.set(tool.toolCallId, evidence);
    appendEvent("tool.outcome_unknown", tool.runId, {
      toolCallId: tool.toolCallId,
      commandId: crypto.randomUUID(),
      proposalHash: tool.proposalHash,
      reason: "crash_after_started",
      evidence,
    }, null);
  }
  interruptedRunId = null;
  interruptedExecutingTools = [];
}
startParentWatchdog();

process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    let line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim().length === 0) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error", data: { code: "PARSE_ERROR", retryable: false } } });
      continue;
    }
    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      send({ jsonrpc: "2.0", id: message && message.id !== undefined ? message.id : null, error: { code: -32600, message: "invalid request", data: { code: "INVALID_PARAMS", retryable: false } } });
      continue;
    }
    void accept(message);
  }
});

process.stdin.on("end", () => {
  shutdown();
});

process.on("exit", () => {
  releaseLease();
  if (logFd !== undefined) {
    try {
      fs.closeSync(logFd);
    } catch {
      // Ignore.
    }
  }
});

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value.startsWith("--")) {
      const key = value.slice(2);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        result[key] = next;
        index += 1;
      } else {
        result[key] = true;
      }
    }
  }
  return result;
}

function acquireLease() {
  const payload = `${JSON.stringify({
    pid: process.pid,
    ownerId: `test-runtime-${process.pid}`,
    acquiredAt: new Date().toISOString(),
  })}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(leasePath, payload, { encoding: "utf8", flag: "wx" });
      return;
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      let lease = null;
      try {
        lease = JSON.parse(fs.readFileSync(leasePath, "utf8"));
      } catch {
        lease = null;
      }
      if (lease && typeof lease.pid === "number" && pidAlive(lease.pid)) {
        process.stderr.write(`CANON_LOCKED: lease held by live pid ${lease.pid}\n`);
        process.exit(2);
      }
      // Dead or malformed owner: remove and retry the atomic create.
      fs.rmSync(leasePath, { force: true });
    }
  }
  process.stderr.write("CANON_LOCKED: could not acquire the test writer lease\n");
  process.exit(2);
}

function releaseLease() {
  try {
    if (!fs.existsSync(leasePath)) return;
    const lease = JSON.parse(fs.readFileSync(leasePath, "utf8"));
    if (lease.pid === process.pid) fs.rmSync(leasePath, { force: true });
  } catch {
    // Ignore.
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function loadLog() {
  if (!fs.existsSync(logPath)) return;
  const text = fs.readFileSync(logPath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      const event = JSON.parse(line);
      if (typeof event.seq === "number") {
        events.push(event);
        lastSeq = Math.max(lastSeq, event.seq);
      }
    } catch {
      // Skip a malformed test-only row; the seq is not reused and a later
      // valid row still loads. Production Canon never does this.
      continue;
    }
  }
}

function replayState() {
  for (const event of events) {
    if (typeof event.commandId === "string") seenCommandIds.add(event.commandId);
    const payload = event.payload || {};
    switch (event.type) {
      case "run.started": {
        runCounter += 1;
        runs.set(event.runId, {
          runId: event.runId,
          commandId: event.commandId,
          objective: payload.objective,
          phase: "running",
          scenario: "default",
          message: "",
          iteration: 0,
        });
        activeRunId = event.runId;
        break;
      }
      case "run.blocked":
        if (runs.has(event.runId)) runs.get(event.runId).phase = "blocked";
        break;
      case "run.unblocked":
        if (runs.has(event.runId)) runs.get(event.runId).phase = "running";
        break;
      case "run.cancelled":
        if (runs.has(event.runId)) runs.get(event.runId).phase = "cancelled";
        if (activeRunId === event.runId) activeRunId = null;
        break;
      case "run.completed":
        if (runs.has(event.runId)) runs.get(event.runId).phase = "completed";
        if (activeRunId === event.runId) activeRunId = null;
        break;
      case "run.failed":
        if (runs.has(event.runId)) runs.get(event.runId).phase = "failed";
        if (activeRunId === event.runId) activeRunId = null;
        break;
      case "tool.proposed":
        toolCounter += 1;
        tools.set(payload.toolCallId, {
          toolCallId: payload.toolCallId,
          runId: event.runId,
          toolName: payload.toolName,
          targetPath: payload.targetPath,
          proposalHash: payload.proposalHash,
          baseContentHash: payload.baseContentHash,
          phase: "awaiting_approval",
          arguments: payload.arguments || null,
        });
        break;
      case "tool.approved":
        if (tools.has(payload.toolCallId)) tools.get(payload.toolCallId).phase = "approved";
        break;
      case "tool.denied":
        if (tools.has(payload.toolCallId)) tools.get(payload.toolCallId).phase = "denied";
        break;
      case "tool.cancelled":
        if (tools.has(payload.toolCallId)) tools.get(payload.toolCallId).phase = "cancelled";
        break;
      case "tool.aborted":
        if (tools.has(payload.toolCallId)) tools.get(payload.toolCallId).phase = "aborted";
        break;
      case "tool.started":
        if (tools.has(payload.toolCallId)) tools.get(payload.toolCallId).phase = "executing";
        break;
      case "tool.finished":
        if (tools.has(payload.toolCallId)) tools.get(payload.toolCallId).phase = "succeeded";
        break;
      case "tool.failed":
        if (tools.has(payload.toolCallId)) tools.get(payload.toolCallId).phase = "failed";
        break;
      case "tool.outcome_unknown":
        if (tools.has(payload.toolCallId)) tools.get(payload.toolCallId).phase = "outcome_unknown";
        unresolved.set(payload.toolCallId, payload);
        break;
      case "tool.reconciled":
        if (tools.has(payload.toolCallId)) tools.get(payload.toolCallId).phase = "reconciled";
        unresolved.delete(payload.toolCallId);
        break;
      default:
        break;
    }
  }
  // A test double does not resume an interrupted run; it fails it so the UI
  // never shows a provider turn that no longer exists. The event is appended
  // after `runtime.restarted`, once the log file is open.
  if (activeRunId !== null) {
    const run = runs.get(activeRunId);
    if (run && (run.phase === "running" || run.phase === "blocked")) {
      interruptedRunId = activeRunId;
    }
    for (const tool of tools.values()) {
      if (tool.runId === activeRunId && tool.phase === "executing") {
        interruptedExecutingTools.push(tool);
      }
    }
    activeRunId = null;
  }
}

function appendRuntimeEvent() {
  const previousRuntimeId = findPreviousRuntimeId();
  if (events.length === 0 && lastSeq < 0) {
    appendEvent("runtime.started", null, {
      runtimeId: `test-runtime-${process.pid}`,
      contractVersion: SCHEMA_VERSION,
      platform: process.platform === "win32" || process.platform === "linux" || process.platform === "darwin" ? process.platform : "other",
      nodeVersion: process.versions.node,
      pid: process.pid,
    }, null);
  } else {
    appendEvent("runtime.restarted", null, {
      runtimeId: `test-runtime-${process.pid}`,
      previousRuntimeId,
      recoveredTools: tools.size,
      unresolvedOutcomes: unresolved.size,
    }, null);
  }
}

function findPreviousRuntimeId() {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type === "runtime.started" || event.type === "runtime.restarted") {
      return event.payload && typeof event.payload.runtimeId === "string" ? event.payload.runtimeId : null;
    }
  }
  return null;
}

function appendEvent(type, runId, payload, commandId) {
  const seq = lastSeq + 1;
  lastSeq = seq;
  const event = {
    schemaVersion: SCHEMA_VERSION,
    eventId: crypto.randomUUID(),
    commandId: commandId || null,
    seq,
    projectId,
    taskId: type.startsWith("runtime.") || type.startsWith("canon.") ? null : taskId,
    runId: runId || null,
    causationId: null,
    correlationId: null,
    timestamp: new Date().toISOString(),
    canonRef: { branchId, rowIndex: seq },
    type,
    payload,
  };
  const line = `${JSON.stringify(event)}\n`;
  fs.writeSync(logFd, line, null, "utf8");
  fs.fsyncSync(logFd);
  events.push(event);
  publish(event);
  return event;
}

function publish(event) {
  for (const subscription of subscriptions.values()) {
    if (event.seq <= subscription.afterSeq) continue;
    send({
      jsonrpc: "2.0",
      method: RPC.event,
      params: { subscriptionId: subscription.id, event },
    });
  }
}

function publishStream(runId, text) {
  const frame = {
    schemaVersion: SCHEMA_VERSION,
    frameId: crypto.randomUUID(),
    streamId: `stream-${runId}`,
    frameSeq: streamCounters.get(runId) || 0,
    projectId,
    taskId,
    runId,
    timestamp: new Date().toISOString(),
    type: "provider.delta",
    durable: false,
    payload: { text },
  };
  streamCounters.set(runId, frame.frameSeq + 1);
  // The frozen contract does not define a separate stream-notification method.
  // This test double carries the frozen StreamFrame in the same novaade/event
  // notification as the reference transport carries durable events; A5 records
  // this as a CONTRACT_ISSUE and does not claim A3 does the same.
  for (const subscription of subscriptions.values()) {
    send({
      jsonrpc: "2.0",
      method: RPC.event,
      params: { subscriptionId: subscription.id, event: frame },
    });
  }
}

const streamCounters = new Map();

function send(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch {
    // stdout gone; the process is exiting.
  }
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, error) {
  send({
    jsonrpc: "2.0",
    id,
    error: {
      code: -32000,
      message: error.message || error.code || "runtime error",
      data: {
        code: error.code || "INTERNAL_ERROR",
        retryable: error.retryable === true,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    },
  });
}

function novaError(code, message) {
  return { code, message, retryable: false };
}

async function accept(request) {
  const id = request.id;
  switch (request.method) {
    case RPC.initialize:
      sendResult(id, {
        contractVersion: SCHEMA_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        sessionId: crypto.randomUUID(),
        projectId,
        taskId,
        branchId,
        headSeq: lastSeq,
        runState: activeRunId === null ? "idle" : runs.get(activeRunId)?.phase || "idle",
        methods: Object.values(RPC),
      });
      return;
    case RPC.ping:
      sendResult(id, { ok: true, contractVersion: SCHEMA_VERSION });
      return;
    case RPC.shutdown:
      sendResult(id, { ok: true });
      setImmediate(() => shutdown());
      return;
    case RPC.subscribe: {
      const afterSeq = request.params && typeof request.params.afterSeq === "number"
        ? request.params.afterSeq
        : 0;
      const subscriptionId = crypto.randomUUID();
      subscriptions.set(subscriptionId, { id: subscriptionId, afterSeq });
      sendResult(id, { subscriptionId, afterSeq });
      setImmediate(() => {
        for (const event of events) {
          if (event.seq <= afterSeq) continue;
          send({
            jsonrpc: "2.0",
            method: RPC.event,
            params: { subscriptionId, event },
          });
        }
      });
      return;
    }
    case RPC.unsubscribe: {
      const subscriptionId = request.params && request.params.subscriptionId;
      if (!subscriptions.delete(subscriptionId)) {
        sendError(id, novaError("INVALID_PARAMS", "unknown subscriptionId"));
        return;
      }
      sendResult(id, { unsubscribed: true, subscriptionId });
      return;
    }
    case RPC.command: {
      const envelope = request.params && request.params.envelope;
      if (!envelope || envelope.schemaVersion !== SCHEMA_VERSION) {
        sendError(id, novaError("SCHEMA_VERSION_UNSUPPORTED", "unsupported schemaVersion"));
        return;
      }
      const work = chain.then(() => dispatch(envelope));
      chain = work.catch(() => undefined);
      try {
        const result = await work;
        sendResult(id, result);
      } catch (error) {
        sendError(id, error);
      }
      return;
    }
    default:
      sendError(id, novaError("METHOD_NOT_FOUND", `unknown method ${request.method}`));
  }
}

async function dispatch(envelope) {
  const commandId = envelope.commandId;
  if (ledger.has(commandId)) {
    return { ...ledger.get(commandId), replayed: true };
  }
  if (typeof commandId === "string" && seenCommandIds.has(commandId)) {
    // Durable receipt survived restart; do not re-execute a side effect.
    return { commandId, replayed: true, reconstructed: true };
  }
  if (envelope.projectId !== projectId || envelope.taskId !== taskId) {
    throw novaError("ENVELOPE_INVALID", "project/task scope does not match this runtime");
  }
  let result;
  switch (envelope.type) {
    case "command.task.start":
      result = startRun(envelope.payload, commandId);
      break;
    case "command.run.cancel":
      result = cancelRun(envelope.payload, commandId);
      break;
    case "command.tool.decide":
      result = decideTool(envelope.payload, commandId);
      break;
    case "command.tool.execute":
      result = executeTool(envelope.payload, commandId);
      break;
    case "command.tool.reconcile":
      result = reconcileTool(envelope.payload, commandId);
      break;
    case "command.tool.propose":
      result = proposeHostTool(envelope.payload, commandId);
      break;
    case "command.session.note":
      appendEvent("session.summary_appended", null, {
        summary: envelope.payload.summary,
        summaryHash: sha256(envelope.payload.summary),
        bytes: Buffer.byteLength(envelope.payload.summary, "utf8"),
      }, commandId);
      result = { commandId, ok: true };
      break;
    default:
      throw novaError("METHOD_NOT_FOUND", `unsupported command ${envelope.type}`);
  }
  ledger.set(commandId, result);
  seenCommandIds.add(commandId);
  return result;
}

function startRun(payload, commandId) {
  if (activeRunId !== null) {
    const active = runs.get(activeRunId);
    if (active && active.phase !== "completed" && active.phase !== "cancelled" && active.phase !== "failed") {
      throw novaError("RUN_ALREADY_ACTIVE", `run ${activeRunId} is active`);
    }
  }
  const message = typeof payload.message === "string" ? payload.message : "";
  if (message.trim().length === 0) throw novaError("INVALID_PARAMS", "message is required");
  runCounter += 1;
  const runId = `run-${runCounter}`;
  const scenario = detectScenario(message);
  const run = {
    runId,
    commandId,
    objective: payload.objective || message,
    phase: "running",
    scenario,
    message,
    iteration: 0,
  };
  runs.set(runId, run);
  activeRunId = runId;
  appendEvent("user.message", runId, {
    text: message,
    textHash: sha256(message),
    bytes: Buffer.byteLength(message, "utf8"),
  }, commandId);
  appendEvent("run.started", runId, {
    objective: run.objective,
    policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
  }, commandId);
  if (unresolved.size > 0) {
    run.phase = "blocked";
    appendEvent("run.blocked", runId, {
      reason: "unresolved_side_effect",
      toolCallIds: [...unresolved.keys()],
    }, commandId);
    return { commandId, runId, created: true };
  }
  setImmediate(() => {
    void runScenario(run, commandId);
  });
  return { commandId, runId, created: true };
}

function detectScenario(message) {
  if (message.includes("[write]")) return "write";
  if (message.includes("[race]")) return "race";
  if (message.includes("[unknown]")) return "unknown";
  if (message.includes("[stale]")) return "stale";
  if (message.includes("[cancel]")) return "cancel";
  return "default";
}

async function runScenario(run, commandId) {
  if (!runActive(run)) return;
  run.iteration = 1;
  appendEvent("provider.started", run.runId, {
    providerId: "test-provider",
    model: "deterministic-test-model",
    requestHash: sha256(`${run.runId}:1`),
    promptBytes: Buffer.byteLength(run.message, "utf8"),
    estimatedTokens: Math.ceil(Buffer.byteLength(run.message, "utf8") / 4),
    messageCount: 1,
    toolsProvided: 3,
    iteration: 1,
  }, commandId);
  if (run.scenario === "cancel") {
    providerWaiting = true;
    return;
  }
  if (run.scenario === "default") {
    const text = `Echo: ${run.message}`;
    publishStream(run.runId, "Echo: ");
    await delay(40);
    if (!runActive(run)) return;
    publishStream(run.runId, run.message);
    appendEvent("provider.message_completed", run.runId, {
      providerId: "test-provider",
      model: "deterministic-test-model",
      requestHash: sha256(`${run.runId}:1`),
      messageHash: sha256(text),
      text,
      textBytes: Buffer.byteLength(text, "utf8"),
      frameCount: 2,
      finishReason: "stop",
    }, commandId);
    completeRun(run, commandId);
    return;
  }
  const beforeText = readTarget();
  const baseHash = sha256(beforeText);
  const text = run.scenario === "stale"
    ? "I will update src/greeter.ts (and the test runtime will simulate an external change)."
    : "I will update src/greeter.ts.";
  publishStream(run.runId, "I will update ");
  await delay(40);
  if (!runActive(run)) return;
  publishStream(run.runId, "src/greeter.ts.");
  appendEvent("provider.message_completed", run.runId, {
    providerId: "test-provider",
    model: "deterministic-test-model",
    requestHash: sha256(`${run.runId}:1`),
    messageHash: sha256(text),
    text,
    textBytes: Buffer.byteLength(text, "utf8"),
    frameCount: 2,
    finishReason: "tool_call",
  }, commandId);
  if (!runActive(run)) return;

  toolCounter += 1;
  const toolCallId = crypto.randomUUID();
  const afterText = writeAfterContent(beforeText);
  const proposalHash = sha256(stableJson({
    kind: "novaade.tool-proposal",
    contractVersion: SCHEMA_VERSION,
    projectId,
    taskId,
    runId: run.runId,
    toolName: "write",
    arguments: {
      path: "src/greeter.ts",
      content: afterText,
      baseContentHash: baseHash,
    },
    baseContentHash: baseHash,
  }));
  const tool = {
    toolCallId,
    runId: run.runId,
    toolName: "write",
    targetPath: "src/greeter.ts",
    proposalHash,
    baseContentHash: baseHash,
    phase: "awaiting_approval",
    arguments: {
      path: "src/greeter.ts",
      content: afterText,
      baseContentHash: baseHash,
    },
    scenario: run.scenario,
    beforeText,
    afterText,
  };
  tools.set(toolCallId, tool);
  appendEvent("tool.proposed", run.runId, {
    toolCallId,
    providerToolCallId: `provider-${toolCallId}`,
    origin: "provider",
    toolName: "write",
    proposalHash,
    proposalRef: `test-proposal-${toolCallId}`,
    targetPath: "src/greeter.ts",
    baseContentHash: baseHash,
    argumentsBytes: Buffer.byteLength(stableJson(tool.arguments), "utf8"),
  }, commandId);
  appendEvent("tool.approval_requested", run.runId, {
    toolCallId,
    proposalHash,
    summary: `Replace src/greeter.ts (${Buffer.byteLength(beforeText, "utf8")} -> ${Buffer.byteLength(afterText, "utf8")} bytes)`,
    expiresAt: null,
  }, commandId);
}

function decideTool(payload, commandId) {
  const tool = tools.get(payload.toolCallId);
  if (!tool) throw novaError("TOOL_NOT_FOUND", "unknown toolCallId");
  if (tool.proposalHash !== payload.proposalHash) {
    throw novaError("APPROVAL_MISMATCH", "proposal hash does not match");
  }
  const run = runs.get(tool.runId);
  if (!run || isTerminalRun(run)) {
    throw novaError("RUN_TERMINAL", "run is terminal");
  }
  if (tool.phase !== "awaiting_approval") {
    throw novaError("TOOL_NOT_APPROVED", `tool is ${tool.phase}`);
  }
  if (payload.decision === "approve") {
    tool.phase = "approved";
    appendEvent("tool.approved", tool.runId, {
      toolCallId: tool.toolCallId,
      proposalHash: tool.proposalHash,
      approvalId: `approval-${tool.toolCallId}`,
      approvedBy: "user",
    }, commandId);
    return { commandId, toolCallId: tool.toolCallId, decision: "approve" };
  }
  tool.phase = "denied";
  appendEvent("tool.denied", tool.runId, {
    toolCallId: tool.toolCallId,
    proposalHash: tool.proposalHash,
    deniedBy: "user",
    reason: payload.reason || null,
  }, commandId);
  if (run && !isTerminalRun(run)) completeRun(run, commandId);
  return { commandId, toolCallId: tool.toolCallId, decision: "deny" };
}

function executeTool(payload, commandId) {
  const tool = tools.get(payload.toolCallId);
  if (!tool) throw novaError("TOOL_NOT_FOUND", "unknown toolCallId");
  if (tool.proposalHash !== payload.proposalHash) {
    throw novaError("PROPOSAL_HASH_MISMATCH", "proposal hash does not match");
  }
  if (tool.phase === "outcome_unknown") {
    throw novaError("TOOL_OUTCOME_UNKNOWN", "outcome must be reconciled; the mutation is never retried");
  }
  if (["succeeded", "failed", "reconciled", "denied", "cancelled", "aborted"].includes(tool.phase)) {
    throw novaError("TOOL_ALREADY_FINISHED", `tool is ${tool.phase}`);
  }
  if (tool.phase !== "approved") {
    throw novaError("TOOL_NOT_APPROVED", `tool is ${tool.phase}`);
  }
  const run = runs.get(tool.runId);
  if (!run) throw novaError("RUN_NOT_FOUND", "run missing");
  if (isTerminalRun(run)) throw novaError("RUN_TERMINAL", "run is terminal");
  if (run.phase === "blocked") throw novaError("RUN_BLOCKED", "run is blocked");

  if (tool.scenario === "stale") {
    // Simulate a non-cooperating external writer between approval and execute.
    fs.writeFileSync(path.join(projectRoot, tool.targetPath), "// external change\n", "utf8");
  }
  const current = readTarget();
  const currentHash = sha256(current);
  if (currentHash !== tool.baseContentHash) {
    tool.phase = "failed";
    appendEvent("tool.failed", tool.runId, {
      toolCallId: tool.toolCallId,
      commandId,
      toolName: tool.toolName,
      proposalHash: tool.proposalHash,
      error: {
        code: "STALE_BASE",
        message: "target bytes changed after the proposal; nothing was written",
        retryable: false,
      },
      sideEffectPossible: false,
      stage: "preflight",
    }, commandId);
    if (!isTerminalRun(run)) completeRun(run, commandId);
    return { commandId, toolCallId: tool.toolCallId, failed: "STALE_BASE" };
  }

  const postHash = sha256(tool.afterText);
  tool.phase = "executing";
  appendEvent("tool.started", tool.runId, {
    toolCallId: tool.toolCallId,
    commandId,
    toolName: tool.toolName,
    proposalHash: tool.proposalHash,
    targetPath: tool.targetPath,
    baseContentHash: tool.baseContentHash,
    plannedPostContentHash: postHash,
    preImageRef: `sha256:${tool.baseContentHash}`,
    tempFileName: null,
    raceDoctrine: "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas",
  }, commandId);

  writeReviewArtifact(tool, "write proposal executed by the test runtime");

  if (tool.scenario === "unknown") {
    writeTarget(tool.afterText);
    tool.phase = "outcome_unknown";
    const evidence = reviewEvidence(tool, postHash, true);
    appendEvent("tool.outcome_unknown", tool.runId, {
      toolCallId: tool.toolCallId,
      commandId,
      proposalHash: tool.proposalHash,
      reason: "crash_after_started",
      evidence,
    }, commandId);
    unresolved.set(tool.toolCallId, evidence);
    run.phase = "blocked";
    appendEvent("run.blocked", tool.runId, {
      reason: "unresolved_side_effect",
      toolCallIds: [tool.toolCallId],
    }, commandId);
    return { commandId, toolCallId: tool.toolCallId, outcomeUnknown: true };
  }

  writeTarget(tool.afterText);
  tool.phase = "succeeded";
  appendEvent("tool.finished", tool.runId, {
    toolCallId: tool.toolCallId,
    commandId,
    toolName: tool.toolName,
    proposalHash: tool.proposalHash,
    targetPath: tool.targetPath,
    postContentHash: postHash,
    result: null,
    read: null,
    patch: {
      hash: postHash,
      bytes: Buffer.byteLength(tool.afterText, "utf8"),
      addedLines: 1,
      removedLines: 0,
    },
    directorySync: "unsupported_platform",
    verification: "content_hash",
  }, commandId);
  appendEvent("tool.result_projected", tool.runId, {
    toolCallId: tool.toolCallId,
    providerToolCallId: `provider-${tool.toolCallId}`,
    toolName: tool.toolName,
    status: "succeeded",
    originalHash: postHash,
    projectionHash: sha256("write completed"),
    originalBytes: Buffer.byteLength(tool.afterText, "utf8"),
    projectionBytes: 15,
    truncated: false,
    redactions: [],
    summary: "write completed",
  }, commandId);
  if (tool.scenario === "race") {
    // Two windows may both send execute. The first one wins; the second gets
    // TOOL_ALREADY_FINISHED below, not a second mutation.
  }
  // A second provider turn consumes the tool projection and completes.
  run.iteration = 2;
  appendEvent("provider.started", tool.runId, {
    providerId: "test-provider",
    model: "deterministic-test-model",
    requestHash: sha256(`${run.runId}:2`),
    promptBytes: 32,
    estimatedTokens: 8,
    messageCount: 3,
    toolsProvided: 3,
    iteration: 2,
  }, commandId);
  const finalText = `Updated ${tool.targetPath} (committed in the running system).`;
  appendEvent("provider.message_completed", tool.runId, {
    providerId: "test-provider",
    model: "deterministic-test-model",
    requestHash: sha256(`${run.runId}:2`),
    messageHash: sha256(finalText),
    text: finalText,
    textBytes: Buffer.byteLength(finalText, "utf8"),
    frameCount: 1,
    finishReason: "stop",
  }, commandId);
  completeRun(run, commandId);
  return { commandId, toolCallId: tool.toolCallId, succeeded: true };
}

function reconcileTool(payload, commandId) {
  const evidence = unresolved.get(payload.toolCallId);
  if (!evidence) throw novaError("TOOL_NOT_FOUND", "no unresolved outcome for that tool");
  if (typeof payload.decisionId !== "string" || payload.decisionId.trim().length === 0) {
    throw novaError("INVALID_PARAMS", "decisionId is required");
  }
  const tool = tools.get(payload.toolCallId);
  unresolved.delete(payload.toolCallId);
  if (tool) tool.phase = "reconciled";
  appendEvent("tool.reconciled", tool ? tool.runId : null, {
    toolCallId: payload.toolCallId,
    mode: "user_decision",
    resolution: payload.resolution,
    evidence,
    decidedBy: "user",
    decisionId: payload.decisionId,
  }, commandId);
  const run = tool ? runs.get(tool.runId) : null;
  if (run && run.phase === "blocked" && unresolved.size === 0) {
    run.phase = "running";
    appendEvent("run.unblocked", run.runId, {
      reconciledToolCallIds: [payload.toolCallId],
    }, commandId);
    completeRun(run, commandId);
  }
  return { commandId, toolCallId: payload.toolCallId, reconciled: true };
}

function proposeHostTool(payload, commandId) {
  if (activeRunId === null) throw novaError("RUN_NOT_FOUND", "no active run");
  const run = runs.get(activeRunId);
  toolCounter += 1;
  const toolCallId = crypto.randomUUID();
  const baseHash = sha256(readTarget());
  const tool = {
    toolCallId,
    runId: run.runId,
    toolName: payload.toolName,
    targetPath: payload.arguments.path,
    proposalHash: sha256(stableJson(payload.arguments)),
    baseContentHash: baseHash,
    phase: "awaiting_approval",
    arguments: payload.arguments,
    scenario: "host",
  };
  tools.set(toolCallId, tool);
  appendEvent("tool.proposed", run.runId, {
    toolCallId,
    providerToolCallId: null,
    origin: "host",
    toolName: payload.toolName,
    proposalHash: tool.proposalHash,
    proposalRef: `host-proposal-${toolCallId}`,
    targetPath: tool.targetPath,
    baseContentHash: baseHash,
    argumentsBytes: Buffer.byteLength(stableJson(payload.arguments), "utf8"),
  }, commandId);
  appendEvent("tool.approval_requested", run.runId, {
    toolCallId,
    proposalHash: tool.proposalHash,
    summary: `Host proposal for ${tool.targetPath}`,
    expiresAt: null,
  }, commandId);
  return { commandId, toolCallId };
}

function cancelRun(payload, commandId) {
  if (activeRunId === null) {
    return { commandId, cancelled: false, stage: "idle" };
  }
  const run = runs.get(activeRunId);
  if (!run) return { commandId, cancelled: false, stage: "idle" };
  if (isTerminalRun(run)) {
    return { commandId, cancelled: false, stage: run.phase };
  }
  appendEvent("run.cancel_requested", run.runId, {
    requestedBy: "user",
    reason: payload.reason || null,
  }, commandId);
  let stage = "provider";
  for (const tool of tools.values()) {
    if (
      tool.runId === run.runId &&
      (tool.phase === "awaiting_approval" || tool.phase === "approved")
    ) {
      const toolStage = tool.phase;
      tool.phase = "cancelled";
      stage = "approval";
      appendEvent("tool.cancelled", run.runId, {
        toolCallId: tool.toolCallId,
        stage: toolStage,
      }, commandId);
    }
  }
  if (providerWaiting) {
    providerWaiting = false;
    appendEvent("provider.aborted", run.runId, {
      requestHash: sha256(`${run.runId}:1`),
      reason: "run_cancelled",
      framesEmitted: 0,
    }, commandId);
  }
  run.phase = "cancelled";
  activeRunId = null;
  appendEvent("run.cancelled", run.runId, {
    reason: payload.reason || null,
    stage,
    framesEmitted: 0,
  }, commandId);
  return { commandId, cancelled: true, stage };
}

function completeRun(run, commandId) {
  if (isTerminalRun(run)) return;
  run.phase = "completed";
  activeRunId = null;
  appendEvent("run.completed", run.runId, {
    turnsCompleted: run.iteration || 1,
  }, commandId);
}

function isTerminalRun(run) {
  return run.phase === "completed" || run.phase === "cancelled" || run.phase === "failed";
}

function runActive(run) {
  return runs.get(run.runId) === run && run.phase === "running";
}

function readTarget() {
  const file = path.join(projectRoot, "src", "greeter.ts");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "export const greeting = 'hello';\n", "utf8");
  }
  return fs.readFileSync(file, "utf8");
}

function writeTarget(text) {
  const file = path.join(projectRoot, "src", "greeter.ts");
  fs.writeFileSync(file, text, "utf8");
}

function writeAfterContent(before) {
  if (before.includes("greeting")) {
    return before.replace("greeting", "greetingUpdated") + "\n// updated by the test runtime\n";
  }
  return `${before}\n// updated by the test runtime\n`;
}

function reviewEvidence(tool, postHash, tempPresent) {
  return {
    targetPath: tool.targetPath,
    baseContentHash: tool.baseContentHash,
    plannedPostContentHash: postHash,
    observedContentHash: postHash,
    tempPresent,
    preImageRef: `sha256:${tool.baseContentHash}`,
  };
}

function writeReviewArtifact(tool, note) {
  const file = path.join(reviewDir, `${tool.toolCallId}.json`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      before: {
        text: tool.beforeText,
        hash: tool.baseContentHash,
        bytes: Buffer.byteLength(tool.beforeText, "utf8"),
      },
      after: {
        text: tool.afterText,
        hash: sha256(tool.afterText),
        bytes: Buffer.byteLength(tool.afterText, "utf8"),
      },
      note: `${note}. Test-runtime review data; not a real A4 blob read.`,
    }, undefined, 2)}\n`,
    "utf8",
  );
}

function sha256(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  releaseLease();
  setTimeout(() => process.exit(0), 30).unref?.();
}

function startParentWatchdog() {
  const parentPid = Number(process.env.NOVAADE_PARENT_PID);
  if (!Number.isFinite(parentPid) || parentPid <= 0) return;
  const timer = setInterval(() => {
    if (!pidAlive(parentPid)) {
      process.stderr.write(`parent ${parentPid} exited; test runtime shutting down\n`);
      shutdown();
    }
  }, 500);
  timer.unref?.();
}
