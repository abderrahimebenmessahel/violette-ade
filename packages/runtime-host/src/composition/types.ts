import type {
  CanonLeaseBrokenPayload,
  ContractVersion,
  CanonLeaseOverrideRequest,
  CanonLeaseRecord,
  CanonPort,
  CanonRepairRequest,
  CanonRepairTicket,
  CompilePort,
  EventTransport,
  ProviderConfig,
  RunState,
  SecretRef,
  StreamFrame,
  ToolGateway,
  ToolName,
} from "@violette/contracts";

/**
 * Host composition surface (A3).
 *
 * These are host-level ports, not a second wire contract. The frozen contract
 * ports remain the only shapes that cross the runtime boundary. This file
 * names the responsibilities the A3 host needs from A1 (runtime core), A2
 * (Canon + Compile) and A4 (blobs + tool gateway) so the sidecar can be
 * composed without any of those packages knowing about Theia or stdio.
 */

export interface RuntimeScope {
  projectId: string;
  taskId: string;
  branchId: string;
}

export interface RuntimeHostPaths {
  /** Injected application data root. Never derived from the repository. */
  storageRoot: string;
  /** Injected Canon directory (normally `<storageRoot>/.violette/canon`). */
  canonDir: string;
  /** Injected blob directory (normally `<storageRoot>/.violette/blobs`). */
  blobDir: string;
  /** Root the `read`/`write`/`edit` tools are confined to. */
  projectRoot: string;
}

/** Explicit provider configuration. No environment value or default endpoint. */
export interface HostProviderConfiguration {
  config: ProviderConfig;
  /**
   * Network egress is opt-in. An `http` provider is rejected unless the host
   * turned this on and supplied a credential boundary.
   */
  networkEnabled: boolean;
  /** Explicit exception for an HTTP loopback development provider. */
  allowLoopbackHttp?: boolean;
  /** Explicit exception for private/local-network provider endpoints. */
  allowPrivateNetwork?: boolean;
  /** Bounds provider headers and stream lifetime in milliseconds. */
  timeoutMs?: number;
}

/** Additive initialize diagnostic: whether this runtime has a provider. */
export interface ProviderSummary {
  configured: boolean;
  providerId: string | null;
  model: string | null;
  transport: "fake" | "http" | null;
}

export interface RuntimeHostConfig extends RuntimeHostPaths {
  scope: RuntimeScope;
  /** Human repair decision for an incomplete final Canon frame. */
  repair: CanonRepairRequest | null;
  /** Human lease override for ambiguous or legacy Canon ownership. */
  leaseOverride: CanonLeaseOverrideRequest | null;
  provider: HostProviderConfiguration | null;
  /** JSON-RPC frame cap. */
  maxFrameBytes: number;
  /** Per-subscription durable event queue bound. */
  subscriptionQueue: number;
}

/** Durable control records produced by opening Canon, before normal operation. */
export interface CanonControlRecords {
  /** Append `canon.lease_broken` before any other row when non-null. */
  leaseBreak: CanonLeaseBrokenPayload | null;
  /** Append `canon.repaired` before normal operation when non-null. */
  repair: CanonRepairTicket | null;
  /** The lease this process holds after open (null when the port hides it). */
  lease: CanonLeaseRecord | null;
}

export interface CanonOpenOptions {
  canonDir: string;
  branchId: string;
  now: () => string;
  newId: () => string;
  repair: CanonRepairRequest | null;
  leaseOverride: CanonLeaseOverrideRequest | null;
}

export interface CanonOpenResult {
  canon: CanonPort;
  controls: CanonControlRecords;
}

/**
 * A2 obligation: acquire the single-writer lease, verify the branch, perform
 * the (human-authorized) repair/override, and return the control records the
 * runtime core must append before its own start/restart event.
 */
export interface CanonFactory {
  open(options: CanonOpenOptions): Promise<CanonOpenResult>;
}

/**
 * Minimal content-addressed blob surface needed by the tool gateway. A4 may
 * adapt its store to this; the exact ref encoding is A4's choice.
 */
export interface BlobStorePort {
  readonly root: string;
  init(): Promise<void>;
  put(bytes: Uint8Array): Promise<{ hash: string; ref: string }>;
  read(hash: string): Promise<Uint8Array | null>;
  close?(): Promise<void>;
}

export interface BlobStoreFactory {
  open(options: { blobDir: string }): Promise<BlobStorePort>;
}

export interface CompileFactory {
  create(): CompilePort;
}

export interface ToolGatewayFactoryOptions {
  scope: RuntimeScope;
  projectRoot: string;
  blobs: BlobStorePort;
  /** Append/publish through the host transport, never directly to Canon. */
  transport: EventTransport;
  canon: CanonPort;
  now: () => string;
  newId: () => string;
}

export interface ToolGatewayFactory {
  create(options: ToolGatewayFactoryOptions): ToolGateway;
}

/** Platform literal used by `runtime.started` / `runtime.restarted`. */
export type RuntimePlatform = "win32" | "linux" | "darwin" | "other";

export interface RuntimeCoreInitResult {
  runState: RunState;
  runId: string | null;
  /** Optional recovery detail for diagnostics; never required by the wire. */
  recoveredTools?: number;
  unresolvedOutcomeCount?: number;
}

export interface RuntimeCoreOptions {
  scope: RuntimeScope;
  canon: CanonPort;
  /** Durable publish-after-fsync transport owned by the host. */
  transport: EventTransport;
  blobs: BlobStorePort;
  compile: CompilePort;
  tools: ToolGateway;
  /**
   * Control records from Canon open. The core MUST append them, in order,
   * before `runtime.started`/`runtime.restarted`, then call recovery.
   */
  controls: CanonControlRecords;
  provider: HostProviderConfiguration | null;
  /** Credential boundary or null when no provider credential is available. */
  secrets: SecretBoundary | null;
  now: () => string;
  newId: () => string;
  platform: RuntimePlatform;
  nodeVersion: string;
  pid: number;
}

export interface RuntimeCore {
  /**
   * Replay the verified branch, append control + runtime events, reconcile
   * in-flight work, and only then resolve. The host serves no command before
   * this settles.
   */
  init(): Promise<RuntimeCoreInitResult>;
  startTask(input: {
    objective: string;
    message: string;
    commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  cancel(input?: {
    reason?: string | null;
    commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  propose(input: {
    toolName: ToolName;
    args: unknown;
    commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  decide(input: {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId: string | null;
    reason: string | null;
    commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  execute(input: {
    toolCallId: string;
    proposalHash: string;
    commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  reconcile(input: {
    toolCallId: string;
    resolution: "applied" | "not_applied";
    decisionId: string;
    note: string | null;
    commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  appendSessionSummary(input: {
    summary: string;
    commandId?: string;
    contractVersion: ContractVersion;
  }): Promise<unknown>;
  runState(): RunState;
  runId(): string | null;
  /**
   * Release in-memory resources. Must not close the transport or Canon; the
   * host owns those and releases the lease last.
   */
  dispose(): Promise<void>;
}

export interface RuntimeCoreFactory {
  create(options: RuntimeCoreOptions): Promise<RuntimeCore> | RuntimeCore;
}

export interface CompositionFactories {
  canon: CanonFactory;
  blobs: BlobStoreFactory;
  compile: CompileFactory;
  tools: ToolGatewayFactory;
  runtime: RuntimeCoreFactory;
}

export interface ComposeRuntimeOptions {
  /** Injectable clock for deterministic tests; defaults to the wall clock. */
  now?: () => string;
  /** Injectable id source for deterministic tests; defaults to randomUUID. */
  newId?: () => string;
  /**
   * The only boundary through which a provider credential can be obtained.
   * The sidecar binary supplies none, so `http` fails closed.
   */
  secrets?: SecretBoundary | null;
  transport?: {
    /**
     * Testing hook for retained-history simulation. Production uses 0: the
     * whole branch is retained and replay is contiguous from seq 0.
     */
    retainFromSeq?: number;
  };
}

/** A credential boundary. The only place a secret value may be produced. */
export interface SecretBoundary {
  /** Resolve at the last responsible moment. Never serialized or logged. */
  resolve(ref: SecretRef): Promise<string>;
}

/** Embedder-supplied credential source (OS keychain adapter, test double). */
export interface SecretSource {
  read(handle: string): Promise<string | null>;
}

/**
 * Ephemeral stream source. Frames are delivered over the existing
 * `violette/event` notification with `event.durable: false`, have no durable
 * seq, and are never replayed. A producer is optional.
 */
export interface StreamSource {
  subscribe(listener: (frame: StreamFrame) => void): () => void;
}

/** The host view used by the JSON-RPC server. */
export interface HostedRuntime {
  readonly scope: RuntimeScope;
  readonly core: RuntimeCore;
  readonly transport: EventTransport;
  readonly startup: RuntimeCoreInitResult;
  /** Optional read-only Canon view used to resolve run contract versions. */
  readonly canon?: CanonPort;
  /** Optional ephemeral StreamFrame producer. */
  readonly streams?: StreamSource;
  /** Additive provider status for the initialize result and the shell UI. */
  readonly provider?: ProviderSummary;
}

export interface OpenRuntime extends HostedRuntime {
  readonly canon: CanonPort;
  readonly controls: CanonControlRecords;
  dispose(): Promise<void>;
}

export interface RuntimeComposition {
  /**
   * Open the single runtime for this host. Called once. Resolves only after
   * lease acquisition, Canon verification/repair, runtime replay, the startup
   * event, and crash reconciliation have completed.
   */
  open(config: RuntimeHostConfig): Promise<OpenRuntime>;
}
