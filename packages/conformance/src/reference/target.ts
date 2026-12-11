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
  ToolExecuteResult,
  ToolState,
} from "@novaade/contracts";

const PROJECT_ID = "novaade-project";
const TASK_ID = "task-1";

export const referenceTarget: ConformanceTarget = {
  name: "novaade-reference-fakes",
  capabilities: {
    crashInjection: true,
    retentionSimulation: true,
    canonCorruptionHook: true,
    fsAudit: true,
  },
  async create(options: CreateSystemOptions): Promise<ConformanceSystem> {
    await mkdir(options.dir, { recursive: true });
    await mkdir(join(options.dir, ".novaade", "canon"), { recursive: true });
    const system = new ReferenceSystem({
      dir: options.dir,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      crashAt: options.crashAt as CrashPoint | undefined,
      retainFromSeq: options.retainFromSeq,
      reconcilePolicy: options.reconcilePolicy,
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

  startTask(input: Parameters<ConformanceSystem["startTask"]>[0]): Promise<TaskResult> {
    return this.system.startTask(input);
  }

  propose(input: Parameters<ConformanceSystem["propose"]>[0]): Promise<ProposalResult> {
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

  startTurn(provider: ProviderPort, options?: { messages?: readonly ProviderMessage[] }): Promise<TurnResult> {
    return this.system.startTurn(provider, options ?? {});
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

  dispose(): Promise<void> {
    return this.system.dispose();
  }
}

export function createReferenceTarget(): ConformanceTarget {
  return referenceTarget;
}
