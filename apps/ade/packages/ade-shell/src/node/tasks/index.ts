/**
 * Multi-task host orchestration exports (M1).
 *
 * M2 consumes `TaskSupervisor` and `TaskRuntimeHost`/`AdeRuntimeHost`; M3 drives
 * the product through the Automation API 1.1 adapter. The frozen runtime wire
 * is not changed by anything in this directory.
 */
export * from "./types";
export {
  TaskHostError,
  TaskStoreCorruptionError,
  GitCommandError,
  isTaskHostError,
  describeHostError,
  sanitizeErrorCode,
  sanitizeErrorMessage,
  taskErrorCodeOf,
  taskErrorMessageOf,
  taskErrorSummaryFromUnknown,
  taskHostErrorFromStartupFailure,
  startupFailureFromError,
  formatTaskErrorSummary,
  taskErrorSummaryFromLegacyString,
  type TaskHostErrorCode,
  type TaskHostErrorCause,
} from "./errors";
export {
  TaskStorageLayout,
  assertRuntimeStorageOutsideProjectRoot,
  realpathOrAncestor,
  normalizePathForCompare,
  isPathInsideOrEqual,
  pathsOverlap,
  type TaskStorageLayoutOptions,
} from "./storage-layout";
export {
  writeJsonAtomic,
  readJsonWithRecovery,
  type AtomicWriteOptions,
  type ReadRecoveryResult,
} from "./atomic-json";
export {
  TaskStore,
  newProjectRecord,
  newTaskId,
  validateTitle,
  type TaskStoreOptions,
} from "./task-store";
export {
  computeLifecycleState,
  assertSlotTransition,
  assertRecordTransition,
  isUnavailableCondition,
  lifecycleEffectiveConditions,
  type LifecycleInput,
} from "./lifecycle";
export {
  classifyEventNotification,
  sanitizeNotificationTitle,
  isTerminalRunEvent,
  type EventNotificationClass,
} from "./notifications";
export { TaskMetricsCache, DEFAULT_CANON_WARNING_BYTES, DEFAULT_TASK_DISK_WARNING_BYTES, type TaskMetricsOptions } from "./metrics";
export {
  NodeGitPort,
  type TaskGitPort,
  type GitWorktreeInfo,
  type GitStatusSummary,
  type CreateWorktreeInput,
  type FastForwardInput,
  type FastForwardResult,
  type NodeGitPortOptions,
} from "./git-port";
export { WorktreeManager, type WorktreePreflight, type WorktreeManagerOptions } from "./worktree-manager";
export {
  TaskSupervisor,
  finishAdmittedToolDecision,
  type AdmittedToolDecision,
  type AdmittedToolExecution,
  type TaskSupervisorOptions,
} from "./task-supervisor";
export {
  TaskRuntimeHostImpl,
  createTaskRuntimeHost,
  type TaskRuntimeHost,
  type TaskRuntimeHostCreateInput,
  type TaskRuntimeHostFactory,
} from "../runtime/task-host";
export type { RuntimeHostStorageOverride } from "../runtime/host";
export {
  parseStartupDiagnostic,
  type StartupDiagnostic,
} from "../runtime/startup-error";
