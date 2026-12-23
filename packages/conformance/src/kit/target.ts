import type {
  AgentLoopOptions,
  AgentLoopResult,
  CanonSizeMetric,
  CanonVerifyResult,
  CompileBudget,
  CompileResult,
  DecisionResult,
  EventEnvelope,
  VioletteError,
  ProviderPort,
  ProposalResult,
  ReconcileResult,
  RunState,
  SelectionInput,
  StreamFrame,
  ToolArguments,
  ToolExecuteResult,
  ToolName,
  ToolState,
  TurnResult,
} from "@violette/contracts";

export type { TurnResult };

export interface FsAuditEntry {
  seq: number;
  op: string;
  path: string;
  detail: string | null;
}

export interface TaskResult {
  runId: string;
  seq: number;
  replayed: boolean;
}

export interface CancelResult {
  stage: "provider" | "approval" | "idle" | "tool";
  seq: number;
  replayed: boolean;
}

export interface CompleteRunResult {
  seq: number;
  replayed: boolean;
}

export interface CompileInput {
  userMessage: string;
  budget: CompileBudget;
  selection: SelectionInput;
  /** Caller-supplied identity. The pure compiler never generates one. */
  compileId: string;
}

export interface ConformanceHooks {
  /** Test-only: append raw bytes to the durable log to model corruption. */
  appendCanonBytes?: (bytes: string) => Promise<void>;
  /** Test-only: ordered protocol filesystem operations. */
  fsAudit?: () => readonly FsAuditEntry[];
}

export interface ConformanceSystem {
  readonly root: string;
  readonly hooks: ConformanceHooks;

  startTask(input: { objective: string; message: string; commandId?: string }): Promise<TaskResult>;
  propose(input: {
    toolName: ToolName;
    args: ToolArguments;
    commandId?: string;
    providerToolCallId?: string | null;
  }): Promise<ProposalResult>;
  decide(input: {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId?: string | null;
    reason?: string | null;
    commandId?: string;
  }): Promise<DecisionResult>;
  execute(input: {
    toolCallId: string;
    proposalHash: string;
    commandId?: string;
  }): Promise<ToolExecuteResult>;
  cancel(input?: { reason?: string | null; commandId?: string }): Promise<CancelResult>;
  reconcile(input: {
    toolCallId: string;
    resolution: "applied" | "not_applied";
    decisionId: string;
    note?: string | null;
    commandId?: string;
  }): Promise<ReconcileResult>;
  completeRun(): Promise<CompleteRunResult>;
  appendSessionSummary(input: {
    summary: string;
    commandId?: string;
  }): Promise<{ seq: number; replayed: boolean }>;
  compile(input: CompileInput): Promise<CompileResult>;
  startTurn(
    provider: ProviderPort,
    options?: {
      messages?: readonly import("@violette/contracts").ProviderMessage[];
      tools?: readonly import("@violette/contracts").ToolDefinition[];
      iteration?: number;
    },
  ): Promise<TurnResult>;
  runAgentLoop(provider: ProviderPort, options?: AgentLoopOptions): Promise<AgentLoopResult>;

  subscribe(afterSeq: number): AsyncIterable<EventEnvelope>;
  events(): Promise<readonly EventEnvelope[]>;
  verifyCanon(): Promise<CanonVerifyResult>;
  attestCanonSnapshot(): Promise<import("@violette/contracts").CanonSnapshot>;
  sizeMetric(): Promise<CanonSizeMetric>;
  verificationCost(): Promise<{ bytes: number; rows: number; durationMs: number }>;
  unresolvedToolCallIds(): readonly string[];
  readFile(path: string): Promise<string | null>;
  streamFrames(): readonly StreamFrame[];
  toolState(toolCallId: string): ToolState | null;
  runState(): RunState;
  runId(): string | null;

  dispose(): Promise<void>;
}

export interface CreateSystemOptions {
  dir: string;
  crashAt?: string;
  retainFromSeq?: number;
  reconcilePolicy?: "hash_if_decisive" | "always_ask";
  leaseOverride?: { decisionId: string; confirmed: true };
  repair?: { decisionId: string; confirmed: true };
  sizeWarningBytes?: number;
  maxQueuedEvents?: number;
}

export interface TargetCapabilities {
  crashInjection: boolean;
  retentionSimulation: boolean;
  canonCorruptionHook: boolean;
  fsAudit: boolean;
  /** Target can create and follow symlinks/junctions for confinement tests. */
  symlinks: boolean;
  /** Target exposes the runtime Canon repair entry point. */
  canonRepair: boolean;
  /** Target exposes the agent loop. */
  agentLoop: boolean;
}

/**
 * A target adapts an implementation to the conformance kit. Tests never reach
 * into implementation internals; they create systems, drive commands, and
 * observe durable events and files.
 */
export interface ConformanceTarget {
  readonly name: string;
  readonly capabilities: TargetCapabilities;
  create(options: CreateSystemOptions): Promise<ConformanceSystem>;
}

export interface ScenarioContext {
  readonly target: ConformanceTarget;
  readonly dir: string;
  /** Creates another system over the same directory (restart simulation). */
  newSystem(options?: Omit<CreateSystemOptions, "dir">): Promise<ConformanceSystem>;
}

export interface ScenarioRequirements {
  crashInjection?: boolean;
  retentionSimulation?: boolean;
  canonCorruptionHook?: boolean;
  fsAudit?: boolean;
  symlinks?: boolean;
  canonRepair?: boolean;
  agentLoop?: boolean;
}

export interface ConformanceScenario {
  readonly id: string;
  readonly title: string;
  readonly invariants: readonly string[];
  readonly requires?: ScenarioRequirements;
  run(context: ScenarioContext): Promise<void>;
}

export class ScenarioSkipped extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScenarioSkipped";
  }
}

export function scenarioRequirementsMet(
  scenario: ConformanceScenario,
  target: ConformanceTarget,
): string | null {
  const requires = scenario.requires;
  if (requires === undefined) return null;
  if (requires.crashInjection === true && !target.capabilities.crashInjection) {
    return "target does not support crash injection";
  }
  if (requires.retentionSimulation === true && !target.capabilities.retentionSimulation) {
    return "target does not support retention simulation";
  }
  if (requires.canonCorruptionHook === true && !target.capabilities.canonCorruptionHook) {
    return "target does not expose the Canon corruption hook";
  }
  if (requires.fsAudit === true && !target.capabilities.fsAudit) {
    return "target does not expose the protocol fs audit";
  }
  if (requires.symlinks === true && !target.capabilities.symlinks) {
    return "target cannot create symlinks/junctions";
  }
  if (requires.canonRepair === true && !target.capabilities.canonRepair) {
    return "target does not expose Canon repair";
  }
  if (requires.agentLoop === true && !target.capabilities.agentLoop) {
    return "target does not expose the model-driven agent loop";
  }
  return null;
}

export type { VioletteError };
