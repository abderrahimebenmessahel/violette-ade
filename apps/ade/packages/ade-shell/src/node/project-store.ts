/**
 * One local project. The walking skeleton has exactly one open project and one
 * task; this store persists only the last opened root so a restarted shell can
 * reopen it. It never writes inside the project.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ProjectInfo } from "../common/rpc";

export interface ProjectStoreOptions {
  stateDir?: string;
  taskId?: string;
  branchId?: string;
}

interface PersistedProject {
  root: string;
  openedAt: string;
}

export class ProjectStore {
  protected readonly stateFile: string;
  protected readonly taskId: string;
  protected readonly branchId: string;
  protected current: ProjectInfo | null = null;

  constructor(options: ProjectStoreOptions = {}) {
    const stateDir =
      options.stateDir ??
      process.env.VIOLETTE_STATE_DIR ??
      path.join(os.homedir(), ".violette", "ade");
    fs.mkdirSync(stateDir, { recursive: true });
    this.stateFile = path.join(stateDir, "last-project.json");
    this.taskId = options.taskId ?? process.env.VIOLETTE_TASK_ID ?? "main";
    this.branchId = options.branchId ?? process.env.VIOLETTE_BRANCH_ID ?? "main";
  }

  get project(): ProjectInfo | null {
    return this.current;
  }

  /** Reopen the last project only if it still exists and is a directory. */
  restoreLast(): ProjectInfo | null {
    try {
      if (!fs.existsSync(this.stateFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as PersistedProject;
      if (typeof parsed.root !== "string") return null;
      return this.open(parsed.root, { persist: false });
    } catch {
      return null;
    }
  }

  open(rootInput: string, options: { persist?: boolean } = {}): ProjectInfo {
    if (typeof rootInput !== "string" || rootInput.trim().length === 0) {
      throw new Error("Project path is empty.");
    }
    if (!path.isAbsolute(rootInput)) {
      throw new Error(`Project path must be absolute: ${rootInput}`);
    }
    const root = fs.realpathSync(rootInput);
    const stat = fs.statSync(root);
    if (!stat.isDirectory()) {
      throw new Error(`Project path is not a directory: ${root}`);
    }
    const displayName = path.basename(root) || root;
    const projectId = deriveProjectId(displayName, root);
    const project: ProjectInfo = {
      root,
      projectId,
      taskId: this.taskId,
      branchId: this.branchId,
      displayName,
    };
    this.current = project;
    if (options.persist !== false) {
      fs.writeFileSync(
        this.stateFile,
        `${JSON.stringify({ root, openedAt: new Date().toISOString() }, undefined, 2)}\n`,
        "utf8",
      );
    }
    return project;
  }

  close(): void {
    this.current = null;
    try {
      fs.rmSync(this.stateFile, { force: true });
    } catch {
      // A read-only state directory must not prevent closing the project.
    }
  }
}

/**
 * Project ids are slugs (`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`). The runtime
 * receives this value on its command line and in every envelope.
 */
export function deriveProjectId(displayName: string, root: string): string {
  const normalized = displayName
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._:-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/[^A-Za-z0-9]+$/, "")
    .slice(0, 80);
  // Basenames are not unique (two folders can both be called "app"). The
  // project id must be stable for one realpath and distinct across roots.
  const digest = crypto.createHash("sha256").update(root, "utf8").digest("hex").slice(0, 12);
  const prefix = normalized.length > 0 ? normalized : "project";
  return `${prefix}-${digest}`;
}
