import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  ConformanceTarget,
  ConformanceSystem,
  CreateSystemOptions,
  TargetCapabilities,
} from "@violette/conformance";
import type { ContractVersion } from "@violette/contracts";
import type {
  SkeletonComposition,
  SidecarSpawnRequest,
  SidecarSpawnSpec,
} from "@violette/verification";
import {
  COMPOSITION_NAME,
  COMPOSITION_PACKAGES,
  COMPOSITION_PACKAGE_VERSION,
  COMPOSITION_VERSION,
} from "../runtime-composition.ts";
import { createRealSystem } from "./system.ts";

export { createRuntimeComposition } from "../runtime-composition.ts";
export {
  COMPOSITION_NAME,
  COMPOSITION_PACKAGES,
  COMPOSITION_PACKAGE_VERSION,
  COMPOSITION_VERSION,
};
export { createRealSystem, RealConformanceSystem, type RealSystemOptions } from "./system.ts";

export const TARGET_NAME = "violette-real-composition";

export interface RealConformanceTarget extends ConformanceTarget {
  /** Run contract versions this target can create (2.1 adds the command tool). */
  readonly contractVersions: readonly ContractVersion[];
  readonly capabilities: TargetCapabilities & { readonly command: boolean };
}

/**
 * The A6 target: real A1 runtime core, A2 Canon/Compile/Blob, A3 host transport,
 * and A4 execution. No frozen reference fake is on the path.
 *
 * 2.0.0 remains the default for every existing scenario; 2.1.0 capability
 * (`command`) is opt-in through `createRealSystem({ contractVersion: "2.1.0" })`
 * or a per-call `contractVersion` on the returned system.
 */
export const realConformanceTarget: RealConformanceTarget = {
  name: TARGET_NAME,
  contractVersions: ["2.0.0", "2.1.0"],
  capabilities: {
    crashInjection: true,
    retentionSimulation: true,
    canonCorruptionHook: true,
    fsAudit: true,
    symlinks: true,
    canonRepair: true,
    agentLoop: true,
    command: true,
  },
  create(options: CreateSystemOptions): Promise<ConformanceSystem> {
    return createRealSystem(options);
  },
};

export interface CreateCompositionInput {
  workspaceRoot: string;
}

/**
 * The A6 `createComposition()` surface consumed by A6's loader
 * (`violette.walkingSkeletonComposition`). `kind: "real"` is checked by A6 and a
 * frozen reference target would be refused on this path.
 */
export function createComposition(input: CreateCompositionInput): SkeletonComposition {
  const workspaceRoot = input.workspaceRoot;

  return {
    compositionVersion: COMPOSITION_VERSION,
    kind: "real",
    name: COMPOSITION_NAME,
    packages: { ...COMPOSITION_PACKAGES },

    createTarget(): ConformanceTarget {
      return realConformanceTarget;
    },

    async createSidecar(request: SidecarSpawnRequest): Promise<SidecarSpawnSpec> {
      const dir = resolve(request.dir);
      // Test fixture only: keep Canon and blobs outside the project root, and
      // never reuse the frozen kit's `<project>/.violette` layout.
      const storageRoot = resolve(`${dir}-storage`);
      const sidecar = join(workspaceRoot, "packages", "runtime-host", "dist", "bin", "sidecar.js");
      const composition = join(
        workspaceRoot,
        "packages",
        "skeleton-composition",
        "dist",
        "index.js",
      );
      const args = [
        sidecar,
        "--storage-root",
        storageRoot,
        "--canon-dir",
        join(storageRoot, "canon"),
        "--blob-dir",
        join(storageRoot, "blobs"),
        "--project-root",
        dir,
        "--project",
        request.projectId,
        "--task",
        request.taskId,
        "--branch",
        "main",
        "--composition",
        composition,
        "--subscription-queue",
        String(request.maxQueuedEvents ?? 512),
      ];
      return {
        command: process.execPath,
        args,
        cwd: workspaceRoot,
        capabilities: { backpressureOverPipe: true },
      };
    },

    extensions: {
      canonBranchPath(root: string): string {
        return join(root, ".violette", "canon", "main.branch");
      },
      leasePath(root: string): string {
        return join(root, ".violette", "canon", "main.lock");
      },
      async stealWriterLease(
        root: string,
      ): Promise<{ restore(): Promise<void>; stolenToken: string }> {
        const lockPath = join(root, ".violette", "canon", "main.lock");
        const original = await readFile(lockPath, "utf8");
        const record = JSON.parse(original) as Record<string, unknown>;
        const stolenToken = `stolen-${randomUUID()}`;
        record["fencingToken"] = stolenToken;
        await writeFile(lockPath, JSON.stringify(record), "utf8");
        return {
          stolenToken,
          restore: async () => {
            await writeFile(lockPath, original, "utf8");
          },
        };
      },
    },
  };
}

export default createComposition;
