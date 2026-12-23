import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { normalizeProjectPath } from "@violette/contracts";
import { protocolFailure, rethrowAsProtocolFailure, type ToolProtocolFailure } from "./errors.ts";
import { isNotFound } from "./fs-durability.ts";

/** True when `candidate` is equal to or below `root` (both absolute). */
function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolves project-relative paths and enforces confinement.
 *
 * String-level normalization is owned by the frozen `normalizeProjectPath`.
 * This class adds realpath resolution, link policy, and revalidation:
 *
 * - symlinks/junctions that resolve inside the project are allowed;
 * - links that resolve outside are `PATH_ESCAPE`;
 * - hard-linked targets (`nlink > 1`) are `PATH_HARD_LINK` where the platform
 *   exposes the count;
 * - non-regular targets are `TARGET_NOT_FILE`.
 *
 * Every mutation re-resolves immediately before the rename. That detects drift
 * before commit; it is not a compare-and-swap and cannot prevent a concurrent
 * writer acting between the final check and `rename` (RACE_DOCTRINE).
 */
export class PathGuard {
  private readonly projectRoot: string;
  private rootRealPromise: Promise<string> | null = null;

  constructor(projectRoot: string) {
    this.projectRoot = resolve(projectRoot);
  }

  async root(): Promise<string> {
    if (this.rootRealPromise === null) {
      this.rootRealPromise = realpath(this.projectRoot).catch((error: unknown) => {
        this.rootRealPromise = null;
        throw error;
      });
    }
    return this.rootRealPromise;
  }

  /**
   * Resolve a path that must exist as a regular file. The returned path is the
   * canonical (realpath) target, so a subsequent rename replaces the file the
   * check inspected rather than re-traversing a link.
   */
  async resolveExisting(path: string): Promise<string> {
    const normalized = normalizeOrThrow(path);
    const rootReal = await this.root();
    const lexical = resolve(rootReal, normalized);
    if (!inside(rootReal, lexical)) {
      throw escape("path escapes the project root");
    }

    let target: string;
    try {
      target = await realpath(lexical);
    } catch (error) {
      if (isNotFound(error)) {
        throw protocolFailure(
          "TARGET_NOT_FILE",
          "target does not exist",
          "preflight",
          false,
          { path: normalized },
        );
      }
      throw error;
    }
    if (!inside(rootReal, target)) {
      throw escape("resolved target is outside the project root");
    }

    let info;
    try {
      info = await stat(target);
    } catch (error) {
      if (isNotFound(error)) {
        throw protocolFailure(
          "TARGET_NOT_FILE",
          "target does not exist",
          "preflight",
          false,
          { path: normalized },
        );
      }
      throw error;
    }
    if (!info.isFile()) {
      throw notFile(normalized);
    }
    if (typeof info.nlink === "number" && info.nlink > 1) {
      throw hardLink(normalized, info.nlink);
    }
    return target;
  }

  /**
   * Resolve a path for creation/replacement. The parent directory must exist
   * and resolve inside the project. A final-component symlink that resolves
   * inside is followed (TEX-7: the resolved file is replaced, the link is
   * preserved); a link that resolves outside is `PATH_ESCAPE`; a non-regular
   * target is `TARGET_NOT_FILE`.
   */
  async resolveForCreate(path: string): Promise<string> {
    const normalized = normalizeOrThrow(path);
    const rootReal = await this.root();
    const lexical = resolve(rootReal, normalized);
    if (!inside(rootReal, lexical)) {
      throw escape("path escapes the project root");
    }

    const parentLexical = dirname(lexical);
    let parentReal: string;
    try {
      parentReal = await realpath(parentLexical);
    } catch (error) {
      if (isNotFound(error)) {
        throw protocolFailure(
          "TARGET_NOT_FILE",
          "target directory does not exist",
          "preflight",
          false,
          { path: normalized },
        );
      }
      throw error;
    }
    if (!inside(rootReal, parentReal)) {
      throw escape("resolved parent is outside the project root");
    }

    const target = join(parentReal, basename(lexical));
    try {
      const linkStat = await lstat(target);
      if (linkStat.isSymbolicLink()) {
        // TEX-7: a final-component link that resolves inside the project is
        // allowed. Mutating it replaces the resolved file, not the link.
        let resolved: string;
        try {
          resolved = await realpath(target);
        } catch (error) {
          if (isNotFound(error)) {
            throw protocolFailure(
              "TARGET_NOT_FILE",
              "target is a broken link",
              "preflight",
              false,
              { path: normalized },
            );
          }
          throw error;
        }
        if (!inside(rootReal, resolved)) {
          throw escape("resolved target is outside the project root");
        }
        let info;
        try {
          info = await stat(resolved);
        } catch (error) {
          if (isNotFound(error)) {
            throw protocolFailure(
              "TARGET_NOT_FILE",
              "target does not exist",
              "preflight",
              false,
              { path: normalized },
            );
          }
          throw error;
        }
        if (!info.isFile()) throw notFile(normalized);
        return resolved;
      }
      if (!linkStat.isFile()) {
        throw notFile(normalized);
      }
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    return target;
  }

  /**
   * Recovery evidence must be readable even for a path the tool policy would
   * now reject (a hard link, a swapped link, a non-file), so the runtime can
   * decide `not_applied` rather than strand the run. Confinement still applies:
   * evidence never leaves the root. This deliberately skips the link policy and
   * regular-file checks; readers must tolerate failures and report them as
   * missing evidence.
   */
  async resolveForEvidence(path: string, mustExist: boolean): Promise<string> {
    const normalized = normalizeOrThrow(path);
    const rootReal = await this.root();
    const lexical = resolve(rootReal, normalized);
    if (!inside(rootReal, lexical)) {
      throw escape("path escapes the project root");
    }

    if (mustExist) {
      const resolved = await realpath(lexical);
      if (!inside(rootReal, resolved)) {
        throw escape("resolved target is outside the project root");
      }
      return resolved;
    }

    let parentReal: string;
    try {
      parentReal = await realpath(dirname(lexical));
    } catch (error) {
      if (isNotFound(error)) {
        throw protocolFailure(
          "TARGET_NOT_FILE",
          "target directory does not exist",
          "preflight",
          false,
          { path: normalized },
        );
      }
      throw error;
    }
    if (!inside(rootReal, parentReal)) {
      throw escape("resolved parent is outside the project root");
    }
    return join(parentReal, basename(lexical));
  }

  /**
   * Stat-based hard-link check. The mutator prefers `fstat` on the opened
   * handle (same inode as the bytes); this exists for paths inspected without
   * opening them.
   */
  async assertNotHardLinked(target: string, displayPath: string): Promise<void> {
    let info;
    try {
      info = await stat(target);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    if (!info.isFile()) throw notFile(displayPath);
    if (typeof info.nlink === "number" && info.nlink > 1) {
      throw hardLink(displayPath, info.nlink);
    }
  }
}

function normalizeOrThrow(path: string): string {
  try {
    return normalizeProjectPath(path);
  } catch (error) {
    rethrowAsProtocolFailure(error);
  }
}

function escape(message: string): ToolProtocolFailure {  return protocolFailure("PATH_ESCAPE", message, "preflight", false);
}

function notFile(path: string): ToolProtocolFailure {
  return protocolFailure("TARGET_NOT_FILE", "target is not a regular file", "preflight", false, {
    path,
  });
}

function hardLink(path: string, nlink: number): ToolProtocolFailure {
  return protocolFailure(
    "PATH_HARD_LINK",
    "target has multiple hard links; refusing to read or mutate outside content",
    "preflight",
    false,
    { path, nlink: String(nlink) },
  );
}
