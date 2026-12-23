#!/usr/bin/env node
/**
 * Throwaway review probes for the Violette ADE 2.1.0 command-tool proposal.
 *
 * Validates the frozen 2.0.0 JSON Schemas and the draft 2.1.0 command-tool
 * schemas in a temporary mirror (sibling v2/ and v2.1/ directories, so relative
 * references resolve as they will under packages/contracts/schemas/). It does
 * not modify any product or frozen file and is not production code.
 *
 * Run: node packages/conformance-command-proposal/probe.mjs
 */
import { createRequire } from "node:module";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..", "..");
const require = createRequire(import.meta.url);
const Ajv2020 = require(
  path.join(scriptDir, "..", "conformance", "node_modules", "ajv", "dist", "2020.js"),
);

const schemaNames = ["common", "event", "errors", "command", "ports"];
const v2Dir = path.join(root, "packages", "contracts", "schemas", "v2");
const v21Dir = path.join(root, "docs", "contracts", "proposals", "v2.1");

const results = [];
const bad = [];
function expect(label, expected, actual, detail = "") {
  const pass = Boolean(expected) === Boolean(actual);
  results.push({ label, expected: Boolean(expected), actual: Boolean(actual), pass, detail });
  if (!pass) bad.push({ label, expected: Boolean(expected), actual: Boolean(actual), detail });
}

function errorsOf(validate, doc) {
  validate(doc);
  return JSON.stringify((validate.errors ?? []).slice(0, 2).map(error => ({
    instancePath: error.instancePath,
    keyword: error.keyword,
    message: error.message,
  })));
}

const mirror = await mkdtemp(path.join(tmpdir(), "violette-command-proposal-"));
let strictCompile = false;
let indexSummary = null;
try {
  for (const version of ["v2", "v2.1"]) {
    await mkdir(path.join(mirror, version), { recursive: true });
  }
  for (const name of schemaNames) {
    await copyFile(
      path.join(v2Dir, `${name}.schema.json`),
      path.join(mirror, "v2", `${name}.schema.json`),
    );
    await copyFile(
      path.join(v21Dir, `${name}.schema.json`),
      path.join(mirror, "v2.1", `${name}.schema.json`),
    );
  }
  await copyFile(path.join(v2Dir, "index.json"), path.join(mirror, "v2", "index.json"));
  await copyFile(path.join(v21Dir, "index.json"), path.join(mirror, "v2.1", "index.json"));

  const ajv = new Ajv2020({ allErrors: true, strict: true });
  for (const version of ["v2", "v2.1"]) {
    for (const name of schemaNames) {
      const schema = JSON.parse(
        await readFile(path.join(mirror, version, `${name}.schema.json`), "utf8"),
      );
      ajv.addSchema(schema, `${version}/${name}.schema.json`);
    }
  }
  const compiled = {};
  for (const version of ["v2", "v2.1"]) {
    for (const name of schemaNames) {
      const validate = ajv.getSchema(`${version}/${name}.schema.json`);
      if (!validate) throw new Error(`failed to compile ${version}/${name}.schema.json`);
      compiled[`${version}/${name}`] = validate;
    }
  }
  strictCompile = true;

  const validate = {
    v2Event: compiled["v2/event"],
    v2Command: compiled["v2/command"],
    v2ProposalCore: ajv.compile({ $ref: "v2/ports.schema.json#/$defs/proposalCore" }),
    v2Common: compiled["v2/common"],
    v21Event: compiled["v2.1/event"],
    v21Command: compiled["v2.1/command"],
    v21ProposalCore: ajv.compile({ $ref: "v2.1/ports.schema.json#/$defs/proposalCore" }),
    v21StoredProposal: ajv.compile({ $ref: "v2.1/ports.schema.json#/$defs/storedProposal" }),
    v21CompileResult: ajv.compile({ $ref: "v2.1/ports.schema.json#/$defs/compileResult" }),
    v21CanonSnapshot: ajv.compile({ $ref: "v2.1/ports.schema.json#/$defs/canonSnapshot" }),
    v21CanonRow: ajv.compile({ $ref: "v2.1/errors.schema.json#/$defs/canonRow" }),
    v21CommandArgs: ajv.compile({ $ref: "v2.1/common.schema.json#/$defs/commandToolArguments" }),
    v21StreamFrame: ajv.compile({ $ref: "v2.1/common.schema.json#/$defs/streamFrame" }),
    v2StreamFrame: ajv.compile({ $ref: "v2/common.schema.json#/$defs/streamFrame" }),
  };

  const index21 = JSON.parse(await readFile(path.join(mirror, "v2.1", "index.json"), "utf8"));
  indexSummary = {
    contractVersion: index21.contractVersion,
    rpcProtocolVersion: index21.rpcProtocolVersion,
    canonVersion: index21.canonVersion,
    toolNames: index21.toolNames.length,
    mutatingToolNames: index21.mutatingToolNames.length,
    eventTypes: index21.eventTypes.length,
    commandTypes: index21.commandTypes.length,
  };
  if (
    indexSummary.contractVersion !== "2.1.0" ||
    indexSummary.rpcProtocolVersion !== "2.0" ||
    indexSummary.canonVersion !== "2.0.0" ||
    indexSummary.toolNames !== 4 ||
    indexSummary.mutatingToolNames !== 3 ||
    indexSummary.eventTypes !== 31 ||
    indexSummary.commandTypes !== 7
  ) {
    throw new Error(`unexpected contracts/proposals/v2.1/index.json: ${JSON.stringify(indexSummary)}`);
  }

  const uuid = "10101010-1010-4010-8010-101010101010";
  const commandId = "20202020-2020-4020-8020-202020202020";
  const eventId = "30303030-3030-4030-8030-303030303030";
  const streamId = "40404040-4040-4040-8040-404040404040";
  const hash = "a".repeat(64);
  const timestamp = "2026-12-22T00:00:00.000Z";
  const userPayload = { text: "hi", textHash: hash, bytes: 2 };

  const eventDoc = (schemaVersion, type, payload, extra = {}) => ({
    schemaVersion,
    eventId,
    commandId: null,
    seq: 0,
    projectId: "project-1",
    taskId: "task-1",
    runId: "run-1",
    causationId: null,
    correlationId: null,
    timestamp,
    type,
    canonRef: { branchId: "main", rowIndex: 0 },
    payload,
    ...extra,
  });
  const commandDoc = (schemaVersion, type, payload, extra = {}) => ({
    schemaVersion,
    commandId,
    eventId: null,
    seq: null,
    projectId: "project-1",
    taskId: "task-1",
    runId: "run-1",
    causationId: null,
    correlationId: null,
    timestamp,
    type,
    canonRef: null,
    payload,
    ...extra,
  });
  const streamFrameDoc = (schemaVersion, payload) => ({
    schemaVersion,
    frameId: eventId,
    streamId,
    frameSeq: 0,
    projectId: "project-1",
    taskId: "task-1",
    runId: "run-1",
    timestamp,
    type: "tool.progress",
    durable: false,
    payload,
  });

  const v2User = eventDoc("2.0.0", "user.message", userPayload);
  const v21User = eventDoc("2.1.0", "user.message", userPayload);

  const proposedCommand = {
    toolCallId: uuid,
    providerToolCallId: "p-1",
    origin: "provider",
    toolName: "command",
    proposalHash: hash,
    proposalRef: hash,
    targetPath: ".",
    baseContentHash: null,
    argumentsBytes: 20,
  };
  const readProposePayload = { toolName: "read", arguments: { path: "a.txt" } };
  const commandProposePayload = {
    toolName: "command",
    arguments: { command: "echo hi", cwd: ".", timeoutMs: 120000 },
  };
  const commandResult = {
    cwd: ".",
    timeoutMs: 120000,
    shell: "cmd.exe",
    exitCode: 7,
    signal: null,
    durationMs: 10,
    timeout: false,
    termination: "exited",
    stdout: { blob: { ref: hash, bytes: 0, hash }, totalBytes: 0, truncated: false },
    stderr: { blob: { ref: hash, bytes: 0, hash }, totalBytes: 0, truncated: false },
  };
  const finishedRead = {
    toolCallId: uuid,
    commandId,
    toolName: "read",
    proposalHash: hash,
    targetPath: "a.txt",
    postContentHash: null,
    result: { ref: hash, bytes: 1, hash },
    patch: null,
    directorySync: "not_applicable",
    verification: "read_completed",
    read: null,
  };
  const finishedCommand = {
    toolCallId: uuid,
    commandId,
    toolName: "command",
    proposalHash: hash,
    targetPath: ".",
    postContentHash: null,
    result: null,
    patch: null,
    directorySync: "not_applicable",
    verification: "process_exit_observed",
    read: null,
    command: commandResult,
  };
  const failedRead = {
    toolCallId: uuid,
    commandId,
    toolName: "read",
    proposalHash: hash,
    error: { code: "INTERNAL_ERROR", message: "failed", retryable: false },
    sideEffectPossible: false,
    stage: "preflight",
  };
  const failedCommand = {
    toolCallId: uuid,
    commandId,
    toolName: "command",
    proposalHash: hash,
    error: { code: "COMMAND_TIMEOUT", message: "timed out", retryable: false },
    sideEffectPossible: true,
    stage: "post_start",
    command: null,
  };
  const outcomeUnknownCommand = {
    toolCallId: uuid,
    commandId,
    proposalHash: hash,
    reason: "kill_failed",
    evidence: {
      targetPath: ".",
      baseContentHash: null,
      plannedPostContentHash: null,
      observedContentHash: null,
      tempPresent: false,
      preImageRef: null,
    },
  };

  // 1-4. Version separation.
  expect("v2 accepts schemaVersion=2.0.0 user.message", true, validate.v2Event(v2User));
  expect(
    "v2 rejects schemaVersion=2.1.0 envelope",
    false,
    validate.v2Event(v21User),
    errorsOf(validate.v2Event, v21User),
  );
  expect("v2.1 accepts schemaVersion=2.1.0 user.message", true, validate.v21Event(v21User));
  expect(
    "v2.1 rejects schemaVersion=2.0.0 envelope",
    false,
    validate.v21Event(v2User),
    errorsOf(validate.v21Event, v2User),
  );

  // 5-16. Command proposal/result separation.
  const v2ProposedCommand = eventDoc("2.0.0", "tool.proposed", proposedCommand);
  expect(
    "v2 rejects tool.proposed(command)",
    false,
    validate.v2Event(v2ProposedCommand),
    errorsOf(validate.v2Event, v2ProposedCommand),
  );
  const v21ProposedCommand = eventDoc("2.1.0", "tool.proposed", proposedCommand);
  expect("v2.1 accepts tool.proposed(command)", true, validate.v21Event(v21ProposedCommand));
  const v2CommandProposeCommand = commandDoc("2.0.0", "command.tool.propose", commandProposePayload);
  expect(
    "v2 rejects command.tool.propose(command)",
    false,
    validate.v2Command(v2CommandProposeCommand),
    errorsOf(validate.v2Command, v2CommandProposeCommand),
  );
  const v21CommandProposeCommand = commandDoc("2.1.0", "command.tool.propose", commandProposePayload);
  expect("v2.1 accepts command.tool.propose(command)", true, validate.v21Command(v21CommandProposeCommand));
  const v21FinishedCommand = eventDoc("2.1.0", "tool.finished", finishedCommand);
  expect("v2.1 accepts tool.finished(command) exit 7", true, validate.v21Event(v21FinishedCommand));
  const v2FinishedCommand = eventDoc("2.0.0", "tool.finished", finishedCommand);
  expect(
    "v2 rejects tool.finished command fields",
    false,
    validate.v2Event(v2FinishedCommand),
    errorsOf(validate.v2Event, v2FinishedCommand),
  );
  const missingCommand = { ...finishedCommand };
  delete missingCommand.command;
  const v21MissingCommand = eventDoc("2.1.0", "tool.finished", missingCommand);
  expect(
    "v2.1 rejects tool.finished(command) missing command",
    false,
    validate.v21Event(v21MissingCommand),
    errorsOf(validate.v21Event, v21MissingCommand),
  );
  const contentHashCommand = { ...finishedCommand, verification: "content_hash" };
  const v21ContentHash = eventDoc("2.1.0", "tool.finished", contentHashCommand);
  expect(
    "v2.1 rejects tool.finished(command) verification=content_hash",
    false,
    validate.v21Event(v21ContentHash),
    errorsOf(validate.v21Event, v21ContentHash),
  );
  const v21FailedCommand = eventDoc("2.1.0", "tool.failed", failedCommand);
  expect(
    "v2.1 accepts tool.failed(command, COMMAND_TIMEOUT)",
    true,
    validate.v21Event(v21FailedCommand),
  );
  const v2FailedReadWithCommand = eventDoc("2.0.0", "tool.failed", { ...failedRead, command: null });
  expect(
    "v2 rejects tool.failed command field",
    false,
    validate.v2Event(v2FailedReadWithCommand),
    errorsOf(validate.v2Event, v2FailedReadWithCommand),
  );
  const v21OutcomeUnknown = eventDoc("2.1.0", "tool.outcome_unknown", outcomeUnknownCommand);
  expect(
    "v2.1 accepts tool.outcome_unknown(kill_failed)",
    true,
    validate.v21Event(v21OutcomeUnknown),
  );
  const v21ProposedBash = eventDoc("2.1.0", "tool.proposed", { ...proposedCommand, toolName: "bash" });
  expect(
    "v2.1 rejects toolName=bash in tool.proposed",
    false,
    validate.v21Event(v21ProposedBash),
    errorsOf(validate.v21Event, v21ProposedBash),
  );

  // 17-24. Event-payload exactness.
  const v21FinishReadProcessExit = eventDoc("2.1.0", "tool.finished", {
    ...finishedRead,
    verification: "process_exit_observed",
  });
  expect(
    "v2.1 rejects non-command tool.finished process_exit_observed",
    false,
    validate.v21Event(v21FinishReadProcessExit),
    errorsOf(validate.v21Event, v21FinishReadProcessExit),
  );
  const v21FinishReadCommandSummary = eventDoc("2.1.0", "tool.finished", {
    ...finishedRead,
    command: commandResult,
  });
  expect(
    "v2.1 rejects non-command tool.finished with command summary",
    false,
    validate.v21Event(v21FinishReadCommandSummary),
    errorsOf(validate.v21Event, v21FinishReadCommandSummary),
  );
  const v21FailedReadCommandSummary = eventDoc("2.1.0", "tool.failed", {
    ...failedRead,
    command: commandResult,
  });
  expect(
    "v2.1 rejects non-command tool.failed with command summary",
    false,
    validate.v21Event(v21FailedReadCommandSummary),
    errorsOf(validate.v21Event, v21FailedReadCommandSummary),
  );
  const v21FinishRead = eventDoc("2.1.0", "tool.finished", finishedRead);
  expect(
    "v2.1 accepts legacy read_completed tool.finished",
    true,
    validate.v21Event(v21FinishRead),
  );
  const v21FinishReadNullCommand = eventDoc("2.1.0", "tool.finished", {
    ...finishedRead,
    command: null,
  });
  expect(
    "v2.1 accepts null command placeholder on tool.finished",
    true,
    validate.v21Event(v21FinishReadNullCommand),
  );
  const v21FailedReadNullCommand = eventDoc("2.1.0", "tool.failed", {
    ...failedRead,
    command: null,
  });
  expect(
    "v2.1 accepts null command placeholder on tool.failed",
    true,
    validate.v21Event(v21FailedReadNullCommand),
  );
  const extendedProgress = streamFrameDoc("2.0.0", {
    message: "chunk",
    toolCallId: uuid,
    channel: "stdout",
    chunkSeq: 0,
  });
  expect(
    "v2 rejects tool.progress extension",
    false,
    validate.v2StreamFrame(extendedProgress),
    errorsOf(validate.v2StreamFrame, extendedProgress),
  );
  const v21ExtendedProgress = streamFrameDoc("2.1.0", {
    message: "chunk",
    toolCallId: uuid,
    channel: "stdout",
    chunkSeq: 0,
  });
  expect(
    "v2.1 accepts tool.progress extension",
    true,
    validate.v21StreamFrame(v21ExtendedProgress),
  );

  // 25-36. Single-line command validation (v2.1 command.tool.propose boundary).
  const proposeWithCommand = commandText =>
    commandDoc("2.1.0", "command.tool.propose", {
      toolName: "command",
      arguments: { command: commandText },
    });
  expect(
    "v2.1 accepts plain single-line command",
    true,
    validate.v21Command(proposeWithCommand("echo hi")),
  );
  expect(
    "v2.1 accepts TAB in command",
    true,
    validate.v21Command(proposeWithCommand("echo\thi")),
  );
  const rejectedChars = [
    ["CR", "\r"],
    ["LF", "\n"],
    ["NUL", "\u0000"],
    ["ESC", "\u001b"],
    ["DEL", "\u007f"],
    ["U+200F", "\u200f"],
    ["U+061C", "\u061c"],
    ["U+202E", "\u202e"],
    ["U+2066", "\u2066"],
    ["U+2060", "\u2060"],
  ];
  for (const [label, char] of rejectedChars) {
    const doc = proposeWithCommand(`echo${char}hi`);
    expect(
      `v2.1 rejects command containing ${label}`,
      false,
      validate.v21Command(doc),
      errorsOf(validate.v21Command, doc),
    );
  }

  // 37-38. Runtime-scoped events.
  const runtimeStartedPayload = {
    runtimeId: uuid,
    contractVersion: "2.0.0",
    platform: "win32",
    nodeVersion: "v22.24.0",
    pid: 42,
  };
  const v2RuntimeStarted = eventDoc("2.0.0", "runtime.started", runtimeStartedPayload, {
    taskId: null,
    runId: null,
  });
  expect(
    "v2 accepts runtime.started payload contractVersion=2.0.0",
    true,
    validate.v2Event(v2RuntimeStarted),
  );
  const v21RuntimeStarted = eventDoc("2.1.0", "runtime.started", runtimeStartedPayload, {
    taskId: null,
    runId: null,
  });
  expect(
    "v2.1 rejects runtime.started in a 2.1.0 envelope",
    false,
    validate.v21Event(v21RuntimeStarted),
    errorsOf(validate.v21Event, v21RuntimeStarted),
  );

  // 39-47. Versions and provenance.
  const proposalCoreCommand21 = {
    kind: "violette.tool-proposal",
    contractVersion: "2.1.0",
    projectId: "project-1",
    taskId: "task-1",
    runId: "run-1",
    toolName: "command",
    arguments: { command: "echo hi", cwd: ".", timeoutMs: 120000 },
    baseContentHash: null,
  };
  const proposalCoreRead21 = {
    kind: "violette.tool-proposal",
    contractVersion: "2.1.0",
    projectId: "project-1",
    taskId: "task-1",
    runId: "run-1",
    toolName: "read",
    arguments: { path: "a.txt" },
    baseContentHash: null,
  };
  expect(
    "v2.1 proposalCore accepts 2.1.0 command proposal",
    true,
    validate.v21ProposalCore(proposalCoreCommand21),
  );
  expect(
    "v2.1 proposalCore rejects 2.0.0 command proposal",
    false,
    validate.v21ProposalCore({ ...proposalCoreCommand21, contractVersion: "2.0.0" }),
    errorsOf(validate.v21ProposalCore, { ...proposalCoreCommand21, contractVersion: "2.0.0" }),
  );
  expect(
    "v2.1 proposalCore rejects 2.0.0 read proposal",
    false,
    validate.v21ProposalCore({ ...proposalCoreRead21, contractVersion: "2.0.0" }),
    errorsOf(validate.v21ProposalCore, { ...proposalCoreRead21, contractVersion: "2.0.0" }),
  );
  const storedProposal21 = {
    ...proposalCoreCommand21,
    proposalHash: hash,
    toolCallId: uuid,
    createdAt: timestamp,
  };
  expect(
    "v2.1 storedProposal accepts 2.1.0 command proposal",
    true,
    validate.v21StoredProposal(storedProposal21),
  );
  expect(
    "v2.1 storedProposal rejects contractVersion=2.0.0",
    false,
    validate.v21StoredProposal({ ...storedProposal21, contractVersion: "2.0.0" }),
    errorsOf(validate.v21StoredProposal, { ...storedProposal21, contractVersion: "2.0.0" }),
  );
  expect(
    "v2 rejects command proposal",
    false,
    validate.v2ProposalCore(proposalCoreCommand21),
    errorsOf(validate.v2ProposalCore, proposalCoreCommand21),
  );
  expect(
    "v2 rejects 2.1.0 read proposal",
    false,
    validate.v2ProposalCore(proposalCoreRead21),
    errorsOf(validate.v2ProposalCore, proposalCoreRead21),
  );
  const provenance = {
    contractVersion: "2.0.0",
    compileId: uuid,
    canonBranchId: "main",
    canonRowCount: 0,
    canonLastRowHash: hash,
    canonSnapshotDigest: hash,
    selectionMode: "provided",
    selectionHash: null,
    sectionBytes: [],
    renderedRows: [],
    omittedRows: [],
    mandatoryRowIndices: [],
    unresolvedToolCallIds: [],
    budget: { maxPromptBytes: 1024, maxEstimatedTokens: null },
    promptBytes: 0,
    estimatedTokens: 0,
    deterministicAssembly: true,
    selectionDeterministic: false,
  };
  const compileResult = {
    prompt: "",
    promptBytes: 0,
    estimatedTokens: 0,
    resultHash: hash,
    provenance,
  };
  expect(
    "v2.1 compileResult accepts provenance contractVersion=2.0.0",
    true,
    validate.v21CompileResult(compileResult),
  );
  const compileResultProvenance21 = {
    ...compileResult,
    provenance: { ...provenance, contractVersion: "2.1.0" },
  };
  expect(
    "v2.1 compileResult rejects provenance contractVersion=2.1.0",
    false,
    validate.v21CompileResult(compileResultProvenance21),
    errorsOf(validate.v21CompileResult, compileResultProvenance21),
  );

  // 48-50. Mixed-version snapshot and row envelope union.
  const canonSnapshotMixed = {
    branchId: "main",
    rows: [v2User, v21User],
    verified: true,
    lastRowHash: hash,
    rowCount: 2,
    snapshotDigest: hash,
  };
  expect(
    "v2.1 canonSnapshot accepts mixed 2.0.0 + 2.1.0 rows",
    true,
    validate.v21CanonSnapshot(canonSnapshotMixed),
  );
  const canonRowDoc = envelope => ({
    canonVersion: "2.0.0",
    branchId: "main",
    rowIndex: 0,
    prevRowHash: null,
    rowHash: hash,
    envelope,
  });
  expect(
    "v2.1 canonRow accepts 2.0.0 envelope",
    true,
    validate.v21CanonRow(canonRowDoc(v2User)),
  );
  expect(
    "v2.1 canonRow accepts 2.1.0 envelope",
    true,
    validate.v21CanonRow(canonRowDoc(v21User)),
  );

  // 51-54. Command argument bounds and strictness.
  const proposeWithArgs = args =>
    commandDoc("2.1.0", "command.tool.propose", { toolName: "command", arguments: args });
  expect(
    "v2.1 command arguments accept timeoutMs=1000",
    true,
    validate.v21Command(proposeWithArgs({ command: "echo hi", timeoutMs: 1000 })),
  );
  expect(
    "v2.1 command arguments reject timeoutMs=999",
    false,
    validate.v21Command(proposeWithArgs({ command: "echo hi", timeoutMs: 999 })),
    errorsOf(validate.v21Command, proposeWithArgs({ command: "echo hi", timeoutMs: 999 })),
  );
  expect(
    "v2.1 command arguments reject timeoutMs=600001",
    false,
    validate.v21Command(proposeWithArgs({ command: "echo hi", timeoutMs: 600001 })),
    errorsOf(validate.v21Command, proposeWithArgs({ command: "echo hi", timeoutMs: 600001 })),
  );
  const unknownArg = proposeWithArgs({ command: "echo hi", env: { A: "1" } });
  expect(
    "v2.1 command arguments reject unknown property",
    false,
    validate.v21Command(unknownArg),
    errorsOf(validate.v21Command, unknownArg),
  );
} finally {
  await rm(mirror, { recursive: true, force: true });
}

const summary = {
  strictCompile,
  schemas: { v2: schemaNames, v2_1: schemaNames },
  index: indexSummary,
  boundaryAssertions: {
    total: results.length,
    passed: results.filter(result => result.pass).length,
    failed: bad.length,
  },
  results,
  failures: bad,
};
console.log(JSON.stringify(summary, null, 2));
if (bad.length > 0) process.exitCode = 1;
