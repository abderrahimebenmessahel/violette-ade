import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SidecarClient } from "../../../client-sdk/src/index.ts";
import { spawnSidecar, waitForExit } from "../support/spawn-sidecar.ts";

const IN_MEMORY_COMPOSITION = fileURLToPath(
  new URL("../fixtures/inmemory-composition.mjs", import.meta.url),
);

function findElectron(): string | null {
  const candidates = [
    process.env["VIOLETTE_ELECTRON_BIN"],
    join(process.cwd(), "node_modules", "electron", "dist", "electron.exe"),
    join(process.cwd(), "node_modules", "electron", "dist", "electron"),
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.length > 0 && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

describe("packaged runtime compatibility", () => {
  it("runs the compiled sidecar with Electron's embedded Node", async (t) => {
    const electron = findElectron();
    if (electron === null) {
      t.skip(
        "set VIOLETTE_ELECTRON_BIN to an Electron 45 binary to run the ELECTRON_RUN_AS_NODE check",
      );
      return;
    }

    const dir = await mkdtemp(join(tmpdir(), "violette-a3-electron-"));
    const spawned = spawnSidecar({
      dir,
      electron,
      composition: IN_MEMORY_COMPOSITION,
    });
    const client = SidecarClient.attach(spawned.io, { requestTimeoutMs: 30_000 });
    try {
      const init = await client.initialize({ contractVersion: "2.0.0" });
      assert.equal(init.contractVersion, "2.0.0");
      assert.equal(init.protocolVersion, "2.0");
      assert.ok(init.runtime !== undefined);
      assert.equal(init.runtime?.electron !== null, true, "the process is Electron's Node");
      assert.match(String(init.runtime?.electron), /^45\./);
      assert.match(String(init.runtime?.nodeVersion), /^v24\./);

      const ping = await client.ping();
      assert.equal(ping.ok, true);

      const started = await client.startTask({ objective: "electron", message: "go" });
      assert.ok(started.runId.length > 0);

      const subscription = await client.subscribe(-1);
      const first = await subscription.next();
      assert.equal(first.value?.type, "runtime.started");

      await client.shutdown();
      assert.equal(await waitForExit(spawned.child), 0);
    } finally {
      await client.close().catch(() => undefined);
      spawned.child.kill();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
