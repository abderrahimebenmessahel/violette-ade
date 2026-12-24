import {
  RENDERABLE_EVENT_TYPES,
  computeSnapshotDigest,
  estimateTokensFromBytes,
  isSha256Hex,
  isSlugId,
  normalizeNewlines,
  violetteError,
  sha256Hex,
  utf8ByteLength,
  type CompilePort,
  type CompileProvenance,
  type CompileRequest,
  type CompileResult,
  type EventEnvelope,
  type OmittedRowProvenance,
  type RenderedRowProvenance,
  type SectionBytes,
  type ToolOutcomeUnknownPayload,
  type UnresolvedSideEffect,
} from "@violette/contracts";

/**
 * Compile packet format/provenance version. Keep this decoupled from the
 * run/global contract version: contract 2.1.0 does not change the Compile
 * packet format or its provenance version.
 */
const COMPILE_PACKET_VERSION = "2.0.0" as const;

/**
 * Pure, read-only Compile implementation (CMP-1..CMP-14).
 *
 * There is no filesystem, clock, randomness, network, Canon write, provider
 * call, or id generation in this module. Every input arrives in the request,
 * including the explicit `compileId` and the caller-attested snapshot.
 *
 * The byte budget is charged against the exact assembled prompt, including the
 * `SELECTED CANON ROWS (N, ...)` header and separators. Once a selected row
 * does not fit, the selector prefix stops and every remaining selected row is
 * omitted as `budget`; Compile never fails a request that has a valid trimmed
 * form (CMP-3).
 */
export class PureCompiler implements CompilePort {
  compile(request: CompileRequest): CompileResult {
    assertRequest(request);

    const rowsByIndex = new Map<number, EventEnvelope>();
    for (const [index, row] of request.canon.rows.entries()) {
      if (row.seq !== index) {
        throw violetteError("COMPILE_INVALID_REQUEST", "canon snapshot rows are not contiguous", {
          details: { expectedSeq: index, actualSeq: row.seq },
        });
      }
      if (row.canonRef.branchId !== request.canon.branchId) {
        throw violetteError(
          "COMPILE_UNVERIFIED_CANON",
          "a snapshot row belongs to a different Canon branch",
          {
            details: {
              rowIndex: index,
              rowBranchId: row.canonRef.branchId,
              snapshotBranchId: request.canon.branchId,
            },
          },
        );
      }
      if (row.canonRef.rowIndex !== index) {
        throw violetteError(
          "COMPILE_UNVERIFIED_CANON",
          "a snapshot row's canonRef.rowIndex does not match its position",
          {
            details: {
              expectedRowIndex: index,
              actualRowIndex: row.canonRef.rowIndex,
            },
          },
        );
      }
      rowsByIndex.set(index, row);
    }

    const unresolvedFromSnapshot = collectUnresolved(rowsByIndex, request.taskId);
    assertUnresolvedConsistency(unresolvedFromSnapshot, request.unresolvedSideEffects);

    const renderedRows: RenderedRowProvenance[] = [];
    const omittedRows: OmittedRowProvenance[] = [];
    const mandatoryRowIndices: number[] = [];

    const line = (text: string): string => normalizeNewlines(text);

    const headerSection = [
      `[violette compile-packet v${COMPILE_PACKET_VERSION}]`,
      `project_id: ${request.projectId}`,
      `task_id: ${request.taskId}`,
      `run_id: ${request.runId}`,
      `canon_branch: ${request.canon.branchId}`,
      `canon_rows: ${request.canon.rowCount}`,
      `canon_last_row_hash: ${request.canon.lastRowHash}`,
      `canon_snapshot_digest: ${request.canon.snapshotDigest}`,
      `selection_mode: ${request.selection.mode}`,
    ].join("\n");

    const unresolvedBlocks: string[] = [];
    for (const unresolved of unresolvedFromSnapshot) {
      const unknownRow = findRowByEventId(rowsByIndex, unresolved.unknownEventId);
      if (unknownRow === null) {
        throw violetteError(
          "COMPILE_UNRESOLVED_INVALID",
          "the unresolved event is missing from the snapshot",
          { details: { toolCallId: unresolved.toolCallId } },
        );
      }
      const payload = unknownRow.payload as ToolOutcomeUnknownPayload;
      const block = [
        `MANDATORY UNRESOLVED SIDE EFFECT: ${unresolved.toolCallId}`,
        `  target: ${payload.evidence.targetPath}`,
        `  base: ${payload.evidence.baseContentHash ?? "none"}`,
        `  planned_post: ${payload.evidence.plannedPostContentHash ?? "none"}`,
        `  observed: ${payload.evidence.observedContentHash ?? "none"}`,
        `  resolution: REQUIRED before further mutating tools`,
      ].join("\n");
      unresolvedBlocks.push(block);
      mandatoryRowIndices.push(unknownRow.seq);
      renderedRows.push({
        rowIndex: unknownRow.seq,
        seq: unknownRow.seq,
        type: unknownRow.type,
        bytes: utf8ByteLength(block),
      });
    }
    const unresolvedSection =
      unresolvedBlocks.length === 0
        ? ""
        : [
            `UNRESOLVED SIDE EFFECTS (${unresolvedBlocks.length}) — MANDATORY`,
            ...unresolvedBlocks,
          ].join("\n\n");

    const summarySection =
      request.selection.sessionSummary === null
        ? ""
        : `SESSION SUMMARY (provided by caller; not written to Canon):\n${line(request.selection.sessionSummary)}`;

    const intentRow = findActiveIntentRow(rowsByIndex, request.taskId);
    const intentSection =
      intentRow === null
        ? ""
        : `ACTIVE INTENT:\n${line(String((intentRow.payload as { objective?: unknown }).objective ?? ""))}`;
    if (intentRow !== null) {
      mandatoryRowIndices.push(intentRow.seq);
      renderedRows.push({
        rowIndex: intentRow.seq,
        seq: intentRow.seq,
        type: intentRow.type,
        bytes: utf8ByteLength(intentSection),
      });
    }

    const userSection = `CURRENT USER MESSAGE:\n${line(request.userMessage)}`;
    const footerSection = "[end of compile packet]";

    const assemble = (rowBlocks: readonly string[]): string => {
      const selectedSection =
        rowBlocks.length === 0
          ? ""
          : `SELECTED CANON ROWS (${rowBlocks.length}, in selector priority order):\n\n${rowBlocks.join("\n\n")}`;
      return [
        headerSection,
        unresolvedSection,
        summarySection,
        intentSection,
        selectedSection,
        userSection,
        footerSection,
      ]
        .filter((section) => section.length > 0)
        .join("\n\n");
    };

    const mandatoryPrompt = assemble([]);
    const mandatoryBytes = utf8ByteLength(mandatoryPrompt);
    if (mandatoryBytes > request.budget.maxPromptBytes) {
      throw violetteError(
        "COMPILE_BUDGET_EXCEEDED",
        "mandatory content (header, unresolved outcomes, summary, intent, user input) exceeds the byte budget",
        {
          details: {
            mandatoryBytes,
            maxPromptBytes: request.budget.maxPromptBytes,
            userMessageBytes: utf8ByteLength(request.userMessage),
          },
        },
      );
    }

    const alreadyRendered = new Set<number>(renderedRows.map((entry) => entry.rowIndex));
    const seenSelection = new Set<number>();
    const rowBlocks: string[] = [];
    let budgetExhausted = false;

    for (const selectedIndex of request.selection.rowIndices) {
      if (selectedIndex < 0 || !Number.isSafeInteger(selectedIndex)) {
        throw violetteError(
          "COMPILE_INVALID_REQUEST",
          "selection contains a non-integer row index",
          { details: { selectedIndex } },
        );
      }
      if (seenSelection.has(selectedIndex)) {
        omittedRows.push({ rowIndex: selectedIndex, reason: "duplicate_selection" });
        continue;
      }
      seenSelection.add(selectedIndex);

      // A mandatory row is rendered in its dedicated section. Selecting it
      // again is not an omission because provenance already says rendered.
      if (alreadyRendered.has(selectedIndex)) continue;

      const row = rowsByIndex.get(selectedIndex);
      if (row === undefined) {
        omittedRows.push({ rowIndex: selectedIndex, reason: "missing_from_snapshot" });
        continue;
      }
      if (!RENDERABLE_EVENT_TYPES.has(row.type)) {
        omittedRows.push({ rowIndex: selectedIndex, reason: "unsupported_type" });
        continue;
      }

      if (budgetExhausted) {
        omittedRows.push({ rowIndex: selectedIndex, reason: "budget" });
        continue;
      }

      const block = renderRow(row);
      const candidate = assemble([...rowBlocks, block]);
      if (utf8ByteLength(candidate) > request.budget.maxPromptBytes) {
        budgetExhausted = true;
        omittedRows.push({ rowIndex: selectedIndex, reason: "budget" });
        continue;
      }

      rowBlocks.push(block);
      alreadyRendered.add(selectedIndex);
      renderedRows.push({
        rowIndex: row.seq,
        seq: row.seq,
        type: row.type,
        bytes: utf8ByteLength(block),
      });
    }

    const prompt = assemble(rowBlocks);
    const promptBytes = utf8ByteLength(prompt);
    if (promptBytes > request.budget.maxPromptBytes) {
      // The loop measured this exact assembly. A violation here means the
      // assembler disagrees with its own measurement; fail rather than ship an
      // over-budget packet.
      throw violetteError("COMPILE_BUDGET_EXCEEDED", "assembled prompt exceeds the byte budget", {
        details: { promptBytes, maxPromptBytes: request.budget.maxPromptBytes },
      });
    }
    const estimatedTokens = estimateTokensFromBytes(promptBytes);

    const selectedSection =
      rowBlocks.length === 0
        ? ""
        : `SELECTED CANON ROWS (${rowBlocks.length}, in selector priority order):\n\n${rowBlocks.join("\n\n")}`;
    const sectionBytes: SectionBytes[] = [
      { section: "header", bytes: utf8ByteLength(headerSection) },
      { section: "unresolved_side_effects", bytes: utf8ByteLength(unresolvedSection) },
      { section: "session_summary", bytes: utf8ByteLength(summarySection) },
      { section: "active_intent", bytes: utf8ByteLength(intentSection) },
      { section: "selected_rows", bytes: utf8ByteLength(selectedSection) },
      { section: "user_message", bytes: utf8ByteLength(userSection) },
      { section: "footer", bytes: utf8ByteLength(footerSection) },
    ].filter((entry): entry is SectionBytes => entry.bytes > 0);

    mandatoryRowIndices.sort((a, b) => a - b);

    const provenance: CompileProvenance = {
      contractVersion: COMPILE_PACKET_VERSION,
      compileId: request.compileId,
      canonBranchId: request.canon.branchId,
      canonRowCount: request.canon.rowCount,
      canonLastRowHash: request.canon.lastRowHash,
      canonSnapshotDigest: request.canon.snapshotDigest,
      selectionMode: request.selection.mode,
      selectionHash: request.selection.selectionHash,
      sectionBytes,
      renderedRows,
      omittedRows,
      mandatoryRowIndices,
      unresolvedToolCallIds: unresolvedFromSnapshot.map((entry) => entry.toolCallId),
      budget: request.budget,
      promptBytes,
      estimatedTokens,
      deterministicAssembly: true,
      selectionDeterministic: false,
    };

    return {
      prompt,
      promptBytes,
      estimatedTokens,
      resultHash: sha256Hex(Buffer.from(prompt, "utf8")),
      provenance,
    };
  }
}

function assertRequest(request: CompileRequest): void {
  if (typeof request !== "object" || request === null) {
    throw violetteError("COMPILE_INVALID_REQUEST", "Compile requires a request object");
  }
  if (request.canon === undefined || request.canon === null) {
    throw violetteError("COMPILE_INVALID_REQUEST", "Compile requires a Canon snapshot");
  }
  if (request.canon.verified !== true) {
    throw violetteError("COMPILE_UNVERIFIED_CANON", "Compile requires a verified Canon snapshot");
  }
  if (!Array.isArray(request.canon.rows)) {
    throw violetteError("COMPILE_INVALID_REQUEST", "canon.rows must be an array");
  }
  if (request.canon.rowCount !== request.canon.rows.length) {
    throw violetteError("COMPILE_INVALID_REQUEST", "canon.rowCount does not match rows.length");
  }
  const digest = computeSnapshotDigest(request.canon.rows);
  if (digest !== request.canon.snapshotDigest) {
    throw violetteError(
      "COMPILE_UNVERIFIED_CANON",
      "the snapshot rows do not match the attested snapshotDigest",
      { details: { expected: request.canon.snapshotDigest, observed: digest } },
    );
  }
  if (typeof request.compileId !== "string" || request.compileId.length === 0) {
    throw violetteError("COMPILE_INVALID_REQUEST", "compileId is required and must be non-empty");
  }
  if (!isSlugId(request.projectId) || !isSlugId(request.taskId)) {
    throw violetteError("COMPILE_INVALID_REQUEST", "projectId and taskId must be slugs");
  }
  if (!isSlugId(request.runId)) {
    throw violetteError("COMPILE_INVALID_REQUEST", "runId must be a slug");
  }
  if (!isSlugId(request.canon.branchId)) {
    throw violetteError("COMPILE_INVALID_REQUEST", "canon.branchId must be a slug");
  }
  if (!isSha256Hex(request.canon.lastRowHash)) {
    throw violetteError("COMPILE_INVALID_REQUEST", "canon.lastRowHash must be sha256 hex");
  }
  if (
    request.budget === undefined ||
    request.budget === null ||
    !Number.isSafeInteger(request.budget.maxPromptBytes) ||
    request.budget.maxPromptBytes < 1
  ) {
    throw violetteError("COMPILE_INVALID_REQUEST", "maxPromptBytes must be a positive integer");
  }
  if (
    request.budget.maxEstimatedTokens !== null &&
    (!Number.isSafeInteger(request.budget.maxEstimatedTokens) ||
      request.budget.maxEstimatedTokens < 0)
  ) {
    throw violetteError(
      "COMPILE_INVALID_REQUEST",
      "maxEstimatedTokens must be a non-negative integer or null",
    );
  }
  if (typeof request.userMessage !== "string" || request.userMessage.length === 0) {
    throw violetteError("COMPILE_INVALID_REQUEST", "userMessage must be non-empty");
  }
  if (request.selection === undefined || request.selection === null) {
    throw violetteError("COMPILE_INVALID_REQUEST", "selection is required");
  }
  if (
    request.selection.mode !== "provided" &&
    request.selection.mode !== "scripted" &&
    request.selection.mode !== "model"
  ) {
    throw violetteError("COMPILE_INVALID_REQUEST", "selection.mode is not recognized");
  }
  if (!Array.isArray(request.selection.rowIndices)) {
    throw violetteError("COMPILE_INVALID_REQUEST", "selection.rowIndices must be an array");
  }
  if (
    request.selection.sessionSummary !== null &&
    typeof request.selection.sessionSummary !== "string"
  ) {
    throw violetteError("COMPILE_INVALID_REQUEST", "selection.sessionSummary must be a string or null");
  }
  if (
    request.selection.selectionHash !== null &&
    !isSha256Hex(request.selection.selectionHash)
  ) {
    throw violetteError("COMPILE_INVALID_REQUEST", "selection.selectionHash must be sha256 or null");
  }
  if (!Array.isArray(request.unresolvedSideEffects)) {
    throw violetteError("COMPILE_INVALID_REQUEST", "unresolvedSideEffects must be an array");
  }
}

function collectUnresolved(
  rowsByIndex: Map<number, EventEnvelope>,
  taskId: string,
): UnresolvedSideEffect[] {
  const reconciled = new Set<string>();
  const unknown: Array<{ row: EventEnvelope; payload: ToolOutcomeUnknownPayload }> = [];
  for (const row of rowsByIndex.values()) {
    if (row.taskId !== taskId) continue;
    if (row.type === "tool.outcome_unknown") {
      unknown.push({ row, payload: row.payload as ToolOutcomeUnknownPayload });
    } else if (row.type === "tool.reconciled") {
      reconciled.add((row.payload as { toolCallId: string }).toolCallId);
    }
  }
  const result: UnresolvedSideEffect[] = [];
  for (const entry of unknown) {
    if (reconciled.has(entry.payload.toolCallId)) continue;
    result.push({
      toolCallId: entry.payload.toolCallId,
      unknownEventId: entry.row.eventId,
      targetPath: entry.payload.evidence.targetPath,
      baseContentHash: entry.payload.evidence.baseContentHash,
      plannedPostContentHash: entry.payload.evidence.plannedPostContentHash,
    });
  }
  return result;
}

function assertUnresolvedConsistency(
  fromSnapshot: UnresolvedSideEffect[],
  supplied: readonly UnresolvedSideEffect[],
): void {
  const suppliedIds = new Set<string>();
  for (const entry of supplied) {
    if (suppliedIds.has(entry.toolCallId)) {
      throw violetteError(
        "COMPILE_UNRESOLVED_INVALID",
        `unresolved outcome ${entry.toolCallId} is supplied more than once`,
        { details: { toolCallId: entry.toolCallId } },
      );
    }
    suppliedIds.add(entry.toolCallId);
  }

  const snapshotIds = new Set(fromSnapshot.map((entry) => entry.toolCallId));

  for (const expected of fromSnapshot) {
    if (!suppliedIds.has(expected.toolCallId)) {
      throw violetteError(
        "COMPILE_UNRESOLVED_MISSING",
        `unresolved outcome ${expected.toolCallId} is missing from the Compile request`,
        { details: { toolCallId: expected.toolCallId } },
      );
    }
    const match = supplied.find((candidate) => candidate.toolCallId === expected.toolCallId);
    if (
      match === undefined ||
      match.unknownEventId !== expected.unknownEventId ||
      match.targetPath !== expected.targetPath ||
      match.baseContentHash !== expected.baseContentHash ||
      match.plannedPostContentHash !== expected.plannedPostContentHash
    ) {
      throw violetteError(
        "COMPILE_UNRESOLVED_INVALID",
        `unresolved outcome ${expected.toolCallId} does not match its Canon event`,
        { details: { toolCallId: expected.toolCallId } },
      );
    }
  }

  for (const entry of supplied) {
    if (!snapshotIds.has(entry.toolCallId)) {
      throw violetteError(
        "COMPILE_UNRESOLVED_INVALID",
        `Compile request reports unresolved outcome ${entry.toolCallId} that is not unresolved in the snapshot`,
        { details: { toolCallId: entry.toolCallId } },
      );
    }
  }
}

function findRowByEventId(
  rowsByIndex: Map<number, EventEnvelope>,
  eventId: string,
): EventEnvelope | null {
  for (const row of rowsByIndex.values()) {
    if (row.eventId === eventId) return row;
  }
  return null;
}

function findActiveIntentRow(
  rowsByIndex: Map<number, EventEnvelope>,
  taskId: string,
): EventEnvelope | null {
  let found: EventEnvelope | null = null;
  for (const row of rowsByIndex.values()) {
    if (row.type === "run.started" && row.taskId === taskId) found = row;
  }
  return found;
}

function renderRow(row: EventEnvelope): string {
  const prefix = `#${row.seq} `;
  switch (row.type) {
    case "user.message":
      return `${prefix}USER: ${normalizeNewlines((row.payload as { text: string }).text)}`;
    case "provider.message_completed":
      return `${prefix}ASSISTANT: ${normalizeNewlines((row.payload as { text: string }).text)}`;
    case "session.summary_appended":
      return `${prefix}SESSION SUMMARY: ${normalizeNewlines((row.payload as { summary: string }).summary)}`;
    case "run.started":
      return `${prefix}RUN STARTED: ${normalizeNewlines((row.payload as { objective: string }).objective)}`;
    case "run.blocked":
      return `${prefix}RUN BLOCKED: unresolved side effects`;
    case "run.unblocked":
      return `${prefix}RUN UNBLOCKED`;
    case "run.cancelled":
      return `${prefix}RUN CANCELLED`;
    case "run.completed":
      return `${prefix}RUN COMPLETED`;
    case "run.failed":
      return `${prefix}RUN FAILED: ${(row.payload as { error: { code: string } }).error.code}`;
    case "tool.proposed": {
      const payload = row.payload as { toolName: string; targetPath: string };
      return `${prefix}TOOL PROPOSED: ${payload.toolName} ${payload.targetPath}`;
    }
    case "tool.approved":
      return `${prefix}TOOL APPROVED`;
    case "tool.denied":
      return `${prefix}TOOL DENIED`;
    case "tool.cancelled":
      return `${prefix}TOOL CANCELLED`;
    case "tool.aborted":
      return `${prefix}TOOL ABORTED (${(row.payload as { reason: string }).reason})`;
    case "tool.started": {
      const payload = row.payload as { toolName: string; targetPath: string };
      return `${prefix}TOOL STARTED: ${payload.toolName} ${payload.targetPath}`;
    }
    case "tool.finished":
      return `${prefix}TOOL FINISHED: ${row.payload.toolName} ${row.payload.targetPath} post=${shortHash(row.payload.postContentHash)}`;
    case "tool.failed":
      return `${prefix}TOOL FAILED: ${row.payload.toolName} ${row.payload.error.code}`;
    case "tool.outcome_unknown": {
      const payload = row.payload as ToolOutcomeUnknownPayload;
      return `${prefix}TOOL OUTCOME UNKNOWN: ${payload.evidence.targetPath} (resolution required)`;
    }
    case "tool.reconciled": {
      const payload = row.payload as { resolution: string; mode: string };
      return `${prefix}TOOL RECONCILED: ${payload.resolution} via ${payload.mode}`;
    }
    case "tool.result_projected": {
      const payload = row.payload as { toolName: string; status: string; truncated: boolean };
      return `${prefix}TOOL RESULT: ${payload.toolName} ${payload.status}${payload.truncated ? " (truncated)" : ""}`;
    }
    default:
      return `${prefix}${row.type}`;
  }
}

function shortHash(hash: string | null): string {
  return hash === null ? "none" : hash.slice(0, 12);
}
