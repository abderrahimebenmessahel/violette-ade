/**
 * @violette/runtime-core — Violette ADE walking-skeleton runtime kernel.
 *
 * Composition entry point:
 *
 *   const core = createRuntimeCore(options);
 *   await core.init();               // replay, controls, startup, recovery
 *   await core.startTask(...);       // one task, sequential runs
 *   await core.runAgentLoop(provider, { approve });
 *   await core.compile({ compileId, userMessage, budget, selection });
 *
 * The options type is structurally identical to A3's
 * `packages/runtime-host/src/composition/types.ts` `RuntimeCoreOptions`.
 * See docs/implementation/A1_RUNTIME_CORE.md for the exact composition
 * contract and the obligations this core places on A2/A4.
 */
export { RuntimeCore, createRuntimeCore } from "./runtime-core.ts";
export type {
  CancelResult,
  CompileInput,
  CompleteRunResult,
  RuntimeTurnResult,
  SummaryResult,
  TaskStartResult,
} from "./runtime-core.ts";
export {
  DEFAULT_RUN_POLICY,
  MAX_CONTEXT_MESSAGES_DEFAULT,
  MAX_STREAM_FRAMES_DEFAULT,
  assertRuntimeCoreOptions,
  buildRunPolicy,
} from "./types.ts";
export type {
  BlobStorePort,
  CanonControlRecords,
  HostProviderConfiguration,
  HostProviderFactory,
  RecoveryReconcilePolicy,
  RuntimeCoreInitResult,
  RuntimeCoreOptions,
  RuntimePlatform,
  RuntimeScope,
  SecretBoundary,
  StreamFrameSink,
  ToolEvidenceSource,
  VerifiedSnapshotSource,
} from "./types.ts";

export { MAX_PROVIDER_BATCH_TOOL_CALLS } from "./provider/batch.ts";
export type {
  ProviderBatchCallDiagnostic,
  ProviderBatchCallResultStatus,
  ProviderBatchCallStatus,
  ProviderBatchDiagnostic,
  ProviderBatchStatus,
  ProviderBatchToolCall,
} from "./provider/batch.ts";

export { ScriptedProvider, createScriptedProvider } from "./provider/scripted.ts";
export type { ScriptedToolCall, ScriptedTurn } from "./provider/scripted.ts";

export {
  OpenAICompatibleProvider,
  createOpenAICompatibleProvider,
  DEFAULT_PROVIDER_TIMEOUT_MS,
} from "./provider/openai-compatible.ts";
export {
  classifyProviderHost,
  isProviderEndpointBlockedReason,
  validateProviderEndpoint,
} from "./provider/endpoint-policy.ts";
export type {
  ProviderEndpointClassification,
  ProviderEndpointFailureReason,
  ProviderEndpointPolicyInput,
  ProviderEndpointValidation,
} from "./provider/endpoint-policy.ts";
export type {
  FetchInitLike,
  FetchLike,
  HttpResponseLike,
  OpenAICompatibleDeps,
  OpenAICompatibleOptions,
  SecretLookup,
} from "./provider/openai-compatible.ts";

export {
  buildToolResultProjection,
  redactProjection,
  sliceUtf8Range,
} from "./provider/tool-result.ts";
export type { BuiltProjection } from "./provider/tool-result.ts";

export { SseDecoder } from "./provider/sse.ts";
export type { SseEvent } from "./provider/sse.ts";

// Re-export the exact contracts that a host composes this package with, so an
// integration module has one import site for the frozen port types.
export type {
  CanonPort,
  CompilePort,
  EventEnvelope,
  EventTransport,
  IdFactory,
  ProviderConfig,
  ProviderPort,
  RunPolicy,
  RunState,
  SecretRef,
  ToolGateway,
  ToolName,
  ToolState,
} from "@violette/contracts";
