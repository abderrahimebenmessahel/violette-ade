import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  EMPTY_CONTENT_HASH,
  RACE_DOCTRINE,
  normalizeProjectPath,
  novaError,
  sha256Hex,
  type EditToolArguments,
  type NovaError,
  type PatchSummary,
  type StoredProposal,
  type ToolStartedPayload,
  type WriteToolArguments,
} from "@novaade/contracts";
import type { BlobStore } from "./blob-store.ts";
import {
  FsAudit,
  fsyncDirectory,
  fsyncFile,
  isNotFound,
  maybeCrash,
  pathExists,
  removeIfExists,
  type CrashPoint,
} from "./fs-audit.ts";

export type FailureStage = "preflight" | "pre_start" | "post_start";

export class ToolProtocolFailure extends Error {
  readonly error: NovaError;
  readonly stage: FailureStage;
  readonly sideEffectPossible: boolean;

  constructor(error: NovaError, stage: FailureStage, sideEffectPossible: boolean) {
    super(`${error.code}: ${error.message}`);
    this.name = "ToolProtocolFailure";
    this.error = error;
    this.stage = stage;
    this.sideEffectPossible = sideEffectPossible;
  }
}

export interface MutationOutcome {
  targetPath: string;
  postContentHash: string;
  patch: PatchSummary;
  directorySync: "fsynced" | "unsupported_platform";
  preImageRef: string;
  tempFileName: string;
}

export interface ApplyMutationContext {
  toolCallId: string;
  commandId: string;
  /** Must durably persist tool.started. Called after the pre-image is fsynced. */
  onStarted: (payload: ToolStartedPayload) => Promise<void>;
}

export interface ToolFileMutatorOptions {
  projectRoot: string;
  blobs: BlobStore;
  audit: FsAudit;
  crashAt?: CrashPoint | undefined;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function failure(
  code: "PATH_ESCAPE" | "PATH_CHANGED" | "STALE_BASE" | "TARGET_NOT_FILE" | "INVALID_PARAMS" | "POST_HASH_MISMATCH",
  message: string,
  stage: FailureStage,
  sideEffectPossible: boolean,
  details?: Record<string, string | null>,
): ToolProtocolFailure {
  const error = novaError(code, message, {
    retryable: false,
    ...(details === undefined ? {} : { details }),
  });
  return new ToolProtocolFailure(error, stage, sideEffectPossible);
}

/**
 * Reference implementation of the mutation durability protocol.
 *
 * Order (enforced and audited):
 *  1. confinement + base-hash preflight
 *  2. pre-image persist + fsync
 *  3. tool.started durable (callback)
 *  4. temp write + fsync in the target directory
 *  5. re-resolve realpath + re-hash immediately before rename
 *  6. atomic rename
 *  7. directory durability (or honest unsupported_platform on Windows)
 *  8. post-content verification
 *  9. caller persists tool.finished
 *
 * Residual risk is explicit: hash revalidation is not a compare-and-swap. An
 * external writer can change the file between the last revalidation and the
 * rename; that change may be overwritten. `RACE_DOCTRINE` records this.
 */
export class ToolFileMutator {
  private readonly projectRoot: string;
  private readonly blobs: BlobStore;
  private readonly audit: FsAudit;
  private readonly crashAt: CrashPoint | undefined;

  constructor(options: ToolFileMutatorOptions) {
    this.projectRoot = resolve(options.projectRoot);
    this.blobs = options.blobs;
    this.audit = options.audit;
    this.crashAt = options.crashAt;
  }

  async read(proposal: StoredProposal): Promise<{ content: Buffer; hash: string }> {
    if (proposal.toolName !== "read") {
      throw failure("INVALID_PARAMS", "read() requires a read proposal", "preflight", false);
    }
    const path = this.readPath(proposal);
    const target = await this.resolveTarget(path, true);
    const content = await readFile(target);
    this.audit.record("target.read", target, String(content.length));
    return { content, hash: sha256Hex(content) };
  }

  async apply(proposal: StoredProposal, ctx: ApplyMutationContext): Promise<MutationOutcome> {
    if (proposal.toolName === "read") {
      throw failure("INVALID_PARAMS", "apply() requires a mutating proposal", "preflight", false);
    }
    const path = this.readPath(proposal);
    const mustExist = proposal.toolName === "edit";
    const target = await this.resolveTarget(path, mustExist);
    const current = await this.readCurrent(target, mustExist);
    const currentHash = sha256Hex(current);

    if (currentHash !== proposal.baseContentHash) {
      throw failure(
        "STALE_BASE",
        "file changed since the proposal was created",
        "preflight",
        false,
        { expected: proposal.baseContentHash, observed: currentHash },
      );
    }

    const newBytes = this.computeNewContent(proposal, current);
    const plannedPostContentHash = sha256Hex(newBytes);

    // 1. Pre-image is durable before any start record or mutation.
    const preImage = await this.blobs.put(current);
    maybeCrash(this.crashAt, "tool.after_preimage_persist");

    const tempFileName = `.novaade-tmp-${ctx.toolCallId}`;
    const tempPath = join(dirname(target), tempFileName);
    const startedPayload: ToolStartedPayload = {
      toolCallId: ctx.toolCallId,
      commandId: ctx.commandId,
      toolName: proposal.toolName,
      proposalHash: proposal.proposalHash,
      targetPath: path,
      baseContentHash: proposal.baseContentHash,
      plannedPostContentHash,
      preImageRef: preImage.ref,
      tempFileName,
      raceDoctrine: RACE_DOCTRINE,
    };

    // 2. Durable tool.started before any mutation attempt.
    maybeCrash(this.crashAt, "tool.before_started_persist");
    await ctx.onStarted(startedPayload);
    maybeCrash(this.crashAt, "tool.after_started_persist");

    try {
      // 3. Temp file in the same directory (same volume), then fsync.
      await writeFile(tempPath, newBytes);
      this.audit.record("temp.write", tempPath, String(newBytes.length));
      maybeCrash(this.crashAt, "tool.after_temp_written");
      await fsyncFile(tempPath);
      this.audit.record("temp.fsync", tempPath, null);
      maybeCrash(this.crashAt, "tool.after_temp_fsynced");

      // 4. Revalidate immediately before rename. This detects drift that
      //    occurred during approval/execution but cannot prevent a concurrent
      //    write between this check and the rename.
      const targetAgain = await this.resolveTarget(path, mustExist);
      if (targetAgain !== target) {
        throw failure("PATH_CHANGED", "target resolved to a different file", "pre_start", false);
      }
      const revalidated = await this.readCurrent(target, mustExist);
      const revalidatedHash = sha256Hex(revalidated);
      this.audit.record("target.revalidate", target, revalidatedHash);
      if (revalidatedHash !== proposal.baseContentHash) {
        throw failure(
          "STALE_BASE",
          "file changed while the tool was executing; rename aborted",
          "pre_start",
          false,
          { expected: proposal.baseContentHash, observed: revalidatedHash },
        );
      }

      maybeCrash(this.crashAt, "tool.before_rename");
      await rename(tempPath, target);
      this.audit.record("target.rename", target, null);
      maybeCrash(this.crashAt, "tool.after_rename");

      const directorySync = await fsyncDirectory(dirname(target));
      this.audit.record("target.fsync_dir", dirname(target), directorySync);

      // 5. Verify what is actually on disk after the atomic rename.
      maybeCrash(this.crashAt, "tool.before_post_verify");
      const postBytes = await readFile(target);
      this.audit.record("target.read_back", target, String(postBytes.length));
      const observedPostHash = sha256Hex(postBytes);
      if (observedPostHash !== plannedPostContentHash) {
        throw failure(
          "POST_HASH_MISMATCH",
          "content after rename does not match the planned post hash",
          "post_start",
          true,
          { planned: plannedPostContentHash, observed: observedPostHash },
        );
      }

      const patchText = simpleUnifiedDiff(
        current.toString("utf8"),
        newBytes.toString("utf8"),
        path,
      );
      const patchBytes = Buffer.from(patchText, "utf8");
      const patchBlob = await this.blobs.put(patchBytes);
      const diffStats = countDiffLines(patchText);

      return {
        targetPath: path,
        postContentHash: plannedPostContentHash,
        patch: {
          hash: patchBlob.ref,
          bytes: patchBytes.length,
          addedLines: diffStats.added,
          removedLines: diffStats.removed,
        },
        directorySync,
        preImageRef: preImage.ref,
        tempFileName,
      };
    } catch (error) {
      if (error instanceof ToolProtocolFailure && !error.sideEffectPossible) {
        await removeIfExists(tempPath);
        this.audit.record("temp.remove", tempPath, "failure_cleanup");
      }
      throw error;
    }
  }

  async hashExisting(path: string): Promise<string | null> {
    try {
      const target = await this.resolveTarget(path, true);
      const bytes = await readFile(target);
      return sha256Hex(bytes);
    } catch {
      return null;
    }
  }

  async tempPresent(path: string, toolCallId: string): Promise<boolean> {
    const tempFileName = `.novaade-tmp-${toolCallId}`;
    try {
      const target = await this.resolveTarget(path, false);
      return await pathExists(join(dirname(target), tempFileName));
    } catch {
      return false;
    }
  }

  async cleanupTemp(path: string, toolCallId: string): Promise<void> {
    const tempFileName = `.novaade-tmp-${toolCallId}`;
    try {
      const target = await this.resolveTarget(path, false);
      const tempPath = join(dirname(target), tempFileName);
      await rm(tempPath, { force: true });
      this.audit.record("temp.remove", tempPath, "reconciliation_cleanup");
    } catch {
      // best effort; recovery evidence records temp state separately
    }
  }

  private readPath(proposal: StoredProposal): string {
    const args = proposal.arguments as { path?: unknown };
    if (typeof args.path !== "string") {
      throw failure("INVALID_PARAMS", "proposal is missing a path", "preflight", false);
    }
    return normalizeProjectPath(args.path);
  }

  private computeNewContent(proposal: StoredProposal, current: Buffer): Buffer {
    if (proposal.toolName === "write") {
      const args = proposal.arguments as WriteToolArguments;
      return Buffer.from(args.content, "utf8");
    }
    const args = proposal.arguments as EditToolArguments;
    const text = current.toString("utf8");
    const occurrences = text.split(args.oldText).length - 1;
    if (occurrences !== 1) {
      throw failure(
        "INVALID_PARAMS",
        `edit oldText must occur exactly once; found ${occurrences}`,
        "preflight",
        false,
      );
    }
    return Buffer.from(text.replace(args.oldText, () => args.newText), "utf8");
  }

  private async readCurrent(target: string, mustExist: boolean): Promise<Buffer> {
    try {
      const stat = await lstat(target);
      if (stat.isSymbolicLink()) {
        throw failure("PATH_ESCAPE", "target is a symbolic link", "preflight", false);
      }
      if (!stat.isFile()) {
        throw failure("TARGET_NOT_FILE", "target is not a regular file", "preflight", false);
      }
      return await readFile(target);
    } catch (error) {
      if (isNotFound(error)) {
        if (mustExist) {
          throw failure("TARGET_NOT_FILE", "target does not exist", "preflight", false);
        }
        return Buffer.alloc(0);
      }
      throw error;
    }
  }

  private async resolveTarget(path: string, mustExist: boolean): Promise<string> {
    const rootReal = await realpath(this.projectRoot);
    const lexical = resolve(rootReal, path);
    if (!inside(rootReal, lexical)) {
      throw failure("PATH_ESCAPE", "path escapes the project root", "preflight", false);
    }

    if (mustExist) {
      let targetResolved: string;
      try {
        targetResolved = await realpath(lexical);
      } catch (error) {
        if (isNotFound(error)) {
          throw failure("TARGET_NOT_FILE", "target does not exist", "preflight", false);
        }
        throw error;
      }
      if (!inside(rootReal, targetResolved)) {
        throw failure("PATH_ESCAPE", "resolved target is outside the project root", "preflight", false);
      }
      await this.assertNoReparsePoints(rootReal, targetResolved);
      return targetResolved;
    }

    const parentLexical = dirname(lexical);
    let parentReal: string;
    try {
      parentReal = await realpath(parentLexical);
    } catch (error) {
      if (isNotFound(error)) {
        throw failure("TARGET_NOT_FILE", "target directory does not exist", "preflight", false);
      }
      throw error;
    }
    if (!inside(rootReal, parentReal)) {
      throw failure("PATH_ESCAPE", "resolved parent is outside the project root", "preflight", false);
    }
    await this.assertNoReparsePoints(rootReal, parentReal);

    const target = join(parentReal, basename(lexical));
    try {
      const stat = await lstat(target);
      if (stat.isSymbolicLink()) {
        throw failure("PATH_ESCAPE", "target is a symbolic link", "preflight", false);
      }
      if (!stat.isFile()) {
        throw failure("TARGET_NOT_FILE", "target is not a regular file", "preflight", false);
      }
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    return target;
  }

  /**
   * Rejects symlinks and Windows junctions anywhere from the project root to
   * the target. This shrinks but does not eliminate the symlink race: a
   * component can be replaced between this check and the rename.
   */
  private async assertNoReparsePoints(rootReal: string, targetPath: string): Promise<void> {
    const rel = relative(rootReal, targetPath);
    if (rel === "") return;
    let current = rootReal;
    for (const part of rel.split(sep)) {
      if (part === "") continue;
      current = join(current, part);
      let stat;
      try {
        stat = await lstat(current);
      } catch (error) {
        if (isNotFound(error)) {
          throw failure("PATH_CHANGED", "path component disappeared during confinement check", "preflight", false);
        }
        throw error;
      }
      if (stat.isSymbolicLink()) {
        throw failure("PATH_ESCAPE", "path traverses a symbolic link or junction", "preflight", false);
      }
    }
  }
}

/** A small deterministic diff for display. Not an optimal patch algorithm. */
export function simpleUnifiedDiff(oldText: string, newText: string, path: string): string {
  const oldLines = oldText.length === 0 ? [] : oldText.split("\n");
  const newLines = newText.length === 0 ? [] : newText.split("\n");

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const lines = [`--- a/${path}`, `+++ b/${path}`, `@@ -${prefix + 1} +${prefix + 1} @@`];
  for (const line of removed) lines.push(`-${line}`);
  for (const line of added) lines.push(`+${line}`);
  return `${lines.join("\n")}\n`;
}

export function countDiffLines(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}
