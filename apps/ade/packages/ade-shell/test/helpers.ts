import type {
  CommandEnvelope,
  EventEnvelope,
  EventPayloads,
  EventType,
  StreamFrame,
} from "../src/common/contracts";
import { CONTRACT_VERSION } from "../src/common/contracts";

export function makeEvent<T extends EventType>(
  type: T,
  payload: EventPayloads[T],
  overrides: {
    seq: number;
    runId?: string | null;
    taskId?: string | null;
    projectId?: string;
    eventId?: string;
    timestamp?: string;
    commandId?: string | null;
  },
): EventEnvelope {
  const event = {
    schemaVersion: CONTRACT_VERSION,
    eventId: overrides.eventId ?? `event-${overrides.seq}`,
    commandId: overrides.commandId ?? null,
    seq: overrides.seq,
    projectId: overrides.projectId ?? "project",
    taskId:
      overrides.taskId !== undefined
        ? overrides.taskId
        : type.startsWith("runtime.")
          ? null
          : "main",
    runId: overrides.runId ?? null,
    causationId: null,
    correlationId: null,
    timestamp: overrides.timestamp ?? "2026-12-14T10:00:00.000Z",
    canonRef: { branchId: "main", rowIndex: overrides.seq },
    type,
    payload,
  };
  return event as unknown as EventEnvelope;
}

export function makeCommand<T extends CommandEnvelope["type"]>(
  type: T,
  payload: CommandEnvelope<T>["payload"],
  overrides: { taskId?: string; projectId?: string; runId?: string | null },
): CommandEnvelope {
  return {
    schemaVersion: CONTRACT_VERSION,
    commandId: `command-${Math.random().toString(16).slice(2)}`,
    eventId: null,
    seq: null,
    projectId: overrides.projectId ?? "project",
    taskId: overrides.taskId ?? "main",
    runId: overrides.runId ?? null,
    causationId: null,
    correlationId: null,
    timestamp: "2026-12-14T10:00:00.000Z",
    canonRef: null,
    type,
    payload,
  } as CommandEnvelope;
}

export function streamFrame(
  text: string,
  overrides: { frameSeq: number; runId?: string; taskId?: string; projectId?: string },
): StreamFrame {
  return {
    schemaVersion: CONTRACT_VERSION,
    frameId: `frame-${overrides.frameSeq}`,
    streamId: "stream",
    frameSeq: overrides.frameSeq,
    projectId: overrides.projectId ?? "project",
    taskId: overrides.taskId ?? "main",
    runId: overrides.runId ?? "run-1",
    timestamp: "2026-12-14T10:00:00.000Z",
    type: "provider.delta",
    durable: false,
    payload: { text },
  };
}

export const policy = {
  approvalMode: "mutations_only" as const,
  maxOutputBytes: 65536,
  maxToolIterations: 8,
};

export function runStarted(seq: number, runId: string, objective = "Test run"): EventEnvelope {
  return makeEvent("run.started", { objective, policy }, { seq, runId });
}

export function toolProposed(
  seq: number,
  runId: string,
  toolCallId = "tool-1",
  baseContentHash: string | null = "a".repeat(64),
): EventEnvelope {
  return makeEvent(
    "tool.proposed",
    {
      toolCallId,
      providerToolCallId: "provider-tool-1",
      origin: "provider",
      toolName: "write",
      proposalHash: "b".repeat(64),
      proposalRef: "proposal-1",
      targetPath: "src/greeter.ts",
      baseContentHash,
      argumentsBytes: 42,
    },
    { seq, runId },
  );
}

export function approvalRequested(
  seq: number,
  runId: string,
  toolCallId = "tool-1",
): EventEnvelope {
  return makeEvent(
    "tool.approval_requested",
    {
      toolCallId,
      proposalHash: "b".repeat(64),
      summary: "Replace src/greeter.ts",
      expiresAt: null,
    },
    { seq, runId },
  );
}
