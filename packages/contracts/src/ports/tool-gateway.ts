import type { CommandType } from "../commands.ts";
import type { VioletteError } from "../errors.ts";
import type { CanonVerifyResult } from "./canon.ts";
import type { EventEnvelope } from "../envelope.ts";
import type { ToolName } from "../tool-types.ts";
import type { ToolState } from "../state-machines.ts";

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
}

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
 * - The only mutation tools are read/write/edit; no shell.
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
  execute(input: ToolScope & { toolCallId: string; proposalHash: string }): Promise<ToolExecuteResult>;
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
