import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  disposeDir,
  errorCode,
  openStore,
  seedRows,
  tempDir,
} from "./support/helpers.ts";

const scriptPath = fileURLToPath(new URL("./support/lease-process.mjs", import.meta.url));

function spawnChild(args: readonly string[]): ChildProcess {
  return spawn(process.execPath, [scriptPath, ...args], {
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function waitForExit(child: ChildProcess): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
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
  return { code, stdout, stderr };
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await readFile(path, "utf8");
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

test("real process contention: a live child writer is refused, and a killed writer is reclaimed", async () => {
  const dir = await tempDir("violette-a2-lease-process-");
  const readyFile = join(dir, "ready.marker");
  let holder: ChildProcess | null = null;
  try {
    holder = spawnChild(["hold", dir, "main", readyFile]);
    await waitForFile(readyFile, 10_000);

    await assert.rejects(openStore(dir), (error: unknown) => errorCode(error) === "CANON_LOCKED");

    holder.kill("SIGKILL");
    const exit = await waitForExit(holder);
    holder = null;
    assert.notEqual(exit.code, 0, "the holder was terminated");

    // The old owner is demonstrably dead (PID gone), so no human override is
    // required: this is the CANON-1a automatic-takeover path.
    const store = await openStore(dir);
    try {
      await seedRows(store);
      assert.equal((await store.readAll()).length, 3);
    } finally {
      await store.close();
    }
  } finally {
    if (holder !== null) {
      holder.kill("SIGKILL");
      await waitForExit(holder).catch(() => undefined);
    }
    await disposeDir(dir);
  }
});

test("a real child process reports CANON_LOCKED against a live parent writer", async () => {
  const dir = await tempDir("violette-a2-lease-child-");
  const store = await openStore(dir);
  try {
    const child = spawnChild(["try", dir, "main"]);
    const result = await waitForExit(child);
    assert.equal(result.code, 3);
    const line = result.stdout.trim().split("\n").at(-1) ?? "";
    const parsed = JSON.parse(line) as { ok: boolean; code?: string };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, "CANON_LOCKED");
  } finally {
    await store.close();
    await disposeDir(dir);
  }
});

test("a real process that exits with a torn append is repairable by the next writer", async () => {
  const dir = await tempDir("violette-a2-torn-process-");
  const store = await openStore(dir);
  await seedRows(store);
  await store.close();

  const child = spawnChild(["torn", dir, "main"]);
  const result = await waitForExit(child);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout.trim()).torn, true);

  const repairStore = await openStore(dir, {
    repair: { decisionId: "repair-after-real-process-exit", confirmed: true },
  });
  try {
    const ticket = repairStore.takeRepairTicket();
    assert.ok(ticket !== null);
    assert.equal(ticket.payload.discardedSuffixBytes, "VIOLETTE-CANON-FRAME 2 42 ".length);
  } finally {
    await repairStore.close();
  }
  await disposeDir(dir);
});

test("the child helper refuses to run with an unknown mode", async () => {
  const child = spawnChild(["bogus"]);
  const result = await waitForExit(child);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /unknown mode/);
});
