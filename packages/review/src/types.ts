import type {
  PatchSummary,
  ToolFinishedPayload,
  ToolName,
  ToolStartedPayload,
  WriteToolArguments,
} from "@violette/contracts";

/**
 * The minimal metadata a review surface needs for one successful mutation.
 *
 * It is assembled from durable `tool.started` and `tool.finished` payloads; no
 * file content is stored here. `exactBlob` and `current file state` carry the
 * content separately and are verified against these hashes.
 */
export interface MutationRecord {
  toolCallId: string;
  commandId: string;
  toolName: Extract<ToolName, "write" | "edit">;
  targetPath: string;
  proposalHash: string;
  baseContentHash: string;
  postContentHash: string;
  preImageRef: string;
  patch: PatchSummary | null;
  directorySync: "fsynced" | "unsupported_platform" | "not_applicable";
  verification: "content_hash" | "read_completed";
  startedSeq?: number;
  finishedSeq?: number;
}

export interface ExactBlob {
  /** Content-addressed reference. */
  ref: string;
  /** SHA-256 of the exact bytes; equals `baseContentHash` for a pre-image. */
  hash: string;
  bytes: number;
  /** UTF-8 text for display, or null when the bytes are not valid text. */
  text: string | null;
  binary: boolean;
}

export interface CurrentFileState {
  hash: string;
  bytes: number;
  text: string | null;
  binary: boolean;
  /** True when the current bytes are exactly the recorded post-image. */
  matchesPostHash: boolean;
}

export interface ReviewDiff {
  source: "recorded_patch" | "recomputed";
  addedLines: number;
  removedLines: number;
  text: string;
  /** True when a diff cannot be rendered as text. */
  binary: boolean;
}

export type UndoUnavailableReason =
  | "file_changed_since_mutation"
  | "file_missing"
  | "file_not_regular"
  | "unreadable_current_file"
  | "pre_image_not_text"
  | "pre_image_integrity";

export interface UndoRequest {
  toolName: "write";
  arguments: WriteToolArguments;
  /**
   * Undo is a normal `write` proposal: it must go through propose → decide →
   * execute and the ordinary user approval. This package never executes it.
   */
  requiresUserApproval: true;
  note: string;
}

export type UndoAvailability =
  | { available: true; request: UndoRequest }
  | { available: false; reason: UndoUnavailableReason };

export interface MutationReview {
  toolCallId: string;
  commandId: string;
  toolName: "write" | "edit";
  targetPath: string;
  proposalHash: string;
  baseContentHash: string;
  postContentHash: string;
  preImageRef: string;
  preImage: ExactBlob;
  patch: {
    ref: string;
    bytes: number;
    addedLines: number;
    removedLines: number;
    text: string | null;
  } | null;
  /** Current file state, or null when the target cannot be read now. */
  after: CurrentFileState | null;
  diff: ReviewDiff | null;
  diffUnavailableReason:
    | "file_changed_since_mutation"
    | "file_missing"
    | "file_not_regular"
    | "unreadable_current_file"
    | "binary_content"
    | null;
  directorySync: "fsynced" | "unsupported_platform" | "not_applicable";
  verification: "content_hash" | "read_completed";
  undo: UndoAvailability;
}

/** A durable record that does not describe a complete mutation. */
export class InvalidReviewRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidReviewRecordError";
  }
}

/**
 * Builds a review record from the two durable payloads of a completed mutation.
 * It refuses incomplete or mismatched pairs rather than guessing.
 */
export function mutationRecordFrom(
  started: ToolStartedPayload,
  finished: ToolFinishedPayload,
): MutationRecord {
  if (started.toolCallId !== finished.toolCallId) {
    throw new InvalidReviewRecordError("started/finished toolCallId mismatch");
  }
  if (started.commandId !== finished.commandId) {
    throw new InvalidReviewRecordError("started/finished commandId mismatch");
  }
  if (started.toolName !== finished.toolName) {
    throw new InvalidReviewRecordError("started/finished toolName mismatch");
  }
  if (started.proposalHash !== finished.proposalHash) {
    throw new InvalidReviewRecordError("started/finished proposalHash mismatch");
  }
  if (started.targetPath !== finished.targetPath) {
    throw new InvalidReviewRecordError("started/finished targetPath mismatch");
  }
  if (finished.verification !== "content_hash") {
    throw new InvalidReviewRecordError("finished payload is not a mutation verification");
  }
  if (started.toolName !== "write" && started.toolName !== "edit") {
    throw new InvalidReviewRecordError("review covers write/edit mutations only");
  }
  if (finished.postContentHash === null) {
    throw new InvalidReviewRecordError("finished payload has no postContentHash");
  }
  if (started.baseContentHash === null || started.preImageRef === null) {
    throw new InvalidReviewRecordError("started payload has no base hash or pre-image");
  }
  return {
    toolCallId: started.toolCallId,
    commandId: finished.commandId,
    toolName: started.toolName,
    targetPath: finished.targetPath,
    proposalHash: finished.proposalHash,
    baseContentHash: started.baseContentHash,
    postContentHash: finished.postContentHash,
    preImageRef: started.preImageRef,
    patch: finished.patch,
    directorySync: finished.directorySync,
    verification: finished.verification,
  };
}
