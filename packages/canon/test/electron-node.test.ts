import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const scriptPath = fileURLToPath(new URL("../scripts/electron-node-smoke.mjs", import.meta.url));
const electronBinary = process.env.VIOLETTE_ELECTRON_BIN;

test("the compiled packages run under Electron's embedded Node (ELECTRON_RUN_AS_NODE=1)", async (context) => {
  if (electronBinary === undefined || electronBinary.length === 0) {
    context.skip(
      "VIOLETTE_ELECTRON_BIN is not set; set it to an Electron executable to run the packaged smoke",
    );
    return;
  }

  const child = spawn(electronBinary, [scriptPath], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode) => resolve(exitCode));
  });

  assert.equal(code, 0, `electron smoke failed: ${stderr}\n${stdout}`);
  const line = stdout.trim().split("\n").at(-1) ?? "";
  const summary = JSON.parse(line) as {
    ok: boolean;
    node: string;
    electronRunAsNode: boolean;
    rows: number;
    promptBytes: number;
    blobExact: boolean;
  };
  assert.equal(summary.electronRunAsNode, true);
  assert.equal(summary.ok, true);
  assert.equal(summary.blobExact, true);
  assert.equal(summary.rows, 3);
  assert.ok(summary.promptBytes > 0);
  assert.match(summary.node, /^v\d+\./);
});
