import type {
  CanonLeaseBrokenPayload,
  CanonPort,
  CanonRepairTicket,
  CompilePort,
  EventTransport,
  ProviderConfig,
  ProviderPort,
  RunPolicy,
  RunState,
  SecretRef,
  StreamFrame,
  ToolGateway,
  ToolName,
} from "@violette/contracts";

/**
 * Host composition surface (structurally identical to A3's
 * `packages/runtime-host/src/composition/types.ts`).
 *
 * This package deliberately does not import the runtime-host package: the
 * same shapes are restated here so A1 can be built and tested independently.
 * A3 constructs `createRuntimeCore(options)` with its own structurally
 * identical values. Keep these two files in sync at integration.
 */
export interface RuntimeScope {
  projectId: string;
  taskId: string;
  branchId: string;
}

export interface CanonControlRecords {
  /** Append `canon.lease_broken` before any other row when non-null. */
  leaseBreak: CanonLeaseBrokenPayload | null;
  /** Append `canon.repaired` before normal operation when non-null. */
  repair: CanonRepairTicket | null;
  /** The lease this process holds after open (diagnostics only). */
  lease: unknown | null;
}

export interface BlobStorePort {
  readonly root?: string;
  init?(): Promise<void>;
  put?(bytes: Uint8Array): Promise<{ hash: string; ref: string }>;
  /** Read content-addressed bytes by ref/hash; null when absent. */
  read(hash: string): Promise<Uint8Array | null>;
  close?(): Promise<void>;
}

/** Credential boundary. The only place a secret value may be produced. */
export interface SecretBoundary {
  resolve(ref: SecretRef): Promise<string>;
}

export interface HostProviderConfiguration {
  config: ProviderConfig;
  /** Network egress is opt-in. An `http` provider is rejected unless true. */
  networkEnabled: boolean;
  /** Explicit exception for an HTTP loopback development provider. */
  allowLoopbackHttp?: boolean;
  /** Explicit exception for private/local-network provider endpoints. */
  allowPrivateNetwork?: boolean;
  /** Bounds provider headers and stream lifetime in milliseconds. */
  timeoutMs?: number;
}

/**
 * Host-supplied provider constructor for an explicitly configured provider
 * whose transport is not built into RuntimeCore (the deterministic E2E local
 * provider). Normal builds do not inject one, so a `fake` configuration fails
 * closed instead of acquiring an implicit provider.
 */
export type HostProviderFactory = (
  configuration: HostProviderConfiguration,
) => ProviderPort;

/** Ephemeral StreamFrame sink (A3's StreamHub / sidecar stream delivery). */
export interface StreamFrameSink {
  publish(frame: StreamFrame): void;
}

export type RuntimePlatform = "win32" | "linux" | "darwin" | "other";

export interface RuntimeCoreInitResult {
  runState: RunState;
  runId: string | null;
  recoveredTools?: number;
  unresolvedOutcomeCount?: number;
}

/**
 * Attested snapshot source (A2).
 *
 * A3's composition interface currently has no slot for this capability; the
 * optional field below is A1's extension and is required only by `compile()`.
 * Without it, `compile()` fails closed with COMPILE_UNVERIFIED_CANON and
 * never fabricates an attestation.
 */
export interface VerifiedSnapshotSource {
  attestVerifiedSnapshot(): Promise<import("@violette/contracts").CanonSnapshot>;
}

/**
 * File-state evidence supplied by the execution track (A4).
 *
 * RuntimeCore never reads the project filesystem. Without this capability,
 * recovery still emits `tool.outcome_unknown` and blocks the run, but only a
 * human decision can resolve the tool (fail closed).
 */
export interface ToolEvidenceSource {
  observedContentHash(targetPath: string): Promise<string | null>;
  tempPresent?(targetPath: string, toolCallId: string): Promise<boolean>;
  cleanupTemp?(targetPath: string, toolCallId: string): Promise<void>;
}

export type RecoveryReconcilePolicy = "hash_if_decisive" | "always_ask";

export interface RuntimeCoreOptions {
  scope: RuntimeScope;
  /** Read/verify surface. The host owns its lifecycle. */
  canon: CanonPort;
  /** Durable persist-then-publish transport. The host owns its lifecycle. */
  transport: EventTransport;
  /** Content-addressed store used for `read` projections. Host-owned. */
  blobs: BlobStorePort;
  /** Pure compiler (A2). */
  compile: CompilePort;
  /** Host-controlled tool boundary (A4). */
  tools: ToolGateway;
  /** Control records produced by opening Canon; appended before startup. */
  controls: CanonControlRecords;
  /** Explicit provider configuration, or null when none is configured. */
  provider: HostProviderConfiguration | null;
  /** Credential boundary, or null when no credential is available. */
  secrets: SecretBoundary | null;
  now: () => string;
  newId: () => string;
  platform: RuntimePlatform;
  nodeVersion: string;
  pid: number;

  // ---- A1 extensions (optional; A3 may add them to its interface) ----
  /** Required only by `compile()`. */
  snapshots?: VerifiedSnapshotSource;
  /** Enables hash-evidence reconciliation during recovery. */
  evidence?: ToolEvidenceSource;
  policy?: {
    maxOutputBytes?: number;
    maxToolIterations?: number;
  };
  recovery?: {
    reconcilePolicy?: RecoveryReconcilePolicy;
    /**
     * Multi-task startup rule (ADR-0004 §4.3): a non-terminal run recovered at
     * init is terminalized with the existing `run.failed` event and
     * `INTERNAL_ERROR` (`details.reason: "app_closed"`); it is never resumed.
     * Defaults to true. In-process crash-recovery fixtures opt out to preserve
     * their pre-interruption recovery characterization.
     */
    interruptNonTerminalRunsOnInit?: boolean;
  };
  /** Conversation history bound for provider turns (default 20). */
  maxContextMessages?: number;
  /** Bound on retained ephemeral stream frames (default 4096). */
  maxStreamFrames?: number;
  /**
   * Host classifier for errors that mean process death rather than a handled
   * failure (used by crash-injection tests). When true, no further writes are
   * attempted and the original error is rethrown.
   */
  isUnrecoverable?: (error: unknown) => boolean;
  /** Ephemeral stream-frame sink; frames are never durable and never replayed. */
  streams?: StreamFrameSink;
  /**
   * Explicit provider constructor for a configured non-HTTP transport. Only an
   * explicitly designated build injects this; otherwise a `fake` provider
   * configuration is refused with PROVIDER_CONFIG_REQUIRED.
   */
  providerFactory?: HostProviderFactory;
}

export interface RunPolicyDefaults {
  maxOutputBytes: number;
  maxToolIterations: number;
}

export const DEFAULT_RUN_POLICY: RunPolicyDefaults = {
  maxOutputBytes: 64 * 1024,
  maxToolIterations: 8,
};

export const MAX_CONTEXT_MESSAGES_DEFAULT = 20;
export const MAX_STREAM_FRAMES_DEFAULT = 4096;

/** Builds the immutable per-run policy. `approvalMode` is fixed by contract. */
export function buildRunPolicy(options: RuntimeCoreOptions): RunPolicy {
  return {
    approvalMode: "mutations_only",
    maxOutputBytes: options.policy?.maxOutputBytes ?? DEFAULT_RUN_POLICY.maxOutputBytes,
    maxToolIterations:
      options.policy?.maxToolIterations ?? DEFAULT_RUN_POLICY.maxToolIterations,
  };
}

export function assertRuntimeCoreOptions(options: RuntimeCoreOptions): void {
  const requiredStrings: Array<[string, unknown]> = [
    ["scope.projectId", options.scope?.projectId],
    ["scope.taskId", options.scope?.taskId],
    ["scope.branchId", options.scope?.branchId],
    ["nodeVersion", options.nodeVersion],
  ];
  for (const [name, value] of requiredStrings) {
    if (typeof value !== "string" || value.length === 0) {
      throw new TypeError(`createRuntimeCore: ${name} must be a non-empty string`);
    }
  }
  for (const [name, value] of Object.entries({
    canon: options.canon,
    transport: options.transport,
    blobs: options.blobs,
    compile: options.compile,
    tools: options.tools,
    controls: options.controls,
  })) {
    if (typeof value !== "object" || value === null) {
      throw new TypeError(`createRuntimeCore: ${name} is required`);
    }
  }
  for (const [name, value] of [
    ["now", options.now],
    ["newId", options.newId],
  ] as const) {
    if (typeof value !== "function") {
      throw new TypeError(`createRuntimeCore: ${name} must be a function`);
    }
  }
  if (typeof options.pid !== "number" || !Number.isSafeInteger(options.pid)) {
    throw new TypeError("createRuntimeCore: pid must be an integer");
  }
  if (!["win32", "linux", "darwin", "other"].includes(options.platform)) {
    throw new TypeError("createRuntimeCore: platform must be win32|linux|darwin|other");
  }
}

export type { ToolName };
