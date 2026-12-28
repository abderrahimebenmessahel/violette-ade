/**
 * Backend-only command output excerpt reader.
 *
 * Reads the stored stdout/stderr prefixes for one command from the selected
 * task's blob store only, verifies the blob content address, decodes UTF-8
 * with replacement characters, applies the shared heuristic redaction, and
 * bounds the displayed excerpt to COMMAND_UI_EXCERPT_MAX_BYTES per stream. The
 * renderer never reads a blob or Canon directly and no raw-output viewer is
 * exposed.
 */
import {
  COMMAND_UI_EXCERPT_MAX_BYTES,
  type CommandStreamSummary,
} from "../common/contracts";
import {
  redactCommandText,
  sliceUtf8Text,
} from "../common/command-redaction";
import type {
  CommandOutputErrorCode,
  CommandOutputExcerpt,
  CommandOutputReadResult,
} from "../common/command-view-model";
import { readVerifiedCommandBlob, sha256Hex } from "./command-blob";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface CommandOutputTaskScope {
  blobDir: string;
}

export type CommandOutputTaskResolver = (
  sessionTaskId: string,
) => CommandOutputTaskScope | null;

export interface CommandOutputReader {
  readCommandOutput(input: {
    sessionTaskId: string;
    toolCallId: string;
    stdout: CommandStreamSummary;
    stderr: CommandStreamSummary;
  }): Promise<CommandOutputReadResult>;
}

function summarizeStream(summary: CommandStreamSummary): CommandStreamSummary | null {
  if (typeof summary !== "object" || summary === null) return null;
  const candidate = summary as Partial<CommandStreamSummary>;
  const blob = candidate.blob ?? null;
  if (blob !== null) {
    if (
      typeof blob !== "object" ||
      typeof blob.ref !== "string" ||
      typeof blob.hash !== "string" ||
      typeof blob.bytes !== "number"
    ) {
      return null;
    }
  }
  if (typeof candidate.totalBytes !== "number" || typeof candidate.truncated !== "boolean") {
    return null;
  }
  return candidate as CommandStreamSummary;
}

export class CommandOutputReaderImpl implements CommandOutputReader {
  constructor(protected readonly resolveTask: CommandOutputTaskResolver) {}

  async readCommandOutput(input: {
    sessionTaskId: string;
    toolCallId: string;
    stdout: CommandStreamSummary;
    stderr: CommandStreamSummary;
  }): Promise<CommandOutputReadResult> {
    if (
      typeof input !== "object" ||
      input === null ||
      typeof input.sessionTaskId !== "string" ||
      input.sessionTaskId.length === 0
    ) {
      return {
        ok: false,
        error: { code: "TASK_NOT_FOUND", message: "No task is selected for this session." },
      };
    }
    if (typeof input.toolCallId !== "string" || input.toolCallId.length === 0) {
      return {
        ok: false,
        error: { code: "TOOL_NOT_FOUND", message: "A toolCallId is required." },
      };
    }
    let scope: CommandOutputTaskScope | null = null;
    try {
      scope = this.resolveTask(input.sessionTaskId);
    } catch {
      scope = null;
    }
    if (scope === null || typeof scope.blobDir !== "string" || scope.blobDir.length === 0) {
      return {
        ok: false,
        error: {
          code: "TASK_NOT_FOUND",
          message: "No task-local blob store is available for the selected task.",
        },
      };
    }
    const stdoutSummary = summarizeStream(input.stdout);
    const stderrSummary = summarizeStream(input.stderr);
    if (stdoutSummary === null || stderrSummary === null) {
      return {
        ok: false,
        error: {
          code: "OUTPUT_NOT_FOUND",
          message: "The command result summary is malformed.",
        },
      };
    }
    const stdout = await this.readStream(scope.blobDir, stdoutSummary);
    if (!stdout.ok) return stdout;
    const stderr = await this.readStream(scope.blobDir, stderrSummary);
    if (!stderr.ok) return stderr;
    return { ok: true, stdout: stdout.excerpt, stderr: stderr.excerpt };
  }

  protected async readStream(
    blobDir: string,
    summary: CommandStreamSummary,
  ): Promise<
    | { ok: true; excerpt: CommandOutputExcerpt | null }
    | { ok: false; error: { code: CommandOutputErrorCode; message: string } }
  > {
    if (summary.blob === null) {
      return { ok: true, excerpt: null };
    }
    const blob = summary.blob;
    if (
      !SHA256_HEX.test(blob.ref) ||
      !SHA256_HEX.test(blob.hash) ||
      blob.ref !== blob.hash
    ) {
      return {
        ok: false,
        error: {
          code: blob.ref !== blob.hash && SHA256_HEX.test(blob.ref) ? "OUTPUT_HASH_MISMATCH" : "PATH_ESCAPE",
          message:
            blob.ref !== blob.hash && SHA256_HEX.test(blob.ref)
              ? "The command output blob hash does not match its content address."
              : "The command output blob reference is not a valid SHA-256 digest.",
        },
      };
    }
    const read = await readVerifiedCommandBlob(blobDir, blob.ref);
    if (!read.ok) {
      if (read.code === "PATH_ESCAPE") {
        return { ok: false, error: { code: "PATH_ESCAPE", message: read.message } };
      }
      if (read.code === "HASH_MISMATCH") {
        return {
          ok: false,
          error: { code: "OUTPUT_HASH_MISMATCH", message: read.message },
        };
      }
      return { ok: false, error: { code: "OUTPUT_NOT_FOUND", message: read.message } };
    }
    if (sha256Hex(read.bytes) !== blob.hash) {
      return {
        ok: false,
        error: {
          code: "OUTPUT_HASH_MISMATCH",
          message: "The command output blob failed integrity verification.",
        },
      };
    }
    const decoded = read.bytes.toString("utf8");
    const redacted = redactCommandText(decoded);
    const bounded = sliceUtf8Text(redacted.text, COMMAND_UI_EXCERPT_MAX_BYTES);
    return {
      ok: true,
      excerpt: {
        text: bounded.text,
        truncated: summary.truncated || bounded.truncated,
        redacted: redacted.redactions.length > 0,
      },
    };
  }
}
