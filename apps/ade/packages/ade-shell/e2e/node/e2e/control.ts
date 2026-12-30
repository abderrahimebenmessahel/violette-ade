/**
 * E2E control-surface support in the Theia backend.
 *
 * Gating (both required):
 *   1. the package was built with `E2E_BUILD === true` (`scripts/build-e2e.mjs`);
 *   2. the process was launched explicitly as an E2E run (`VIOLETTE_E2E=1`).
 *
 * The normal build compiles the flag to `false`, so `window.__violetteE2E` is
 * never installed there. The surface never writes a durable event and never
 * allocates a seq; every command it issues goes through the real runtime.
 *
 * There is no in-process runtime or model loop here. The deterministic
 * provider is selected only in the designated E2E build and only when the
 * launch explicitly asks for it; it is passed to the real sidecar as an
 * explicit `--provider` configuration.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { E2E_BUILD } from "../../common/e2e-build";
import type { E2eInfo, E2eRuntimeInfo, ProjectInfo } from "../../common/rpc";
import type { RuntimeProviderConfig } from "../runtime/client-sdk-adapter";
import type { AdeRuntimeHost, RuntimeHostInfo } from "../runtime/host";

export interface E2eControlDeps {
  project(): ProjectInfo | null;
  host(): AdeRuntimeHost | null;
  /** Multi-task: focused task's live runtime host info, or null. */
  taskRuntimeInfo?(): RuntimeHostInfo | null;
  /** Open the E2E project when the app starts with nothing restored. */
  openProject(root: string): Promise<void>;
}

export class E2eControl {
  readonly enabled: boolean;
  readonly root: string | null;
  readonly provider: RuntimeProviderConfig | null;

  private constructor(
    private readonly deps: E2eControlDeps,
    input: {
      enabled: boolean;
      root: string | null;
      provider: RuntimeProviderConfig | null;
    },
  ) {
    this.enabled = input.enabled;
    this.root = input.root;
    this.provider = input.provider;
  }

  /** Returns null when this process is not an E2E run. */
  static create(
    deps: E2eControlDeps,
    env: NodeJS.ProcessEnv = process.env,
    argv: readonly string[] = process.argv,
  ): E2eControl | null {
    const root = resolveE2eRoot(env, argv);
    const enabled = E2E_BUILD && env.VIOLETTE_E2E === "1" && root !== null;
    if (!enabled && !E2E_BUILD) return null;
    return new E2eControl(deps, {
      enabled,
      root,
      provider: enabled ? resolveE2eProvider(env, argv) : null,
    });
  }

  info(): E2eInfo {
    return { enabled: this.enabled, build: E2E_BUILD, root: this.root };
  }

  /** Explicit provider configuration for the real sidecar, or null. */
  providerConfig(): RuntimeProviderConfig | null {
    return this.enabled ? this.provider : null;
  }

  /** Open the E2E project so the packaged app has a live sidecar. */
  async ensureProject(): Promise<void> {
    if (!this.enabled || this.root === null) return;
    if (this.deps.project() !== null) return;
    await this.deps.openProject(this.root);
  }

  runtimeInfo(backendPid: number): E2eRuntimeInfo {
    // Multi-task projects own per-task hosts, so the legacy single-task host
    // is null there; report the focused task's live host instead.
    const host = this.deps.host();
    const info: RuntimeHostInfo | null =
      host !== null ? host.runtimeInfo() : (this.deps.taskRuntimeInfo?.() ?? null);
    if (info === null) {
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
        provider: { configured: false, providerId: null, model: null, transport: null },
        tools: ["read", "write", "edit"],
        events: [],
      };
    }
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
}

export function resolveE2eRoot(
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
): string | null {
  const fromEnv = env.VIOLETTE_E2E_ROOT;
  if (typeof fromEnv === "string" && fromEnv.length > 0 && path.isAbsolute(fromEnv)) {
    return path.resolve(fromEnv);
  }
  for (const value of argv) {
    if (value.startsWith("--violette-e2e-root=")) {
      const candidate = value.slice("--violette-e2e-root=".length);
      if (candidate.length > 0 && path.isAbsolute(candidate)) return path.resolve(candidate);
    }
  }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--violette-e2e-root") {
      const next = argv[index + 1];
      if (typeof next === "string" && next.length > 0 && path.isAbsolute(next)) {
        return path.resolve(next);
      }
    }
  }
  return null;
}

/**
 * The deterministic local provider exists only in the designated E2E build and
 * only when the launch explicitly enables it. A normal production build always
 * returns null here: no default provider and no secret/environment fallback.
 */
export function resolveE2eProvider(
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
): RuntimeProviderConfig | null {
  if (!E2E_BUILD) return null;
  if (env.VIOLETTE_E2E !== "1") return null;
  const fromEnv = env.VIOLETTE_E2E_PROVIDER;
  const requested =
    typeof fromEnv === "string" && fromEnv.length > 0
      ? fromEnv
      : readProviderArg(argv);
  if (requested !== "deterministic") return null;
  return {
    providerId: "violette-e2e-local",
    model: "deterministic-local",
    transport: "fake",
    maxOutputBytes: 65_536,
  };
}

function readProviderArg(argv: readonly string[]): string | null {
  for (const value of argv) {
    if (value.startsWith("--violette-e2e-provider=")) {
      return value.slice("--violette-e2e-provider=".length);
    }
  }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--violette-e2e-provider") {
      const next = argv[index + 1];
      if (typeof next === "string" && next.length > 0) return next;
    }
  }
  return null;
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
