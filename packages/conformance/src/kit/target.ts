import type {
  CanonVerifyResult,
  CompileBudget,
  CompileResult,
  DecisionResult,
  EventEnvelope,
  NovaError,
  ProviderMessage,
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
} from "@novaade/contracts";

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

export interface TurnResult {
  aborted: boolean;
  message: string | null;
  frames: readonly StreamFrame[];
  error: NovaError | null;
}

export interface CompleteRunResult {
  seq: number;
  replayed: boolean;
}

export interface CompileInput {
  userMessage: string;
  budget: CompileBudget;
  selection: SelectionInput;
  compileId?: string;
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
    options?: { messages?: readonly ProviderMessage[] },
  ): Promise<TurnResult>;

  subscribe(afterSeq: number): AsyncIterable<EventEnvelope>;
  events(): Promise<readonly EventEnvelope[]>;
  verifyCanon(): Promise<CanonVerifyResult>;
  readFile(path: string): Promise<string | null>;
  streamFrames(): readonly StreamFrame[];
  toolState(toolCallId: string): ToolState | null;
  runState(): RunState;

  dispose(): Promise<void>;
}

export interface CreateSystemOptions {
  dir: string;
  crashAt?: string;
  retainFromSeq?: number;
  reconcilePolicy?: "hash_if_decisive" | "always_ask";
}

export interface TargetCapabilities {
  crashInjection: boolean;
  retentionSimulation: boolean;
  canonCorruptionHook: boolean;
  fsAudit: boolean;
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
  return null;
}
