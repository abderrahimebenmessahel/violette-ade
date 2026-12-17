export {
  COMPOSITION_NAME,
  COMPOSITION_PACKAGES,
  COMPOSITION_PACKAGE_VERSION,
  COMPOSITION_VERSION,
  createRuntimeComposition,
} from "./runtime-composition.ts";
export { createFactoryState, buildRuntimeComposition, makeFactories } from "./factories.ts";
export { CompositionAudit, type AuditEntry } from "./audit.ts";
export { CompositionBlobs, createBlobStore } from "./blobs.ts";
export { openCanon, realCanonFor, RealCanon } from "./canon.ts";
export { RealToolGateway } from "./gateway.ts";
export { StreamHub } from "./streaming.ts";
export { createRuntimeFactory } from "./runtime.ts";
export {
  assertProductionStorage,
  fixturePaths,
  StorageLayoutError,
  type CompositionPaths,
} from "./paths.ts";
export { maybeCrash, type CompositionFaults, type CrashPoint } from "./faults.ts";
export {
  PROVIDER_KEYCHAIN_SERVICE,
  createKeytarSecretSource,
  createRuntimeSecretBoundary,
  createTestFileSecretSource,
  type KeytarLike,
  type KeytarLoader,
  type KeytarSecretSourceOptions,
} from "./secret-boundary.ts";
