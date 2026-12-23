/**
 * Public surface of the Violette ADE conformance kit.
 *
 * A future implementation adapts itself to `ConformanceTarget`, then runs the
 * same scenarios with `runConformance(target)`. The reference fakes here are
 * executable specifications, not the production runtime.
 */
export * from "./kit/target.ts";
export { runConformance, runScenario, defaultBaseDir, type ScenarioResult } from "./kit/harness.ts";
export {
  DEFAULT_BUDGET,
  cleanupDir,
  compileWithDefaults,
  eventsOfType,
  expectVioletteError,
  externalWrite,
  makeProjectDir,
  newFakeProvider,
  newProviderConfig,
  proposeRead,
  proposeWrite,
  readAt,
  readProjectFile,
  scenario,
  selection,
  startRun,
  writeAt,
  writeProjectFile,
} from "./kit/helpers.ts";
export * from "./scenarios/index.ts";
export { referenceTarget, createReferenceTarget } from "./reference/target.ts";
export { ReferenceSystem, type ReferenceSystemOptions, type ReconcilePolicy } from "./reference/system.ts";
export { FakeProvider, createFakeProvider, chunkText, type FakeProviderScript } from "./reference/provider.ts";
export { ReferenceCompiler } from "./reference/compiler.ts";
export { JsonlCanon, type JsonlCanonOptions } from "./reference/canon.ts";
export { DurableTransport } from "./reference/transport.ts";
export { BlobStore } from "./reference/blob-store.ts";
export {
  ToolFileMutator,
  ToolProtocolFailure,
  sliceUtf8Range,
  simpleUnifiedDiff,
  countDiffLines,
  type MutationOutcome,
  type ReadOutcome,
} from "./reference/file-mutator.ts";
export { redactProjection } from "./reference/redaction.ts";
export { VioletteRpcServer, type VioletteRpcServerOptions } from "./reference/rpc-server.ts";
export {
  StdioRpcClient,
  RpcSubscription,
  type SpawnOptions,
  type InitializeResult,
} from "./reference/rpc-client.ts";
export {
  FsAudit,
  SimulatedCrash,
  fsyncDirectory,
  fsyncFile,
  sha256File,
  type CrashPoint,
  type FsAuditEntry,
  type FsOperation,
} from "./reference/fs-audit.ts";
export {
  assertNoSecretLikeStrings,
  findSecretLikeStrings,
  scanSourceFiles,
  scanSourceText,
  type GuardViolation,
  type SecretFinding,
  type SourceFile,
  type ViolationKind,
} from "./security/guard.ts";
