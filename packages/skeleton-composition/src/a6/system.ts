import { randomUUID } from "node:crypto";
import { readFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTRACT_VERSION } from "@violette/contracts";
import type {
  AgentLoopOptions,
  AgentLoopResult,
  CanonSizeMetric,
  CanonSnapshot,
  CanonVerifyResult,
  CommandToolArguments,
  CompileResult,
  ContractVersion,
  DecisionResult,
  EventEnvelope,
  ProviderFrame,
  ProviderMessage,
  ProviderPort,
  ReconcileResult,
  RunState,
  StreamFrame,
  ToolArguments,
  ToolDefinition,
  ToolExecuteResult,
  ToolName,
  ToolState,
} from "@violette/contracts";
import type {
  CompileInput as RuntimeCompileInput,
  RuntimeCore,
  TaskStartResult,
  CancelResult,
  CompleteRunResult,
  SummaryResult,
} from "@violette/runtime-core";
import type { OpenRuntime } from "@violette/runtime-host";
import {
  SimulatedCrash,
  type CompileInput,
  type ConformanceHooks,
  type ConformanceSystem,
  type CreateSystemOptions,
  type CrashPoint as KitCrashPoint,
  type FsAuditEntry,
  type TurnResult,
} from "@violette/conformance";
import { buildRuntimeComposition, type FactoryState } from "../factories.ts";
import type { CompositionFaults } from "../faults.ts";
import { fixturePaths } from "../paths.ts";
import type { StreamHub } from "../streaming.ts";
import { RealCanon } from "../canon.ts";

const PROJECT_ID = "violette-project";
const TASK_ID = "task-1";
const BRANCH_ID = "main";

/**
 * The A6 conformance system over the real composition.
 *
 * The frozen kit hard-codes the `<dir>/.violette/{canon,blobs}` fixture layout in
 * several scenarios, so this adapter uses that layout. That is a verification
 * fixture, not the product composition: `createRuntimeComposition()` enforces
 * external Canon/blob directories outside the project root.
 */
export class RealConformanceSystem implements ConformanceSystem {
  readonly root: string;
  readonly hooks: ConformanceHooks;
  /** Default run contract version for this fixture (2.0.0 preserves frozen expectations). */
  readonly contractVersion: ContractVersion;
  private readonly open: OpenRuntime;
  private readonly core: RuntimeCore;
  private readonly canon: RealCanon;
  private readonly streams: StreamHub;
  private readonly streamSequences = new Map<string, number>();

  constructor(input: {
    root: string;
    open: OpenRuntime;
    core: RuntimeCore;
    canon: RealCanon;
    audit: FactoryState;
    canAppendRaw: (bytes: string) => Promise<void>;
    streams: StreamHub;
    contractVersion?: ContractVersion;
  }) {
    this.root = input.root;
    this.open = input.open;
    this.core = input.core;
    this.canon = input.canon;
    this.streams = input.streams;
    this.contractVersion = input.contractVersion ?? CONTRACT_VERSION;
    this.hooks = {
      appendCanonBytes: input.canAppendRaw,
      fsAudit: (): readonly FsAuditEntry[] =>
        input.audit.audit.entries as unknown as readonly FsAuditEntry[],
    };
  }

  private runVersion(contractVersion: ContractVersion | undefined): ContractVersion {
    return contractVersion ?? this.contractVersion;
  }

  startTask(input: {
    objective: string;
    message: string;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<TaskStartResult> {
    return this.core.startTask({
      ...input,
      contractVersion: this.runVersion(input.contractVersion),
    });
  }

  propose(input: {
    toolName: ToolName;
    args: ToolArguments | CommandToolArguments;
    commandId?: string;
    providerToolCallId?: string | null;
    contractVersion?: ContractVersion;
  }) {
    return this.core.propose({
      ...input,
      args: input.args as ToolArguments,
      contractVersion: this.runVersion(input.contractVersion),
    });
  }

  decide(input: {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId?: string | null;
    reason?: string | null;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<DecisionResult> {
    return this.core.decide({
      ...input,
      contractVersion: this.runVersion(input.contractVersion),
    });
  }

  execute(input: {
    toolCallId: string;
    proposalHash: string;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<ToolExecuteResult> {
    return this.crashBoundary(
      this.core.execute({
        ...input,
        contractVersion: this.runVersion(input.contractVersion),
      }),
    );
  }

  runAgentLoop(
    provider: ProviderPort,
    options: AgentLoopOptions = {} as AgentLoopOptions,
  ): Promise<AgentLoopResult> {
    return this.crashBoundary(this.core.runAgentLoop(provider, options));
  }

  /** A simulated process death releases the Canon lease, as the reference does. */
  private async crashBoundary<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      if (error instanceof SimulatedCrash) {
        await this.canon.close().catch(() => undefined);
      }
      throw error;
    }
  }

  cancel(
    input: {
      reason?: string | null;
      commandId?: string;
      contractVersion?: ContractVersion;
    } = {},
  ): Promise<CancelResult> {
    return this.core.cancel({
      ...input,
      contractVersion: this.runVersion(input.contractVersion),
    });
  }

  reconcile(input: {
    toolCallId: string;
    resolution: "applied" | "not_applied";
    decisionId: string;
    note?: string | null;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<ReconcileResult> {
    return this.core.reconcile({
      ...input,
      contractVersion: this.runVersion(input.contractVersion),
    });
  }

  completeRun(): Promise<CompleteRunResult> {
    return this.core.completeRun();
  }

  appendSessionSummary(input: {
    summary: string;
    commandId?: string;
    contractVersion?: ContractVersion;
  }): Promise<SummaryResult> {
    return this.core.appendSessionSummary({
      ...input,
      contractVersion: this.runVersion(input.contractVersion),
    });
  }

  compile(input: CompileInput): Promise<CompileResult> {
    return this.core.compile(input as RuntimeCompileInput);
  }

  startTurn(
    provider: ProviderPort,
    options: {
      messages?: readonly ProviderMessage[];
      tools?: readonly ToolDefinition[];
      iteration?: number;
    } = {},
  ): Promise<TurnResult> {
    return this.crashBoundary(this.core.startTurn(provider, options));
  }


  subscribe(afterSeq: number): AsyncIterable<EventEnvelope> {
    return this.open.transport.subscribe(afterSeq);
  }

  events(): Promise<readonly EventEnvelope[]> {
    return this.core.events();
  }

  verifyCanon(): Promise<CanonVerifyResult> {
    return this.canon.verify();
  }

  attestCanonSnapshot(): Promise<CanonSnapshot> {
    return this.canon.attestSnapshot();
  }

  sizeMetric(): Promise<CanonSizeMetric> {
    return this.canon.sizeMetric();
  }

  verificationCost(): Promise<{ bytes: number; rows: number; durationMs: number }> {
    return this.canon.verificationCost();
  }

  unresolvedToolCallIds(): readonly string[] {
    return this.core.unresolvedToolCallIds();
  }

  readFile(path: string): Promise<string | null> {
    return readFile(join(this.root, ...path.split("/")), "utf8").catch(() => null);
  }

  streamFrames(): readonly StreamFrame[] {
    return this.core.streamFrames();
  }

  /** Sanitized in-memory provider tool-call batch diagnostics for automation. */
  providerBatchDiagnostics() {
    return this.core.providerBatchDiagnostics();
  }

  toolState(toolCallId: string): ToolState | null {
    return this.core.toolState(toolCallId);
  }

  runState(): RunState {
    return this.core.runState();
  }

  runId(): string | null {
    return this.core.runId();
  }

  dispose(): Promise<void> {
    return this.open.dispose();
  }
}

export interface RealSystemOptions extends CreateSystemOptions {
  /** A6 fixture-only: the frozen kit writes `<dir>/.violette`. */
  fixtureLayout?: boolean;
  /** Default run contract version for this fixture (defaults to 2.0.0). */
  contractVersion?: ContractVersion;
}

export async function createRealSystem(
  options: RealSystemOptions,
): Promise<RealConformanceSystem> {
  const paths = fixturePaths(options.dir);
  const faults: CompositionFaults = {
    crashAt: options.crashAt,
    crash: (point) => {
      throw new SimulatedCrash(point as KitCrashPoint);
    },
    isCrash: (error) => error instanceof SimulatedCrash,
  };

  const { composition, state, streams } = buildRuntimeComposition({
    faults,
    reconcilePolicy: options.reconcilePolicy ?? "hash_if_decisive",
    // In-process crash-recovery fixture: the frozen scenarios characterize the
    // tool/receipt recovery state machine and expect a live run to remain
    // running. App-close interruption is a production sidecar behavior.
    interruptNonTerminalRunsOnInit: false,
    ...(options.retainFromSeq === undefined ? {} : { retainFromSeq: options.retainFromSeq }),
    ...(options.sizeWarningBytes === undefined
      ? {}
      : { sizeWarningBytes: options.sizeWarningBytes }),
  });

  const open = await composition.open({
    storageRoot: paths.storageRoot,
    canonDir: paths.canonDir,
    blobDir: paths.blobDir,
    projectRoot: paths.projectRoot,
    scope: { projectId: PROJECT_ID, taskId: TASK_ID, branchId: BRANCH_ID },
    repair: options.repair ?? null,
    leaseOverride: options.leaseOverride ?? null,
    provider: null,
    maxFrameBytes: 1024 * 1024,
    subscriptionQueue: options.maxQueuedEvents ?? 512,
  });

  const canon = open.canon;
  if (!(canon instanceof RealCanon)) {
    throw new Error("composition opened a Canon that is not the A2 adapter");
  }

  return new RealConformanceSystem({
    root: options.dir,
    open,
    core: open.core as unknown as RuntimeCore,
    canon,
    audit: state,
    streams,
    ...(options.contractVersion === undefined
      ? {}
      : { contractVersion: options.contractVersion }),
    canAppendRaw: async (bytes: string) => {
      await appendFile(canon.filePath, bytes, "utf8");
    },
  });
}
