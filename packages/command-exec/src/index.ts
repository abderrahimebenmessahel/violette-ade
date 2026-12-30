/**
 * @violette/command-exec — host-level OS command execution primitive for the
 * Violette ADE `command` tool (contract 2.1.0, ADR-0006 §4,
 * COMMAND_TOOL_INTERFACE §3/§4).
 */
export type {
  CommandBlobWriter,
  CommandDiagnostic,
  CommandDiagnosticSink,
  CommandEventScope,
  CommandExecutionOutcome,
  CommandExecutionRequest,
  CommandExecutionStatus,
  CommandExecutorHooks,
  CommandExecutorOptions,
  CommandExecutorPort,
  CommandProgressChunk,
  WindowsJobObjectFactory,
  WindowsJobObjectHandle,
} from "./types.ts";

export type {
  BlobResultRef,
  CommandResultSummary,
  CommandStreamSummary,
  NormalizedCommandToolArguments,
  VioletteError,
} from "@violette/contracts";

export { createCommandExecutor } from "./executor.ts";

export {
  buildPosixShArgv,
  buildWindowsCmdArgv,
  buildWindowsCmdOperand,
  CommandShellError,
  isShellAvailable,
  resolveSystemRootFromEnv,
  shellNameForPlatform,
  type CommandShellName,
} from "./shell.ts";

export {
  allowlistForPlatform,
  buildChildEnvironment,
  COMMAND_ENV_ALLOWLIST_POSIX,
  COMMAND_ENV_ALLOWLIST_WINDOWS,
  type PosixEnvName,
  type WindowsEnvName,
} from "./env.ts";

export {
  commandPathsEqual,
  preflightCommandExecution,
  resolveCommandWorkingDirectory,
  revalidateCommandWorkingDirectory,
  validateCommandExecutionArguments,
  type CommandArgumentsValidationResult,
  type CommandArgumentsValidationSuccess,
  type CommandCwdPreflightResult,
  type CommandCwdPreflightSuccess,
  type CommandExecutionPreflightResult,
  type CommandExecutionPreflightSuccess,
  type CommandPreflightFailure,
} from "./cwd.ts";

export {
  PRIVATE_KEY_BEGIN,
  PRIVATE_KEY_END,
  redactCommandText,
  type CommandRedactionResult,
} from "./redaction.ts";

export {
  CommandProgressEmitter,
  splitUtf8Prefix,
  type CommandChannel,
  type CommandProgressEmitterOptions,
} from "./progress.ts";

export {
  CommandStreamCapture,
  persistStreamSummary,
  type StreamFinalization,
} from "./capture.ts";

export {
  cleanupPosixGroupAfterExit,
  COMMAND_POSIX_TERM_GRACE_MS,
  killCommandTree,
  type KillCommandTreeContext,
  type KillCommandTreeResult,
} from "./kill.ts";
