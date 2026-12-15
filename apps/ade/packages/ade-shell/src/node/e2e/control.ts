/**
 * E2E control-surface support in the Theia backend.
 *
 * Gating (both required):
 *   1. the package was built with `E2E_BUILD === true` (`scripts/build-e2e.mjs`);
 *   2. the process was launched explicitly as an E2E run (`NOVAADE_E2E=1`).
 *
 * The normal build compiles the flag to `false`, so `window.__novaadeE2E` is
 * never installed there. The surface never writes a durable event and never
 * allocates a seq; every command it issues goes through the real runtime.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { E2E_BUILD } from "../../common/e2e-build";
import type {
  E2eInfo,
  E2eModelLoopResult,
  E2eRuntimeInfo,
  ProjectInfo,
  ReviewDocument,
} from "../../common/rpc";
import type { AdeRuntimeHost } from "../runtime/host";
import { runPackagedModelLoop } from "./model-loop";

export interface E2eControlDeps {
  project(): ProjectInfo | null;
  host(): AdeRuntimeHost | null;
  /** Open the E2E project when the app starts with nothing restored. */
  openProject(root: string): Promise<void>;
}

export class E2eControl {
  readonly enabled: boolean;
  readonly root: string | null;
  private loopPromise: Promise<E2eModelLoopResult> | null = null;
  private loopReview: ReviewDocument | null = null;
  private loopToolCallId: string | null = null;

  private constructor(
    private readonly deps: E2eControlDeps,
    input: { enabled: boolean; root: string | null },
  ) {
    this.enabled = input.enabled;
    this.root = input.root;
  }

  /** Returns null when this process is not an E2E run. */
  static create(
    deps: E2eControlDeps,
    env: NodeJS.ProcessEnv = process.env,
    argv: readonly string[] = process.argv,
  ): E2eControl | null {
    const root = resolveE2eRoot(env, argv);
    const enabled = E2E_BUILD && env.NOVAADE_E2E === "1" && root !== null;
    if (!enabled && !E2E_BUILD) return null;
    return new E2eControl(deps, { enabled, root });
  }

  info(): E2eInfo {
    return { enabled: this.enabled, build: E2E_BUILD, root: this.root };
  }

  /** Open the E2E project so the packaged app has a live sidecar. */
  async ensureProject(): Promise<void> {
    if (!this.enabled || this.root === null) return;
    if (this.deps.project() !== null) return;
    await this.deps.openProject(this.root);
  }

  runtimeInfo(backendPid: number): E2eRuntimeInfo {
    const host = this.deps.host();
    if (host === null) {
      return {
        kind: "composed",
        contractVersion: null,
        sidecarPid: null,
        backendPid,
        canonPath: null,
        canonDir: null,
        blobDir: null,
        storageRoot: null,
        sidecarPath: null,
        compositionPath: null,
        tools: ["read", "write", "edit"],
        events: [],
      };
    }
    const info = host.runtimeInfo();
    return { ...info, backendPid };
  }

  canonHead(): { seq: number; sha256: string; path: string } {
    const host = this.deps.host();
    const canonPath = host?.canonPath ?? null;
    if (canonPath === null) {
      return { seq: -1, sha256: sha256Hex(Buffer.alloc(0)), path: "" };
    }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(canonPath);
    } catch {
      bytes = Buffer.alloc(0);
    }
    return {
      seq: host?.connectionInfo.headSeq ?? -1,
      sha256: sha256Hex(bytes),
      path: canonPath,
    };
  }

  /**
   * Base hash for an E2E write proposal. It is the exact current file bytes,
   * or the empty-content hash when the target does not exist yet. Containment
   * is enforced: the path must resolve inside the open project.
   */
  baseContentHash(projectRoot: string, relativePath: string): string {
    const absolute = path.resolve(projectRoot, relativePath);
    const realRoot = fs.realpathSync(projectRoot);
    let target = absolute;
    if (fs.existsSync(absolute)) {
      target = fs.realpathSync(absolute);
    } else {
      const realParent = fs.realpathSync(path.dirname(absolute));
      target = path.join(realParent, path.basename(absolute));
    }
    const relative = path.relative(realRoot, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`E2E write target escapes the project root: ${relativePath}`);
    }
    if (!fs.existsSync(target)) return sha256Hex(Buffer.alloc(0));
    return sha256Hex(fs.readFileSync(target));
  }

  /** Exact review document for the E2E model-loop mutation. */
  loopReviewDocument(toolCallId: string): ReviewDocument | null {
    if (this.loopToolCallId !== toolCallId) return null;
    return this.loopReview;
  }

  /**
   * The packaged composer/model/tool loop. Serialized so two calls never open
   * two writers for the E2E storage root.
   */
  async runModelLoop(mode: "full" | "provider-cancel" = "full"): Promise<E2eModelLoopResult> {
    if (!this.enabled) throw new Error("E2E mode is not enabled");
    const host = this.deps.host();
    const compositionPath = host?.compositionPath ?? null;
    if (compositionPath === null) {
      throw new Error("the packaged composition resource is missing");
    }
    if (this.root === null) throw new Error("the E2E root is missing");
    if (mode === "provider-cancel") {
      // A cancellation run is its own composition open; do not share the
      // single-flight guard with the completion run.
      return (await runPackagedModelLoop({
        compositionPath,
        e2eRoot: this.root,
        mode: "provider-cancel",
      })) as E2eModelLoopResult;
    }
    if (this.loopPromise !== null) return this.loopPromise;
    const root = this.root;
    const promise = runPackagedModelLoop({ compositionPath, e2eRoot: root })
      .then(outcome => {
        this.loopToolCallId = outcome.writeToolCallId;
        this.loopReview = {
          toolCallId: outcome.writeToolCallId,
          runId: outcome.runId,
          toolName: "write",
          targetPath: outcome.targetPath,
          baseContentHash: outcome.baseContentHash,
          postContentHash: outcome.postContentHash,
          before: {
            text: outcome.beforeText,
            hash: outcome.baseContentHash,
            bytes: Buffer.byteLength(outcome.beforeText, "utf8"),
            missing: false,
          },
          after: {
            text: outcome.afterText,
            hash: outcome.postContentHash,
            bytes: Buffer.byteLength(outcome.afterText, "utf8"),
            missing: false,
          },
          source: "runtime-host",
          note:
            "E2E model-loop review: exact pre-image from the real A4 blob store; " +
            "mutation committed in the running system.",
          preImageRef: null,
          proposalHash: outcome.proposalHash,
          directorySync: outcome.directorySync as ReviewDocument["directorySync"],
          verification: "content_hash",
          drift: false,
          diff: {
            source: "recorded_patch",
            text: outcome.diffText,
            addedLines: outcome.diffText
              .split(/\r?\n/)
              .filter(line => line.startsWith("+") && !line.startsWith("+++")).length,
            removedLines: outcome.diffText
              .split(/\r?\n/)
              .filter(line => line.startsWith("-") && !line.startsWith("---")).length,
            binary: false,
          },
        };
        return outcome as E2eModelLoopResult;
      })
      .finally(() => {
        this.loopPromise = null;
      });
    this.loopPromise = promise;
    return promise;
  }
}

export function resolveE2eRoot(
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
): string | null {
  const fromEnv = env.NOVAADE_E2E_ROOT;
  if (typeof fromEnv === "string" && fromEnv.length > 0 && path.isAbsolute(fromEnv)) {
    return path.resolve(fromEnv);
  }
  for (const value of argv) {
    if (value.startsWith("--novaade-e2e-root=")) {
      const candidate = value.slice("--novaade-e2e-root=".length);
      if (candidate.length > 0 && path.isAbsolute(candidate)) return path.resolve(candidate);
    }
  }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--novaade-e2e-root") {
      const next = argv[index + 1];
      if (typeof next === "string" && next.length > 0 && path.isAbsolute(next)) {
        return path.resolve(next);
      }
    }
  }
  return null;
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
