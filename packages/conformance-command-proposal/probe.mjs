#!/usr/bin/env node
/**
 * Throwaway review probes for the NOVAADE 2.1.0 command-tool proposal.
 *
 * Loads the frozen 2.0.0 JSON Schemas with the Ajv already installed in
 * packages/conformance, checks version/additive boundaries against concrete
 * documents, and checks two source-level compatibility assumptions. It does
 * not modify any product or frozen file.
 *
 * Run: node packages/conformance-command-proposal/probe.mjs
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..", "..");
const require = createRequire(import.meta.url);
const Ajv2020 = require(path.join(scriptDir, "..", "conformance", "node_modules", "ajv", "dist", "2020.js"));

const schemaDir = path.join(root, "packages", "contracts", "schemas", "v2");
const bad = [];
const results = [];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
function expect(label, expected, actual, detail = "") {
  const pass = Boolean(expected) === Boolean(actual);
  results.push({ label, expected: Boolean(expected), actual: Boolean(actual), pass, detail });
  if (!pass) bad.push({ label, expected: Boolean(expected), actual: Boolean(actual), detail });
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
const schemas = {};
for (const name of ["common", "event", "errors", "command", "ports"]) {
  const file = path.join(schemaDir, `${name}.schema.json`);
  const schema = JSON.parse(await readFile(file, "utf8"));
  schemas[name] = schema;
  ajv.addSchema(schema, `${name}.schema.json`);
}
const validateEvent = ajv.getSchema("event.schema.json");
const validateCommand = ajv.getSchema("command.schema.json");
if (!validateEvent || !validateCommand) throw new Error("failed to compile frozen v2 schemas");

const streamFrame = ajv.compile({
  $defs: schemas.common.$defs,
  $ref: "#/$defs/streamFrame",
});
const proposalCore = ajv.compile({
  $defs: schemas.ports.$defs,
  $ref: "#/$defs/proposalCore",
});

const uuid = "10101010-1010-4010-8010-101010101010";
const commandId = "20202020-2020-4020-8020-202020202020";
const eventId = "30303030-3030-4030-8030-303030303030";
const runId = "run-1";
const hash = "a".repeat(64);
const timestamp = "2026-12-22T00:00:00.000Z";

const baseEvent = {
  schemaVersion: "2.0.0",
  eventId,
  commandId: null,
  seq: 0,
  projectId: "project-1",
  taskId: "task-1",
  runId,
  causationId: null,
  correlationId: null,
  timestamp,
  type: "user.message",
  canonRef: { branchId: "main", rowIndex: 0 },
  payload: { text: "hi", textHash: hash, bytes: 2 },
};

const proposedPayload = {
  toolCallId: uuid,
  providerToolCallId: "p-1",
  origin: "provider",
  toolName: "read",
  proposalHash: hash,
  proposalRef: hash,
  targetPath: "a.txt",
  baseContentHash: null,
  argumentsBytes: 12,
};
const finishedPayload = {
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
const commandResult = {
  cwd: ".",
  timeoutMs: 120000,
  shell: "cmd.exe",
  exitCode: 0,
  signal: null,
  durationMs: 10,
  timeout: false,
  termination: "exited",
  stdout: { blob: { ref: hash, bytes: 0, hash }, totalBytes: 0, truncated: false },
  stderr: { blob: { ref: hash, bytes: 0, hash }, totalBytes: 0, truncated: false },
};

// 1. Frozen v2 schema accepts a canonical 2.0.0 document.
expect("v2 accepts schemaVersion=2.0.0 user.message", true, validateEvent(baseEvent));

// 2. Frozen v2 schema rejects a 2.1.0 envelope (expected ENV-2 boundary).
expect(
  "v2 rejects schemaVersion=2.1.0 envelope",
  false,
  validateEvent({ ...baseEvent, schemaVersion: "2.1.0" }),
  JSON.stringify(validateEvent.errors?.slice(0, 2)),
);

// 3. Frozen v2 schema rejects the new tool name.
expect(
  "v2 rejects toolName=command in tool.proposed",
  false,
  validateEvent({ ...baseEvent, type: "tool.proposed", payload: { ...proposedPayload, toolName: "command" } }),
  JSON.stringify(validateEvent.errors?.slice(0, 2)),
);

// 4. Frozen v2 schema rejects the new verification value and command result field.
expect(
  "v2 rejects tool.finished verification=process_exit_observed + command",
  false,
  validateEvent({
    ...baseEvent,
    type: "tool.finished",
    payload: {
      ...finishedPayload,
      toolName: "command",
      verification: "process_exit_observed",
      command: commandResult,
    },
  }),
  JSON.stringify(validateEvent.errors?.slice(0, 2)),
);

// 5. Frozen v2 schema rejects the proposed tool.progress payload extension.
const legacyFrame = {
  schemaVersion: "2.0.0",
  frameId: eventId,
  streamId: "40404040-4040-4040-8040-404040404040",
  frameSeq: 0,
  projectId: "project-1",
  taskId: "task-1",
  runId,
  timestamp,
  type: "tool.progress",
  durable: false,
  payload: { message: "chunk" },
};
expect("v2 accepts legacy tool.progress {message}", true, streamFrame(legacyFrame));
expect(
  "v2 rejects tool.progress with toolCallId/channel/chunkSeq extension",
  false,
  streamFrame({
    ...legacyFrame,
    payload: { message: "chunk", toolCallId: uuid, channel: "stdout", chunkSeq: 0 },
  }),
  JSON.stringify(streamFrame.errors?.slice(0, 2)),
);

// 6. Frozen v2 runtime.started payload constrains contractVersion to 2.0.0.
const runtimeStarted = {
  ...baseEvent,
  taskId: null,
  runId: null,
  type: "runtime.started",
  payload: {
    runtimeId: uuid,
    contractVersion: "2.0.0",
    platform: "win32",
    nodeVersion: "v22.24.0",
    pid: 42,
  },
};
expect("v2 accepts runtime.started payload contractVersion=2.0.0", true, validateEvent(runtimeStarted));
expect(
  "v2 rejects runtime.started payload contractVersion=2.1.0",
  false,
  validateEvent({ ...runtimeStarted, payload: { ...runtimeStarted.payload, contractVersion: "2.1.0" } }),
  JSON.stringify(validateEvent.errors?.slice(0, 2)),
);

// 7. Frozen v2 proposalCore is const 2.0.0.
const core = {
  kind: "novaade.tool-proposal",
  contractVersion: "2.0.0",
  projectId: "project-1",
  taskId: "task-1",
  runId,
  toolName: "read",
  arguments: { path: "a.txt" },
  baseContentHash: null,
};
expect("v2 proposalCore accepts contractVersion=2.0.0", true, proposalCore(core));
expect(
  "v2 proposalCore rejects contractVersion=2.1.0",
  false,
  proposalCore({ ...core, contractVersion: "2.1.0" }),
  JSON.stringify(proposalCore.errors?.slice(0, 2)),
);

// 8. Frozen v2 command schema rejects command tool at proposal receipt.
const commandEnvelope = {
  schemaVersion: "2.0.0",
  commandId,
  eventId: null,
  seq: null,
  projectId: "project-1",
  taskId: "task-1",
  runId,
  causationId: null,
  correlationId: null,
  timestamp,
  type: "command.tool.propose",
  canonRef: null,
  payload: { toolName: "read", arguments: { path: "a.txt" } },
};
expect("v2 accepts legacy command.tool.propose(read)", true, validateCommand(commandEnvelope));
expect(
  "v2 rejects command.tool.propose(command) at schema receipt",
  false,
  validateCommand({ ...commandEnvelope, payload: { toolName: "command", arguments: { command: "echo hi" } } }),
  JSON.stringify(validateCommand.errors?.slice(0, 2)),
);

// 9. Source-level compatibility: proposed CONTRACT_VERSION bump and TOOL_NAMES growth
// conflict with the frozen 2.0.0 conformance assertions.
const schemasTest = await readFile(path.join(root, "packages", "conformance", "test", "schemas.test.ts"), "utf8");
const securityTest = await readFile(path.join(root, "packages", "conformance", "test", "security.test.ts"), "utf8");
const hasVersionAssertion = /assert\.equal\(CONTRACT_VERSION,\s*"2\.0\.0"\)/.test(schemasTest);
const hasToolCatalogAssertion = /TOOL_NAMES\]\.sort\(\),\s*\["edit",\s*"read",\s*"write"\]/.test(securityTest);
expect("frozen suite asserts CONTRACT_VERSION === 2.0.0", true, hasVersionAssertion);
expect("frozen suite asserts TOOL_NAMES === edit/read/write", true, hasToolCatalogAssertion);
expect(
  "proposal CONTRACT_VERSION=2.1.0 would not satisfy frozen suite",
  false,
  hasVersionAssertion && "2.1.0" === "2.0.0",
  "schemas.test.ts assertion is literal 2.0.0; proposal line 422 changes CONTRACT_VERSION",
);
expect(
  "proposal TOOL_NAMES + command would not satisfy frozen suite",
  false,
  hasToolCatalogAssertion && ["command", "edit", "read", "write"].join(",") === "edit,read,write",
  "security.test.ts assertion is exact 3-tool equality; proposal line 94 adds command",
);

// 10. Freeze-digest / line-ending probe: proposal quotes git-blob LF digest a8da..., but
// wire-neutrality hashes working-tree bytes and the checked-in Windows baseline records CRLF.
const indexBytes = await readFile(path.join(schemaDir, "index.json"));
const workingTreeDigest = sha256(indexBytes);
const lfDigest = sha256(Buffer.from(indexBytes.toString("utf8").replace(/\r\n/g, "\n"), "utf8"));
const freezeDigest = "a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c";
const baselineText = await readFile(path.join(root, "tests", "fixtures", "wire-neutrality-baseline.json"), "utf8");
const baselineHasWorkingTreeDigest = baselineText.includes(workingTreeDigest);
expect("schemas/v2/index.json LF-normalized digest equals freeze digest a8da…", true, lfDigest === freezeDigest, lfDigest);
expect(
  "working-tree index.json digest equals LF freeze digest (proposal assertion)",
  true,
  workingTreeDigest === freezeDigest,
  `working=${workingTreeDigest} lf=${lfDigest} baselineRecordsWorking=${baselineHasWorkingTreeDigest}`,
);

// 11. Report whether the proposed v2.1 schema files exist in this review baseline.
// This is design-only, so absence is informational, not a failed claim.
const v21Exists = await readFile(path.join(root, "packages", "contracts", "schemas", "v2.1", "index.json"))
  .then(() => true)
  .catch(() => false);
expect("proposed schemas/v2.1/index.json absent in design-only baseline", false, v21Exists);

// 12. Source-level wiring probe for run-scoped versioning (CR-02).
const sidecarServer = await readFile(path.join(root, "packages", "runtime-host", "src", "rpc", "sidecar-server.ts"), "utf8");
const startTaskDispatch = sidecarServer.match(/case "command\.task\.start":[\s\S]*?return this\.runtime\.core\.startTask\(\{[\s\S]*?\}\);/)?.[0] ?? "";
expect(
  "sidecar startTask dispatch forwards envelope schemaVersion",
  true,
  /schemaVersion/.test(startTaskDispatch),
  startTaskDispatch.replace(/\s+/g, " ").slice(0, 180),
);

console.log(JSON.stringify({ results, failures: bad.length, v21Exists }, null, 2));
if (bad.length > 0) process.exitCode = 1;
