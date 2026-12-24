import assert from "node:assert/strict";
import test from "node:test";
import {
  COMMAND_DEFAULT_TIMEOUT_MS,
  COMMAND_KILL_GRACE_MAX_MS,
  COMMAND_MAX_COMMAND_BYTES,
  COMMAND_MAX_CWD_CHARS,
  COMMAND_MAX_TIMEOUT_MS,
  COMMAND_MIN_TIMEOUT_MS,
  COMMAND_OUTPUT_STORE_MAX_BYTES,
  COMMAND_PROGRESS_FRAME_MAX_BYTES,
  COMMAND_STREAM_MAX_BYTES,
  COMMAND_UI_EXCERPT_MAX_BYTES,
  CONTRACT_VERSION,
  CONTRACT_VERSION_2_1_0,
  IDEMPOTENT_RETRY_CODES,
  LATEST_CONTRACT_VERSION,
  MUTATING_TOOL_NAMES,
  MUTATING_TOOL_NAMES_2_1_0,
  RACE_DOCTRINE,
  SUPPORTED_CONTRACT_VERSIONS,
  TOOL_DEFINITIONS,
  TOOL_DEFINITIONS_2_1_0,
  TOOL_NAMES,
  TOOL_NAMES_2_1_0,
  isMutatingTool,
  isSupportedContractVersion,
  isToolName,
  isToolNameForVersion,
  normalizeCommandCwd,
  requiresBaseContentHash,
  schemaDirectoryForEnvelope,
  schemaDirectoryForVersion,
  schemaSetForEnvelope,
  schemaSetForVersion,
  toolDefinitionsForRun,
  versionForSchemaSet,
  violetteError,
  type CommandProgressChunk,
  type CommandProgressPayload,
  type CommandProgressSink,
  type CommandResultSummary,
  type CommandStreamSummary,
  type NormalizedCommandToolArguments,
  type ProposalCore2_1_0,
  type StoredProposal2_1_0,
  type ToolBeginInput,
  type ToolBeginRejected,
  type ToolBeginResult,
  type ToolBeginStarted,
  type ToolExecuteInput,
  type ToolExecuteResult,
  type ToolFinishedPayload,
  type ToolFailedPayload,
  type ToolOutcomeUnknownPayload,
  type ToolRunOutcome,
  type ToolScope,
} from "@violette/contracts";
import {
  FIXTURE,
  ajv,
  commandDoc,
  eventDoc,
  streamFrameDoc,
  validate,
} from "../src/index.ts";

test("version constants and schema-dispatch helpers", () => {
  assert.equal(CONTRACT_VERSION, "2.0.0");
  assert.equal(CONTRACT_VERSION_2_1_0, "2.1.0");
  assert.equal(LATEST_CONTRACT_VERSION, "2.1.0");
  assert.deepEqual([...SUPPORTED_CONTRACT_VERSIONS], ["2.0.0", "2.1.0"]);
  assert.equal(isSupportedContractVersion("2.0.0"), true);
  assert.equal(isSupportedContractVersion("2.1.0"), true);
  assert.equal(isSupportedContractVersion("1.0.0"), false);
  assert.equal(schemaSetForVersion("2.0.0"), "v2");
  assert.equal(schemaSetForVersion("2.1.0"), "v2.1");
  assert.equal(schemaSetForVersion("9.9.9"), null);
  assert.equal(schemaSetForEnvelope({ schemaVersion: "2.1.0" }), "v2.1");
  assert.equal(schemaSetForEnvelope({ schemaVersion: "9.9.9" }), null);
  assert.equal(schemaDirectoryForVersion("2.0.0"), "schemas/v2");
  assert.equal(schemaDirectoryForVersion("2.1.0"), "schemas/v2.1");
  assert.equal(schemaDirectoryForEnvelope({ schemaVersion: "2.0.0" }), "schemas/v2");
  assert.equal(schemaDirectoryForEnvelope({ schemaVersion: "2.1.0" }), "schemas/v2.1");
  assert.equal(versionForSchemaSet("v2"), "2.0.0");
  assert.equal(versionForSchemaSet("v2.1"), "2.1.0");
  assert.equal(versionForSchemaSet("v1"), null);
});

test("tool catalog, command constants, normalized cwd, and command argument schema", () => {
  assert.deepEqual([...TOOL_NAMES], ["read", "write", "edit"]);
  assert.deepEqual([...MUTATING_TOOL_NAMES], ["write", "edit"]);
  assert.deepEqual([...TOOL_NAMES_2_1_0], ["read", "write", "edit", "command"]);
  assert.deepEqual([...MUTATING_TOOL_NAMES_2_1_0], ["write", "edit", "command"]);
  assert.equal(TOOL_DEFINITIONS.length, 3);
  assert.deepEqual(
    TOOL_DEFINITIONS_2_1_0.map((definition) => definition.name),
    ["read", "write", "edit", "command"],
  );
  assert.equal(toolDefinitionsForRun("2.0.0"), TOOL_DEFINITIONS);
  assert.equal(toolDefinitionsForRun("2.1.0"), TOOL_DEFINITIONS_2_1_0);

  assert.equal(isToolName("read"), true);
  assert.equal(isToolName("command"), false);
  assert.equal(isToolNameForVersion("2.0.0", "command"), false);
  assert.equal(isToolNameForVersion("2.1.0", "command"), true);
  assert.equal(isToolNameForVersion("2.1.0", "bash"), false);
  assert.equal(isMutatingTool("command"), true);
  assert.equal(isMutatingTool("read"), false);
  assert.equal(requiresBaseContentHash("command"), false);
  assert.equal(requiresBaseContentHash("write"), true);
  assert.equal(requiresBaseContentHash("edit"), true);

  assert.equal(COMMAND_DEFAULT_TIMEOUT_MS, 120_000);
  assert.equal(COMMAND_MIN_TIMEOUT_MS, 1_000);
  assert.equal(COMMAND_MAX_TIMEOUT_MS, 600_000);
  assert.equal(COMMAND_MAX_COMMAND_BYTES, 8 * 1024);
  assert.equal(COMMAND_MAX_CWD_CHARS, 1024);
  assert.equal(COMMAND_OUTPUT_STORE_MAX_BYTES, 1024 * 1024);
  assert.equal(COMMAND_STREAM_MAX_BYTES, 64 * 1024);
  assert.equal(COMMAND_PROGRESS_FRAME_MAX_BYTES, 2 * 1024);
  assert.equal(COMMAND_KILL_GRACE_MAX_MS, 5_000);
  assert.equal(COMMAND_UI_EXCERPT_MAX_BYTES, 8 * 1024);

  assert.equal(normalizeCommandCwd("."), ".");
  assert.equal(normalizeCommandCwd("src\\sub"), "src/sub");
  assert.equal(normalizeCommandCwd("src/./sub/"), "src/sub");
  const expectError = (input: string, code: string, pattern: RegExp) => {
    assert.throws(
      () => normalizeCommandCwd(input),
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === code &&
        pattern.test(String((error as { message?: unknown }).message)),
    );
  };
  expectError("..", "PATH_ESCAPE", /parent traversal/i);
  expectError("../B", "PATH_ESCAPE", /parent traversal/i);
  expectError("/abs", "PATH_ESCAPE", /absolute/i);
  expectError("C:\\abs", "PATH_ESCAPE", /drive-qualified/i);
  expectError("a\u0000b", "INVALID_PARAMS", /control characters/i);
  expectError("a".repeat(1025), "INVALID_PARAMS", /1024/);

  const commandDefinition = TOOL_DEFINITIONS_2_1_0[3];
  assert.ok(commandDefinition !== undefined);
  assert.equal(commandDefinition.name, "command");
  assert.match(commandDefinition.description, /No sandbox/i);
  assert.match(commandDefinition.description, /no CPU\/memory\/disk\/fork quotas/i);
  assert.match(commandDefinition.description, /no TTY or stdin/i);
  assert.deepEqual(commandDefinition.parameters["required"], ["command"]);
  const validateDefinition = ajv.compile(
    commandDefinition.parameters as unknown as Record<string, unknown>,
  );
  assert.equal(validateDefinition({ command: "echo hi", cwd: "src", timeoutMs: 1000 }), true);
  assert.equal(validateDefinition({ command: "echo hi", timeoutMs: 999 }), false);
  assert.equal(validateDefinition({ command: "echo\nhi" }), false);

  assert.equal(validate.v21CommandArgs({ command: "echo hi" }), true);
  assert.equal(validate.v21CommandArgs({ command: "echo hi", env: {} }), false);
  assert.equal(validate.v21CommandArgs({ command: "echo\u0000hi" }), false);
  assert.equal(validate.v21CommandArgs({ command: "echo\thi" }), true);
});

test("event and result shapes validate against the v2.1 schema set", () => {
  const blob = { ref: FIXTURE.hash, bytes: 0, hash: FIXTURE.hash };
  const stream: CommandStreamSummary = { blob, totalBytes: 0, truncated: false };
  const summary: CommandResultSummary = {
    cwd: ".",
    timeoutMs: 120_000,
    shell: "cmd.exe",
    exitCode: 7,
    signal: null,
    durationMs: 10,
    timeout: false,
    termination: "exited",
    stdout: stream,
    stderr: stream,
  };
  const proposed = eventDoc("tool.proposed", {
    toolCallId: FIXTURE.uuid,
    providerToolCallId: "p-1",
    origin: "provider",
    toolName: "command",
    proposalHash: FIXTURE.hash,
    proposalRef: FIXTURE.hash,
    targetPath: ".",
    baseContentHash: null,
    argumentsBytes: 20,
  });
  assert.equal(validate.v21Event(proposed), true, JSON.stringify(validate.v21Event.errors));
  assert.equal(validate.v2Event(proposed), false);

  const finished: ToolFinishedPayload = {
    toolCallId: FIXTURE.uuid,
    commandId: FIXTURE.commandId,
    toolName: "command",
    proposalHash: FIXTURE.hash,
    targetPath: ".",
    postContentHash: null,
    result: null,
    read: null,
    patch: null,
    directorySync: "not_applicable",
    verification: "process_exit_observed",
    command: summary,
  };
  assert.equal(
    validate.v21Event(eventDoc("tool.finished", finished)),
    true,
    JSON.stringify(validate.v21Event.errors),
  );
  assert.equal(
    validate.v21Event(eventDoc("tool.finished", { ...finished, verification: "content_hash" })),
    false,
  );
  assert.equal(validate.v21Event(eventDoc("tool.finished", { ...finished, command: null })), false);

  const failed: ToolFailedPayload = {
    toolCallId: FIXTURE.uuid,
    commandId: FIXTURE.commandId,
    toolName: "command",
    proposalHash: FIXTURE.hash,
    error: violetteError("COMMAND_TIMEOUT", "timed out"),
    sideEffectPossible: true,
    stage: "post_start",
    command: { ...summary, exitCode: null, timeout: true, termination: "timed_out" },
  };
  assert.equal(validate.v21Event(eventDoc("tool.failed", failed)), true);
  assert.equal(
    validate.v21Event(
      eventDoc("tool.failed", {
        ...failed,
        toolName: "read",
        command: summary,
      }),
    ),
    false,
  );
  assert.equal(IDEMPOTENT_RETRY_CODES.has("COMMAND_TIMEOUT"), false);
  assert.equal(IDEMPOTENT_RETRY_CODES.has("COMMAND_CANCELLED"), false);
  assert.equal(IDEMPOTENT_RETRY_CODES.has("COMMAND_SPAWN_FAILED"), false);

  const unknown: ToolOutcomeUnknownPayload = {
    toolCallId: FIXTURE.uuid,
    commandId: FIXTURE.commandId,
    proposalHash: FIXTURE.hash,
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
  assert.equal(validate.v21Event(eventDoc("tool.outcome_unknown", unknown)), true);
  assert.equal(
    validate.v2Event(eventDoc("tool.outcome_unknown", { ...unknown, schemaVersion: "2.0.0" })),
    false,
  );

  const progress: CommandProgressPayload = {
    message: "chunk",
    toolCallId: FIXTURE.uuid,
    channel: "stdout",
    chunkSeq: 0,
  };
  const frame = streamFrameDoc("2.1.0", { ...progress });
  assert.equal(validate.v21StreamFrame(frame), true);
  assert.equal(validate.v2StreamFrame(frame), false);
  assert.equal(validate.v21StreamFrame(streamFrameDoc("2.1.0", { message: "x".repeat(2049) })), false);
});

test("host-only 2.1 types are additive and usable without changing 2.0 behavior", () => {
  const scope: ToolScope = {
    commandId: FIXTURE.commandId,
    projectId: "project-1",
    taskId: "task-1",
    runId: FIXTURE.runId,
    contractVersion: "2.1.0",
  };
  const executeInput: ToolExecuteInput = {
    ...scope,
    toolCallId: FIXTURE.uuid,
    proposalHash: FIXTURE.hash,
    signal: new AbortController().signal,
  };
  const beginInput: ToolBeginInput = {
    ...scope,
    toolCallId: FIXTURE.uuid,
    proposalHash: FIXTURE.hash,
  };
  const normalized: NormalizedCommandToolArguments = {
    command: "echo hi",
    cwd: ".",
    timeoutMs: 120_000,
  };
  const core: ProposalCore2_1_0 = {
    kind: "violette.tool-proposal",
    contractVersion: "2.1.0",
    projectId: "project-1",
    taskId: "task-1",
    runId: FIXTURE.runId,
    toolName: "command",
    arguments: normalized,
    baseContentHash: null,
  };
  const stored: StoredProposal2_1_0 = {
    ...core,
    proposalHash: FIXTURE.hash,
    toolCallId: FIXTURE.uuid,
    createdAt: FIXTURE.timestamp,
  };
  assert.equal("cwd" in stored.arguments ? stored.arguments.cwd : null, ".");

  const chunks: CommandProgressChunk[] = [];
  const progressSink: CommandProgressSink = {
    publish(chunk) {
      chunks.push(chunk);
    },
  };
  const result: Omit<ToolExecuteResult, "seq" | "replayed"> = {
    toolCallId: FIXTURE.uuid,
    commandId: FIXTURE.commandId,
    toolName: "command",
    targetPath: ".",
    status: "succeeded",
    postContentHash: null,
    error: null,
    command: null,
  };
  const terminal: ToolRunOutcome = {
    terminal: {
      type: "tool.finished",
      payload: {
        toolCallId: FIXTURE.uuid,
        commandId: FIXTURE.commandId,
        toolName: "command",
        proposalHash: FIXTURE.hash,
        targetPath: ".",
        postContentHash: null,
        result: null,
        read: null,
        patch: null,
        directorySync: "not_applicable",
        verification: "process_exit_observed",
        command: {
          cwd: ".",
          timeoutMs: 120_000,
          shell: "sh",
          exitCode: 0,
          signal: null,
          durationMs: 1,
          timeout: false,
          termination: "exited",
          stdout: { blob: null, totalBytes: 0, truncated: false },
          stderr: { blob: null, totalBytes: 0, truncated: false },
        },
      },
    },
    result,
  };
  const started: ToolBeginStarted = {
    status: "started",
    started: {
      toolCallId: FIXTURE.uuid,
      commandId: FIXTURE.commandId,
      toolName: "command",
      proposalHash: FIXTURE.hash,
      targetPath: ".",
      baseContentHash: null,
      plannedPostContentHash: null,
      preImageRef: null,
      tempFileName: null,
      raceDoctrine: RACE_DOCTRINE,
    },
    run: async (_signal, progress) => {
      progress?.publish({ channel: "stdout", chunkSeq: 0, message: "hi" });
      return terminal;
    },
  };
  const rejected: ToolBeginRejected = {
    status: "rejected",
    error: violetteError("STALE_BASE", "stale"),
    stage: "preflight",
    sideEffectPossible: false,
  };
  const results: ToolBeginResult[] = [started, rejected];
  assert.equal(results[1]?.status, "rejected");
  assert.equal(chunks.length, 0);
  void progressSink;
  void executeInput;
  void beginInput;
});
