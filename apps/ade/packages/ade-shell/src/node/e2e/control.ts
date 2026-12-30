/**
 * Normal-build E2E controller stub.
 *
 * The designated E2E build replaces this file with the real controller
 * template before compiling. A normal build never enables E2E mode, never
 * resolves a deterministic provider, and contains no E2E command surface.
 */
import type { E2eInfo, E2eRuntimeInfo, ProjectInfo } from "../../common/rpc";
import type { RuntimeProviderConfig } from "../runtime/client-sdk-adapter";
import type { AdeRuntimeHost, RuntimeHostInfo } from "../runtime/host";

export interface E2eControlDeps {
  project(): ProjectInfo | null;
  host(): AdeRuntimeHost | null;
  /** Multi-task: focused task's live runtime host info, or null. */
  taskRuntimeInfo?(): RuntimeHostInfo | null;
  openProject(root: string): Promise<void>;
}

export class E2eControl {
  readonly enabled = false;
  readonly root: string | null = null;
  readonly provider: RuntimeProviderConfig | null = null;

  private constructor() {}

  static create(
    _deps: E2eControlDeps,
    _env?: NodeJS.ProcessEnv,
    _argv?: readonly string[],
  ): E2eControl | null {
    return null;
  }

  info(): E2eInfo {
    return { enabled: false, build: false, root: null };
  }

  providerConfig(): RuntimeProviderConfig | null {
    return null;
  }

  async ensureProject(): Promise<void> {
    // E2E mode does not exist in a normal build.
  }

  runtimeInfo(backendPid: number): E2eRuntimeInfo {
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

  canonHead(): { seq: number; sha256: string; path: string } {
    return { seq: -1, sha256: "", path: "" };
  }

  baseContentHash(_projectRoot: string, _relativePath: string): string {
    throw new Error("E2E mode is not available in this build");
  }
}
