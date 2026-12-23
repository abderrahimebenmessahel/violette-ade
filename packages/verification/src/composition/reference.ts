import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { referenceTarget } from "@violette/conformance";
import type { ConformanceTarget } from "@violette/conformance";
import type {
  SidecarSpawnRequest,
  SidecarSpawnSpec,
  SkeletonComposition,
} from "../types.js";

/**
 * The frozen reference fakes, exposed through the same composition contract the
 * real skeleton must satisfy. `kind: "reference"` prevents this module from
 * ever being loaded in real-composition mode.
 */
export function createReferenceComposition(workspaceRoot: string): SkeletonComposition {
  return {
    compositionVersion: "1",
    kind: "reference",
    name: "violette-reference-fakes",
    packages: {
      contracts: "@violette/contracts",
      conformance: "@violette/conformance",
    },
    createTarget(): ConformanceTarget {
      return referenceTarget;
    },
    createSidecar(request: SidecarSpawnRequest): SidecarSpawnSpec {
      return {
        command: process.execPath,
        args: [
          referenceSidecarPath(workspaceRoot),
          "--dir",
          request.dir,
          "--project",
          request.projectId,
          "--task",
          request.taskId,
        ],
        capabilities: {
          // The frozen server writes notifications without honoring stdout
          // backpressure, so BACKPRESSURE cannot be observed across the pipe.
          // This is frozen TRACEABILITY RPC-7 partial / L3, not a pass.
          backpressureOverPipe: false,
        },
      };
    },
    extensions: {
      canonBranchPath(root: string): string {
        return path.join(root, ".violette", "canon", "main.branch");
      },
      leasePath(root: string): string {
        return path.join(root, ".violette", "canon", "main.lock");
      },
      async stealWriterLease(root: string) {
        const file = path.join(root, ".violette", "canon", "main.lock");
        const original = await readFile(file, "utf8");
        const parsed = JSON.parse(original) as Record<string, unknown>;
        const stolenToken = `stolen-${randomUUID()}`;
        parsed["fencingToken"] = stolenToken;
        await writeFile(file, JSON.stringify(parsed), "utf8");
        return {
          stolenToken,
          async restore() {
            await writeFile(file, original, "utf8");
          },
        };
      },
    },
  };
}

function referenceSidecarPath(workspaceRoot: string): string {
  try {
    const entry = import.meta.resolve("@violette/conformance");
    return fileURLToPath(new URL("./reference/sidecar.ts", entry));
  } catch {
    return path.join(
      workspaceRoot,
      "packages",
      "conformance",
      "src",
      "reference",
      "sidecar.ts",
    );
  }
}
