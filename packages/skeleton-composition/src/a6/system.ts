import { randomUUID } from "node:crypto";
import { readFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTRACT_VERSION } from "@novaade/contracts";
import type {
  AgentLoopOptions,
  AgentLoopResult,
  CanonSizeMetric,
  CanonSnapshot,
  CanonVerifyResult,
  CompileResult,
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
} from "@novaade/contracts";
import type {
  CompileInput as RuntimeCompileInput,
  RuntimeCore,
  TaskStartResult,
  CancelResult,
  CompleteRunResult,
  SummaryResult,
} from "@novaade/runtime-core";
import type { OpenRuntime } from "@novaade/runtime-host";
import {
  SimulatedCrash,
  type CompileInput,
  type ConformanceHooks,
  type ConformanceSystem,
  type CreateSystemOptions,
  type CrashPoint as KitCrashPoint,
  type FsAuditEntry,
  type TurnResult,
} from "@novaade/conformance";
import { buildRuntimeComposition, type FactoryState } from "../factories.ts";
import type { CompositionFaults } from "../faults.ts";
import { fixturePaths } from "../paths.ts";
import type { StreamHub } from "../streaming.ts";
import { RealCanon } from "../canon.ts";

const PROJECT_ID = "novaade-project";
const TASK_ID = "task-1";
const BRANCH_ID = "main";

/**
 * The A6 conformance system over the real composition.
 *
 * The frozen kit hard-codes the `<dir>/.novaade/{canon,blobs}` fixture layout in
 * several scenarios, so this adapter uses that layout. That is a verification
 * fixture, not the product composition: `createRuntimeComposition()` enforces
 * external Canon/blob directories outside the project root.
 */
export class RealConformanceSystem implements ConformanceSystem {
  readonly root: string;
  readonly hooks: ConformanceHooks;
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
  }) {
    this.root = input.root;
    this.open = input.open;
    this.core = input.core;
    this.canon = input.canon;
    this.streams = input.streams;
    this.hooks = {
      appendCanonBytes: input.canAppendRaw,
      fsAudit: (): readonly FsAuditEntry[] =>
        input.audit.audit.entries as unknown as readonly FsAuditEntry[],
    };
  }

  startTask(input: { objective: string; message: string; commandId?: string }): Promise<TaskStartResult> {
    return this.core.startTask(input);
  }

  propose(input: {
    toolName: ToolName;
    args: ToolArguments;
    commandId?: string;
    providerToolCallId?: string | null;
  }) {
    return this.core.propose(input);
  }

  decide(input: {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId?: string | null;
    reason?: string | null;
    commandId?: string;
  }): Promise<DecisionResult> {
    return this.core.decide(input);
  }

  execute(input: {
    toolCallId: string;
    proposalHash: string;
    commandId?: string;
  }): Promise<ToolExecuteResult> {
    return this.crashBoundary(this.core.execute(input));
  }

  runAgentLoop(
    provider: ProviderPort,
    options: AgentLoopOptions = {} as AgentLoopOptions,
  ): Promise<AgentLoopResult> {
    return this.crashBoundary(
      this.core.runAgentLoop(this.streamingProvider(provider), options),
    );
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

  cancel(input: { reason?: string | null; commandId?: string } = {}): Promise<CancelResult> {
    return this.core.cancel(input);
  }

  reconcile(input: {
    toolCallId: string;
    resolution: "applied" | "not_applied";
    decisionId: string;
    note?: string | null;
    commandId?: string;
  }): Promise<ReconcileResult> {
    return this.core.reconcile(input);
  }

  completeRun(): Promise<CompleteRunResult> {
    return this.core.completeRun();
  }

  appendSessionSummary(input: {
    summary: string;
    commandId?: string;
  }): Promise<SummaryResult> {
    return this.core.appendSessionSummary(input);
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
    return this.crashBoundary(
      this.core.startTurn(this.streamingProvider(provider), options),
    );
  }

  /**
   * Ephemeral StreamFrames for the agent loop. Delta and tool-call frames are
   * published with `durable: false`; the durable provider.message_completed row
   * is the completion fallback and is untouched.
   */
  private streamingProvider(provider: ProviderPort): ProviderPort {
    const self = this;
    return {
      providerId: provider.providerId,
      model: provider.model,
      async *stream(request, options) {
        for await (const frame of provider.stream(request, options)) {
          self.publishProviderFrame(frame, provider.providerId);
          yield frame;
        }
      },
    };
  }

  private publishProviderFrame(frame: ProviderFrame, providerId: string): void {
    const runId = this.core.runId() ?? "no-run";
    const streamId = `${runId}:${providerId}`;
    const frameSeq = (this.streamSequences.get(streamId) ?? 0) + 1;
    this.streamSequences.set(streamId, frameSeq);
    const base = {
      schemaVersion: CONTRACT_VERSION,
      frameId: randomUUID(),
      streamId,
      frameSeq,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      runId,
      timestamp: new Date().toISOString(),
      durable: false as const,
    };
    if (frame.type === "delta") {
      this.streams.publish({ ...base, type: "provider.delta", payload: { text: frame.text } });
      return;
    }
    if (frame.type === "tool_call") {
      this.streams.publish({
        ...base,
        type: "provider.tool_call",
        payload: {
          providerToolCallId: frame.toolCall.providerToolCallId,
          toolName: frame.toolCall.toolName,
          argumentsBytes: Buffer.byteLength(JSON.stringify(frame.toolCall.arguments), "utf8"),
        },
      });
    }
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
  /** A6 fixture-only: the frozen kit writes `<dir>/.novaade`. */
  fixtureLayout?: boolean;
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
    canAppendRaw: async (bytes: string) => {
      await appendFile(canon.filePath, bytes, "utf8");
    },
  });
}
