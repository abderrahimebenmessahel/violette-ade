import { novaError } from "@novaade/contracts";
import type { RuntimeComposition, RuntimeHostConfig, SecretBoundary } from "@novaade/runtime-host";
import { buildRuntimeComposition } from "./factories.ts";
import { createRuntimeSecretBoundary } from "./secret-boundary.ts";
import { assertProductionStorage } from "./paths.ts";

declare const __NOVAADE_E2E_PROVIDER__: boolean;

export const COMPOSITION_NAME = "novaade-skeleton-composition";
export const COMPOSITION_VERSION = "1";
export const COMPOSITION_PACKAGE_VERSION = "0.1.0";

/**
 * Package provenance recorded by the A6 composition surface. Values, not paths:
 * the artifact is a bundle and must not depend on the workspace layout.
 */
export const COMPOSITION_PACKAGES = Object.freeze({
  "@novaade/skeleton-composition": COMPOSITION_PACKAGE_VERSION,
  "@novaade/contracts": "2.0.0",
  "@novaade/runtime-core": "0.1.0",
  "@novaade/canon": "2.0.0",
  "@novaade/compile": "2.0.0",
  "@novaade/blob-store": "2.0.0",
  "@novaade/execution": "0.1.0",
  "@novaade/review": "0.1.0",
  "@novaade/runtime-host": "0.1.0",
});

/**
 * The A3 sidecar composition entry point.
 *
 * `--storage-root`, `--canon-dir`, `--blob-dir`, and `--project-root` are
 * validated before anything opens. The product layout keeps Canon and blobs
 * outside the tool-confined project root; `<project>/.novaade` is refused.
 *
 * Every other behavior (open order, one writer, shutdown order with the Canon
 * lease released last) belongs to A3's `composeRuntime`; this function only
 * supplies the concrete A1/A2/A4 factories.
 */
export function createRuntimeComposition(config: RuntimeHostConfig): RuntimeComposition {
  assertProductionStorage({
    storageRoot: config.storageRoot,
    canonDir: config.canonDir,
    blobDir: config.blobDir,
    projectRoot: config.projectRoot,
  });
  if (config.provider !== null && config.provider.config.transport === "fake") {
    if (!__NOVAADE_E2E_PROVIDER__) {
      throw novaError(
        "PROVIDER_CONFIG_REQUIRED",
        "deterministic provider is not available in this build",
      );
    }
  }
  const secrets: SecretBoundary | null =
    config.provider !== null && config.provider.config.transport === "http"
      ? createRuntimeSecretBoundary()
      : null;
  return buildRuntimeComposition({ secrets }).composition;
}
