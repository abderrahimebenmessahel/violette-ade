import type { CanonPort, StreamFrame } from "@violette/contracts";
import {
  createRuntimeCore,
  type RuntimeCore,
  type RuntimeCoreOptions,
} from "@violette/runtime-core";
import type {
  RuntimeCore as HostRuntimeCore,
  RuntimeCoreOptions as HostRuntimeCoreOptions,
} from "@violette/runtime-host";
import type { ToolGateway } from "@violette/contracts";
import { realCanonFor } from "./canon.ts";
import type { RealToolGateway } from "./gateway.ts";
import type { CompositionFaults } from "./faults.ts";
import { getHostProviderFactory } from "./provider-factory.ts";

const gatewayRegistry = new WeakMap<ToolGateway, RealToolGateway>();

export function rememberGateway(gateway: RealToolGateway): void {
  gatewayRegistry.set(gateway, gateway);
}

export function realGatewayFor(tools: ToolGateway): RealToolGateway | null {
  return gatewayRegistry.get(tools) ?? null;
}

export interface RuntimeFactoryOptions {
  faults: CompositionFaults | null;
  reconcilePolicy: "hash_if_decisive" | "always_ask";
  streams?: { publish(frame: StreamFrame): void } | null;
  /**
   * ADR-0004 startup interruption. Production sidecars leave this enabled
   * (default); in-process crash-recovery fixtures disable it to preserve the
   * frozen tool-level recovery scenarios.
   */
  interruptNonTerminalRunsOnInit?: boolean;
}

/**
 * The A1 runtime, wired with the composition-owned snapshot and evidence
 * sources. A1 owns run admission, the command ledger, and task-scoped
 * unresolved outcomes; nothing here duplicates those.
 *
 * - `snapshots` is A2's one-read `attestSnapshot()`. Compile therefore fails
 *   closed if the Canon cannot be attested; it never falls back to
 *   `verify()` + `readAll()`.
 * - `evidence` is A4's mutator: observed hash, temp presence, temp cleanup.
 *   Ambiguous evidence leaves the mutation unresolved and requires a user
 *   decision; A1 only auto-reconciles on an exact planned-post or base hash.
 */
export function createRuntimeFactory(options: RuntimeFactoryOptions) {
  return {
    create(input: HostRuntimeCoreOptions): HostRuntimeCore {
      const canon = realCanonFor(input.canon as CanonPort);
      const gateway = realGatewayFor(input.tools as ToolGateway);
      const providerFactory = getHostProviderFactory();

      const coreOptions: RuntimeCoreOptions = {
        scope: input.scope,
        canon: input.canon,
        transport: input.transport,
        blobs: input.blobs,
        compile: input.compile,
        tools: input.tools,
        controls: input.controls,
        provider: input.provider,
        secrets: input.secrets,
        now: input.now,
        newId: input.newId,
        platform: input.platform,
        nodeVersion: input.nodeVersion,
        pid: input.pid,
        ...(canon === null
          ? {}
          : {
              snapshots: {
                attestVerifiedSnapshot: () => canon.attestSnapshot(),
              },
            }),
        ...(gateway === null ? {} : { evidence: gateway.evidenceSource() }),
        ...(options.streams === undefined || options.streams === null
          ? {}
          : { streams: options.streams }),
        ...(providerFactory === undefined ? {} : { providerFactory }),
        recovery: {
          reconcilePolicy: options.reconcilePolicy,
          ...(options.interruptNonTerminalRunsOnInit === undefined
            ? {}
            : { interruptNonTerminalRunsOnInit: options.interruptNonTerminalRunsOnInit }),
        },
        ...(options.faults === null
          ? {}
          : {
              isUnrecoverable: (error: unknown) => options.faults!.isCrash(error),
            }),
      };

      const core: RuntimeCore = createRuntimeCore(coreOptions);
      return core as unknown as HostRuntimeCore;
    },
  };
}
