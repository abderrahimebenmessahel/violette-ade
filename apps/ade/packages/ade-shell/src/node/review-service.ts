/**
 * ReviewService boundary.
 *
 * A5 does not read Canon or a blob store directly: their layout is owned by A2
 * and A4, and the frozen 2.0.0 RPC has no blob-read method. The UI therefore
 * consumes a host-local review document. At integration, A4 must supply a
 * `ReviewSource` backed by the pre-image/projection store; until then the
 * default source reports `unavailable` instead of inventing content.
 *
 * The test runtime writes review artifacts under
 * `<project>/.novaade-test-review/` and is selected only by the packaged tests.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ReviewDocument, ReviewFile } from "../common/rpc";
import type { ToolView } from "../common/view-model";

export const MAX_REVIEW_BYTES = 256 * 1024;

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
        "Review data is unavailable. The shell cannot read Canon or the blob store; " +
        "A4 must provide pre-image/post-image review data at integration.",
    };
  }
}

export class TestRuntimeReviewSource implements ReviewSource {
  readonly kind = "test-runtime" as const;

  async load(request: ReviewRequest): Promise<ReviewDocument | null> {
    const file = path.join(
      request.projectRoot,
      ".novaade-test-review",
      `${safeName(request.tool.toolCallId)}.json`,
    );
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      before?: unknown;
      after?: unknown;
      note?: unknown;
    };
    return {
      toolCallId: request.tool.toolCallId,
      runId: request.tool.runId,
      toolName: request.tool.toolName,
      targetPath: request.tool.targetPath,
      baseContentHash: request.tool.baseContentHash,
      postContentHash: request.tool.postContentHash ?? null,
      before: toReviewFile(parsed.before),
      after: toReviewFile(parsed.after),
      source: "test-runtime",
      note:
        typeof parsed.note === "string"
          ? parsed.note
          : "Test-runtime review artifact. Not a real runtime blob read.",
    };
  }
}

export class RuntimeHostReviewSource implements ReviewSource {
  readonly kind = "runtime-host" as const;

  constructor(
    protected readonly loader:
      | ((toolCallId: string) => Promise<ReviewDocument | null>)
      | undefined,
  ) {}

  async load(request: ReviewRequest): Promise<ReviewDocument | null> {
    if (this.loader === undefined) return null;
    const document = await this.loader(request.tool.toolCallId);
    if (document === null) return null;
    // A host review response is still bounded and checked for the exact tool.
    if (document.toolCallId !== request.tool.toolCallId) return null;
    return {
      ...document,
      before: boundFile(document.before),
      after: boundFile(document.after),
      source: "runtime-host",
    };
  }
}

/**
 * Local fallback used only when the runtime-host source is absent. It can show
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
    return {
      toolCallId: request.tool.toolCallId,
      runId: request.tool.runId,
      toolName: request.tool.toolName,
      targetPath: request.tool.targetPath,
      baseContentHash: request.tool.baseContentHash,
      postContentHash: request.tool.postContentHash ?? null,
      before: missingFile(),
      after: {
        text: truncateUtf8(bytes, MAX_REVIEW_BYTES),
        // This is the hash of the bytes actually read, not the recorded post
        // hash; a concurrent writer must not be presented as the exact image.
        hash: crypto.createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.byteLength,
        missing: false,
        truncated,
      },
      source: "filesystem",
      note:
        (truncated
          ? "Current file bytes (truncated to 256 KiB). "
          : "Current file bytes. ") +
        "The pre-image is not read by the shell; A4 review data is required for before/after.",
    };
  }
}

function toReviewFile(value: unknown): ReviewFile {
  if (typeof value === "object" && value !== null) {
    const record = value as { text?: unknown; hash?: unknown; bytes?: unknown; missing?: unknown };
    if (typeof record.text === "string") {
      const bytes = Buffer.from(record.text, "utf8");
      return {
        text: truncateUtf8(bytes, MAX_REVIEW_BYTES),
        hash: typeof record.hash === "string" ? record.hash : null,
        bytes: typeof record.bytes === "number" ? record.bytes : bytes.byteLength,
        missing: record.missing === true,
        truncated: bytes.byteLength > MAX_REVIEW_BYTES,
      };
    }
  }
  return missingFile();
}

function boundFile(file: ReviewFile): ReviewFile {
  if (file.text === null) return file;
  const bytes = Buffer.from(file.text, "utf8");
  const text = truncateUtf8(bytes, MAX_REVIEW_BYTES);
  return {
    ...file,
    text,
    bytes: file.bytes ?? bytes.byteLength,
    missing: false,
    truncated: file.truncated === true || bytes.byteLength > MAX_REVIEW_BYTES,
  };
}

function missingFile(): ReviewFile {
  return { text: null, hash: null, bytes: null, missing: true };
}

function truncateUtf8(bytes: Buffer, maxBytes: number): string {
  if (bytes.byteLength <= maxBytes) return bytes.toString("utf8");
  // Do not split a UTF-8 sequence at the display limit.
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}
