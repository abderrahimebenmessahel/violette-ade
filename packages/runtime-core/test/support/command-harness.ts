import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  CanonVerifyResult,
  EventEnvelope,
  StreamFrame,
} from "@violette/contracts";
import {
  BlobStore,
  DurableTransport,
  FsAudit,
  JsonlCanon,
  ReferenceCompiler,
  SimulatedCrash,
} from "@violette/conformance";
import {
  createRuntimeCore,
  type HostProviderConfiguration,
  type HostProviderFactory,
  type RuntimeCore,
  type RuntimeCoreOptions,
  type ToolEvidenceSource,
} from "../../src/index.ts";
import {
  CommandTestGateway,
  type GatewayProposal,
} from "./command-gateway.ts";

export const COMMAND_PROJECT_ID = "violette-project";
export const COMMAND_TASK_ID = "task-1";
export const COMMAND_BRANCH_ID = "main";

export interface EvidenceCalls {
  observedContentHash: number;
  tempPresent: number;
  cleanupTemp: number;
}

export interface CommandHarnessOptions {
  dir: string;
  provider?: HostProviderConfiguration;
  providerFactory?: HostProviderFactory;
  configureGateway?: (gateway: CommandTestGateway) => void;
  reconcilePolicy?: "hash_if_decisive" | "always_ask";
  interruptNonTerminalRunsOnInit?: boolean;
  evidenceCalls?: EvidenceCalls;
}

export class CommandHarnessSystem {
  readonly root: string;
  readonly core: RuntimeCore;
  readonly canon: JsonlCanon;
  readonly transport: DurableTransport;
  readonly blobs: BlobStore;
  readonly gateway: CommandTestGateway;
  readonly evidenceCalls: EvidenceCalls;

  private constructor(input: {
    root: string;
    core: RuntimeCore;
    canon: JsonlCanon;
    transport: DurableTransport;
    blobs: BlobStore;
    gateway: CommandTestGateway;
    evidenceCalls: EvidenceCalls;
  }) {
    this.root = input.root;
    this.core = input.core;
    this.canon = input.canon;
    this.transport = input.transport;
    this.blobs = input.blobs;
    this.gateway = input.gateway;
    this.evidenceCalls = input.evidenceCalls;
  }

  static async create(options: CommandHarnessOptions): Promise<CommandHarnessSystem> {
    await mkdir(join(options.dir, ".violette", "canon"), { recursive: true });
    const audit = new FsAudit();
    const clock = (): string => new Date().toISOString();
    const newId = (): string => randomUUID();
    const canon = new JsonlCanon({
      dir: join(options.dir, ".violette", "canon"),
      branchId: COMMAND_BRANCH_ID,
      audit,
      clock,
    });
    await canon.init();
    const transport = new DurableTransport(canon);
    const blobs = new BlobStore(options.dir, audit);
    await blobs.init();
    const gateway = new CommandTestGateway({
      projectId: COMMAND_PROJECT_ID,
      taskId: COMMAND_TASK_ID,
      transport,
      blobs,
      now: clock,
      newId,
    });
    options.configureGateway?.(gateway);

    const evidenceCalls: EvidenceCalls = options.evidenceCalls ?? {
      observedContentHash: 0,
      tempPresent: 0,
      cleanupTemp: 0,
    };
    const evidence: ToolEvidenceSource = {
      observedContentHash: async () => {
        evidenceCalls.observedContentHash += 1;
        return null;
      },
      tempPresent: async () => {
        evidenceCalls.tempPresent += 1;
        return false;
      },
      cleanupTemp: async () => {
        evidenceCalls.cleanupTemp += 1;
      },
    };

    const leaseBreak = canon.consumeLeaseBreak();
    const repairTicket = canon.consumeRepairTicket();
    const coreOptions: RuntimeCoreOptions = {
      scope: {
        projectId: COMMAND_PROJECT_ID,
        taskId: COMMAND_TASK_ID,
        branchId: COMMAND_BRANCH_ID,
      },
      canon,
      transport,
      blobs: {
        read: async (ref: string): Promise<Uint8Array | null> => {
          try {
            return await blobs.get(ref);
          } catch {
            return null;
          }
        },
      },
      compile: new ReferenceCompiler(),
      tools: gateway,
      controls: {
        leaseBreak:
          leaseBreak === null
            ? null
            : {
                decisionId: leaseBreak.decisionId,
                previous: leaseBreak.previous,
                newOwnerId: newId(),
                newFencingToken: newId(),
                reason: leaseBreak.reason,
              },
        repair: repairTicket === null ? null : repairTicket,
        lease: null,
      },
      provider: options.provider ?? null,
      ...(options.providerFactory === undefined
        ? {}
        : { providerFactory: options.providerFactory }),
      secrets: null,
      now: clock,
      newId,
      platform:
        process.platform === "win32"
          ? "win32"
          : process.platform === "linux"
            ? "linux"
            : process.platform === "darwin"
              ? "darwin"
              : "other",
      nodeVersion: process.version,
      pid: process.pid,
      evidence,
      recovery: {
        reconcilePolicy: options.reconcilePolicy ?? "always_ask",
        interruptNonTerminalRunsOnInit:
          options.interruptNonTerminalRunsOnInit ?? false,
      },
      isUnrecoverable: (error: unknown) => error instanceof SimulatedCrash,
    };
    const core = createRuntimeCore(coreOptions);
    await core.init();
    return new CommandHarnessSystem({
      root: options.dir,
      core,
      canon,
      transport,
      blobs,
      gateway,
      evidenceCalls,
    });
  }

  async putBlob(bytes: Uint8Array): Promise<{ ref: string; bytes: number; hash: string }> {
    const stored = await this.blobs.put(Buffer.from(bytes));
    return { ref: stored.ref, bytes: stored.bytes, hash: stored.ref };
  }

  async startTask(input: Parameters<RuntimeCore["startTask"]>[0]) {
    return this.core.startTask(input);
  }

  async propose(input: Parameters<RuntimeCore["propose"]>[0]) {
    return this.core.propose(input);
  }

  async decide(input: Parameters<RuntimeCore["decide"]>[0]) {
    return this.core.decide(input);
  }

  async execute(input: Parameters<RuntimeCore["execute"]>[0]) {
    return this.core.execute(input);
  }

  async cancel(input: Parameters<RuntimeCore["cancel"]>[0] = {}) {
    return this.core.cancel(input);
  }

  async reconcile(input: Parameters<RuntimeCore["reconcile"]>[0]) {
    return this.core.reconcile(input);
  }

  async appendSessionSummary(input: Parameters<RuntimeCore["appendSessionSummary"]>[0]) {
    return this.core.appendSessionSummary(input);
  }

  async completeRun() {
    return this.core.completeRun();
  }

  async startTurn(
    provider: Parameters<RuntimeCore["startTurn"]>[0],
    options: Parameters<RuntimeCore["startTurn"]>[1] = {},
  ) {
    return this.core.startTurn(provider, options);
  }

  async runAgentLoop(
    provider?: Parameters<RuntimeCore["runAgentLoop"]>[0],
    options?: Parameters<RuntimeCore["runAgentLoop"]>[1],
  ) {
    return this.core.runAgentLoop(provider, options ?? {});
  }

  async dispose(): Promise<void> {
    await this.core.dispose().catch(() => undefined);
    await this.transport.close().catch(() => undefined);
    await this.canon.close().catch(() => undefined);
  }

  async events(): Promise<readonly EventEnvelope[]> {
    return this.core.events();
  }

  verifyCanon(): Promise<CanonVerifyResult> {
    return this.core.verifyCanon();
  }

  streamFrames(): readonly StreamFrame[] {
    return this.core.streamFrames();
  }

  runState() {
    return this.core.runState();
  }

  runId(): string | null {
    return this.core.runId();
  }

  toolState(toolCallId: string) {
    return this.core.toolState(toolCallId);
  }

  unresolvedToolCallIds(): string[] {
    return this.core.unresolvedToolCallIds();
  }

  providerBatchDiagnostics() {
    return this.core.providerBatchDiagnostics();
  }

  async waitForToolState(
    toolCallId: string,
    state: string,
    timeoutMs = 5_000,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.core.toolState(toolCallId) === state) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return this.core.toolState(toolCallId) === state;
  }

  proposal(toolCallId: string): GatewayProposal | undefined {
    return this.gateway.getProposal(toolCallId);
  }
}
