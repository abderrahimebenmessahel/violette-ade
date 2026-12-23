/**
 * Review data boundary.
 *
 * The renderer never reads Canon or a blob store, and the shell never opens a
 * Canon writer. The host-local `RuntimeHostReviewSource` builds an exact A4
 * mutation record from the two durable payloads (`tool.started` +
 * `tool.finished`), loads the verified pre-image from the runtime's external
 * blob store, reads the current file through A4's confinement rules, and
 * returns only the review document the UI needs.
 *
 * The frozen 2.0.0 RPC has no blob-read method, so this is a host-local port,
 * not a wire surface.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { mutationRecordFrom, ReviewService as A4ReviewService } from "@violette/review";
import type { MutationReview } from "@violette/review";
import type { ReviewDocument, ReviewFile } from "../common/rpc";
import type { ToolView } from "../common/view-model";

export const MAX_REVIEW_BYTES = 256 * 1024;

type StartedPayload = Parameters<typeof mutationRecordFrom>[0];
type FinishedPayload = Parameters<typeof mutationRecordFrom>[1];

export interface ReviewRequest {
  projectRoot: string;
  tool: ToolView;
}

export interface ReviewSource {
  readonly kind: ReviewDocument["source"];
  load(request: ReviewRequest): Promise<ReviewDocument | null>;
}

export interface ReviewServiceOptions {
  sources: ReviewSource[];
}

export class ReviewService {
  constructor(protected readonly options: ReviewServiceOptions) {}

  async getReview(request: ReviewRequest): Promise<ReviewDocument> {
    for (const source of this.options.sources) {
      try {
        const document = await source.load(request);
        if (document !== null) return document;
      } catch {
        // A source that cannot read is not a reason to invent before/after
        // content. Try the next one, then report unavailable.
      }
    }
    return {
      toolCallId: request.tool.toolCallId,
      runId: request.tool.runId,
      toolName: request.tool.toolName,
      targetPath: request.tool.targetPath,
      baseContentHash: request.tool.baseContentHash,
      postContentHash: request.tool.postContentHash ?? null,
      before: missingFile(),
      after: missingFile(),
      source: "unavailable",
      note:
        "Review data is unavailable for this tool call. The renderer cannot read Canon " +
        "or the blob store; only a completed write/edit with a durable mutation pair " +
        "produces exact review data.",
    };
  }
}

export interface RuntimeMutationPayloads {
  projectRoot: string;
  blobDir: string;
  started: unknown;
  finished: unknown;
}

export type MutationPayloadLookup = (toolCallId: string) => RuntimeMutationPayloads | null;

/**
 * Exact review data from A4. The lookup is host-owned: it returns the durable
 * payload pair and the runtime's external storage roots for one tool call.
 */
export class RuntimeHostReviewSource implements ReviewSource {
  readonly kind = "runtime-host" as const;

  constructor(protected readonly lookup: MutationPayloadLookup | undefined) {}

  async load(request: ReviewRequest): Promise<ReviewDocument | null> {
    if (this.lookup === undefined) return null;
    const found = this.lookup(request.tool.toolCallId);
    if (found === null) return null;
    if (found.started === null || found.finished === null) return null;

    const record = mutationRecordFrom(
      found.started as StartedPayload,
      found.finished as FinishedPayload,
    );
    if (record.toolCallId !== request.tool.toolCallId) return null;
    if (record.toolName !== "write" && record.toolName !== "edit") return null;

    const service = new A4ReviewService({
      projectRoot: found.projectRoot,
      blobs: new ExactBlobReader(found.blobDir),
    });
    const review = await service.getMutationReview(record);
    return fromMutationReview(review, request.tool);
  }
}

/**
 * Read-only content-addressed blob reader for the host-local review source.
 * The shell backend does not load the execution runtime to render review data;
 * this port verifies the hash of each pre-image before it is shown.
 */
class ExactBlobReader {
  constructor(private readonly directory: string) {}

  async has(ref: string): Promise<boolean> {
    try {
      await this.get(ref);
      return true;
    } catch {
      return false;
    }
  }

  async get(ref: string): Promise<Buffer> {
    if (!/^[0-9a-f]{64}$/.test(ref)) {
      throw new Error(`invalid blob ref ${ref}`);
    }
    const bytes = await fs.promises.readFile(path.join(this.directory, ref));
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    if (digest !== ref) {
      throw new Error(`blob integrity failure for ${ref}`);
    }
    return bytes;
  }
}

/**
 * Local fallback used only when no durable mutation pair exists. It can show
 * the current file after a completed mutation, but it deliberately cannot
 * reconstruct the pre-image; `before.missing` stays true.
 */
export class FilesystemReviewSource implements ReviewSource {
  readonly kind = "filesystem" as const;

  async load(request: ReviewRequest): Promise<ReviewDocument | null> {
    if (request.tool.phase !== "succeeded") return null;
    const absolute = path.resolve(request.projectRoot, request.tool.targetPath);
    if (!fs.existsSync(absolute)) return null;
    // Resolve symlinks before containment; a link inside the project can point
    // outside it.
    const realRoot = fs.realpathSync(request.projectRoot);
    const realTarget = fs.realpathSync(absolute);
    const relative = path.relative(realRoot, realTarget);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
    const bytes = fs.readFileSync(realTarget);
    const truncated = bytes.byteLength > MAX_REVIEW_BYTES;
    const binary = looksBinary(bytes);
    return {
      toolCallId: request.tool.toolCallId,
      runId: request.tool.runId,
      toolName: request.tool.toolName,
      targetPath: request.tool.targetPath,
      baseContentHash: request.tool.baseContentHash,
      postContentHash: request.tool.postContentHash ?? null,
      before: missingFile(),
      after: {
        text: binary ? null : truncateUtf8(bytes, MAX_REVIEW_BYTES),
        // This is the hash of the bytes actually read, not the recorded post
        // hash; a concurrent writer must not be presented as the exact image.
        hash: crypto.createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.byteLength,
        missing: false,
        truncated,
        binary,
      },
      source: "filesystem",
      note:
        (truncated
          ? "Current file bytes (truncated to 256 KiB). "
          : "Current file bytes. ") +
        "The pre-image is not read by the shell; a durable A4 mutation pair is required for before/after.",
    };
  }
}

function fromMutationReview(review: MutationReview, tool: ToolView): ReviewDocument {
  const before = exactFile(review.preImage);
  const after =
    review.after === null
      ? { ...missingFile(), missing: true }
      : currentFile(review.after);
  const drift = review.after === null || !review.after.matchesPostHash;
  return {
    toolCallId: review.toolCallId,
    runId: tool.runId,
    toolName: review.toolName,
    targetPath: review.targetPath,
    baseContentHash: review.baseContentHash,
    postContentHash: review.postContentHash,
    before,
    after,
    source: "runtime-host",
    note: reviewNote(review),
    preImageRef: review.preImageRef,
    proposalHash: review.proposalHash,
    directorySync: review.directorySync,
    verification: review.verification,
    drift,
    diff: review.diff === null ? null : { ...review.diff },
  };
}

function reviewNote(review: MutationReview): string {
  const sync =
    review.directorySync === "fsynced"
      ? "directory fsynced"
      : review.directorySync === "unsupported_platform"
        ? "directory sync unsupported on this platform"
        : "no directory sync required";
  const parts = [
    "Exact pre-image from the recorded content-addressed blob; mutation committed in the running system.",
    sync,
  ];
  if (review.diff === null) {
    parts.push(
      review.diffUnavailableReason === null
        ? "No diff is available."
        : `Diff unavailable: ${review.diffUnavailableReason}.`,
    );
  } else {
    parts.push(
      review.diff.source === "recorded_patch"
        ? "Diff from the recorded patch blob."
        : "Diff recomputed from the exact post-image.",
    );
  }
  if (review.after === null || !review.after.matchesPostHash) {
    parts.push("The current file no longer matches the recorded post-image.");
  }
  return parts.join(" ");
}

function exactFile(blob: MutationReview["preImage"]): ReviewFile {
  if (blob.text === null) {
    return {
      text: null,
      hash: blob.hash,
      bytes: blob.bytes,
      missing: false,
      binary: blob.binary,
    };
  }
  const bytes = Buffer.from(blob.text, "utf8");
  const truncated = bytes.byteLength > MAX_REVIEW_BYTES;
  return {
    text: truncated ? truncateUtf8(bytes, MAX_REVIEW_BYTES) : blob.text,
    hash: blob.hash,
    bytes: blob.bytes,
    missing: false,
    truncated,
    binary: false,
  };
}

function currentFile(state: NonNullable<MutationReview["after"]>): ReviewFile {
  if (state.text === null) {
    return {
      text: null,
      hash: state.hash,
      bytes: state.bytes,
      missing: false,
      binary: true,
    };
  }
  const bytes = Buffer.from(state.text, "utf8");
  const truncated = bytes.byteLength > MAX_REVIEW_BYTES;
  return {
    text: truncated ? truncateUtf8(bytes, MAX_REVIEW_BYTES) : state.text,
    hash: state.hash,
    bytes: state.bytes,
    missing: false,
    truncated,
    binary: false,
  };
}

function missingFile(): ReviewFile {
  return { text: null, hash: null, bytes: null, missing: true };
}

/** A NUL byte in the first 8 KiB is the A4 binary heuristic. */
function looksBinary(bytes: Buffer): boolean {
  const limit = Math.min(bytes.length, 8 * 1024);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) return true;
  }
  return false;
}

function truncateUtf8(bytes: Buffer, maxBytes: number): string {
  if (bytes.byteLength <= maxBytes) return bytes.toString("utf8");
  // Do not split a UTF-8 sequence at the display limit.
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}
