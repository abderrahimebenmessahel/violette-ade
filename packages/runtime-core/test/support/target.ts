import {
  type ConformanceSystem,
  type ConformanceTarget,
  type CreateSystemOptions,
  type CrashPoint,
} from "@violette/conformance";
import { HarnessSystem } from "./harness.ts";

/**
 * Conformance adapter for the real A1 RuntimeCore.
 *
 * The runtime under test is `src/runtime-core.ts`. Canon, blobs, file
 * mutation, and the pure compiler are the frozen reference fakes (A2/A4
 * stand-ins); the JSON-RPC transport scenario is excluded because it is owned
 * by A3/A6, not by this package.
 */
export const runtimeCoreTarget: ConformanceTarget = {
  name: "violette-runtime-core",
  capabilities: {
    crashInjection: true,
    retentionSimulation: true,
    canonCorruptionHook: true,
    fsAudit: true,
    symlinks: true,
    canonRepair: true,
    agentLoop: true,
  },
  async create(options: CreateSystemOptions): Promise<ConformanceSystem> {
    return HarnessSystem.create({
      dir: options.dir,
      ...(options.crashAt === undefined ? {} : { crashAt: options.crashAt as CrashPoint }),
      ...(options.retainFromSeq === undefined
        ? {}
        : { retainFromSeq: options.retainFromSeq }),
      ...(options.reconcilePolicy === undefined
        ? {}
        : { reconcilePolicy: options.reconcilePolicy }),
      ...(options.leaseOverride === undefined ? {} : { leaseOverride: options.leaseOverride }),
      ...(options.repair === undefined ? {} : { repair: options.repair }),
      ...(options.sizeWarningBytes === undefined
        ? {}
        : { sizeWarningBytes: options.sizeWarningBytes }),
      ...(options.maxQueuedEvents === undefined
        ? {}
        : { maxQueuedEvents: options.maxQueuedEvents }),
    });
  },
};
