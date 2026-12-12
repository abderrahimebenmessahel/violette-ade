/**
 * The complete walking-skeleton tool surface.
 *
 * `bash`, shell execution, network tools, and process tools are NOT part of
 * v1. Adding any tool requires a contract MINOR bump and a new security
 * review; silently widening this union is a review failure.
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

export interface ReadToolArguments {
  /** Project-relative POSIX path after normalization. */
  path: string;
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
  kind: "novaade.tool-proposal";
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
