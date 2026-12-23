import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ReferenceSystem } from "./system.ts";
import type { CrashPoint } from "./fs-audit.ts";
import type {
  CancelResult,
  CompileInput,
  CompleteRunResult,
  ConformanceHooks,
  ConformanceSystem,
  ConformanceTarget,
  CreateSystemOptions,
  TaskResult,
  TurnResult,
} from "../kit/target.ts";
import type {
  AgentLoopOptions,
  AgentLoopResult,
  CanonSizeMetric,
  CanonSnapshot,
  CanonVerifyResult,
  CompileResult,
  DecisionResult,
  EventEnvelope,
  ProposalResult,
  ProviderMessage,
  ProviderPort,
  ReconcileResult,
  RunState,
  StreamFrame,
  ToolDefinition,
  ToolExecuteResult,
  ToolState,
  ToolArguments,
  ToolName,
} from "@violette/contracts";

const PROJECT_ID = "violette-project";
const TASK_ID = "task-1";

export const referenceTarget: ConformanceTarget = {
  name: "violette-reference-fakes",
  capabilities: {
    crashInjection: true,
    retentionSimulation: true,
    canonCorruptionHook: true,
    fsAudit: true,
    symlinks: true,
    canonRepair: true,
    agentLoop: true,
  },
  async create(options: CreateSystemOptions): Promise<ConformanceSystem> {
    await mkdir(options.dir, { recursive: true });
    await mkdir(join(options.dir, ".violette", "canon"), { recursive: true });
    const system = new ReferenceSystem({
      dir: options.dir,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      crashAt: options.crashAt as CrashPoint | undefined,
      ...(options.retainFromSeq === undefined ? {} : { retainFromSeq: options.retainFromSeq }),
      ...(options.reconcilePolicy === undefined
        ? {}
        : { reconcilePolicy: options.reconcilePolicy }),
      ...(options.leaseOverride === undefined ? {} : { leaseOverride: options.leaseOverride }),
      ...(options.repair === undefined ? {} : { repair: options.repair }),
      ...(options.sizeWarningBytes === undefined
        ? {}
        : { sizeWarningBytes: options.sizeWarningBytes }),
      ...(options.maxQueuedEvents === undefined
        ? {}
        : { maxQueuedEvents: options.maxQueuedEvents }),
    });
    await system.init();
    return new ReferenceSystemAdapter(system);
  },
};

/**
 * Adds test-only hooks on top of the reference system without widening the
 * production-facing port.
 */
class ReferenceSystemAdapter implements ConformanceSystem {
  readonly root: string;
  readonly hooks: ConformanceHooks;
  private readonly system: ReferenceSystem;

  constructor(system: ReferenceSystem) {
    this.system = system;
    this.root = system.root;
    this.hooks = {
      appendCanonBytes: async (bytes: string) => {
        const { appendFile } = await import("node:fs/promises");
        await appendFile(system.canonFilePath(), bytes, "utf8");
      },
      fsAudit: () => system.auditEntries(),
    };
  }

  startTask(input: { objective: string; message: string; commandId?: string }): Promise<TaskResult> {
    return this.system.startTask(input);
  }

  propose(input: {
    toolName: ToolName;
    args: ToolArguments;
    commandId?: string;
    providerToolCallId?: string | null;
  }): Promise<ProposalResult> {
    return this.system.propose(input);
  }

  decide(input: Parameters<ConformanceSystem["decide"]>[0]): Promise<DecisionResult> {
    return this.system.decide(input);
  }

  execute(input: Parameters<ConformanceSystem["execute"]>[0]): Promise<ToolExecuteResult> {
    return this.system.execute(input);
  }

  cancel(input?: Parameters<ConformanceSystem["cancel"]>[0]): Promise<CancelResult> {
    return this.system.cancel(input ?? {});
  }

  reconcile(input: Parameters<ConformanceSystem["reconcile"]>[0]): Promise<ReconcileResult> {
    return this.system.reconcile(input);
  }

  completeRun(): Promise<CompleteRunResult> {
    return this.system.completeRun();
  }

  appendSessionSummary(
    input: Parameters<ConformanceSystem["appendSessionSummary"]>[0],
  ): Promise<{ seq: number; replayed: boolean }> {
    return this.system.appendSessionSummary(input);
  }

  compile(input: CompileInput): Promise<CompileResult> {
    return this.system.compile(input);
  }

  startTurn(
    provider: ProviderPort,
    options?: {
      messages?: readonly ProviderMessage[];
      tools?: readonly ToolDefinition[];
      iteration?: number;
    },
  ): Promise<TurnResult> {
    return this.system.startTurn(provider, options ?? {});
  }

  runAgentLoop(provider: ProviderPort, options?: AgentLoopOptions): Promise<AgentLoopResult> {
    return this.system.runAgentLoop(provider, options ?? {});
  }

  subscribe(afterSeq: number): AsyncIterable<EventEnvelope> {
    return this.system.subscribe(afterSeq);
  }

  events(): Promise<readonly EventEnvelope[]> {
    return this.system.events();
  }

  verifyCanon(): Promise<CanonVerifyResult> {
    return this.system.verifyCanon();
  }

  attestCanonSnapshot(): Promise<CanonSnapshot> {
    return this.system.attestCanonSnapshot();
  }

  sizeMetric(): Promise<CanonSizeMetric> {
    return this.system.sizeMetric();
  }

  verificationCost(): Promise<{ bytes: number; rows: number; durationMs: number }> {
    return this.system.verificationCost();
  }

  unresolvedToolCallIds(): readonly string[] {
    return this.system.unresolvedToolCallIds();
  }

  readFile(path: string): Promise<string | null> {
    return this.system.readFile(path);
  }

  streamFrames(): readonly StreamFrame[] {
    return this.system.streamFrames();
  }

  toolState(toolCallId: string): ToolState | null {
    return this.system.toolState(toolCallId);
  }

  runState(): RunState {
    return this.system.runState();
  }

  runId(): string | null {
    return this.system.runId();
  }

  dispose(): Promise<void> {
    return this.system.dispose();
  }
}

export function createReferenceTarget(): ConformanceTarget {
  return referenceTarget;
}
