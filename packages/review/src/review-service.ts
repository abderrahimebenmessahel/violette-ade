import { stat } from "node:fs/promises";
import { sha256Hex } from "@violette/contracts";
import {
  PathGuard,
  ToolProtocolFailure,
  countDiffLines,
  isNotFound,
  isToolProtocolFailure,
  looksBinary,
  readRegularFile,
  simpleDisplayDiff,
  type BlobReaderPort,
} from "@violette/execution";
import type {
  CurrentFileState,
  ExactBlob,
  MutationRecord,
  MutationReview,
  ReviewDiff,
  UndoAvailability,
} from "./types.ts";

/** The stored pre-image or patch blob does not match its recorded hash. */
export class ReviewIntegrityError extends Error {
  readonly ref: string;
  readonly expectedHash: string;
  readonly observedHash: string;

  constructor(ref: string, expectedHash: string, observedHash: string) {
    super(`blob ${ref} does not match the recorded hash`);
    this.name = "ReviewIntegrityError";
    this.ref = ref;
    this.expectedHash = expectedHash;
    this.observedHash = observedHash;
  }
}

export interface ReviewServiceOptions {
  projectRoot: string;
  blobs: BlobReaderPort;
}

/**
 * Read-only review surface for completed file mutations.
 *
 * Sources are exact: the pre-image is the content-addressed blob recorded in
 * `tool.started` and re-verified against `baseContentHash`; the current file is
 * read through the same confinement and no-follow rules as execution and is
 * labelled exact only when its hash equals `postContentHash`. Canon and blobs
 * are treated as sensitive; this service returns content only to the local UI.
 *
 * No undo is executed here. `buildUndoRequest` returns a normal `write`
 * proposal request (content = exact pre-image, base = post hash) that must go
 * through propose → decide → execute and ordinary user approval. The frozen
 * command/event catalog has no separate undo operation.
 */
export class ReviewService {
  private readonly guard: PathGuard;
  private readonly blobs: BlobReaderPort;

  constructor(options: ReviewServiceOptions) {
    this.guard = new PathGuard(options.projectRoot);
    this.blobs = options.blobs;
  }

  /** Load the exact pre-image and verify it against the recorded base hash. */
  async getPreImage(record: MutationRecord): Promise<ExactBlob> {
    const bytes = await this.blobs.get(record.preImageRef);
    const hash = sha256Hex(bytes);
    if (hash !== record.baseContentHash) {
      throw new ReviewIntegrityError(record.preImageRef, record.baseContentHash, hash);
    }
    return exactBlob(record.preImageRef, bytes, hash);
  }

  /**
   * Full review data: pre-image, recorded patch, current state, a diff, and
   * undo availability. A diff is only labelled as the mutation's diff when it is
   * the recorded patch or is recomputed from an exact post-image match.
   */
  async getMutationReview(record: MutationRecord): Promise<MutationReview> {
    const preImage = await this.getPreImage(record);
    const patch = await this.getRecordedPatch(record);
    const current = await this.readCurrent(record);

    let diff: ReviewDiff | null = null;
    let reason: MutationReview["diffUnavailableReason"] = null;

    if (patch !== null && patch.text !== null) {
      const stats = countDiffLines(patch.text);
      diff = {
        source: "recorded_patch",
        addedLines: stats.addedLines,
        removedLines: stats.removedLines,
        text: patch.text,
        binary: false,
      };
    } else if (
      current.state !== null &&
      current.state.matchesPostHash &&
      preImage.text !== null &&
      current.state.text !== null
    ) {
      const text = simpleDisplayDiff(preImage.text, current.state.text, record.targetPath);
      const stats = countDiffLines(text);
      diff = {
        source: "recomputed",
        addedLines: stats.addedLines,
        removedLines: stats.removedLines,
        text,
        binary: false,
      };
    } else if (current.state === null) {
      reason =
        current.problem === "file_missing"
          ? "file_missing"
          : current.problem === "file_not_regular"
            ? "file_not_regular"
            : "unreadable_current_file";
    } else if (!current.state.matchesPostHash) {
      reason = "file_changed_since_mutation";
    } else {
      reason = "binary_content";
    }

    const undo = await this.buildUndoRequest(record, preImage, current);

    return {
      toolCallId: record.toolCallId,
      commandId: record.commandId,
      toolName: record.toolName,
      targetPath: record.targetPath,
      proposalHash: record.proposalHash,
      baseContentHash: record.baseContentHash,
      postContentHash: record.postContentHash,
      preImageRef: record.preImageRef,
      preImage,
      patch,
      after: current.state,
      diff,
      diffUnavailableReason: reason,
      directorySync: record.directorySync,
      verification: record.verification,
      undo,
    };
  }

  /**
   * Returns the normal `write` proposal that would restore the exact pre-image.
   *
   * It is available only while the file still equals the recorded post-image
   * and the pre-image is representable as the frozen write argument (valid
   * UTF-8 text). The caller feeds the request to the ordinary propose/decide/
   * execute flow; this service never mutates a file.
   */
  async buildUndoRequest(
    record: MutationRecord,
    preImage?: ExactBlob,
    current?: CurrentRead,
  ): Promise<UndoAvailability> {
    let exact: ExactBlob;
    if (preImage !== undefined) {
      exact = preImage;
    } else {
      try {
        exact = await this.getPreImage(record);
      } catch {
        return { available: false, reason: "pre_image_integrity" };
      }
    }
    if (exact.text === null) {
      return { available: false, reason: "pre_image_not_text" };
    }

    const state = current ?? (await this.readCurrent(record));
    if (state.state === null) {
      return {
        available: false,
        reason:
          state.problem === "file_missing"
            ? "file_missing"
            : state.problem === "file_not_regular"
              ? "file_not_regular"
              : "unreadable_current_file",
      };
    }
    if (!state.state.matchesPostHash) {
      return { available: false, reason: "file_changed_since_mutation" };
    }

    return {
      available: true,
      request: {
        toolName: "write",
        arguments: {
          path: record.targetPath,
          content: exact.text,
          baseContentHash: record.postContentHash,
        },
        requiresUserApproval: true,
        note: "Undo is a normal write proposal and requires the ordinary user approval.",
      },
    };
  }

  /** The exact current file state, or a typed reason it is unavailable. */
  async getCurrentState(
    record: MutationRecord,
  ): Promise<CurrentRead> {
    return this.readCurrent(record);
  }

  private async getRecordedPatch(
    record: MutationRecord,
  ): Promise<{ ref: string; bytes: number; addedLines: number; removedLines: number; text: string | null } | null> {
    if (record.patch === null) return null;
    try {
      const bytes = await this.blobs.get(record.patch.hash);
      if (sha256Hex(bytes) !== record.patch.hash) return null;
      const decoded = decodeDisplayText(bytes);
      return {
        ref: record.patch.hash,
        bytes: bytes.length,
        addedLines: record.patch.addedLines,
        removedLines: record.patch.removedLines,
        text: decoded.text,
      };
    } catch {
      // A missing/corrupt display patch is not an integrity failure of the
      // mutation itself; the review recomputes from exact state when possible.
      return null;
    }
  }

  private async readCurrent(record: MutationRecord): Promise<CurrentRead> {
    let target: string;
    try {
      target = await this.guard.resolveExisting(record.targetPath);
    } catch (error) {
      if (isToolProtocolFailure(error) && error.error.code === "TARGET_NOT_FILE") {
        return { state: null, problem: await this.classifyAbsent(record.targetPath) };
      }
      if (error instanceof ToolProtocolFailure) {
        return { state: null, problem: "unreadable_current_file" };
      }
      return { state: null, problem: "unreadable_current_file" };
    }

    let read;
    try {
      read = await readRegularFile(target, { allowMissing: false });
    } catch {
      return { state: null, problem: "unreadable_current_file" };
    }
    if (read === null) return { state: null, problem: "file_missing" };
    if (read.nlink !== null && read.nlink > 1) {
      return { state: null, problem: "unreadable_current_file" };
    }

    const hash = sha256Hex(read.bytes);
    const decoded = decodeDisplayText(read.bytes);
    const state: CurrentFileState = {
      hash,
      bytes: read.bytes.length,
      text: decoded.text,
      binary: decoded.binary,
      matchesPostHash: hash === record.postContentHash,
    };
    return { state, problem: null };
  }

  /** Distinguishes absence (ENOENT) from a non-regular target (directory/link). */
  private async classifyAbsent(path: string): Promise<CurrentRead["problem"]> {
    try {
      const lexical = await this.guard.resolveForEvidence(path, false);
      let info;
      try {
        info = await stat(lexical);
      } catch (error) {
        return isNotFound(error) ? "file_missing" : "unreadable_current_file";
      }
      return info.isFile() ? "unreadable_current_file" : "file_not_regular";
    } catch {
      // The parent itself is missing or resolves outside the project.
      return "file_missing";
    }
  }
}

export interface CurrentRead {
  state: CurrentFileState | null;
  problem: "file_missing" | "file_not_regular" | "unreadable_current_file" | null;
}

function exactBlob(ref: string, bytes: Buffer, hash: string): ExactBlob {
  const decoded = decodeDisplayText(bytes);
  return {
    ref,
    hash,
    bytes: bytes.length,
    text: decoded.text,
    binary: decoded.binary,
  };
}

function decodeDisplayText(bytes: Buffer): { text: string | null; binary: boolean } {
  if (looksBinary(bytes)) return { text: null, binary: true };
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) return { text: null, binary: true };
  return { text, binary: false };
}
