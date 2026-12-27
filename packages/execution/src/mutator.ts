import { open, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  RACE_DOCTRINE,
  READ_DEFAULT_LIMIT_BYTES,
  sha256Hex,
  type NormalizedCommandToolArguments,
  type PatchSummary,
  type ReadResultSummary,
  type StoredProposal,
  type StoredProposal2_1_0,
  type ToolArguments,
  type ToolStartedPayload,
} from "@violette/contracts";
import { countDiffLines, simpleDisplayDiff } from "./diff.ts";import { protocolFailure, ToolProtocolFailure } from "./errors.ts";
import {
  fsyncDirectory,
  isErrno,
  isNotFound,
  NotRegularFileError,
  openRegularFile,
  pathExists,
  readRegularFile,
  removeIfExists,
  SymlinkRefusedError,
  type OpenRegularFile,
  type StableFileRead,
} from "./fs-durability.ts";
import { PathGuard } from "./path-guard.ts";
import { readUtf8Range } from "./read-range.ts";
import type {
  BlobStorePort,
  ExecutionAuditSink,
  ProtocolBoundary,
  ProtocolHooks,
} from "./types.ts";

export interface MutationContext {
  toolCallId: string;
  commandId: string;
  /**
   * Must durably append `tool.started` and fsync before resolving. The mutator
   * calls this after the pre-image blob is durable and before the first
   * mutation attempt (FS-3, FS-4).
   */
  onStarted: (payload: ToolStartedPayload) => Promise<void>;
}

export interface MutationOutcome {
  targetPath: string;
  postContentHash: string;
  /** Null when the display patch could not be persisted; the mutation still succeeded. */
  patch: PatchSummary | null;
  directorySync: "fsynced" | "unsupported_platform";
  preImageRef: string;
  tempFileName: string;
}

export interface PreparedMutation {
  proposal: StoredProposal2_1_0;
  started: ToolStartedPayload;
  target: string;
  path: string;
  current: Buffer;
  newBytes: Buffer;
  plannedPostContentHash: string;
  tempPath: string;
  tempFileName: string;
  preImageRef: string;
  mustExist: boolean;
}

export interface ReadOutcome {
  targetPath: string;
  content: Buffer;
  hash: string;
  summary: ReadResultSummary;
}

export interface FileMutatorOptions {
  projectRoot: string;
  blobs: BlobStorePort;
  audit?: ExecutionAuditSink;
  /** Diagnostic seam for tests; leave undefined in production. */
  hooks?: ProtocolHooks;
}

class BoundaryAbort {
  readonly cause: unknown;

  constructor(cause: unknown) {
    this.cause = cause;
  }
}

const SAFE_TOOL_CALL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Builds the temp file name and refuses an id that could traverse a directory.
 * A toolCallId becomes a file name, so it is validated at this boundary even if
 * the runtime already checked it.
 */
function tempNameFor(toolCallId: string): string {
  if (typeof toolCallId !== "string" || !SAFE_TOOL_CALL_ID.test(toolCallId)) {
    throw protocolFailure(
      "INVALID_PARAMS",
      "toolCallId is not a safe file-name component",
      "preflight",
      false,
    );
  }
  return `.violette-tmp-${toolCallId}`;
}

/**
 * Crash-consistent read/write/edit execution over the real filesystem.
 *
 * Mutation order (audited by tests):
 *  1. confinement + link policy + current-bytes/base-hash preflight
 *  2. pre-image persisted and fsynced through the injected blob store
 *  3. `tool.started` durably recorded before any mutation attempt
 *  4. temp file written in the target's own directory, then fsynced
 *  5. realpath/link/base revalidated immediately before the rename
 *  6. atomic rename(temp → target)
 *  7. platform directory durability, recorded honestly
 *  8. target re-read and compared to the planned post hash
 *  9. caller records `tool.finished` (the gateway does this)
 *
 * Residual risk is explicit: hash revalidation is not a compare-and-swap. An
 * external writer can change the target between the final revalidation and the
 * rename; that write may be overwritten (FS-8). On Windows a rename is atomic
 * for concurrent readers in the running system, but Node exposes no directory
 * fsync, so power-loss survival is not claimed (FS-6).
 */
export class FileMutator {
  private readonly guard: PathGuard;
  private readonly blobs: BlobStorePort;
  private readonly audit: ExecutionAuditSink | undefined;
  private readonly hooks: ProtocolHooks | undefined;

  constructor(options: FileMutatorOptions) {
    this.guard = new PathGuard(options.projectRoot);
    this.blobs = options.blobs;
    this.audit = options.audit;
    this.hooks = options.hooks;
  }

  pathGuard(): PathGuard {
    return this.guard;
  }

  async read(proposal: StoredProposal2_1_0): Promise<ReadOutcome> {
    if (proposal.toolName !== "read") {
      throw protocolFailure(
        "INVALID_PARAMS",
        "read requires a read proposal",
        "preflight",
        false,
      );
    }
    const path = proposalPath(proposal);
    const target = await this.guard.resolveExisting(path);

    let opened: OpenRegularFile;
    try {
      opened = await openRegularFile(target);
    } catch (error) {
      throw mapOpenFailure(error, path);
    }
    try {
      if (opened.nlink !== null && opened.nlink > 1) {
        throw protocolFailure(
          "PATH_HARD_LINK",
          "target has multiple hard links; refusing to read outside content",
          "preflight",
          false,
          { path, nlink: String(opened.nlink) },
        );
      }
      const args = proposal.arguments as { offset?: number; limit?: number };
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const limit = typeof args.limit === "number" ? args.limit : READ_DEFAULT_LIMIT_BYTES;
      const { content, summary } = await readUtf8Range(opened.handle, opened.size, offset, limit);
      this.audit?.record("target.read", target, String(opened.size));
      return {
        targetPath: path,
        content,
        hash: sha256Hex(content),
        summary,
      };
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  }

  /**
   * Split-lock read preflight: resolve the path, enforce the link policy, and
   * validate the requested byte range without reading the content yet. A
   * preflight failure becomes a `ToolBeginRejected` in the gateway.
   */
  async preflightRead(proposal: StoredProposal2_1_0): Promise<void> {
    if (proposal.toolName !== "read") {
      throw protocolFailure(
        "INVALID_PARAMS",
        "read preflight requires a read proposal",
        "preflight",
        false,
      );
    }
    const path = proposalPath(proposal);
    const target = await this.guard.resolveExisting(path);
    let opened: OpenRegularFile;
    try {
      opened = await openRegularFile(target);
    } catch (error) {
      throw mapOpenFailure(error, path);
    }
    try {
      if (opened.nlink !== null && opened.nlink > 1) {
        throw protocolFailure(
          "PATH_HARD_LINK",
          "target has multiple hard links; refusing to read outside content",
          "preflight",
          false,
          { path, nlink: String(opened.nlink) },
        );
      }
      const args = proposal.arguments as { offset?: number; limit?: number };
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const limit = typeof args.limit === "number" ? args.limit : READ_DEFAULT_LIMIT_BYTES;
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw protocolFailure(
          "INVALID_PARAMS",
          "read offset must be a non-negative integer",
          "preflight",
          false,
        );
      }
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw protocolFailure(
          "INVALID_PARAMS",
          "read limit must be a positive integer",
          "preflight",
          false,
        );
      }
      if (offset > opened.size) {
        throw protocolFailure(
          "INVALID_PARAMS",
          `read offset ${offset} is past the end of the file (${opened.size} bytes)`,
          "preflight",
          false,
        );
      }
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  }

  /**
   * Split-lock write/edit preflight and durable pre-image:
   *  1. confinement + link policy + current-bytes/base-hash preflight
   *  2. pre-image persisted and fsynced through the injected blob store
   * Returns the exact `tool.started` payload the runtime appends under its lock.
   * The content mutation itself happens later in `runPrepared` outside the lock.
   */
  async prepareMutation(
    proposal: StoredProposal2_1_0,
    ctx: { toolCallId: string; commandId: string },
  ): Promise<PreparedMutation> {
    try {
      return await this.prepareMutationInner(proposal, ctx);
    } catch (error) {
      if (error instanceof BoundaryAbort) throw error.cause;
      throw error;
    }
  }

  private async prepareMutationInner(
    proposal: StoredProposal2_1_0,
    ctx: { toolCallId: string; commandId: string },
  ): Promise<PreparedMutation> {
    if (proposal.toolName !== "write" && proposal.toolName !== "edit") {
      throw protocolFailure(
        "INVALID_PARAMS",
        "prepareMutation requires a write or edit proposal",
        "preflight",
        false,
      );
    }
    const path = proposalPath(proposal);
    const mustExist = proposal.toolName === "edit";
    const baseContentHash = proposal.baseContentHash;
    if (baseContentHash === null) {
      throw protocolFailure(
        "INVALID_PARAMS",
        "mutating proposal is missing its baseContentHash",
        "preflight",
        false,
      );
    }
    const target = mustExist
      ? await this.guard.resolveExisting(path)
      : await this.guard.resolveForCreate(path);
    const current = await this.readCurrent(target, mustExist, path);
    const currentHash = sha256Hex(current);
    if (currentHash !== baseContentHash) {
      throw protocolFailure(
        "STALE_BASE",
        "file changed since the proposal was created",
        "preflight",
        false,
        { expected: baseContentHash, observed: currentHash },
      );
    }
    const newBytes = computeNewContent(proposal, current);
    const plannedPostContentHash = sha256Hex(newBytes);

    let preImageRef: string;
    try {
      const preImage = await this.blobs.put(current);
      preImageRef = preImage.ref;
    } catch (error) {
      throw protocolFailure(
        "INTERNAL_ERROR",
        `pre-image persistence failed: ${messageOf(error)}`,
        "preflight",
        false,
      );
    }
    await this.boundary("after_preimage_persist");

    const tempFileName = tempNameFor(ctx.toolCallId);
    const tempPath = join(dirname(target), tempFileName);
    const started: ToolStartedPayload = {
      toolCallId: ctx.toolCallId,
      commandId: ctx.commandId,
      toolName: proposal.toolName,
      proposalHash: proposal.proposalHash,
      targetPath: path,
      baseContentHash,
      plannedPostContentHash,
      preImageRef,
      tempFileName,
      raceDoctrine: RACE_DOCTRINE,
    };
    await this.boundary("before_started_persist");
    return {
      proposal,
      started,
      target,
      path,
      current,
      newBytes,
      plannedPostContentHash,
      tempPath,
      tempFileName,
      preImageRef,
      mustExist,
    };
  }

  /**
   * Completes a prepared write/edit outside the runtime lock. The caller has
   * already persisted `tool.started`; this runs the temp write, revalidation,
   * atomic rename, directory fsync, post-verify, and display patch.
   */
  async runPrepared(
    proposal: StoredProposal2_1_0,
    prepared: PreparedMutation,
  ): Promise<MutationOutcome> {
    try {
      return await this.runPreparedInner(proposal, prepared);
    } catch (error) {
      if (error instanceof BoundaryAbort) throw error.cause;
      throw error;
    }
  }

  private async runPreparedInner(
    proposal: StoredProposal2_1_0,
    prepared: PreparedMutation,
  ): Promise<MutationOutcome> {
    const {
      target,
      path,
      current,
      newBytes,
      plannedPostContentHash,
      tempPath,
      tempFileName,
      preImageRef,
      mustExist,
    } = prepared;
    let renamed = false;
    let tempCreated = false;
    try {
      await this.boundary("after_started_persist");
      let tempHandle;
      try {
        tempHandle = await open(tempPath, "wx");
        tempCreated = true;
        await tempHandle.writeFile(newBytes);
        this.audit?.record("temp.write", tempPath, String(newBytes.length));
        await this.boundary("after_temp_written");
        await tempHandle.sync();
        this.audit?.record("temp.fsync", tempPath, null);
        await this.boundary("after_temp_fsynced");
      } finally {
        if (tempHandle !== undefined) await tempHandle.close().catch(() => undefined);
      }

      await this.boundary("before_revalidate");
      let revalidatedTarget: string;
      let revalidated: Buffer;
      try {
        revalidatedTarget = mustExist
          ? await this.guard.resolveExisting(path)
          : await this.guard.resolveForCreate(path);
        if (revalidatedTarget !== target) {
          throw protocolFailure(
            "PATH_CHANGED",
            "target resolved to a different file during execution",
            "pre_start",
            false,
            { path },
          );
        }
        revalidated = await this.readCurrent(revalidatedTarget, mustExist, path);
      } catch (error) {
        if (error instanceof ToolProtocolFailure && error.stage === "preflight") {
          throw new ToolProtocolFailure(error.error, "pre_start", false);
        }
        throw error;
      }
      const revalidatedHash = sha256Hex(revalidated);
      this.audit?.record("target.revalidate", target, revalidatedHash);
      if (revalidatedHash !== proposal.baseContentHash) {
        throw protocolFailure(
          "STALE_BASE",
          "file changed while the tool was executing; rename aborted",
          "pre_start",
          false,
          { expected: proposal.baseContentHash ?? "", observed: revalidatedHash },
        );
      }

      await this.boundary("before_rename");
      await rename(tempPath, target);
      renamed = true;
      this.audit?.record("target.rename", target, null);
      await this.boundary("after_rename");

      const directorySync = await fsyncDirectory(dirname(target));
      this.audit?.record("target.fsync_dir", dirname(target), directorySync);

      await this.boundary("before_post_verify");
      const post = await this.readRegular(target, false, path);
      const postBytes = post === null ? Buffer.alloc(0) : post;
      const observedPostHash = sha256Hex(postBytes);
      this.audit?.record("target.read_back", target, String(postBytes.length));
      if (observedPostHash !== plannedPostContentHash) {
        throw protocolFailure(
          "POST_HASH_MISMATCH",
          "content after rename does not match the planned post hash",
          "post_start",
          true,
          { planned: plannedPostContentHash, observed: observedPostHash },
        );
      }
      await this.boundary("after_post_verify");

      const patchText = simpleDisplayDiff(
        current.toString("utf8"),
        newBytes.toString("utf8"),
        path,
      );
      const patchBytes = Buffer.from(patchText, "utf8");
      let patch: PatchSummary | null = null;
      try {
        const patchBlob = await this.blobs.put(patchBytes);
        const stats = countDiffLines(patchText);
        patch = {
          hash: patchBlob.ref,
          bytes: patchBytes.length,
          addedLines: stats.addedLines,
          removedLines: stats.removedLines,
        };
      } catch (error) {
        this.audit?.record("patch.persist_failed", path, messageOf(error));
      }

      return {
        targetPath: path,
        postContentHash: plannedPostContentHash,
        patch,
        directorySync,
        preImageRef,
        tempFileName,
      };
    } catch (error) {
      if (error instanceof BoundaryAbort) throw error.cause;
      if (error instanceof ToolProtocolFailure) {
        if (renamed) {
          if (error.sideEffectPossible) throw error;
          throw new ToolProtocolFailure(error.error, "post_start", true);
        }
        if (!error.sideEffectPossible && tempCreated) {
          await removeIfExists(tempPath);
          this.audit?.record("temp.remove", tempPath, "failure_cleanup");
        }
        throw error;
      }
      if (!renamed) {
        if (tempCreated) {
          await removeIfExists(tempPath);
          this.audit?.record("temp.remove", tempPath, "failure_cleanup");
        }
        throw protocolFailure("INTERNAL_ERROR", messageOf(error), "pre_start", false);
      }
      throw protocolFailure("INTERNAL_ERROR", messageOf(error), "post_start", true);
    }
  }

  async apply(proposal: StoredProposal2_1_0, ctx: MutationContext): Promise<MutationOutcome> {
    try {
      return await this.applyInner(proposal, ctx);
    } catch (error) {
      // A boundary hook models process death or an injected race. Re-surface
      // the hook's own error so recovery tests observe the original failure,
      // not the diagnostic wrapper.
      if (error instanceof BoundaryAbort) throw error.cause;
      throw error;
    }
  }

  private async applyInner(
    proposal: StoredProposal2_1_0,
    ctx: MutationContext,
  ): Promise<MutationOutcome> {
    if (proposal.toolName === "read") {
      throw protocolFailure(
        "INVALID_PARAMS",
        "apply requires a mutating proposal",
        "preflight",
        false,
      );
    }
    const path = proposalPath(proposal);
    const mustExist = proposal.toolName === "edit";
    const baseContentHash = proposal.baseContentHash;
    if (baseContentHash === null) {
      throw protocolFailure(
        "INVALID_PARAMS",
        "mutating proposal is missing its baseContentHash",
        "preflight",
        false,
      );
    }

    const target = mustExist
      ? await this.guard.resolveExisting(path)
      : await this.guard.resolveForCreate(path);

    const current = await this.readCurrent(target, mustExist, path);
    const currentHash = sha256Hex(current);

    if (currentHash !== baseContentHash) {
      throw protocolFailure(
        "STALE_BASE",
        "file changed since the proposal was created",
        "preflight",
        false,
        { expected: baseContentHash, observed: currentHash },
      );
    }

    const newBytes = computeNewContent(proposal, current);
    const plannedPostContentHash = sha256Hex(newBytes);

    // 1. The exact pre-image is durable before any start record.
    let preImageRef: string;
    try {
      const preImage = await this.blobs.put(current);
      preImageRef = preImage.ref;
    } catch (error) {
      throw protocolFailure(
        "INTERNAL_ERROR",
        `pre-image persistence failed: ${messageOf(error)}`,
        "preflight",
        false,
      );
    }
    await this.boundary("after_preimage_persist");

    const tempFileName = tempNameFor(ctx.toolCallId);
    const tempPath = join(dirname(target), tempFileName);
    const startedPayload: ToolStartedPayload = {
      toolCallId: ctx.toolCallId,
      commandId: ctx.commandId,
      toolName: proposal.toolName,
      proposalHash: proposal.proposalHash,
      targetPath: path,
      baseContentHash,
      plannedPostContentHash,
      preImageRef,
      tempFileName,
      raceDoctrine: RACE_DOCTRINE,
    };

    // 2. Durable tool.started before the first mutation attempt.
    await this.boundary("before_started_persist");
    await ctx.onStarted(startedPayload);
    await this.boundary("after_started_persist");

    let renamed = false;
    let tempCreated = false;
    try {
      // 3. Temp file in the target's own directory (same volume), then fsync.
      //    `wx` refuses a pre-existing temp path (including a planted link)
      //    instead of overwriting or following it. The open handle is used for
      //    the write and the fsync, so both refer to the same inode.
      let tempHandle;
      try {
        tempHandle = await open(tempPath, "wx");
        tempCreated = true;
        await tempHandle.writeFile(newBytes);
        this.audit?.record("temp.write", tempPath, String(newBytes.length));
        await this.boundary("after_temp_written");
        await tempHandle.sync();
        this.audit?.record("temp.fsync", tempPath, null);
        await this.boundary("after_temp_fsynced");
      } finally {
        if (tempHandle !== undefined) await tempHandle.close().catch(() => undefined);
      }

      // 4. Revalidate immediately before rename. This catches drift during
      //    approval/execution; it cannot prevent a write between this check and
      //    the rename (RACE_DOCTRINE).
      await this.boundary("before_revalidate");
      let revalidatedTarget: string;
      let revalidated: Buffer;
      try {
        revalidatedTarget = mustExist
          ? await this.guard.resolveExisting(path)
          : await this.guard.resolveForCreate(path);
        if (revalidatedTarget !== target) {
          throw protocolFailure(
            "PATH_CHANGED",
            "target resolved to a different file during execution",
            "pre_start",
            false,
            { path },
          );
        }
        revalidated = await this.readCurrent(revalidatedTarget, mustExist, path);
      } catch (error) {
        // The tool has already started: a failure to re-resolve/read now is a
        // pre-rename rejection, not a preflight one.
        if (error instanceof ToolProtocolFailure && error.stage === "preflight") {
          throw new ToolProtocolFailure(error.error, "pre_start", false);
        }
        throw error;
      }
      const revalidatedHash = sha256Hex(revalidated);
      this.audit?.record("target.revalidate", target, revalidatedHash);
      if (revalidatedHash !== baseContentHash) {
        throw protocolFailure(
          "STALE_BASE",
          "file changed while the tool was executing; rename aborted",
          "pre_start",
          false,
          { expected: baseContentHash, observed: revalidatedHash },
        );
      }

      await this.boundary("before_rename");
      await rename(tempPath, target);
      renamed = true;
      this.audit?.record("target.rename", target, null);
      await this.boundary("after_rename");

      const directorySync = await fsyncDirectory(dirname(target));
      this.audit?.record("target.fsync_dir", dirname(target), directorySync);

      // 5. Verify what is actually visible after the atomic rename.
      await this.boundary("before_post_verify");
      const post = await this.readRegular(target, false, path);
      const postBytes = post === null ? Buffer.alloc(0) : post;
      const observedPostHash = sha256Hex(postBytes);
      this.audit?.record("target.read_back", target, String(postBytes.length));
      if (observedPostHash !== plannedPostContentHash) {
        throw protocolFailure(
          "POST_HASH_MISMATCH",
          "content after rename does not match the planned post hash",
          "post_start",
          true,
          { planned: plannedPostContentHash, observed: observedPostHash },
        );
      }
      await this.boundary("after_post_verify");

      const patchText = simpleDisplayDiff(
        current.toString("utf8"),
        newBytes.toString("utf8"),
        path,
      );
      const patchBytes = Buffer.from(patchText, "utf8");
      let patch: PatchSummary | null = null;
      try {
        const patchBlob = await this.blobs.put(patchBytes);
        const stats = countDiffLines(patchText);
        patch = {
          hash: patchBlob.ref,
          bytes: patchBytes.length,
          addedLines: stats.addedLines,
          removedLines: stats.removedLines,
        };
      } catch (error) {
        // The mutation is already verified. A display artifact is nullable in
        // the frozen payload, so a patch-store failure must not block the run
        // or claim the mutation is unknown. The loss is audited.
        this.audit?.record("patch.persist_failed", path, messageOf(error));
      }

      return {
        targetPath: path,
        postContentHash: plannedPostContentHash,
        patch,
        directorySync,
        preImageRef,
        tempFileName,
      };
    } catch (error) {
      if (error instanceof BoundaryAbort) throw error.cause;
      if (error instanceof ToolProtocolFailure) {
        if (renamed) {
          // After the rename, every failure is a possible side effect. A
          // missing/replaced/hard-linked target at read-back is not "no side
          // effect"; it must be reconciled from evidence (FS-7/REC-1/REC-3).
          if (error.sideEffectPossible) throw error;
          throw new ToolProtocolFailure(error.error, "post_start", true);
        }
        if (!error.sideEffectPossible && tempCreated) {
          await removeIfExists(tempPath);
          this.audit?.record("temp.remove", tempPath, "failure_cleanup");
        }
        throw error;
      }
      if (!renamed) {
        if (tempCreated) {
          await removeIfExists(tempPath);
          this.audit?.record("temp.remove", tempPath, "failure_cleanup");
        }
        throw protocolFailure("INTERNAL_ERROR", messageOf(error), "pre_start", false);
      }
      throw protocolFailure("INTERNAL_ERROR", messageOf(error), "post_start", true);
    }
  }

  /**
   * Readable target hash for reconciliation evidence; null when unreadable.
   *
   * Evidence deliberately skips the hard-link policy (a hard-linked target is
   * still readable evidence) and never returns content, only its hash. The read
   * is still confined to the project root by `resolveForEvidence`.
   */
  async hashExisting(path: string): Promise<string | null> {
    try {
      const target = await this.guard.resolveForEvidence(path, true);
      const read = await readRegularFile(target, { allowMissing: true });
      return read === null ? null : sha256Hex(read.bytes);
    } catch {
      return null;
    }
  }

  /**
   * Temp locations to consider for evidence/cleanup.
   *
   * A mutation through an allowed final-component symlink writes the temp in
   * the resolved target's directory, while a new file writes it in the lexical
   * parent's directory. Checking both locations keeps recovery evidence honest
   * without adding a field to the frozen event.
   */
  private async tempCandidatePaths(path: string, toolCallId: string): Promise<string[]> {
    const name = tempNameFor(toolCallId);
    const directories = new Set<string>();
    for (const mustExist of [true, false]) {
      try {
        const target = await this.guard.resolveForEvidence(path, mustExist);
        directories.add(dirname(target));
      } catch {
        // one of the two resolutions may be unavailable; the other may still be
      }
    }
    return [...directories].map((directory) => join(directory, name));
  }

  /** Whether the mutation's temp file is still present on disk. */
  async tempPresent(path: string, toolCallId: string): Promise<boolean> {
    for (const candidate of await this.tempCandidatePaths(path, toolCallId)) {
      if (await pathExists(candidate)) return true;
    }
    return false;
  }

  /** Best-effort temp cleanup after a `not_applied` reconciliation. */
  async cleanupTemp(path: string, toolCallId: string): Promise<void> {
    for (const candidate of await this.tempCandidatePaths(path, toolCallId)) {
      await removeIfExists(candidate);
      this.audit?.record("temp.remove", candidate, "reconciliation_cleanup");
    }
  }

  private async readCurrent(target: string, mustExist: boolean, path: string): Promise<Buffer> {
    const read = await this.readRegular(target, !mustExist, path);
    if (read === null) {
      if (mustExist) {
        throw protocolFailure("TARGET_NOT_FILE", "target does not exist", "preflight", false, {
          path,
        });
      }
      return Buffer.alloc(0);
    }
    return read;
  }

  /**
   * Read the target and enforce the hard-link rule on the opened inode.
   * `allowMissing` is only true for evidence reads.
   */
  private async readRegular(
    target: string,
    allowMissing: boolean,
    displayPath: string,
  ): Promise<Buffer | null> {
    let read: StableFileRead | null;
    try {
      read = await readRegularFile(target, { allowMissing });
    } catch (error) {
      throw mapOpenFailure(error, displayPath);
    }
    if (read === null) return null;
    if (read.nlink !== null && read.nlink > 1) {
      throw protocolFailure(
        "PATH_HARD_LINK",
        "target has multiple hard links; refusing to read or mutate outside content",
        "preflight",
        false,
        { path: displayPath, nlink: String(read.nlink) },
      );
    }
    return read.bytes;
  }

  private async boundary(name: ProtocolBoundary): Promise<void> {
    const hook = this.hooks?.atBoundary;
    if (hook === undefined) return;
    try {
      await hook(name);
    } catch (error) {
      throw new BoundaryAbort(error);
    }
  }
}

function mapOpenFailure(error: unknown, path: string): ToolProtocolFailure {
  if (error instanceof SymlinkRefusedError) {
    return protocolFailure(
      "PATH_CHANGED",
      "target changed to a symlink between resolution and open",
      "preflight",
      false,
      { path },
    );
  }
  if (error instanceof NotRegularFileError) {
    return protocolFailure("TARGET_NOT_FILE", "target is not a regular file", "preflight", false, {
      path,
    });
  }
  if (isNotFound(error)) {
    return protocolFailure("TARGET_NOT_FILE", "target does not exist", "preflight", false, {
      path,
    });
  }
  if (isErrno(error, "ELOOP")) {
    return protocolFailure("PATH_CHANGED", "target is a symlink loop or was swapped", "preflight", false, {
      path,
    });
  }
  throw error;
}

function proposalPath(proposal: StoredProposal2_1_0): string {
  const args = proposal.arguments as { path?: unknown };
  if (typeof args.path !== "string") {
    throw protocolFailure(
      "INVALID_PARAMS",
      "proposal is missing a path",
      "preflight",
      false,
    );
  }
  return args.path;
}

function computeNewContent(proposal: StoredProposal2_1_0, current: Buffer): Buffer {
  if (proposal.toolName === "write") {
    const args = proposal.arguments as { content: string };
    return Buffer.from(args.content, "utf8");
  }
  const args = proposal.arguments as { oldText: string; newText: string };
  const text = current.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(current)) {
    throw protocolFailure(
      "INVALID_PARAMS",
      "edit requires a UTF-8 file; the current bytes are not valid UTF-8",
      "preflight",
      false,
    );
  }
  const occurrences = text.split(args.oldText).length - 1;
  if (occurrences !== 1) {
    throw protocolFailure(
      "INVALID_PARAMS",
      `edit oldText must occur exactly once; found ${occurrences}`,
      "preflight",
      false,
    );
  }
  return Buffer.from(text.replace(args.oldText, () => args.newText), "utf8");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { tempNameFor };
