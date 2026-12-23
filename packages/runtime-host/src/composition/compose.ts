import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { CanonPort } from "@violette/contracts";
import { isSlugId, violetteError } from "@violette/contracts";
import { HostEventTransport } from "../transport/durable-transport.ts";
import type {
  BlobStorePort,
  CanonControlRecords,
  ComposeRuntimeOptions,
  CompositionFactories,
  HostProviderConfiguration,
  OpenRuntime,
  ProviderSummary,
  RuntimeCore,
  RuntimeCoreInitResult,
  RuntimeHostConfig,
  RuntimePlatform,
  RuntimeComposition,
  SecretBoundary,
} from "./types.ts";

/**
 * The one composition module.
 *
 * There is exactly one wiring order and no alternate behavior:
 *
 *   open Canon (lease, verify, repair) -> durable transport -> blobs ->
 *   compiler -> tool gateway -> runtime core -> init (replay, controls,
 *   runtime.started/restarted, reconciliation) -> serve.
 *
 * The concrete A1/A2/A4 factories are injected by the integration module; this
 * function owns the ordering, the host-owned transport, and the shutdown order
 * (core -> transport -> blobs -> Canon, releasing the lease last).
 */
export function composeRuntime(
  factories: CompositionFactories,
  options: ComposeRuntimeOptions = {},
): RuntimeComposition {
  let opened = false;

  return {
    async open(config: RuntimeHostConfig): Promise<OpenRuntime> {
      if (opened) {
        throw violetteError(
          "INTERNAL_ERROR",
          "a runtime is already open for this host; one sidecar is one writer",
        );
      }
      opened = true;

      assertComposableConfig(config);
      assertProviderUsable(config, options.secrets ?? null);

      const now = options.now ?? (() => new Date().toISOString());
      const newId = options.newId ?? (() => randomUUID());
      const retainFromSeq = options.transport?.retainFromSeq ?? 0;
      assertNonNegativeInteger(retainFromSeq, "transport.retainFromSeq");

      let canon: CanonPort | null = null;
      let transport: HostEventTransport | null = null;
      let blobs: BlobStorePort | null = null;
      let core: RuntimeCore | null = null;

      try {
        const canonOpen = await factories.canon.open({
          canonDir: config.canonDir,
          branchId: config.scope.branchId,
          now,
          newId,
          repair: config.repair,
          leaseOverride: config.leaseOverride,
        });
        canon = canonOpen.canon;
        if (typeof canon.append !== "function" || typeof canon.verify !== "function") {
          throw violetteError("INTERNAL_ERROR", "Canon factory returned an invalid CanonPort");
        }

        const hostTransport = new HostEventTransport(canon, {
          maxQueuedEvents: config.subscriptionQueue,
          ...(retainFromSeq === 0 ? {} : { retainFromSeq }),
        });
        transport = hostTransport;

        const hostBlobs = await factories.blobs.open({ blobDir: config.blobDir });
        blobs = hostBlobs;
        await hostBlobs.init();

        const compile = factories.compile.create();
        const tools = factories.tools.create({
          scope: config.scope,
          projectRoot: config.projectRoot,
          blobs: hostBlobs,
          transport: hostTransport,
          canon,
          now,
          newId,
        });

        const created = await factories.runtime.create({
          scope: config.scope,
          canon,
          transport: hostTransport,
          blobs: hostBlobs,
          compile,
          tools,
          controls: canonOpen.controls,
          provider: config.provider,
          secrets: options.secrets ?? null,
          now,
          newId,
          platform: currentPlatform(),
          nodeVersion: process.version,
          pid: process.pid,
        });
        core = created;
        const startup = await created.init();
        assertStartup(startup);

        // The runtime must have written a durable startup row. Otherwise a
        // sidecar could serve commands on a branch it never attested.
        const head = await hostTransport.headSeq();
        if (!Number.isSafeInteger(head) || head < 0) {
          throw violetteError(
            "INTERNAL_ERROR",
            "runtime initialization completed without a durable startup row",
          );
        }

        const openRuntime = new ComposedRuntime({
          scope: config.scope,
          core: created,
          transport: hostTransport,
          canon,
          blobs: hostBlobs,
          startup,
          controls: canonOpen.controls,
          provider: summarizeProvider(config.provider),
        });
        return openRuntime;
      } catch (error) {
        if (core !== null) await core.dispose().catch(() => undefined);
        if (transport !== null) await transport.close().catch(() => undefined);
        if (blobs !== null) await blobs.close?.().catch(() => undefined);
        if (canon !== null) await canon.close().catch(() => undefined);
        throw error;
      }
    },
  };
}

class ComposedRuntime implements OpenRuntime {
  readonly scope: RuntimeHostConfig["scope"];
  readonly core: RuntimeCore;
  readonly transport: HostEventTransport;
  readonly canon: CanonPort;
  readonly startup: RuntimeCoreInitResult;
  readonly controls: CanonControlRecords;
  readonly provider: ProviderSummary;
  private readonly blobs: BlobStorePort;
  private disposed = false;

  constructor(input: {
    scope: RuntimeHostConfig["scope"];
    core: RuntimeCore;
    transport: HostEventTransport;
    canon: CanonPort;
    blobs: BlobStorePort;
    startup: RuntimeCoreInitResult;
    controls: CanonControlRecords;
    provider: ProviderSummary;
  }) {
    this.scope = input.scope;
    this.core = input.core;
    this.transport = input.transport;
    this.canon = input.canon;
    this.blobs = input.blobs;
    this.startup = input.startup;
    this.controls = input.controls;
    this.provider = input.provider;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    // Shutdown order: stop the core first (in-memory state), end durable
    // subscribers, close auxiliary stores, and release the Canon lease last.
    await this.core.dispose().catch(() => undefined);
    await this.transport.close().catch(() => undefined);
    await this.blobs.close?.().catch(() => undefined);
    await this.canon.close().catch(() => undefined);
  }
}

function summarizeProvider(provider: HostProviderConfiguration | null): ProviderSummary {
  if (provider === null) {
    return { configured: false, providerId: null, model: null, transport: null };
  }
  return {
    configured: true,
    providerId: provider.config.providerId,
    model: provider.config.model,
    transport: provider.config.transport,
  };
}

function assertComposableConfig(config: RuntimeHostConfig): void {
  for (const [name, value] of [
    ["storageRoot", config.storageRoot],
    ["canonDir", config.canonDir],
    ["blobDir", config.blobDir],
    ["projectRoot", config.projectRoot],
  ] as const) {
    if (typeof value !== "string" || !isAbsolute(value)) {
      throw violetteError("INVALID_PARAMS", `${name} must be an injected absolute path`);
    }
  }
  for (const [name, value] of [
    ["projectId", config.scope.projectId],
    ["taskId", config.scope.taskId],
    ["branchId", config.scope.branchId],
  ] as const) {
    if (!isSlugId(value)) {
      throw violetteError("INVALID_PARAMS", `${name} must be a valid slug`);
    }
  }
  assertNonNegativeInteger(config.subscriptionQueue, "subscriptionQueue", 1);
  assertNonNegativeInteger(config.maxFrameBytes, "maxFrameBytes", 1);
}

function assertProviderUsable(
  config: RuntimeHostConfig,
  secrets: SecretBoundary | null,
): void {
  const provider = config.provider;
  if (provider === null) return;
  if (provider.config.providerId.length === 0 || provider.config.model.length === 0) {
    throw violetteError("PROVIDER_CONFIG_REQUIRED", "provider must be explicitly configured");
  }
  if (provider.config.transport === "http") {
    if (!provider.networkEnabled) {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "network access is not enabled");
    }
    if (provider.config.baseUrl === undefined) {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "http provider requires an explicit baseUrl");
    }
    if (provider.config.credential === undefined) {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "http provider requires a SecretRef credential");
    }
    if (secrets === null) {
      throw violetteError(
        "PROVIDER_CONFIG_REQUIRED",
        "http provider requires an injected credential boundary",
      );
    }
  }
}

function assertStartup(startup: RuntimeCoreInitResult): void {
  if (typeof startup !== "object" || startup === null) {
    throw violetteError("INTERNAL_ERROR", "runtime init returned no startup state");
  }
  if (typeof startup.runState !== "string") {
    throw violetteError("INTERNAL_ERROR", "runtime init returned no run state");
  }
  if (startup.runId !== null && typeof startup.runId !== "string") {
    throw violetteError("INTERNAL_ERROR", "runtime init returned an invalid run id");
  }
}

function assertNonNegativeInteger(value: number, name: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw violetteError("INVALID_PARAMS", `${name} must be an integer >= ${minimum}`);
  }
}

function currentPlatform(): RuntimePlatform {
  switch (process.platform) {
    case "win32":
    case "linux":
    case "darwin":
      return process.platform;
    default:
      return "other";
  }
}
