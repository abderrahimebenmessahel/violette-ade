import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Ajv2020Module from "ajv/dist/2020.js";

interface SchemaValidator {
  (data: unknown): boolean;
  errors?: unknown;
}

interface AjvInstance {
  addSchema(schema: object, key?: string): void;
  getSchema(key: string): SchemaValidator | undefined;
  compile(schema: object): SchemaValidator;
}

// Ajv ships CommonJS; Node's ESM interop exposes the constructor as the
// default export at runtime, while TypeScript sees the module namespace.
const Ajv2020 = Ajv2020Module as unknown as new (options?: Record<string, unknown>) => AjvInstance;
import {
  COMMAND_TYPES,
  CONTRACT_VERSION,
  EVENT_TYPES,
  MAX_EVENT_BYTES,
  READ_DEFAULT_LIMIT_BYTES,
  READ_MAX_LIMIT_BYTES,
  TOOL_NAMES,
  violetteError,
  sha256Hex,
  type CommandType,
  type EventPayloads,
  type EventType,
} from "@violette/contracts";
import { newFakeProvider, startRun } from "../src/kit/helpers.ts";
import { referenceTarget } from "../src/reference/target.ts";

const schemaDir = fileURLToPath(new URL("../../contracts/schemas/v2/", import.meta.url));

async function loadSchema(name: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(schemaDir, name), "utf8")) as Record<string, unknown>;
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
const schemas: Record<string, Record<string, unknown>> = {};
for (const name of ["common", "event", "errors", "command", "ports"]) {
  const schema = await loadSchema(`${name}.schema.json`);
  schemas[name] = schema;
  ajv.addSchema(schema, `${name}.schema.json`);
}

const validateEvent = ajv.getSchema("event.schema.json");
const validateCommand = ajv.getSchema("command.schema.json");
assert.ok(validateEvent && validateCommand);

const toolCallId = "10101010-1010-4010-8010-101010101010";
const commandId = "20202020-2020-4020-8020-202020202020";
const eventId = "30303030-3030-4030-8030-303030303030";
const runId = "run-1";
const hash = "a".repeat(64);
const otherHash = "b".repeat(64);
const timestamp = "2026-12-11T00:00:00.000Z";

const RUNTIME_SCOPED = new Set<EventType>([
  "runtime.started",
  "runtime.restarted",
  "canon.repaired",
  "canon.lease_broken",
]);

function makeEvent(type: EventType, payload: unknown): Record<string, unknown> {
  const runtime = RUNTIME_SCOPED.has(type);
  return {
    schemaVersion: CONTRACT_VERSION,
    eventId,
    commandId: null,
    seq: 0,
    projectId: "project-1",
    taskId: runtime ? null : "task-1",
    runId: runtime ? null : runId,
    causationId: null,
    correlationId: null,
    timestamp,
    type,
    canonRef: { branchId: "main", rowIndex: 0 },
    payload,
  };
}

const evidence = {
  targetPath: "a.txt",
  baseContentHash: hash,
  plannedPostContentHash: otherHash,
  observedContentHash: hash,
  tempPresent: false,
  preImageRef: hash,
};

const policy = { approvalMode: "mutations_only", maxOutputBytes: 1024, maxToolIterations: 8 };

const payloadSamples: Record<EventType, unknown> = {
  "runtime.started": {
    runtimeId: eventId,
    contractVersion: CONTRACT_VERSION,
    platform: "win32",
    nodeVersion: "v26.0.0",
    pid: 42,
  },
  "runtime.restarted": {
    runtimeId: eventId,
    previousRuntimeId: null,
    recoveredTools: 0,
    unresolvedOutcomes: 0,
  },
  "user.message": { text: "hello", textHash: hash, bytes: 5 },
  "run.started": { objective: "do work", policy },
  "run.blocked": { reason: "unresolved_side_effect", toolCallIds: [toolCallId] },
  "run.unblocked": { reconciledToolCallIds: [toolCallId] },
  "run.cancel_requested": { requestedBy: "user", reason: null },
  "run.cancelled": { reason: null, stage: "provider", framesEmitted: 0 },
  "run.completed": { turnsCompleted: 1 },
  "run.failed": { error: violetteError("INTERNAL_ERROR", "boom") },
  "provider.started": {
    providerId: "fake",
    model: "model",
    requestHash: hash,
    promptBytes: 10,
    estimatedTokens: 3,
    messageCount: 1,
    toolsProvided: 3,
    iteration: 1,
  },
  "provider.message_completed": {
    providerId: "fake",
    model: "model",
    requestHash: hash,
    messageHash: otherHash,
    text: "done",
    textBytes: 4,
    frameCount: 1,
    finishReason: "stop",
  },
  "provider.aborted": { requestHash: hash, reason: "run_cancelled", framesEmitted: 1 },
  "provider.failed": { requestHash: hash, error: violetteError("PROVIDER_FAILED", "nope") },
  "session.summary_appended": { summary: "summary", summaryHash: hash, bytes: 7 },
  "tool.proposed": {
    toolCallId,
    providerToolCallId: "provider-tool-1",
    origin: "provider",
    toolName: "write",
    proposalHash: hash,
    proposalRef: otherHash,
    targetPath: "a.txt",
    baseContentHash: hash,
    argumentsBytes: 32,
  },
  "tool.approval_requested": {
    toolCallId,
    proposalHash: hash,
    summary: "write a.txt",
    expiresAt: null,
  },
  "tool.approved": {
    toolCallId,
    proposalHash: hash,
    approvalId: "approval-1",
    approvedBy: "user",
  },
  "tool.denied": {
    toolCallId,
    proposalHash: hash,
    deniedBy: "user",
    reason: null,
  },
  "tool.cancelled": { toolCallId, stage: "approved" },
  "tool.aborted": { toolCallId, reason: "crashed_during_read" },
  "tool.started": {
    toolCallId,
    commandId,
    toolName: "write",
    proposalHash: hash,
    targetPath: "a.txt",
    baseContentHash: hash,
    plannedPostContentHash: otherHash,
    preImageRef: hash,
    tempFileName: ".violette-tmp-x",
    raceDoctrine: "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas",
  },
  "tool.finished": {
    toolCallId,
    commandId,
    toolName: "write",
    proposalHash: hash,
    targetPath: "a.txt",
    postContentHash: otherHash,
    result: null,
    read: null,
    patch: { hash, bytes: 10, addedLines: 1, removedLines: 1 },
    directorySync: "unsupported_platform",
    verification: "content_hash",
  },
  "tool.failed": {
    toolCallId,
    commandId,
    toolName: "write",
    proposalHash: hash,
    error: violetteError("STALE_BASE", "stale"),
    sideEffectPossible: false,
    stage: "preflight",
  },
  "tool.outcome_unknown": {
    toolCallId,
    commandId,
    proposalHash: hash,
    reason: "crash_after_started",
    evidence,
  },
  "tool.reconciled": {
    toolCallId,
    mode: "hash_evidence",
    resolution: "not_applied",
    evidence,
    decidedBy: "runtime",
    decisionId: null,
  },
  "tool.result_projected": {
    toolCallId,
    providerToolCallId: "provider-tool-1",
    toolName: "read",
    status: "succeeded",
    originalHash: hash,
    projectionHash: otherHash,
    originalBytes: 100,
    projectionBytes: 50,
    truncated: true,
    redactions: ["openai"],
    summary: "read succeeded: 100 -> 50 bytes (truncated)",
  },
  "command.received": {
    commandId,
    commandType: "command.task.start",
    toolCallId: null,
  },
  "command.completed": {
    commandId,
    commandType: "command.task.start",
    outcome: "succeeded",
  },
  "canon.repaired": {
    decisionId: "human-1",
    originalFileDigest: hash,
    lastValidRowIndex: 4,
    discardedSuffixBytes: 12,
    discardedSuffixDigest: otherHash,
    quarantineFile: "main-2026-01-01T00-00-00-000Z-abcdef123456.frame",
    repairedFrameCount: 5,
  },
  "canon.lease_broken": {
    decisionId: "human-2",
    previous: null,
    newOwnerId: "runtime-owner",
    newFencingToken: "fence-2",
    reason: "legacy_lock",
  },
};

test("event schema validates every catalog payload", () => {
  for (const type of EVENT_TYPES) {
    const payload = payloadSamples[type];
    assert.ok(payload !== undefined, `missing payload sample for ${type}`);
    const valid: boolean = validateEvent(makeEvent(type, payload));
    assert.equal(valid, true, `${type}: ${JSON.stringify(validateEvent.errors)}`);
  }
});

test("event schema rejects missing fields, wrong version, malformed ids, and negative seq", () => {
  // Cross-field rules (seq === canonRef.rowIndex, runId required except for
  // runtime-scoped events and task-start receipts) are enforced by the hand
  // validator because JSON Schema 2020-12 has no standard data-to-data
  // equality keyword. That split is documented in CONTRACTS.md §3.
  const good = makeEvent("user.message", payloadSamples["user.message"]);
  const mutations: Array<(copy: Record<string, unknown>) => void> = [
    (copy) => delete copy["eventId"],
    (copy) => {
      copy["schemaVersion"] = "1.0.0";
    },
    (copy) => {
      copy["eventId"] = "not-a-uuid";
    },
    (copy) => {
      copy["seq"] = -1;
    },
    (copy) => {
      (copy["canonRef"] as Record<string, unknown>)["branchId"] = "";
    },
    (copy) => {
      copy["timestamp"] = "not-a-time";
    },
    (copy) => {
      copy["type"] = "run.exploded";
    },
  ];
  for (const mutation of mutations) {
    const copy = structuredClone(good);
    mutation(copy);
    assert.equal(validateEvent(copy), false, `mutated event was accepted: ${JSON.stringify(copy)}`);
  }
});

test("contract caps and version are stated", () => {
  assert.equal(MAX_EVENT_BYTES, 256 * 1024);
  assert.equal(CONTRACT_VERSION, "2.0.0");
  assert.equal(READ_DEFAULT_LIMIT_BYTES, 64 * 1024);
  assert.equal(READ_MAX_LIMIT_BYTES, 256 * 1024);
});

const commandRunId: Record<CommandType, string | null> = {
  "command.task.start": null,
  "command.run.cancel": runId,
  "command.tool.propose": runId,
  "command.tool.decide": runId,
  "command.tool.execute": runId,
  "command.tool.reconcile": runId,
  "command.session.note": runId,
};

const commandSamples: Record<CommandType, unknown> = {
  "command.task.start": { objective: "work", message: "hello" },
  "command.run.cancel": { reason: null },
  "command.tool.propose": {
    toolName: "write",
    arguments: { path: "a.txt", content: "x", baseContentHash: hash },
  },
  "command.tool.decide": {
    toolCallId,
    proposalHash: hash,
    decision: "approve",
    approvalId: null,
    reason: null,
  },
  "command.tool.execute": { toolCallId, proposalHash: hash },
  "command.tool.reconcile": {
    toolCallId,
    resolution: "not_applied",
    decisionId: "d1",
    note: null,
  },
  "command.session.note": { noteType: "session_summary", summary: "s" },
};

function makeCommand(type: CommandType, payload: unknown): Record<string, unknown> {
  return {
    schemaVersion: CONTRACT_VERSION,
    commandId,
    eventId: null,
    seq: null,
    projectId: "project-1",
    taskId: "task-1",
    runId: commandRunId[type],
    causationId: null,
    correlationId: null,
    timestamp,
    type,
    canonRef: null,
    payload,
  };
}

test("command schema validates every catalog payload", () => {
  for (const type of COMMAND_TYPES) {
    const valid: boolean = validateCommand(makeCommand(type, commandSamples[type]));
    assert.equal(valid, true, `${type}: ${JSON.stringify(validateCommand.errors)}`);
  }
  // Read ranges are part of the v2 argument schema.
  assert.equal(
    validateCommand(
      makeCommand("command.tool.propose", {
        toolName: "read",
        arguments: { path: "a.txt", offset: 10, limit: 1024 },
      }),
    ),
    true,
    JSON.stringify(validateCommand.errors),
  );
});

test("command schema rejects a mutating command without runId", () => {
  const envelope = makeCommand("command.tool.execute", commandSamples["command.tool.execute"]);
  envelope["runId"] = null;
  assert.equal(validateCommand(envelope), false);
});

test("port schemas validate provider, tool-call, execute result, and compile request", () => {
  const portDefs = (schemas["ports"] as { $defs: Record<string, unknown> }).$defs;
  const compileDef = (name: string): SchemaValidator =>
    ajv.compile({ $defs: portDefs, $ref: `#/$defs/${name}` });

  const providerRequest = compileDef("providerRequest");
  assert.equal(
    providerRequest({
      requestId: eventId,
      model: "model",
      messages: [{ role: "user", content: "hello" }],
      tools: [
        {
          name: "read",
          description: "read a file",
          parameters: { type: "object" },
        },
      ],
      maxOutputBytes: 1024,
      temperature: 0,
      iteration: 1,
    }),
    true,
    JSON.stringify(providerRequest.errors),
  );

  const frame = compileDef("providerFrame");
  assert.equal(frame({ type: "delta", text: "x" }), true);
  assert.equal(frame({ type: "completed", message: "x", frameCount: 1 }), true);
  assert.equal(
    frame({
      type: "tool_call",
      toolCall: {
        providerToolCallId: "p-1",
        toolName: "write",
        arguments: { path: "a.txt", content: "x", baseContentHash: hash },
      },
      frameCount: 2,
    }),
    true,
    JSON.stringify(frame.errors),
  );
  assert.equal(frame({ type: "delta", text: 3 }), false);

  const executeResult = compileDef("toolExecuteResult");
  assert.equal(
    executeResult({
      toolCallId,
      commandId,
      toolName: "write",
      targetPath: "a.txt",
      status: "succeeded",
      postContentHash: hash,
      error: null,
      seq: 1,
      replayed: false,
    }),
    true,
    JSON.stringify(executeResult.errors),
  );

  const proposalCore = compileDef("proposalCore");
  assert.equal(
    proposalCore({
      kind: "violette.tool-proposal",
      contractVersion: CONTRACT_VERSION,
      projectId: "project-1",
      taskId: "task-1",
      runId,
      toolName: "write",
      arguments: { path: "a.txt", content: "x", baseContentHash: hash },
      baseContentHash: hash,
    }),
    true,
    JSON.stringify(proposalCore.errors),
  );

  const compileRequest = compileDef("compileRequest");
  assert.equal(
    compileRequest({
      compileId: eventId,
      projectId: "project-1",
      taskId: "task-1",
      runId,
      canon: {
        branchId: "main",
        rows: [],
        verified: true,
        lastRowHash: hash,
        rowCount: 0,
        snapshotDigest: hash,
      },
      userMessage: "hello",
      budget: { maxPromptBytes: 1024, maxEstimatedTokens: null },
      selection: {
        mode: "provided",
        rowIndices: [],
        sessionSummary: null,
        selectionHash: null,
      },
      unresolvedSideEffects: [],
    }),
    true,
    JSON.stringify(compileRequest.errors),
  );
});

test("stream frames are not durable events and validate against the shared schema", () => {
  const commonDefs = (schemas["common"] as { $defs: Record<string, unknown> }).$defs;
  const streamFrame = ajv.compile({
    $defs: commonDefs,
    $ref: "#/$defs/streamFrame",
  });
  const frame = {
    schemaVersion: CONTRACT_VERSION,
    frameId: eventId,
    streamId: "40404040-4040-4040-8040-404040404040",
    frameSeq: 0,
    projectId: "project-1",
    taskId: "task-1",
    runId,
    timestamp,
    type: "provider.delta",
    durable: false,
    payload: { text: "x" },
  };
  assert.equal(streamFrame(frame), true, JSON.stringify(streamFrame.errors));
  const withDurableSeq = { ...frame, seq: 0 };
  assert.equal(streamFrame(withDurableSeq), false, "stream frames must not carry a durable seq");
  assert.equal(streamFrame({ ...frame, durable: true }), false);
  assert.equal(
    streamFrame({
      ...frame,
      type: "provider.tool_call",
      payload: { providerToolCallId: "p-1", toolName: "read", argumentsBytes: 12 },
    }),
    true,
    JSON.stringify(streamFrame.errors),
  );
});

test("errors schema validates canon failures and RPC errors", () => {
  const errorDefs = (schemas["errors"] as { $defs: Record<string, unknown> }).$defs;
  const rpc = ajv.compile(errorDefs["rpcErrorObject"] as object);
  assert.equal(
    rpc({ code: -32000, message: "bad", data: { code: "STALE_BASE", retryable: false } }),
    true,
  );
  const canon = ajv.compile(errorDefs["canonFailure"] as object);
  assert.equal(
    canon({ kind: "incomplete_final_frame", rowIndex: null, line: 4, message: "truncated" }),
    true,
  );
  assert.equal(
    canon({ kind: "commit_mismatch", rowIndex: null, line: 4, message: "bad commit" }),
    true,
  );
  assert.equal(canon({ kind: "unknown_kind", rowIndex: null, line: 4, message: "x" }), false);
});

test("manifest enums match the TypeScript contract", async () => {
  const manifest = JSON.parse(
    await readFile(join(schemaDir, "index.json"), "utf8"),
  ) as {
    contractVersion: string;
    eventTypes: string[];
    commandTypes: string[];
    toolNames: string[];
    maxEventBytes: number;
    canonSizeWarningBytes: number;
    readDefaultLimitBytes: number;
    readMaxLimitBytes: number;
  };
  assert.equal(manifest.contractVersion, CONTRACT_VERSION);
  assert.deepEqual([...manifest.eventTypes].sort(), [...EVENT_TYPES].sort());
  assert.deepEqual([...manifest.commandTypes].sort(), [...COMMAND_TYPES].sort());
  assert.deepEqual([...manifest.toolNames].sort(), [...TOOL_NAMES].sort());
  assert.equal(manifest.maxEventBytes, MAX_EVENT_BYTES);
  assert.equal(manifest.canonSizeWarningBytes, 64 * 1024 * 1024);
  assert.equal(manifest.readDefaultLimitBytes, READ_DEFAULT_LIMIT_BYTES);
  assert.equal(manifest.readMaxLimitBytes, READ_MAX_LIMIT_BYTES);
});

test("events produced by the reference runtime validate against the event schema", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "violette-schema-"));
  try {
    const system = await referenceTarget.create({ dir });
    try {
      await startRun(system);
      const proposal = await system.propose({
        toolName: "write",
        args: { path: "a.txt", content: "x\n", baseContentHash: sha256Hex(Buffer.alloc(0)) },
      });
      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });
      await system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
      });
      // Reads are policy-approved under mutations_only.
      const read = await system.propose({ toolName: "read", args: { path: "a.txt", limit: 3 } });
      assert.equal(read.state, "approved");
      await system.execute({ toolCallId: read.toolCallId, proposalHash: read.proposalHash });
      const provider = newFakeProvider({ text: "done" });
      await system.startTurn(provider);
      await system.appendSessionSummary({ summary: "summary" });
      const events = await system.events();
      for (const event of events) {
        const valid: boolean = validateEvent(event);
        assert.equal(
          valid,
          true,
          `${event.type}@${event.seq}: ${JSON.stringify(validateEvent.errors)}`,
        );
      }
      assert.ok(events.some((event) => event.type === "tool.finished"));
      assert.ok(events.some((event) => event.type === "provider.message_completed"));
    } finally {
      await system.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Keep the mapped type exercised so a new event type cannot be added without a
// sample (the assignment fails to typecheck otherwise).
const _sampleCoverage: Record<keyof EventPayloads, unknown> = payloadSamples;
void _sampleCoverage;
