import assert from "node:assert/strict";
import test from "node:test";
import {
  CANON_VERSION,
  CONTRACT_VERSION,
  CanonicalJsonError,
  JsonLineDecoder,
  admitCommand,
  applyRunEvent,
  applyToolEvent,
  assertWithinBudget,
  RACE_DOCTRINE,
  buildCommandEnvelope,
  buildEventDraft,
  canonicalJson,
  computeCanonRowHash,
  decodeCanonFrames,
  encodeCanonFrame,
  eventEnvelopeError,
  encodeRpcMessage,
  estimateTokensFromBytes,
  rpcErrorResponse,
  measurePrompt,
  normalizeProjectPath,
  sha256OfCanonicalJson,
  validateCommandEnvelope,
  validateEventEnvelope,
} from "@violette/contracts";

test("canonical JSON is key-ordered, whitespace-free, and stable", () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, "x"] }), '{"a":[true,null,"x"],"b":1}');
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  assert.equal(sha256OfCanonicalJson({ a: 1 }), sha256OfCanonicalJson({ a: 1 }));
});

test("canonical JSON rejects values that cannot be hashed deterministically", () => {
  for (const value of [Number.NaN, Infinity, 1.5, -0.5, undefined, 10n, () => 1]) {
    assert.throws(() => canonicalJson(value), CanonicalJsonError, String(value));
  }
  assert.throws(() => canonicalJson({ a: 1.5 }), CanonicalJsonError);
  assert.throws(() => canonicalJson([undefined]), CanonicalJsonError);
  assert.throws(() => canonicalJson(new Date()), CanonicalJsonError);
});

test("run lifecycle transitions are explicit", () => {
  assert.deepEqual(applyRunEvent("idle", "run.started"), { ok: true, next: "running" });
  assert.deepEqual(applyRunEvent("running", "run.blocked"), { ok: true, next: "blocked" });
  assert.deepEqual(applyRunEvent("blocked", "run.unblocked"), { ok: true, next: "running" });
  assert.deepEqual(applyRunEvent("running", "run.cancel_requested"), {
    ok: true,
    next: "cancelling",
  });
  assert.deepEqual(applyRunEvent("cancelling", "run.cancelled"), { ok: true, next: "cancelled" });

  const blockedComplete = applyRunEvent("blocked", "run.completed");
  assert.equal(blockedComplete.ok, false);
  if (!blockedComplete.ok) assert.equal(blockedComplete.code, "RUN_HAS_UNRESOLVED_OUTCOMES");

  for (const terminal of ["completed", "cancelled", "failed"] as const) {
    const rejected = applyRunEvent(terminal, "run.started");
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.code, "RUN_TERMINAL");
  }
});

test("tool proposal, approval, execution, and reconciliation transitions are explicit", () => {
  assert.deepEqual(applyToolEvent("proposed", "tool.approval_requested"), {
    ok: true,
    next: "awaiting_approval",
  });
  // TOOL-9: reads are approved by policy directly from `proposed`.
  assert.deepEqual(applyToolEvent("proposed", "tool.approved"), {
    ok: true,
    next: "approved",
  });
  assert.deepEqual(applyToolEvent("awaiting_approval", "tool.approved"), {
    ok: true,
    next: "approved",
  });
  assert.deepEqual(applyToolEvent("approved", "tool.started"), { ok: true, next: "executing" });
  assert.deepEqual(applyToolEvent("executing", "tool.finished"), { ok: true, next: "succeeded" });
  assert.deepEqual(applyToolEvent("approved", "tool.failed"), { ok: true, next: "failed" });
  // REC-1: a crashed read is aborted from executing.
  assert.deepEqual(applyToolEvent("executing", "tool.aborted"), { ok: true, next: "aborted" });
  assert.deepEqual(applyToolEvent("executing", "tool.outcome_unknown"), {
    ok: true,
    next: "outcome_unknown",
  });

  const missingResolution = applyToolEvent("outcome_unknown", "tool.reconciled");
  assert.equal(missingResolution.ok, false);
  if (!missingResolution.ok) assert.equal(missingResolution.code, "INVALID_PARAMS");

  assert.deepEqual(
    applyToolEvent("outcome_unknown", "tool.reconciled", { reconciliationResolution: "applied" }),
    { ok: true, next: "reconciled_applied" },
  );
  assert.deepEqual(
    applyToolEvent("outcome_unknown", "tool.reconciled", {
      reconciliationResolution: "not_applied",
    }),
    { ok: true, next: "reconciled_not_applied" },
  );
});

test("admission policy blocks mutating work but keeps reads and reconciliation available", () => {
  assert.equal(admitCommand({ commandType: "command.task.start", runState: "idle", unresolvedOutcomes: 0 }).ok, true);
  const noRun = admitCommand({ commandType: "command.run.cancel", runState: "idle", unresolvedOutcomes: 0 });
  assert.equal(noRun.ok, false);
  if (!noRun.ok) assert.equal(noRun.error.code, "RUN_NOT_FOUND");

  const blockedWrite = admitCommand({
    commandType: "command.tool.propose",
    runState: "blocked",
    unresolvedOutcomes: 1,
    toolName: "write",
  });
  assert.equal(blockedWrite.ok, false);
  if (!blockedWrite.ok) assert.equal(blockedWrite.error.code, "RUN_BLOCKED");

  assert.equal(
    admitCommand({
      commandType: "command.tool.propose",
      runState: "blocked",
      unresolvedOutcomes: 1,
      toolName: "read",
    }).ok,
    true,
  );
  assert.equal(
    admitCommand({ commandType: "command.tool.reconcile", runState: "blocked", unresolvedOutcomes: 1 }).ok,
    true,
  );
  assert.equal(
    admitCommand({ commandType: "command.run.cancel", runState: "blocked", unresolvedOutcomes: 1 }).ok,
    true,
  );

  const terminal = admitCommand({
    commandType: "command.tool.execute",
    runState: "cancelled",
    unresolvedOutcomes: 0,
    toolName: "read",
  });
  assert.equal(terminal.ok, false);
  if (!terminal.ok) assert.equal(terminal.error.code, "RUN_TERMINAL");

  // REC-14, erratum 2.0.1: reconciliation is admitted as a task-safety
  // operation while the task has unresolved outcomes, even when the owning run
  // is terminal and nothing later is active. It reopens no run; once the task
  // set is empty the terminal gate applies again.
  for (const terminalState of ["cancelled", "completed", "failed"] as const) {
    assert.equal(
      admitCommand({
        commandType: "command.tool.reconcile",
        runState: terminalState,
        unresolvedOutcomes: 1,
      }).ok,
      true,
      `reconcile must be admitted from terminal state ${terminalState}`,
    );
    const noLongerUnresolved = admitCommand({
      commandType: "command.tool.reconcile",
      runState: terminalState,
      unresolvedOutcomes: 0,
    });
    assert.equal(noLongerUnresolved.ok, false);
    if (!noLongerUnresolved.ok) assert.equal(noLongerUnresolved.error.code, "RUN_TERMINAL");
  }
  assert.equal(
    admitCommand({
      commandType: "command.tool.reconcile",
      runState: "idle",
      unresolvedOutcomes: 1,
    }).ok,
    true,
    "reconcile must be admitted when no run is active but the task is unresolved",
  );
  // The exception is reconciliation only: a terminal run still refuses reads,
  // proposals, approvals, execution, and task starts.
  for (const commandType of [
    "command.tool.propose",
    "command.tool.decide",
    "command.tool.execute",
    "command.task.start",
    "command.session.note",
  ] as const) {
    const refused = admitCommand({ commandType, runState: "cancelled", unresolvedOutcomes: 1, toolName: "read" });
    assert.equal(refused.ok, false, `${commandType} must stay refused from a terminal run`);
    if (!refused.ok) assert.equal(refused.error.code, "RUN_TERMINAL");
  }
});

test("token estimation is deterministic and advisory; bytes are enforced", () => {
  assert.equal(estimateTokensFromBytes(0), 0);
  assert.equal(estimateTokensFromBytes(1), 1);
  assert.equal(estimateTokensFromBytes(4), 1);
  assert.equal(estimateTokensFromBytes(5), 2);
  assert.deepEqual(measurePrompt("abcd"), { bytes: 4, estimatedTokens: 1 });
  assert.throws(
    () => assertWithinBudget(measurePrompt("x".repeat(10)), { maxPromptBytes: 5, maxEstimatedTokens: null }),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_BUDGET_EXCEEDED",
  );
  // CMP-13: a token cap is recorded, never enforced.
  assert.doesNotThrow(() =>
    assertWithinBudget(measurePrompt("abcdefgh"), {
      maxPromptBytes: 100,
      maxEstimatedTokens: 1,
    }),
  );
});

test("JSON-RPC newline framing handles partial frames, CRLF, errors, and caps", () => {
  const decoder = new JsonLineDecoder({ maxFrameBytes: 64 });
  const first = decoder.push('{"jsonrpc":"2.0","id":1,');
  assert.equal(first.length, 0, "no complete frame yet");
  const second = decoder.push(
    '"method":"violette/ping"}\r\n{"jsonrpc":"2.0","id":2,"method":"violette/ping"}\n',
  );
  assert.equal(second.length, 2, "partial frame completes, then the next frame decodes");
  assert.equal(second[0]?.kind, "message");
  assert.equal(second[1]?.kind, "message");

  const malformed = decoder.push("not json\n");
  assert.equal(malformed[0]?.kind, "error");
  if (malformed[0]?.kind === "error") assert.equal(malformed[0].error.code, "PARSE_ERROR");

  const oversized = decoder.push(`${"x".repeat(100)}\n{"jsonrpc":"2.0","id":3,"method":"violette/ping"}\n`);
  assert.equal(oversized[0]?.kind, "error");
  if (oversized[0]?.kind === "error") assert.equal(oversized[0].error.code, "FRAME_TOO_LARGE");
  assert.equal(oversized[1]?.kind, "message", "decoder remains usable");

  decoder.push('{"jsonrpc":"2.0","id":4');
  const end = decoder.end();
  assert.equal(end[0]?.kind, "error");
  if (end[0]?.kind === "error") assert.equal(end[0].error.code, "PARSE_ERROR");

  assert.throws(
    () =>
      encodeRpcMessage(
        { jsonrpc: "2.0", id: 1, method: "x", params: { huge: "y".repeat(200) } },
        64,
      ),
    (error: unknown) => (error as { code?: string }).code === "FRAME_TOO_LARGE",
  );
});

test("envelope validation enforces version, ids, and seq/canonRef equality", () => {
  const valid = {
    schemaVersion: CONTRACT_VERSION,
    eventId: "11111111-1111-4111-8111-111111111111",
    commandId: null,
    seq: 0,
    projectId: "project-1",
    taskId: "task-1",
    runId: "run-1",
    causationId: null,
    correlationId: null,
    timestamp: "2026-12-11T00:00:00.000Z",
    type: "user.message",
    canonRef: { branchId: "main", rowIndex: 0 },
    payload: { text: "hi", textHash: "a".repeat(64), bytes: 2 },
  };
  assert.deepEqual(validateEventEnvelope(valid), { ok: true, issues: [] });

  assert.equal(validateEventEnvelope({ ...valid, schemaVersion: "9.9.9" }).ok, false);
  assert.equal(validateEventEnvelope({ ...valid, seq: 2 }).ok, false);
  assert.equal(validateEventEnvelope({ ...valid, runId: null }).ok, false);
  assert.equal(
    validateEventEnvelope({ ...valid, canonRef: { branchId: "main", rowIndex: 1 } }).ok,
    false,
  );

  const oversized = {
    ...valid,
    payload: { text: "x".repeat(300 * 1024), textHash: "a".repeat(64), bytes: 300 * 1024 },
  };
  const oversizedResult = validateEventEnvelope(oversized);
  assert.equal(oversizedResult.ok, false);
  assert.equal(eventEnvelopeError(oversized, oversizedResult.issues).code, "EVENT_TOO_LARGE");
  const badVersion = { ...valid, schemaVersion: "9.9.9" };
  const badVersionResult = validateEventEnvelope(badVersion);
  assert.equal(
    eventEnvelopeError(badVersion, badVersionResult.issues).code,
    "SCHEMA_VERSION_UNSUPPORTED",
  );

  const command = buildCommandEnvelope({
    type: "command.task.start",
    payload: { objective: "work", message: "hello" },
    commandId: "22222222-2222-4222-8222-222222222222",
    projectId: "project-1",
    taskId: "task-1",
    runId: null,
    timestamp: "2026-12-11T00:00:00.000Z",
  });
  assert.equal(validateCommandEnvelope(command).ok, true);
  assert.equal(
    validateCommandEnvelope({ ...command, runId: null, type: "command.tool.execute" }).ok,
    false,
  );

  // JSON-RPC correlation id and the durable idempotency key are independent.
  const rpcId = 7;
  assert.notEqual(command.commandId, rpcId);
  const rpcError = rpcErrorResponse(rpcId, {
    code: "STALE_BASE",
    message: "file changed",
    retryable: false,
    details: { expected: "a".repeat(64) },
  });
  assert.equal(rpcError.id, rpcId);
  assert.equal((rpcError.error.data as { code?: string }).code, "STALE_BASE");

  assert.match(RACE_DOCTRINE, /not_atomic_cas/);
});

test("Canon frames are length-prefixed, digest-protected, and detect a torn final frame", () => {
  const draft = buildEventDraft({
    type: "user.message",
    payload: { text: "hi", textHash: "a".repeat(64), bytes: 2 },
    eventId: "11111111-1111-4111-8111-111111111111",
    projectId: "project-1",
    taskId: "task-1",
    runId: "run-1",
    timestamp: "2026-12-11T00:00:00.000Z",
  });
  const envelope = {
    ...draft,
    seq: 0,
    canonRef: { branchId: "main", rowIndex: 0 },
  };
  const rowHash = computeCanonRowHash(CANON_VERSION, "main", 0, null, envelope as never);
  const frame = encodeCanonFrame({
    canonVersion: CANON_VERSION,
    branchId: "main",
    rowIndex: 0,
    prevRowHash: null,
    rowHash,
    envelope: envelope as never,
  });
  const whole = Buffer.from(frame.text, "utf8");
  const decoded = decodeCanonFrames(whole, "main");
  assert.equal(decoded.failures.length, 0);
  assert.equal(decoded.rows.length, 1);
  assert.equal(decoded.validBytes, whole.length);

  // A torn append: everything except the last few bytes of the final frame.
  const torn = decodeCanonFrames(whole.subarray(0, whole.length - 9), "main");
  assert.equal(torn.rows.length, 0);
  assert.equal(torn.failures[0]?.kind, "incomplete_final_frame");
  assert.equal(torn.incompleteTailBytes > 0, true);

  // A complete frame with a flipped payload byte is fatal, not repairable.
  const tampered = Buffer.from(whole);
  const payloadIndex = tampered.indexOf(Buffer.from("\"hi\"", "utf8"));
  tampered[payloadIndex + 1] = "x".charCodeAt(0);
  const bad = decodeCanonFrames(tampered, "main");
  assert.equal(bad.failures[0]?.kind, "payload_digest_mismatch");
  assert.equal(bad.incompleteTailBytes, 0);
});

test("path normalization rejects traversal, absolute, drive-qualified, and control paths", () => {
  assert.equal(normalizeProjectPath("a\\b\\c.txt"), "a/b/c.txt");
  assert.equal(normalizeProjectPath("./a/./b"), "a/b");
  for (const bad of ["../a", "a/../../b", "/etc/passwd", "C:\\Windows\\x", "\\\\server\\share", "a\u0000b"]) {
    assert.throws(
      () => normalizeProjectPath(bad),
      (error: unknown) =>
        (error as { code?: string }).code === "PATH_ESCAPE" ||
        (error as { code?: string }).code === "INVALID_PARAMS",
      bad,
    );
  }
});
