/**
 * The complete walking-skeleton tool surface.
 *
 * `bash`, shell execution, network tools, and process tools are NOT part of
 * this contract. Adding any tool requires a contract MINOR bump and a new
 * security review; silently widening this union is a review failure.
 */
export type ToolName = "read" | "write" | "edit";

export const TOOL_NAMES: readonly ToolName[] = ["read", "write", "edit"];

/** Tools that may change the filesystem and therefore need the full protocol. */
export const MUTATING_TOOL_NAMES: readonly ToolName[] = ["write", "edit"];

export function isToolName(value: unknown): value is ToolName {
  return value === "read" || value === "write" || value === "edit";
}

export function isMutatingTool(value: unknown): value is ToolName {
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

export type ToolInvocation =
  | { toolName: "read"; arguments: ReadToolArguments }
  | { toolName: "write"; arguments: WriteToolArguments }
  | { toolName: "edit"; arguments: EditToolArguments };

/**
 * The exact value hashed to obtain `proposalHash`. Any semantic change to a
 * proposal changes the hash; approval is therefore bound to the full,
 * scope-aware proposal and cannot be replayed across projects/tasks/runs.
 */
export interface ProposalCore {
  kind: "violette.tool-proposal";
  contractVersion: string;
  projectId: string;
  taskId: string;
  runId: string;
  toolName: ToolName;
  arguments: ToolArguments;
  /** null for `read`. */
  baseContentHash: string | null;
}

/** A stored proposal. The blob is canonical JSON of this object. */
export interface StoredProposal extends ProposalCore {
  proposalHash: string;
  toolCallId: string;
  createdAt: string;
}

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
