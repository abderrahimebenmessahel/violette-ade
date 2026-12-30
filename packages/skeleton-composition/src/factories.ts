import type { CompilePort, ToolGateway } from "@violette/contracts";
import { createCommandExecutor, type CommandExecutorPort } from "@violette/command-exec";
import { PureCompiler } from "@violette/compile";
import {
  composeRuntime,
  type BlobStoreFactory,
  type CanonFactory,
  type CompileFactory,
  type CompositionFactories,
  type RuntimeComposition,
  type SecretBoundary,
  type ToolGatewayFactory,
} from "@violette/runtime-host";
import { CompositionAudit } from "./audit.ts";
import { createBlobStore, type CompositionBlobs } from "./blobs.ts";
import { openCanon } from "./canon.ts";
import type { CompositionFaults } from "./faults.ts";
import { RealToolGateway } from "./gateway.ts";
import { createRuntimeFactory, rememberGateway } from "./runtime.ts";
import { StreamHub } from "./streaming.ts";

export interface FactoryState {
  readonly audit: CompositionAudit;
  readonly faults: CompositionFaults | null;
  readonly reconcilePolicy: "hash_if_decisive" | "always_ask";
  readonly sizeWarningBytes: number | undefined;
  readonly interruptNonTerminalRunsOnInit?: boolean;
  readonly streams: StreamHub;
  readonly commandExecutor: CommandExecutorPort | null;
  blobs: CompositionBlobs | null;
  gateway: RealToolGateway | null;
}

export function createFactoryState(options: {
  faults?: CompositionFaults | null;
  reconcilePolicy?: "hash_if_decisive" | "always_ask";
  sizeWarningBytes?: number;
  streams?: StreamHub;
  interruptNonTerminalRunsOnInit?: boolean;
  commandExecutor?: CommandExecutorPort | null;
} = {}): FactoryState {
  return {
    audit: new CompositionAudit(),
    faults: options.faults ?? null,
    reconcilePolicy: options.reconcilePolicy ?? "hash_if_decisive",
    sizeWarningBytes: options.sizeWarningBytes,
    ...(options.interruptNonTerminalRunsOnInit === undefined
      ? {}
      : { interruptNonTerminalRunsOnInit: options.interruptNonTerminalRunsOnInit }),
    streams: options.streams ?? new StreamHub(),
    commandExecutor: options.commandExecutor ?? null,
    blobs: null,
    gateway: null,
  };
}

/**
 * The one wiring table. A3's `composeRuntime` owns the order and the shutdown
 * order; this table only names the concrete A1/A2/A4 factories.
 */
export function makeFactories(state: FactoryState): CompositionFactories {
  const canon: CanonFactory = {
    open: async (options) => {
      const opened = await openCanon(
        {
          canonDir: options.canonDir,
          branchId: options.branchId,
          now: options.now,
          newId: options.newId,
          repair: options.repair,
          leaseOverride: options.leaseOverride,
          ...(state.sizeWarningBytes === undefined
            ? {}
            : { sizeWarningBytes: state.sizeWarningBytes }),
        },
        { faults: state.faults, audit: state.audit },
      );
      return { canon: opened.canon, controls: opened.controls };
    },
  };

  const blobs: BlobStoreFactory = {
    open: async ({ blobDir }) => {
      const store = createBlobStore(blobDir, state.audit);
      state.blobs = store;
      return store;
    },
  };

  const compile: CompileFactory = {
    create: (): CompilePort => new PureCompiler(),
  };

  const tools: ToolGatewayFactory = {
    create: (options): ToolGateway => {
      const blobs = state.blobs;
      if (blobs === null) {
        throw new Error("composition wiring: blobs must be opened before the tool gateway");
      }
      const gateway = new RealToolGateway({
        scope: { projectId: options.scope.projectId, taskId: options.scope.taskId },
        projectRoot: options.projectRoot,
        blobs,
        canon: options.canon,
        transport: options.transport,
        now: options.now,
        newId: options.newId,
        audit: state.audit,
        commandExecutor: state.commandExecutor ?? createCommandExecutor(),
        faults: state.faults,
      });
      state.gateway = gateway;
      rememberGateway(gateway);
      return gateway;
    },
  };

  const runtime = createRuntimeFactory({
    faults: state.faults,
    reconcilePolicy: state.reconcilePolicy,
    streams: state.streams,
    ...(state.interruptNonTerminalRunsOnInit === undefined
      ? {}
      : { interruptNonTerminalRunsOnInit: state.interruptNonTerminalRunsOnInit }),
  });

  return { canon, blobs, compile, tools, runtime };
}

/** One A3 composition over the real factories. */
export function buildRuntimeComposition(options: {
  faults?: CompositionFaults | null;
  reconcilePolicy?: "hash_if_decisive" | "always_ask";
  sizeWarningBytes?: number;
  retainFromSeq?: number;
  secrets?: SecretBoundary | null;
  interruptNonTerminalRunsOnInit?: boolean;
  commandExecutor?: CommandExecutorPort | null;
} = {}): { composition: RuntimeComposition; state: FactoryState; streams: StreamHub } {
  const state = createFactoryState(options);
  const hub = state.streams;
  const inner = composeRuntime(makeFactories(state), {
    ...(options.retainFromSeq === undefined || options.retainFromSeq === 0
      ? {}
      : { transport: { retainFromSeq: options.retainFromSeq } }),
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
  });
  // Attach the ephemeral producer without changing the A3 open surface. A3's
  // runSidecarHost forwards frames when present and is a no-op otherwise.
  const composition: RuntimeComposition = {
    open: async (config) => {
      const runtime = await inner.open(config);
      return Object.assign(runtime, { streams: hub });
    },
  };
  return { composition, state, streams: hub };
}

export type { BlobStoreFactory, CanonFactory, CompileFactory, ToolGatewayFactory };
