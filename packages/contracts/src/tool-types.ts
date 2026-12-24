/**
 * Tool catalog and command-tool argument surface.
 *
 * Contract 2.1.0 adds the agent-triggered `command` tool (see
 * docs/contracts/CONTRACTS_2_1_0.md). The legacy 2.0.0 exports (`TOOL_NAMES`,
 * `MUTATING_TOOL_NAMES`, `TOOL_DEFINITIONS`, and `isToolName`) remain the
 * three-tool read/write/edit surface so frozen 2.0.0 tests and runs stay
 * unchanged. New code uses the explicit 2.1.0 exports and versioned helpers.
 */
import type { ContractVersion } from "./version.ts";

export type ToolName = "read" | "write" | "edit" | "command";

export const TOOL_NAMES: readonly ToolName[] = ["read", "write", "edit"];

/** Tools that may change the filesystem and therefore need the full protocol. */
export const MUTATING_TOOL_NAMES: readonly ToolName[] = ["write", "edit"];

export const TOOL_NAMES_2_1_0: readonly ToolName[] = ["read", "write", "edit", "command"];
export const MUTATING_TOOL_NAMES_2_1_0: readonly ToolName[] = ["write", "edit", "command"];

/** Legacy helper: true for the three 2.0.0 tool names only. */
export function isToolName(value: unknown): value is ToolName {
  return value === "read" || value === "write" || value === "edit";
}

/** Versioned predicate; `command` is admitted only for contract 2.1.0. */
export function isToolNameForVersion(
  version: ContractVersion,
  value: unknown,
): value is ToolName {
  if (isToolName(value)) return true;
  return version === "2.1.0" && value === "command";
}

/** True for write/edit and the 2.1.0 command tool. */
export function isMutatingTool(value: unknown): value is ToolName {
  return value === "write" || value === "edit" || value === "command";
}

/** Only write/edit bind a single-file base content hash. */
export function requiresBaseContentHash(value: unknown): value is "write" | "edit" {
  return value === "write" || value === "edit";
}

/** Default read range (bytes) when the caller does not specify a limit. */
export const READ_DEFAULT_LIMIT_BYTES = 64 * 1024;
/** Hard maximum read range (bytes). A larger request is clamped, not rejected. */
export const READ_MAX_LIMIT_BYTES = 256 * 1024;

export interface ReadToolArguments {
  /** Project-relative POSIX path after normalization. */
  path: string;
  /** 0-based byte offset. Defaults to 0. */
  offset?: number;
  /** Maximum bytes to return. Defaults to 64 KiB, clamped to 256 KiB. */
  limit?: number;
}

export interface WriteToolArguments {
  /** Project-relative POSIX path after normalization. */
  path: string;
  /** Complete new file contents (UTF-8, LF preserved as provided). */
  content: string;
  /** SHA-256 of the file bytes the model based this write on. */
  baseContentHash: string;
}

export interface EditToolArguments {
  /** Project-relative POSIX path after normalization. */
  path: string;
  /** Exact text that must occur exactly once in the current file. */
  oldText: string;
  /** Replacement text. */
  newText: string;
  /** SHA-256 of the file bytes the model based this edit on. */
  baseContentHash: string;
}

export type ToolArguments = ReadToolArguments | WriteToolArguments | EditToolArguments;

/** Provider/model-facing command arguments (2.1.0). Unknown properties rejected. */
export interface CommandToolArguments {
  /** Exact single-line command passed to the fixed shell; never trimmed/rewritten. */
  command: string;
  /** Project-relative directory inside the task worktree. Omit or "." for root. */
  cwd?: string;
  /** Wall-clock timeout (spawn -> tree reaped incl. kill grace); default 120_000. */
  timeoutMs?: number;
}

/** Effective arguments stored in the proposal blob and hashed in ProposalCore. */
export interface NormalizedCommandToolArguments {
  command: string;
  /** "." or normalized project-relative POSIX path. */
  cwd: string;
  /** Integer 1_000..600_000. */
  timeoutMs: number;
}

/** Argument union accepted for 2.1.0 proposals/commands. */
export type ToolArguments2_1_0 = ToolArguments | NormalizedCommandToolArguments;

export type ToolInvocation =
  | { toolName: "read"; arguments: ReadToolArguments }
  | { toolName: "write"; arguments: WriteToolArguments }
  | { toolName: "edit"; arguments: EditToolArguments }
  | { toolName: "command"; arguments: NormalizedCommandToolArguments };

export const COMMAND_DEFAULT_TIMEOUT_MS = 120_000;
export const COMMAND_MIN_TIMEOUT_MS = 1_000;
export const COMMAND_MAX_TIMEOUT_MS = 600_000;
export const COMMAND_MAX_COMMAND_BYTES = 8 * 1024;
export const COMMAND_MAX_CWD_CHARS = 1024;
export const COMMAND_OUTPUT_STORE_MAX_BYTES = 1024 * 1024;
export const COMMAND_STREAM_MAX_BYTES = 64 * 1024;
export const COMMAND_PROGRESS_FRAME_MAX_BYTES = 2 * 1024;
export const COMMAND_KILL_GRACE_MAX_MS = 5_000;
export const COMMAND_UI_EXCERPT_MAX_BYTES = 8 * 1024;

/**
 * Exact single-line pattern from schemas/v2.1/common.schema.json
 * (`commandToolArguments.command`). Runtime also enforces the 8,192-byte UTF-8
 * cap because the schema maxLength counts code points.
 */
export const COMMAND_SINGLE_LINE_PATTERN =
  "^[^\\u0000-\\u0008\\u000A-\\u001F\\u007F\\u0085\\u061C\\u200E\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069]*$";

/**
 * The exact value hashed to obtain `proposalHash`. Any semantic change to a
 * proposal changes the hash; approval is therefore bound to the full,
 * scope-aware proposal and cannot be replayed across projects/tasks/runs.
 *
 * For 2.1.0 `command` proposals, `arguments` is the normalized command
 * argument object and `baseContentHash` is null.
 */
export interface ProposalCore<
  TArguments extends ToolArguments | NormalizedCommandToolArguments = ToolArguments,
> {
  kind: "violette.tool-proposal";
  contractVersion: string;
  projectId: string;
  taskId: string;
  runId: string;
  toolName: ToolName;
  arguments: TArguments;
  /** null for `read` and `command`; required for `write`/`edit`. */
  baseContentHash: string | null;
}

/** Versioned 2.1.0 proposal shape admitting normalized command arguments. */
export type ProposalCore2_1_0 = ProposalCore<ToolArguments | NormalizedCommandToolArguments>;

/** A stored proposal. The blob is canonical JSON of this object. */
export interface StoredProposal<
  TArguments extends ToolArguments | NormalizedCommandToolArguments = ToolArguments,
> extends ProposalCore<TArguments> {
  proposalHash: string;
  toolCallId: string;
  createdAt: string;
}

/** Versioned 2.1.0 stored proposal shape. */
export type StoredProposal2_1_0 = StoredProposal<ToolArguments | NormalizedCommandToolArguments>;

/** Metadata-only description of a tool sent to a provider. */
export interface ToolDefinition {
  name: ToolName;
  description: string;
  /** JSON Schema object describing the arguments; never contains file content. */
  parameters: Readonly<Record<string, unknown>>;
}

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "read",
    description:
      "Read project-relative bytes. Returns at most 256 KiB per call; use offset and limit (bytes) to page.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: READ_MAX_LIMIT_BYTES },
      },
    },
  },
  {
    name: "write",
    description:
      "Replace a project file. baseContentHash must be the SHA-256 of the exact bytes the change is based on.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content", "baseContentHash"],
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        baseContentHash: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
    },
  },
  {
    name: "edit",
    description:
      "Replace exactly one occurrence of oldText. baseContentHash must be the SHA-256 of the exact bytes the change is based on.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "oldText", "newText", "baseContentHash"],
      properties: {
        path: { type: "string" },
        oldText: { type: "string" },
        newText: { type: "string" },
        baseContentHash: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
    },
  },
];

/** 2.1.0 tool catalog: legacy read/write/edit definitions plus inline `command`. */
export const TOOL_DEFINITIONS_2_1_0: readonly ToolDefinition[] = [
  ...TOOL_DEFINITIONS,
  {
    name: "command",
    description:
      "Run one single-line shell command with the fixed non-interactive shell " +
      "(cmd.exe /d /s /c on Windows, /bin/sh -c on POSIX). No sandbox: runs with " +
      "your OS user privileges anywhere the user can read/write and with your " +
      "network; no CPU/memory/disk/fork quotas; no TTY or stdin. Requires exact " +
      "explicit user approval bound to the proposal hash.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: {
          type: "string",
          minLength: 1,
          maxLength: COMMAND_MAX_COMMAND_BYTES,
          pattern: COMMAND_SINGLE_LINE_PATTERN,
        },
        cwd: { type: "string", minLength: 1, maxLength: COMMAND_MAX_CWD_CHARS },
        timeoutMs: {
          type: "integer",
          minimum: COMMAND_MIN_TIMEOUT_MS,
          maximum: COMMAND_MAX_TIMEOUT_MS,
        },
      },
    },
  },
];

/** Select the legacy or 2.1.0 provider tool catalog for a run version. */
export function toolDefinitionsForRun(version: ContractVersion): readonly ToolDefinition[] {
  return version === "2.1.0" ? TOOL_DEFINITIONS_2_1_0 : TOOL_DEFINITIONS;
}
