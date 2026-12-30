import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { platformNewline } from "./helpers.ts";

const testDir = dirname(fileURLToPath(import.meta.url)); // dist/test
const packageRoot = resolve(testDir, "../.."); // packages/command-exec
const distIndexUrl = pathToFileURL(
  join(packageRoot, "dist", "src", "index.js"),
).href;

function findElectronBinary(): string | null {
  const fromEnv = process.env.VIOLETTE_ELECTRON_BINARY;
  if (typeof fromEnv === "string" && fromEnv.length > 0 && existsSync(fromEnv)) {
    return fromEnv;
  }
  const candidates = [
    resolve(
      packageRoot,
      "../../apps/ade/node_modules/electron/dist/electron.exe",
    ),
    resolve(packageRoot, "../../apps/ade/node_modules/electron/dist/electron"),
    resolve(
      packageRoot,
      "../../apps/ade/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    ),
    resolve(packageRoot, "../../node_modules/electron/dist/electron.exe"),
    resolve(packageRoot, "../../node_modules/electron/dist/electron"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

interface ElectronSmokeOutput {
  versions: { node?: string; electron?: string };
  status: string;
  exitCode: number | null;
  termination: string;
  stdoutBase64: string;
}

function runElectron(
  electron: string,
  scriptPath: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(electron, [scriptPath], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      rejectPromise(new Error("Electron embedded Node smoke timed out"));
    }, 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

test(
  "Electron embedded Node smoke: executor spawns and captures under ELECTRON_RUN_AS_NODE",
  {
    skip:
      findElectronBinary() === null
        ? "Electron binary not found (set VIOLETTE_ELECTRON_BINARY to run this smoke)"
        : false,
  },
  async (t) => {
    const electron = findElectronBinary();
    assert.ok(electron !== null);
    const worktree = mkdtempSync(join(tmpdir(), "violette-cmd-electron-wt-"));
    const scripts = mkdtempSync(join(tmpdir(), "violette-cmd-electron-script-"));
    try {
      const scriptPath = join(scripts, "smoke.mjs");
      const script = `
import { createHash } from "node:crypto";
import { createCommandExecutor } from ${JSON.stringify(distIndexUrl)};

const captured = new Map();
const blobs = {
  async put(bytes) {
    const buf = Buffer.from(bytes);
    const hash = createHash("sha256").update(buf).digest("hex");
    captured.set(hash, buf);
    return { ref: hash, bytes: buf.length, hash };
  },
};
const executor = createCommandExecutor();
const controller = new AbortController();
const outcome = await executor.execute({
  scope: { projectId: "p", taskId: "t", runId: "r", commandId: "c", toolCallId: "tc" },
  worktreeRoot: ${JSON.stringify(worktree)},
  arguments: { command: "echo electron-smoke", cwd: ".", timeoutMs: 15000 },
  signal: controller.signal,
  blobs,
});
const ref = outcome.command && outcome.command.stdout.blob ? outcome.command.stdout.blob.ref : null;
const stdoutBase64 = ref ? captured.get(ref).toString("base64") : "";
process.stdout.write(JSON.stringify({
  versions: process.versions,
  status: outcome.status,
  exitCode: outcome.command ? outcome.command.exitCode : null,
  termination: outcome.command ? outcome.command.termination : "none",
  stdoutBase64,
}));
`;
      writeFileSync(scriptPath, script, "utf8");
      const result = await runElectron(electron, scriptPath);
      assert.equal(
        result.code,
        0,
        `electron exited ${String(result.code)}: ${result.stderr}`,
      );
      const line = result.stdout.trim().split(/\r?\n/).pop() ?? "";
      const parsed = JSON.parse(line) as ElectronSmokeOutput;
      t.diagnostic(
        `electron=${parsed.versions.electron ?? "unknown"} node=${parsed.versions.node ?? "unknown"}`,
      );
      assert.ok(
        typeof parsed.versions.electron === "string" &&
          parsed.versions.electron.length > 0,
        "ran under Electron embedded Node",
      );
      assert.equal(parsed.status, "finished");
      assert.equal(parsed.exitCode, 0);
      assert.equal(parsed.termination, "exited");
      const rawStdout = Buffer.from(parsed.stdoutBase64, "base64").toString("utf8");
      assert.equal(rawStdout, `electron-smoke${platformNewline}`);
    } finally {
      try {
        rmSync(worktree, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // best effort
      }
      try {
        rmSync(scripts, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // best effort
      }
    }
  },
);
