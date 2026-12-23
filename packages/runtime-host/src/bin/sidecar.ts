import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { isVioletteError } from "@violette/contracts";
import { parseSidecarArgs } from "../config/host-config.ts";
import type {
  RuntimeComposition,
  RuntimeHostConfig,
} from "../composition/types.ts";
import { runSidecarHost } from "../host/run-sidecar.ts";

/** Integration module shape expected by the binary (documented in A3 report). */
export interface RuntimeCompositionModule {
  createRuntimeComposition(
    config: RuntimeHostConfig,
  ): RuntimeComposition | Promise<RuntimeComposition>;
}

async function loadComposition(
  spec: string,
  config: RuntimeHostConfig,
): Promise<RuntimeComposition> {
  // Absolute paths are file URLs; bare specifiers resolve through the package
  // resolver. A shell is never involved.
  const target = spec.startsWith("file:")
    ? spec
    : isAbsolute(spec)
      ? pathToFileURL(spec).href
      : spec;
  const module = (await import(target)) as Partial<RuntimeCompositionModule>;
  if (typeof module.createRuntimeComposition !== "function") {
    throw new Error(
      "composition module must export createRuntimeComposition(config): RuntimeComposition",
    );
  }
  const composition = await module.createRuntimeComposition(config);
  if (composition === null || typeof composition.open !== "function") {
    throw new Error("createRuntimeComposition returned an invalid RuntimeComposition");
  }
  return composition;
}

async function main(): Promise<void> {
  const args = parseSidecarArgs(process.argv.slice(2));
  const composition = await loadComposition(args.composition, args.config);
  await runSidecarHost({
    composition,
    config: args.config,
    input: process.stdin,
    output: process.stdout,
  });
}

main()
  .then(() => {
    // Input listeners can keep the loop alive; the shutdown drain has flushed.
    process.exit(0);
  })
  .catch((error: unknown) => {
    const payload = isVioletteError(error)
      ? {
          error: {
            code: error.code,
            message: error.message,
            retryable: error.retryable,
          },
        }
      : {
          error: {
            code: "INTERNAL_ERROR",
            message: error instanceof Error ? error.message : String(error),
          },
        };
    // Diagnostics only: a typed code and message. No event, Canon row, file
    // content, credential, or environment value is written here.
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    process.exitCode = 1;
  });
