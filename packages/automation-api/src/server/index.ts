export {
  AutomationIpcServer,
  AutomationStartupError,
  createAutomationServer,
  type AutomationServerInfo,
} from "./server.ts";
export type { AutomationProfile } from "../protocol.ts";
export type {
  AutomationBackendSnapshot,
  AutomationControlBinding,
  AutomationControlHandler,
  AutomationHandlerContext,
  AutomationReadBackend,
  AutomationServerOptions,
  AutomationTaskBackend,
} from "./backend.ts";
export {
  optionalTaskId,
  resolveTaskSnapshot,
  sanitizeTaskLimits,
  sanitizeTaskSummary,
  sanitizeTaskTitle,
  snapshotTaskId,
} from "./tasks.ts";
export {
  createReadOnlyHandlers,
  optionalInteger,
  optionalString,
  optionalStringArray,
  requireString,
} from "./read-only.ts";
export {
  buildProviderTurns,
  extractBatchRef,
  providerErrorInfo,
  redactText,
  sanitizeBatchDiagnostics,
  sanitizeCommandOutcome,
  sanitizeError,
  sanitizeErrorEntries,
  sanitizeEvent,
  sanitizeProviderStatus,
  sanitizeReviewDocument,
  sanitizeTaskSnapshot,
  sanitizeUrl,
} from "../sanitize.ts";
export {
  automationIdentity,
  automationEndpointForIdentity,
  defaultAutomationStateDir,
  ensureCapabilityToken,
  isLocalAutomationEndpoint,
  readCapabilityTokenFile,
  readEndpointRecord,
  resolveAutomationPaths,
  type AutomationPaths,
} from "../paths.ts";
