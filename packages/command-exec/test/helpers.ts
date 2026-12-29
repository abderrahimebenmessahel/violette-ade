import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { BlobResultRef } from "@violette/contracts";
import type {
  CommandBlobWriter,
  CommandEventScope,
  CommandExecutionRequest,
  CommandExecutorHooks,
  CommandProgressChunk,
} from "../src/index.ts";

export const isWindows = process.platform === "win32";
export const platformNewline = isWindows ? "\r\n" : "\n";

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function makeWorktree(prefix = "violette-cmd-"): {
  root: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return {
    root,
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // best effort cleanup
      }
    },
  };
}

export class FakeCommandBlobs implements CommandBlobWriter {
  calls: Uint8Array[] = [];
  bytesByRef = new Map<string, Uint8Array>();
  failAlways = false;
  failNext = false;

  async put(bytes: Uint8Array): Promise<BlobResultRef> {
    const copy = Uint8Array.from(bytes);
    this.calls.push(copy);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("injected blob put failure");
    }
    if (this.failAlways) {
      throw new Error("injected blob put failure");
    }
    const buffer = Buffer.from(copy);
    const hash = sha256Hex(buffer);
    this.bytesByRef.set(hash, buffer);
    return { ref: hash, bytes: buffer.length, hash };
  }

  bytesFor(ref: BlobResultRef | null): Buffer {
    if (ref === null) throw new Error("expected a blob ref");
    return Buffer.from(this.bytesByRef.get(ref.ref) ?? Buffer.alloc(0));
  }
}

export const TEST_SCOPE: CommandEventScope = {
  projectId: "proj-1",
  taskId: "task-1",
  runId: "run-1",
  commandId: "cmd-1",
  toolCallId: "tool-1",
};

/**
 * Host env with the running Node binary directory prepended to PATH so shell
 * commands like `node script.js` resolve deterministically in child processes.
 */
export function testHostEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const nodeDir = dirname(process.execPath);
  const inheritedPath = process.env.PATH ?? process.env.Path ?? "";
  const pathValue =
    inheritedPath.length > 0 ? `${nodeDir}${delimiter}${inheritedPath}` : nodeDir;
  return { ...process.env, PATH: pathValue, ...extra };
}

export interface RequestOverrides {
  cwd?: string;
  timeoutMs?: number;
  command?: string;
  signal?: AbortSignal;
  blobs?: CommandBlobWriter;
  onProgress?: (chunk: CommandProgressChunk) => void;
  hooks?: CommandExecutorHooks;
  scope?: CommandEventScope;
}

export function makeRequest(
  worktreeRoot: string,
  command: string,
  overrides: RequestOverrides = {},
): CommandExecutionRequest {
  const controller = new AbortController();
  const {
    cwd = ".",
    timeoutMs = 20_000,
    signal = controller.signal,
    blobs = new FakeCommandBlobs(),
    onProgress,
    hooks,
    scope = TEST_SCOPE,
  } = overrides;
  const request: CommandExecutionRequest = {
    scope,
    worktreeRoot,
    arguments: { command, cwd, timeoutMs },
    signal,
    blobs,
  };
  if (onProgress !== undefined) request.onProgress = onProgress;
  if (hooks !== undefined) request.hooks = hooks;
  return request;
}

export function writeScript(root: string, name: string, content: string): string {
  const file = join(root, name);
  writeFileSync(file, content, "utf8");
  return file;
}

export function readText(file: string): string {
  return readFileSync(file, "utf8");
}

export async function waitForFileExists(
  file: string,
  timeoutMs = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) return true;
    await delay(25);
  }
  return existsSync(file);
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function waitForProcessDead(
  pid: number,
  timeoutMs = 3_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await delay(50);
  }
  return !isProcessAlive(pid);
}

export function forceKillPid(pid: number): void {
  if (isWindows) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/** Script that records its own pid and a grandchild pid, then hangs. */
export const TREE_SCRIPT = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
});
fs.writeFileSync(
  path.join(__dirname, "pids.json"),
  JSON.stringify({ parent: process.pid, grandchild: grandchild.pid }),
);
setInterval(() => {}, 1000);
`;

/** Script that writes 1.5 MiB to each stream using a deterministic pattern. */
export const CAPS_SCRIPT = `
const size = 1.5 * 1024 * 1024;
let written = 0;
const chunk = Buffer.alloc(64 * 1024);
while (written < size) {
  const n = Math.min(chunk.length, size - written);
  chunk.fill(0x41, 0, n);
  process.stdout.write(chunk.subarray(0, n));
  process.stderr.write(chunk.subarray(0, n));
  written += n;
}
`;
