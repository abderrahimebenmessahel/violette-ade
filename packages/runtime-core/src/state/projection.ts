import {
  applyRunEvent,
  applyToolEvent,
  isSupportedContractVersion,
  isTerminalRunState,
  violetteError,
  type CommandType,
  type ContractVersion,
  type EventEnvelope,
  type EventType,
  type VioletteError,
  type RunPolicy,
  type RunState,
  type ToolName,
  type ToolStartedPayload,
  type ToolState,
} from "@violette/contracts";

export interface CommandOutcomeRecord {
  commandId: string;
  commandType: CommandType;
  toolCallId: string | null;
  state: "in_progress" | "completed";
  outcome: "succeeded" | "failed" | "unknown" | null;
  result: unknown;
  error: VioletteError | null;
  /** Durable seq of the receipt; null while only reserved in memory. */
  receivedSeq: number | null;
}

export interface RunRecord {
  runId: string;
  state: RunState;
  /** Run-scoped contract version, stamped on the durable `run.started` row. */
  contractVersion: ContractVersion;
  policy: RunPolicy;
  unresolved: Set<string>;
  reconciledSinceBlock: string[];
  cancelRequested: boolean;
  turnsCompleted: number;
  /** An in-flight provider turn belongs to this run only. */
  turn: TurnHandle | null;
  lastTerminalStage: "provider" | "approval" | "idle" | "tool";
}

/** In-memory handle for one in-flight provider stream. Never durable. */
export interface TurnHandle {
  runId: string;
  controller: AbortController;
  requestHash: string;
  done: Promise<void>;
  resolveDone: () => void;
  abortedEmitted: boolean;
  framesEmitted: number;
}

export interface ToolRecord {
  toolCallId: string;
  providerToolCallId: string | null;
  origin: "provider" | "host";
  runId: string;
  toolName: ToolName;
  proposalHash: string;
  proposalRef: string;
  targetPath: string;
  baseContentHash: string | null;
  state: ToolState;
  seq: number;
  commandId: string | null;
  started: ToolStartedPayload | null;
  postContentHash: string | null;
  unknownEventId: string | null;
  approvalId: string | null;
}

export interface UnresolvedEntry {
  toolCallId: string;
  unknownEventId: string;
  targetPath: string;
  baseContentHash: string | null;
  plannedPostContentHash: string | null;
}

export interface ReconstructableProposal {
  toolCallId: string;
  proposalHash: string;
  proposalRef: string;
  toolName: ToolName;
  targetPath: string;
  state: ToolState;
  seq: number;
  replayed: true;
}

/**
 * Durable-state projection for one task event stream.
 *
 * Every field is rebuilt from Canon rows; nothing here is a second source of
 * truth. Live command handling mutates the projection only after the event
 * append succeeded (or after replaying an event some other component
 * appended), so a crash leaves the durable log as the authority.
 */
export class RuntimeProjection {
  readonly runs = new Map<string, RunRecord>();
  readonly tools = new Map<string, ToolRecord>();
  readonly ledger = new Map<string, CommandOutcomeRecord>();
  /** Unresolved MUTATING outcomes are task-scoped (RUN-14 / F14). */
  readonly taskUnresolved = new Map<string, UnresolvedEntry>();
  readonly events: EventEnvelope[] = [];

  activeRunId: string | null = null;
  lastSeq = -1;
  turnsCompleted = 0;

  activeRun(): RunRecord | null {
    return this.activeRunId === null ? null : (this.runs.get(this.activeRunId) ?? null);
  }

  runState(): RunState {
    return this.activeRun()?.state ?? "idle";
  }

  activeRunIdOrNull(): string | null {
    return this.activeRun()?.runId ?? null;
  }

  toolState(toolCallId: string): ToolState | null {
    return this.tools.get(toolCallId)?.state ?? null;
  }

  unresolvedToolCallIds(): string[] {
    return [...this.taskUnresolved.keys()];
  }

  outstandingTool(runId: string): ToolRecord | null {
    for (const tool of this.tools.values()) {
      if (
        tool.runId === runId &&
        (tool.state === "awaiting_approval" ||
          tool.state === "approved" ||
          tool.state === "executing")
      ) {
        return tool;
      }
    }
    return null;
  }

  /** Applies one durable event. Throws CANON_INTEGRITY on an impossible transition. */
  apply(event: EventEnvelope): void {
    if (event.seq !== this.lastSeq + 1) {
      throw violetteError("CANON_INTEGRITY", "event sequence is not contiguous", {
        details: { expectedSeq: this.lastSeq + 1, receivedSeq: event.seq },
      });
    }
    if (event.canonRef.rowIndex !== event.seq) {
      throw violetteError("CANON_INTEGRITY", "canonRef.rowIndex does not equal seq", {
        details: { seq: event.seq, rowIndex: event.canonRef.rowIndex },
      });
    }

    this.events.push(event);
    this.lastSeq = event.seq;

    switch (event.type) {
      case "command.received": {
        const existing = this.ledger.get(event.payload.commandId);
        if (existing !== undefined && existing.receivedSeq !== null) {
          throw violetteError("CANON_INTEGRITY", "duplicate command.received", {
            details: { commandId: event.payload.commandId, seq: event.seq },
          });
        }
        // The handler reserves the in-memory entry before appending the
        // receipt; this apply adopts the durable row into that reservation.
        this.ledger.set(event.payload.commandId, {
          commandId: event.payload.commandId,
          commandType: event.payload.commandType as CommandType,
          toolCallId: event.payload.toolCallId,
          state: existing?.state ?? "in_progress",
          outcome: existing?.outcome ?? null,
          result: existing?.result ?? null,
          error: existing?.error ?? null,
          receivedSeq: event.seq,
        });
        return;
      }
      case "command.completed": {
        const existing = this.ledger.get(event.payload.commandId);
        if (existing !== undefined) {
          // A retained-history replay can begin after the receipt; a missing
          // entry is tolerated, a duplicate completion is not.
          if (existing.state === "completed") {
            throw violetteError("CANON_INTEGRITY", "duplicate command.completed", {
              details: { commandId: event.payload.commandId, seq: event.seq },
            });
          }
          existing.state = "completed";
          existing.outcome = event.payload.outcome;
        }
        return;
      }
      case "run.started": {
        if (event.runId === null) {
          throw violetteError("CANON_INTEGRITY", "run.started requires a runId", {
            details: { seq: event.seq },
          });
        }
        if (this.runs.has(event.runId)) {
          throw violetteError("CANON_INTEGRITY", "duplicate run.started for one runId", {
            details: { runId: event.runId, seq: event.seq },
          });
        }
        if (!isSupportedContractVersion(event.schemaVersion)) {
          throw violetteError("CANON_INTEGRITY", "run.started carries an unsupported contract version", {
            details: { runId: event.runId, schemaVersion: event.schemaVersion, seq: event.seq },
          });
        }
        this.runs.set(event.runId, {
          runId: event.runId,
          state: "running",
          contractVersion: event.schemaVersion,
          policy: event.payload.policy,
          unresolved: new Set<string>(),
          reconciledSinceBlock: [],
          cancelRequested: false,
          turnsCompleted: 0,
          turn: null,
          lastTerminalStage: "idle",
        });
        this.activeRunId = event.runId;
        return;
      }
      case "run.blocked":
      case "run.unblocked":
      case "run.cancel_requested":
      case "run.cancelled":
      case "run.completed":
      case "run.failed": {
        if (event.runId === null) {
          throw violetteError("CANON_INTEGRITY", "run event requires a runId", {
            details: { type: event.type, seq: event.seq },
          });
        }
        const record = this.runs.get(event.runId);
        if (record === undefined) {
          throw violetteError("CANON_INTEGRITY", "run event references an unknown run", {
            details: { runId: event.runId, type: event.type, seq: event.seq },
          });
        }
        const result = applyRunEvent(record.state, event.type);
        if (!result.ok) {
          throw violetteError("CANON_INTEGRITY", `illegal run transition during replay: ${result.message}`, {
            details: { runId: event.runId, code: result.code, seq: event.seq },
          });
        }
        record.state = result.next;
        if (event.type === "run.cancel_requested") record.cancelRequested = true;
        if (event.type === "run.blocked") record.reconciledSinceBlock = [];
        if (event.type === "run.unblocked") {
          record.reconciledSinceBlock = [...event.payload.reconciledToolCallIds];
        }
        if (event.type === "run.cancelled") record.lastTerminalStage = event.payload.stage;
        return;
      }
      case "provider.message_completed": {
        if (event.runId !== null) {
          const record = this.runs.get(event.runId);
          if (record !== undefined) {
            record.turnsCompleted += 1;
            this.turnsCompleted += 1;
          }
        }
        return;
      }
      case "session.summary_appended":
      case "user.message":
      case "provider.started":
      case "provider.aborted":
      case "provider.failed":
      case "runtime.started":
      case "runtime.restarted":
      case "canon.repaired":
      case "canon.lease_broken":
      case "tool.result_projected":
        return;
      case "tool.proposed": {
        if (event.runId === null) {
          throw violetteError("CANON_INTEGRITY", "tool.proposed requires a runId", {
            details: { seq: event.seq },
          });
        }
        if (this.tools.has(event.payload.toolCallId)) {
          throw violetteError("CANON_INTEGRITY", "duplicate tool.proposed", {
            details: { toolCallId: event.payload.toolCallId, seq: event.seq },
          });
        }
        this.tools.set(event.payload.toolCallId, {
          toolCallId: event.payload.toolCallId,
          providerToolCallId: event.payload.providerToolCallId,
          origin: event.payload.origin,
          runId: event.runId,
          toolName: event.payload.toolName,
          proposalHash: event.payload.proposalHash,
          proposalRef: event.payload.proposalRef,
          targetPath: event.payload.targetPath,
          baseContentHash: event.payload.baseContentHash,
          state: "proposed",
          seq: event.seq,
          commandId: null,
          started: null,
          postContentHash: null,
          unknownEventId: null,
          approvalId: null,
        });
        return;
      }
      case "tool.approval_requested":
      case "tool.approved":
      case "tool.denied":
      case "tool.cancelled":
      case "tool.aborted":
      case "tool.started":
      case "tool.finished":
      case "tool.failed":
      case "tool.outcome_unknown":
      case "tool.reconciled": {
        const tool = this.tools.get(event.payload.toolCallId);
        if (tool === undefined) {
          throw violetteError("CANON_INTEGRITY", "tool event references an unknown tool", {
            details: { toolCallId: event.payload.toolCallId, type: event.type, seq: event.seq },
          });
        }
        if (event.type === "tool.approved") tool.approvalId = event.payload.approvalId;
        if (event.type === "tool.started") {
          tool.started = event.payload;
          tool.commandId = event.payload.commandId;
        }
        if (event.type === "tool.finished") tool.postContentHash = event.payload.postContentHash;
        if (event.type === "tool.outcome_unknown") tool.unknownEventId = event.eventId;

        const resolution =
          event.type === "tool.reconciled" ? event.payload.resolution : undefined;
        const result = applyToolEvent(
          tool.state,
          event.type,
          resolution === undefined ? undefined : { reconciliationResolution: resolution },
        );
        if (!result.ok) {
          throw violetteError("CANON_INTEGRITY", `illegal tool transition during replay: ${result.message}`, {
            details: { toolCallId: tool.toolCallId, code: result.code, seq: event.seq },
          });
        }
        tool.state = result.next;
        tool.seq = event.seq;

        if (event.type === "tool.outcome_unknown") {
          this.taskUnresolved.set(event.payload.toolCallId, {
            toolCallId: event.payload.toolCallId,
            unknownEventId: event.eventId,
            targetPath: event.payload.evidence.targetPath,
            baseContentHash: event.payload.evidence.baseContentHash,
            plannedPostContentHash: event.payload.evidence.plannedPostContentHash,
          });
          if (event.runId !== null) {
            this.runs.get(event.runId)?.unresolved.add(event.payload.toolCallId);
          }
        }
        if (event.type === "tool.reconciled") {
          this.taskUnresolved.delete(event.payload.toolCallId);
          if (event.runId !== null) {
            const record = this.runs.get(event.runId);
            record?.unresolved.delete(event.payload.toolCallId);
            record?.reconciledSinceBlock.push(event.payload.toolCallId);
          }
          if (event.payload.resolution === "applied") {
            tool.postContentHash = event.payload.evidence.observedContentHash;
          }
        }
        return;
      }
      default:
        return;
    }
  }

  /** A durable command result, either recorded live or reconstructed from events. */
  recorded(commandId: string): unknown | null {
    const entry = this.ledger.get(commandId);
    if (entry === undefined || entry.state !== "completed") return null;
    if (entry.result !== null) return entry.result;
    return reconstructFromEvents(this, commandId);
  }

  isTerminalRun(runId: string | null): boolean {
    if (runId === null) return false;
    const record = this.runs.get(runId);
    return record !== undefined && isTerminalRunState(record.state);
  }
}

/**
 * Reconstructs a command result from durable events after a restart. This is
 * the fallback that keeps duplicate deliveries idempotent without re-running
 * a side effect (TRANS-9).
 */
export function reconstructFromEvents(
  projection: RuntimeProjection,
  commandId: string,
): unknown | null {
  for (const event of projection.events) {
    if (event.commandId !== commandId) continue;
    switch (event.type) {
      case "run.started":
        return { runId: event.runId, seq: event.seq, replayed: true };
      case "tool.proposed":
        return {
          toolCallId: event.payload.toolCallId,
          proposalHash: event.payload.proposalHash,
          proposalRef: event.payload.proposalRef,
          toolName: event.payload.toolName,
          targetPath: event.payload.targetPath,
          state: projection.tools.get(event.payload.toolCallId)?.state ?? "awaiting_approval",
          seq: event.seq,
          replayed: true,
        } satisfies ReconstructableProposal;
      case "tool.approved":
      case "tool.denied": {
        const tool = projection.tools.get(event.payload.toolCallId);
        return {
          toolCallId: event.payload.toolCallId,
          proposalHash: event.payload.proposalHash,
          state: tool?.state ?? (event.type === "tool.approved" ? "approved" : "denied"),
          seq: event.seq,
          replayed: true,
        };
      }
      case "tool.finished":
        return {
          toolCallId: event.payload.toolCallId,
          commandId: event.payload.commandId,
          toolName: event.payload.toolName,
          targetPath: event.payload.targetPath,
          status: "succeeded",
          postContentHash: event.payload.postContentHash,
          error: null,
          ...(event.payload.command === undefined ? {} : { command: event.payload.command }),
          seq: event.seq,
          replayed: true,
        };
      case "tool.failed": {
        const tool = projection.tools.get(event.payload.toolCallId);
        return {
          toolCallId: event.payload.toolCallId,
          commandId: event.payload.commandId ?? commandId,
          toolName: event.payload.toolName,
          targetPath: tool?.targetPath ?? "",
          status: "failed",
          postContentHash: null,
          error: event.payload.error,
          ...(event.payload.command === undefined ? {} : { command: event.payload.command }),
          seq: event.seq,
          replayed: true,
        };
      }
      case "tool.outcome_unknown": {
        const tool = projection.tools.get(event.payload.toolCallId);
        return {
          toolCallId: event.payload.toolCallId,
          commandId: event.payload.commandId,
          toolName: tool?.toolName ?? "write",
          targetPath: event.payload.evidence.targetPath,
          status: "outcome_unknown",
          postContentHash: null,
          error: null,
          ...(tool?.toolName === "command" ? { command: null } : {}),
          seq: event.seq,
          replayed: true,
        };
      }
      case "tool.reconciled": {
        const tool = projection.tools.get(event.payload.toolCallId);
        return {
          toolCallId: event.payload.toolCallId,
          mode: event.payload.mode,
          resolution: event.payload.resolution,
          state: tool?.state ?? "reconciled_applied",
          seq: event.seq,
          replayed: true,
        };
      }
      case "run.cancelled":
        return { stage: event.payload.stage, seq: event.seq, replayed: true };
      case "session.summary_appended":
        return { seq: event.seq, replayed: true };
      default:
        break;
    }
  }
  return null;
}
