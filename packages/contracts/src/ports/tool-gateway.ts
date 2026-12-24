import type { CommandType } from "../commands.ts";
import type { VioletteError } from "../errors.ts";
import type { CanonVerifyResult } from "./canon.ts";
import type { EventEnvelope } from "../envelope.ts";
import type { CommandResultSummary } from "../events.ts";
import type { ToolName } from "../tool-types.ts";
import type { ToolState } from "../state-machines.ts";
import type { ContractVersion } from "../version.ts";

export interface ProposalResult {
  toolCallId: string;
  proposalHash: string;
  proposalRef: string;
  toolName: ToolName;
  targetPath: string;
  state: ToolState;
  seq: number;
  replayed: boolean;
}

export interface DecisionResult {
  toolCallId: string;
  proposalHash: string;
  state: ToolState;
  seq: number;
  replayed: boolean;
}

export type ToolExecutionStatus = "succeeded" | "failed" | "cancelled" | "outcome_unknown";

export interface ToolExecuteResult {
  toolCallId: string;
  commandId: string;
  toolName: ToolName;
  targetPath: string;
  status: ToolExecutionStatus;
  postContentHash: string | null;
  error: VioletteError | null;
  seq: number;
  replayed: boolean;
  /** 2.1.0 command result summary; null for non-command tools if present. */
  command?: CommandResultSummary | null;
}

export interface ReconcileResult {
  toolCallId: string;
  mode: "hash_evidence" | "user_decision";
  resolution: "applied" | "not_applied";
  state: ToolState;
  seq: number;
  replayed: boolean;
}

export interface ToolScope {
  commandId: string;
  projectId: string;
  taskId: string;
  runId: string;
  /**
   * Additive host-only run contract version (not a wire field). 2.1.0 hosts
   * supply it for ProposalCore/tool rows; legacy 2.0.0 callers may omit it.
   */
  contractVersion?: ContractVersion;
}

/** Redacted command progress chunk emitted by an executor (2.1.0). */
export interface CommandProgressChunk {
  channel: "stdout" | "stderr";
  chunkSeq: number;
  /** Redacted UTF-8 text, <=2 KiB. */
  message: string;
}

/** Runtime-owned progress sink bound to (runId, toolCallId, contractVersion). */
export interface CommandProgressSink {
  publish(chunk: CommandProgressChunk): void;
}

export interface ToolExecuteInput extends ToolScope {
  toolCallId: string;
  proposalHash: string;
  /** Additive host-level cancellation signal; not a wire field. */
  signal?: AbortSignal;
}

export interface ToolBeginInput extends ToolScope {
  toolCallId: string;
  proposalHash: string;
}

export type ToolTerminalEvent =
  | { type: "tool.finished"; payload: import("../events.ts").ToolFinishedPayload }
  | { type: "tool.failed"; payload: import("../events.ts").ToolFailedPayload }
  | {
      type: "tool.outcome_unknown";
      payload: import("../events.ts").ToolOutcomeUnknownPayload;
    };

export interface ToolRunOutcome {
  terminal: ToolTerminalEvent;
  result: Omit<ToolExecuteResult, "seq" | "replayed">;
}

export interface ToolBeginStarted {
  status: "started";
  /** Preflight complete; runtime appends/fsyncs this under lock before release. */
  started: import("../events.ts").ToolStartedPayload;
  /**
   * Executes outside the runtime lock; signal aborts on cancel/timeout.
   * `progress` is runtime-owned and bound to (runId, toolCallId, run version).
   */
  run(signal: AbortSignal, progress?: CommandProgressSink): Promise<ToolRunOutcome>;
}

export interface ToolBeginRejected {
  status: "rejected";
  /** Typed pre-start error; runtime appends tool.failed from approved, no tool.started. */
  error: VioletteError;
  stage: "preflight";
  sideEffectPossible: false;
}

export type ToolBeginResult = ToolBeginStarted | ToolBeginRejected;

/**
 * Host-controlled tool boundary.
 *
 * Contract obligations:
 * - `propose` computes `proposalHash` over the scope-aware ProposalCore.
 * - `decide` accepts an approval only for the exact (toolCallId, proposalHash).
 * - `execute` is idempotent by `scope.commandId`; a duplicate delivery returns
 *   the recorded result and performs no second mutation.
 * - After an `outcome_unknown`, `execute` is refused until `reconcile`.
 * - No implementation may retry a mutation automatically.
 * - 2.0.0 mutation tools are read/write/edit; contract 2.1.0 adds the
 *   explicitly approved command tool and the optional two-phase `begin` hook.
 */
export interface ToolGateway {
  propose(input: ToolScope & { toolName: ToolName; args: unknown }): Promise<ProposalResult>;
  decide(
    input: ToolScope & {
      toolCallId: string;
      proposalHash: string;
      decision: "approve" | "deny";
      approvalId: string | null;
      reason: string | null;
    },
  ): Promise<DecisionResult>;
  /** Legacy/host-compatible path; signal is additive and ignored by old hosts. */
  execute(input: ToolExecuteInput): Promise<ToolExecuteResult>;
  /** 2.1.0 host-composition requirement for ALL tools (read/write/edit/command). */
  begin?(input: ToolBeginInput): Promise<ToolBeginResult>;
  reconcile(
    input: ToolScope & {
      toolCallId: string;
      resolution: "applied" | "not_applied";
      decisionId: string;
      note: string | null;
    },
  ): Promise<ReconcileResult>;
}

export interface CommandOutcomeRecord {
  commandId: string;
  commandType: CommandType;
  outcome: "succeeded" | "failed" | "unknown";
}

/** Durable command ledger view used for idempotency and restart reconciliation. */
export interface CommandLedgerReader {
  find(commandId: string): Promise<CommandOutcomeRecord | null>;
  verifyCanon(): Promise<CanonVerifyResult>;
  lastSeq(): Promise<number>;
  readAfter(seq: number): Promise<readonly EventEnvelope[]>;
}
