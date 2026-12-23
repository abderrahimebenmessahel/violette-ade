import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  computeSnapshotDigest,
  violetteError,
  type CanonLeaseOverrideRequest,
  type CanonSnapshot,
  type CanonVerifyResult,
  type CompileResult,
  type EventEnvelope,
  type ProviderMessage,
  type ProviderPort,
  type RunState,
  type StreamFrame,
  type ToolArguments,
  type ToolDefinition,
  type ToolName,
  type ToolState,
} from "@violette/contracts";
import {
  BlobStore,
  DurableTransport,
  FsAudit,
  JsonlCanon,
  ReferenceCompiler,
  SimulatedCrash,
  ToolFileMutator,
  type CrashPoint,
  type JsonlCanonOptions,
} from "@violette/conformance";
import {
  createRuntimeCore,
  type CompileInput,
  type HostProviderConfiguration,
  type HostProviderFactory,
  type RuntimeCore,
  type RuntimeCoreOptions,
} from "../../src/index.ts";
import { TestToolGateway } from "./gateway.ts";

export const PROJECT_ID = "violette-project";
export const TASK_ID = "task-1";
export const BRANCH_ID = "main";

export interface HarnessOptions {
  dir: string;
  crashAt?: CrashPoint;
  retainFromSeq?: number;
  reconcilePolicy?: "hash_if_decisive" | "always_ask";
  leaseOverride?: CanonLeaseOverrideRequest;
  repair?: { decisionId: string; confirmed: true };
  sizeWarningBytes?: number;
  maxQueuedEvents?: number;
  provider?: HostProviderConfiguration;
  providerFactory?: HostProviderFactory;
  /** Opt in to ADR-0004 app-close run interruption (default false here). */
  interruptNonTerminalRunsOnInit?: boolean;
}

/**
 * Test-only composition of RuntimeCore with the frozen reference fakes for
 * Canon, blobs, file mutation, and Compile. The runtime itself is the real A1
 * implementation under test; the other tracks are stand-ins.
 */
export class HarnessSystem {
  readonly root: string;
  readonly core: RuntimeCore;
  readonly canon: JsonlCanon;
  readonly transport: DurableTransport;
  readonly blobs: BlobStore;
  readonly audit: FsAudit;
  readonly mutator: ToolFileMutator;
  readonly snapshotSource: { attestVerifiedSnapshot(): Promise<CanonSnapshot> };
  readonly hooks: {
    appendCanonBytes?: (bytes: string) => Promise<void>;
    fsAudit?: () => readonly import("@violette/conformance").FsAuditEntry[];
  };

  private readonly internals: {
    canon: JsonlCanon;
    transport: DurableTransport;
  };

  private constructor(input: {
    root: string;
    core: RuntimeCore;
    canon: JsonlCanon;
    transport: DurableTransport;
    blobs: BlobStore;
    audit: FsAudit;
    mutator: ToolFileMutator;
    snapshotSource: { attestVerifiedSnapshot(): Promise<CanonSnapshot> };
  }) {
    this.root = input.root;
    this.core = input.core;
    this.canon = input.canon;
    this.transport = input.transport;
    this.blobs = input.blobs;
    this.audit = input.audit;
    this.mutator = input.mutator;
    this.snapshotSource = input.snapshotSource;
    this.internals = { canon: input.canon, transport: input.transport };
    this.hooks = {
      appendCanonBytes: async (bytes: string) => {
        await appendFile(join(input.root, ".violette", "canon", `${BRANCH_ID}.branch`), bytes, "utf8");
      },
      fsAudit: () => input.audit.entries,
    };
  }

  static async create(options: HarnessOptions): Promise<HarnessSystem> {
    await mkdir(join(options.dir, ".violette", "canon"), { recursive: true });
    const audit = new FsAudit();
    const clock = (): string => new Date().toISOString();
    const newId = (): string => randomUUID();
    const canonOptions: JsonlCanonOptions = {
      dir: join(options.dir, ".violette", "canon"),
      branchId: BRANCH_ID,
      audit,
      clock,
      ...(options.leaseOverride === undefined ? {} : { leaseOverride: options.leaseOverride }),
      ...(options.repair === undefined ? {} : { repair: options.repair }),
      ...(options.sizeWarningBytes === undefined
        ? {}
        : { sizeWarningBytes: options.sizeWarningBytes }),
      ...(options.crashAt === undefined ? {} : { crashAt: options.crashAt }),
    };
    const canon = new JsonlCanon(canonOptions);
    await canon.init();
    const transport = new DurableTransport(canon, {
      ...(options.retainFromSeq === undefined ? {} : { retainFromSeq: options.retainFromSeq }),
      ...(options.maxQueuedEvents === undefined
        ? {}
        : { maxQueuedEvents: options.maxQueuedEvents }),
    });
    const blobs = new BlobStore(options.dir, audit);
    await blobs.init();
    const mutator = new ToolFileMutator({
      projectRoot: options.dir,
      blobs,
      audit,
      ...(options.crashAt === undefined ? {} : { crashAt: options.crashAt }),
    });
    const gateway = new TestToolGateway({
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      canon,
      transport,
      blobs,
      mutator,
      now: clock,
      newId,
      ...(options.crashAt === undefined ? {} : { crashAt: options.crashAt }),
    });

    const snapshotSource = {
      async attestVerifiedSnapshot(): Promise<CanonSnapshot> {
        const verified = await canon.verify();
        if (!verified.ok) {
          throw violetteError("COMPILE_UNVERIFIED_CANON", "Canon failed verification", {
            details: {
              repairable: verified.repairable,
              rowsRead: verified.rowsRead,
            },
          });
        }
        const rows = await canon.readAll();
        return {
          branchId: BRANCH_ID,
          rows,
          verified: true,
          lastRowHash: verified.lastRowHash,
          rowCount: rows.length,
          snapshotDigest: computeSnapshotDigest(rows),
        };
      },
    };

    const leaseBreak = canon.consumeLeaseBreak();
    const repairTicket = canon.consumeRepairTicket();
    const coreOptions: RuntimeCoreOptions = {
      scope: { projectId: PROJECT_ID, taskId: TASK_ID, branchId: BRANCH_ID },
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
      snapshots: snapshotSource,
      evidence: {
        observedContentHash: (targetPath: string) => mutator.hashExisting(targetPath),
        tempPresent: (targetPath: string, toolCallId: string) =>
          mutator.tempPresent(targetPath, toolCallId),
        cleanupTemp: (targetPath: string, toolCallId: string) =>
          mutator.cleanupTemp(targetPath, toolCallId),
      },
      recovery: {
        reconcilePolicy: options.reconcilePolicy ?? "hash_if_decisive",
        interruptNonTerminalRunsOnInit: options.interruptNonTerminalRunsOnInit ?? false,
      },
      isUnrecoverable: (error: unknown) => error instanceof SimulatedCrash,
    };
    const core = createRuntimeCore(coreOptions);
    await core.init();
    return new HarnessSystem({
      root: options.dir,
      core,
      canon,
      transport,
      blobs,
      audit,
      mutator,
      snapshotSource,
    });
  }

  // ------------------------------------------------- conformance-compatible

  async startTask(input: { objective: string; message: string; commandId?: string }) {
    return this.core.startTask(input);
  }

  async propose(input: {
    toolName: ToolName;
    args: ToolArguments;
    commandId?: string;
    providerToolCallId?: string | null;
  }) {
    return this.core.propose(input);
  }

  async decide(input: {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId?: string | null;
    reason?: string | null;
    commandId?: string;
  }) {
    return this.core.decide(input);
  }

  async execute(input: { toolCallId: string; proposalHash: string; commandId?: string }) {
    return this.core.execute(input);
  }

  async cancel(input: { reason?: string | null; commandId?: string } = {}) {
    return this.core.cancel(input);
  }

  async reconcile(input: {
    toolCallId: string;
    resolution: "applied" | "not_applied";
    decisionId: string;
    note?: string | null;
    commandId?: string;
  }) {
    return this.core.reconcile(input);
  }

  async completeRun() {
    return this.core.completeRun();
  }

  async appendSessionSummary(input: { summary: string; commandId?: string }) {
    return this.core.appendSessionSummary(input);
  }

  async compile(input: CompileInput): Promise<CompileResult> {
    return this.core.compile(input);
  }

  async startTurn(
    provider: ProviderPort,
    options: {
      messages?: readonly ProviderMessage[];
      tools?: readonly ToolDefinition[];
      iteration?: number;
    } = {},
  ) {
    return this.core.startTurn(provider, options);
  }

  async runAgentLoop(provider: ProviderPort, options?: Parameters<RuntimeCore["runAgentLoop"]>[1]) {
    return this.core.runAgentLoop(provider, options ?? {});
  }

  subscribe(afterSeq: number): AsyncIterable<EventEnvelope> {
    return this.transport.subscribe(afterSeq);
  }

  async events(): Promise<readonly EventEnvelope[]> {
    return this.core.events();
  }

  verifyCanon(): Promise<CanonVerifyResult> {
    return this.canon.verify();
  }

  async headSeq(): Promise<number> {
    return this.core.headSeq();
  }

  attestCanonSnapshot(): Promise<CanonSnapshot> {
    return this.snapshotSource.attestVerifiedSnapshot();
  }

  async sizeMetric() {
    return this.canon.sizeMetric();
  }

  async verificationCost(): Promise<{ bytes: number; rows: number; durationMs: number }> {
    const started = Date.now();
    const rows = await this.canon.readAll();
    const verified = await this.canon.verify();
    const durationMs = Date.now() - started;
    return {
      bytes: rows.reduce((total, row) => total + Buffer.byteLength(JSON.stringify(row), "utf8"), 0),
      rows: rows.length,
      durationMs: verified.ok ? durationMs : 0,
    };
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

  async dispose(): Promise<void> {
    await this.core.dispose().catch(() => undefined);
    await this.internals.transport.close().catch(() => undefined);
    await this.internals.canon.close().catch(() => undefined);
  }
}

