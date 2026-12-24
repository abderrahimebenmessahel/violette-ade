import type { VioletteError } from "./errors.ts";
import type { ProviderMessage, ToolResultProjection } from "./ports/provider.ts";
import type { ToolName } from "./tool-types.ts";
import type { ToolState } from "./state-machines.ts";

/** A provider turn's observable result, including a requested tool call. */
export interface TurnResult {
  aborted: boolean;
  message: string | null;
  toolCall: {
    providerToolCallId: string;
    toolName: ToolName;
    /** Untrusted model-provided arguments; the runtime validates them. */
    arguments: unknown;
    /** Bounded metadata; raw arguments stay in the proposal blob. */
    argumentsBytes: number;
  } | null;
  frames: readonly import("./events.ts").StreamFrame[];
  error: VioletteError | null;
}

/** Result of the reference model-driven agent loop (CONTRACTS §5). */
export type AgentLoopResult =
  | {
      status: "completed";
      message: string;
      iterations: number;
      toolCallIds: readonly string[];
    }
  | {
      status: "awaiting_approval";
      iterations: number;
      toolCallIds: readonly string[];
      toolCallId: string;
      toolName: ToolName;
      proposalHash: string;
      state: ToolState;
    }
  | {
      status: "cancelled";
      iterations: number;
      toolCallIds: readonly string[];
      stage: "provider" | "approval" | "idle" | "tool";
    }
  | {
      status: "failed";
      iterations: number;
      toolCallIds: readonly string[];
      error: VioletteError;
    }
  | {
      status: "iteration_limit";
      iterations: number;
      toolCallIds: readonly string[];
      maxToolIterations: number;
    };

/** Host policy hook used by the agent loop for mutating tools. */
export type ToolApprovalOracle = (input: {
  toolCallId: string;
  toolName: ToolName;
  proposalHash: string;
  targetPath: string;
}) => boolean | Promise<boolean>;

export interface AgentLoopOptions {
  /** Explicit conversation prefix. Defaults to durable user/assistant history. */
  messages?: readonly ProviderMessage[];
  /**
   * Policy hook for `write`/`edit`. Reads are always policy-approved. The hook
   * applies only to `write`/`edit` and is never invoked for `command` (2.1.0);
   * command approval is always an explicit durable user decision.
   */
  approve?: ToolApprovalOracle;
  /** Overrides `RunPolicy.maxToolIterations` only when smaller. */
  maxToolIterations?: number;
}

export interface AgentLoopTraceEntry {
  iteration: number;
  providerToolCallId: string | null;
  toolCallId: string | null;
  projection: ToolResultProjection | null;
}
