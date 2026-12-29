/**
 * Verification vocabulary shared by the runner, the CLI, and test cases.
 *
 * The four statuses are deliberately closed: PASS and FAIL mean an executable
 * check ran, NOT_RUN means it did not run for a stated reason, and
 * NOT_APPLICABLE means the requirement does not apply to this artifact.
 * Absence of evidence is never encoded as PASS.
 */
import type {
  ConformanceTarget,
  CreateSystemOptions,
  ScenarioResult,
} from "@violette/conformance";

export type VerificationStatus = "PASS" | "FAIL" | "NOT_RUN" | "NOT_APPLICABLE";

export type VerificationMode = "baseline" | "real" | "static";

export type ImplementationOwner =
  | "A1"
  | "A2"
  | "A3"
  | "A4"
  | "A5"
  | "A6"
  | "M1"
  | "M2"
  | "M3"
  | "B1"
  | "B2"
  | "B3"
  | "C1"
  | "C2"
  | "C3"
  | "C4"
  | "C5"
  | "COORDINATOR";

export type VerificationLayer =
  | "toolchain"
  | "build"
  | "unit"
  | "conformance-baseline"
  | "conformance-real"
  | "integration"
  | "e2e"
  | "security"
  | "performance";

export interface VerificationEntry {
  /** Stable identifier. Scenario/traceability ids are embedded, not invented twice. */
  id: string;
  title: string;
  layer: VerificationLayer;
  mode: VerificationMode;
  status: VerificationStatus;
  /** Implementation owner(s) a failure routes to. Empty only for workspace-wide checks. */
  owners: ImplementationOwner[];
  /** Frozen requirement or A6 objective this entry is evidence for. */
  requirement: string;
  detail: string | null;
  /** Present for NOT_RUN / NOT_APPLICABLE. */
  reason: string | null;
  durationMs: number | null;
  /** True when NOT_RUN must block the release gate. NOT_RUN never becomes PASS. */
  blocking: boolean;
  evidence: string[];
}

export interface ManifestSummary {
  pass: number;
  fail: number;
  notRun: number;
  notApplicable: number;
  blockingNotRun: number;
}

export interface VerificationManifest {
  manifestVersion: "1.0.0";
  generatedAt: string;
  generator: string;
  toolchain: {
    node: string;
    npm: string;
    platform: string;
    arch: string;
  };
  workspace: {
    root: string;
    packages: Array<{ name: string; version: string; path: string }>;
  };
  run: {
    id: string;
    mode: "auto" | "baseline" | "real";
    selectedLayers: string[];
    gitHead: string | null;
    dirty: boolean | null;
  };
  composition: {
    mode: "baseline" | "real";
    name: string;
    source: string | null;
    /** True when the composed target is the frozen reference target. */
    referenceFakes: boolean;
    targetName: string | null;
  };
  summary: ManifestSummary;
  entries: VerificationEntry[];
}

/** A frozen conformance result plus its routing metadata. */
export interface RoutedScenarioResult {
  result: ScenarioResult;
  mode: "baseline" | "real";
  owners: ImplementationOwner[];
  invariants: readonly string[];
}

export interface CaseRequires {
  /** Optional target capabilities a case depends on. */
  targetCapabilities?: readonly string[];
  /** Case spawns a sidecar through the composition module. */
  sidecar?: boolean;
  /** Case launches a packaged application. */
  packagedApp?: boolean;
}

export interface CaseContext {
  mode: "baseline" | "real";
  target: ConformanceTarget;
  composition: SkeletonComposition;
  workspaceRoot: string;
  artifactsDir: string;
  /** Per-case empty directory, created by the runner. */
  tempDir: string;
  log(message: string): void;
}

export interface VerificationCase {
  id: string;
  title: string;
  layer: "integration" | "e2e";
  requirement: string;
  /** Explicit failure owners when invariant prefixes are not enough. */
  owners?: readonly ImplementationOwner[];
  /** Frozen invariant ids this case exercises (for routing and traceability). */
  invariants?: readonly string[];
  /** Frozen traceability rows this case fully closes when it passes on the real implementation. */
  closes?: readonly string[];
  requires?: CaseRequires;
  /**
   * Set false only for a documented contract issue that cannot pass. A real-mode
   * NOT_RUN is blocking by default so `--strict` cannot green by omission.
   */
  blockingNotRun?: boolean;
  run(context: CaseContext): Promise<void>;
}

export class CaseNotRun extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaseNotRun";
  }
}

export class CaseNotApplicable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaseNotApplicable";
  }
}

/**
 * The composition contract between A6 and the integrated skeleton.
 *
 * A real implementation supplies a module exporting `createComposition()` that
 * returns this object. The module may adapt A1-A4 factories; A6 never imports a
 * production package directly and never hard-codes a package path.
 */
export interface SidecarSpawnRequest {
  dir: string;
  projectId: string;
  taskId: string;
  /** Requested transport queue bound; the adapter maps it to its own flag. */
  maxQueuedEvents?: number;
}

export interface SidecarSpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  capabilities?: {
    /**
     * The composed sidecar provides *bounded subscription* backpressure that is
     * observable over the real stdio pipe: a slow subscriber overflows the
     * bounded durable queue, the subscription fails with typed `BACKPRESSURE`
     * carrying `lastDeliveredSeq`, and `violette/subscription_failed` crosses
     * the pipe; `subscribe(lastDeliveredSeq)` resynchronizes.
     *
     * This is NOT a claim about OS-level stdio write backpressure (a blocked
     * parent reader stalling the child's writes). On Windows Node 22.24.0 that
     * premise is not observable and is NOT_CLAIMED; see INT-14 and
     * docs/integration/VERIFICATION_HARDENING.md.
     */
    backpressureOverPipe?: boolean;
  };
}

export interface CompositionExtensions {
  /** Real layout of the Canon branch file, for corruption/lease probes. */
  canonBranchPath?(root: string): string;
  /** Real layout of the writer lease, for the CANON-1c fencing probe. */
  leasePath?(root: string): string;
  /**
   * Test-only hook: replace the live lease's fencing token and return a
   * restore function. This models a non-cooperating writer stealing the lock,
   * which is exactly what CANON-1c must reject at the next append. The real
   * composition owns this because the on-disk lease format is implementation
   * defined.
   */
  stealWriterLease?(root: string): Promise<{ restore(): Promise<void>; stolenToken: string }>;
}

export interface PackagedE2eDescriptor {
  /** Optional explicit executable, relative to the workspace root. */
  executable?: string;
  /** Name of the window test-control surface. Defaults to `__violetteE2E`. */
  controlSurface?: string;
}

export interface SkeletonComposition {
  readonly compositionVersion: "1";
  /** `reference` is the frozen fake; `real` is the integrated walking skeleton. */
  readonly kind: "reference" | "real";
  readonly name: string;
  readonly packages?: Record<string, string>;
  createTarget(options?: { workspaceRoot?: string }): ConformanceTarget | Promise<ConformanceTarget>;
  createSidecar?(
    request: SidecarSpawnRequest,
  ): SidecarSpawnSpec | Promise<SidecarSpawnSpec>;
  extensions?: CompositionExtensions;
  e2e?: PackagedE2eDescriptor;
}

/** Re-exported so cases can type a created system without a second import path. */
export type { ConformanceTarget, CreateSystemOptions, ScenarioResult };
