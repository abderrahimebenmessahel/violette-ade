import { randomUUID } from "node:crypto";
import {
  RACE_DOCTRINE,
  buildEventDraft,
  computeSnapshotDigest,
  sha256Hex,
  type CanonSnapshot,
  type CompileRequest,
  type EventEnvelope,
  type EventPayloads,
  type EventType,
  type ToolOutcomeUnknownPayload,
  type UnresolvedSideEffect,
} from "@violette/contracts";

export const PROJECT_ID = "review-project";
export const TASK_ID = "review-task";
export const RUN_ID = "run-1";
export const TIMESTAMP = "2026-12-14T00:00:00.000Z";
export const COMPILE_ID = "11111111-1111-4111-8111-111111111111";

export function makeRow<T extends EventType>(
  seq: number,
  type: T,
  payload: EventPayloads[T],
  options: { taskId?: string | null; runId?: string | null; branchId?: string } = {},
): EventEnvelope {
  const draft = buildEventDraft<T>({
    type,
    payload,
    eventId: randomUUID(),
    projectId: PROJECT_ID,
    taskId: options.taskId === undefined ? TASK_ID : options.taskId,
    runId: options.runId === undefined ? RUN_ID : options.runId,
    timestamp: TIMESTAMP,
  });
  return {
    ...draft,
    seq,
    canonRef: { branchId: options.branchId ?? "main", rowIndex: seq },
  } as EventEnvelope;
}

export function runtimeStartedRow(seq: number): EventEnvelope {
  return makeRow(
    seq,
    "runtime.started",
    {
      runtimeId: randomUUID(),
      contractVersion: "2.0.0",
      platform: "linux",
      nodeVersion: "v22.24.0",
      pid: 1234,
    },
    { taskId: null, runId: null },
  );
}

export function runStartedRow(seq: number, objective = "review objective"): EventEnvelope {
  return makeRow(seq, "run.started", {
    objective,
    policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
  });
}

export function userMessageRow(seq: number, text = "make the requested change"): EventEnvelope {
  return makeRow(seq, "user.message", {
    text,
    textHash: sha256Hex(Buffer.from(text, "utf8")),
    bytes: Buffer.byteLength(text, "utf8"),
  });
}

export function sessionSummaryRow(seq: number, summary: string): EventEnvelope {
  return makeRow(seq, "session.summary_appended", {
    summary,
    summaryHash: sha256Hex(Buffer.from(summary, "utf8")),
    bytes: Buffer.byteLength(summary, "utf8"),
  });
}

export function commandReceivedRow(seq: number): EventEnvelope {
  return makeRow(seq, "command.received", {
    commandId: randomUUID(),
    commandType: "command.tool.propose",
    toolCallId: null,
  });
}

export function toolStartedRow(seq: number, toolCallId: string): EventEnvelope {
  return makeRow(seq, "tool.started", {
    toolCallId,
    commandId: randomUUID(),
    toolName: "write",
    proposalHash: sha256Hex(Buffer.from("proposal")),
    targetPath: "doc.txt",
    baseContentHash: sha256Hex(Buffer.from("base")),
    plannedPostContentHash: sha256Hex(Buffer.from("post")),
    preImageRef: sha256Hex(Buffer.from("pre")),
    tempFileName: ".violette-tmp-x",
    raceDoctrine: RACE_DOCTRINE,
  });
}

export function outcomeUnknownPayload(
  toolCallId = randomUUID(),
  options: { observedContentHash?: string | null } = {},
): ToolOutcomeUnknownPayload {
  return {
    toolCallId,
    commandId: randomUUID(),
    proposalHash: sha256Hex(Buffer.from("proposal")),
    reason: "crash_after_started",
    evidence: {
      targetPath: "doc.txt",
      baseContentHash: sha256Hex(Buffer.from("base")),
      plannedPostContentHash: sha256Hex(Buffer.from("post")),
      observedContentHash:
        options.observedContentHash === undefined
          ? null
          : options.observedContentHash,
      tempPresent: false,
      preImageRef: null,
    },
  };
}

export function outcomeUnknownRow(
  seq: number,
  payload: ToolOutcomeUnknownPayload,
  options: { taskId?: string | null } = {},
): EventEnvelope {
  return makeRow(seq, "tool.outcome_unknown", payload, options);
}

export function reconciledRow(
  seq: number,
  payload: ToolOutcomeUnknownPayload,
  options: { taskId?: string | null } = {},
): EventEnvelope {
  return makeRow(
    seq,
    "tool.reconciled",
    {
      toolCallId: payload.toolCallId,
      mode: "user_decision",
      resolution: "not_applied",
      evidence: payload.evidence,
      decidedBy: "user",
      decisionId: "decision-1",
    },
    options,
  );
}

export function snapshot(rows: readonly EventEnvelope[], branchId = "main"): CanonSnapshot {
  return {
    branchId,
    rows,
    verified: true,
    lastRowHash: sha256Hex(Buffer.from("head")),
    rowCount: rows.length,
    snapshotDigest: computeSnapshotDigest(rows),
  };
}

export function selection(
  rowIndices: readonly number[],
  overrides: Partial<CompileRequest["selection"]> = {},
): CompileRequest["selection"] {
  return {
    mode: "provided",
    rowIndices,
    sessionSummary: null,
    selectionHash: null,
    ...overrides,
  };
}

export function baseRequest(
  overrides: Partial<CompileRequest> = {},
): CompileRequest {
  return {
    compileId: COMPILE_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    runId: RUN_ID,
    canon: snapshot([]),
    userMessage: "next",
    budget: { maxPromptBytes: 1_000_000, maxEstimatedTokens: null },
    selection: selection([]),
    unresolvedSideEffects: [],
    ...overrides,
  };
}

export function unresolvedOf(payload: ToolOutcomeUnknownPayload, eventId: string): UnresolvedSideEffect {
  return {
    toolCallId: payload.toolCallId,
    unknownEventId: eventId,
    targetPath: payload.evidence.targetPath,
    baseContentHash: payload.evidence.baseContentHash,
    plannedPostContentHash: payload.evidence.plannedPostContentHash,
  };
}

export function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}
