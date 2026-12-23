import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createComposition } from "../dist/a6/index.js";

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ELECTRON = process.env.VIOLETTE_ELECTRON_BIN;

test(
  "the real sidecar runs on Electron embedded Node with ELECTRON_RUN_AS_NODE=1",
  { skip: ELECTRON === undefined ? "VIOLETTE_ELECTRON_BIN is not set" : false },
  async () => {
    const { PipeRpcClient } = await import(
      pathToFileURL(path.join(WORKSPACE, "packages", "verification", "dist", "index.js")).href
    );
    const dir = await mkdtemp(path.join(tmpdir(), "violette-electron-"));
    const storage = `${dir}-storage`;
    try {
      const composition = createComposition({ workspaceRoot: WORKSPACE });
      const spec = await composition.createSidecar({
        dir,
        projectId: "violette-project",
        taskId: "task-1",
      });
      const client = PipeRpcClient.spawn({
        ...spec,
        command: ELECTRON,
        env: { ...spec.env, ELECTRON_RUN_AS_NODE: "1" },
      });
      try {
        const init = await client.initialize();
        assert.equal(init.contractVersion, "2.0.0");
        assert.equal(init.protocolVersion, "2.0");
        assert.ok(init.runtime.electron?.startsWith("45."), `electron ${init.runtime.electron}`);
        const started = await client.request("violette/command", {
          envelope: {
            schemaVersion: "2.0.0",
            commandId: randomUUID(),
            eventId: null,
            seq: null,
            projectId: init.projectId,
            taskId: init.taskId,
            runId: null,
            causationId: null,
            correlationId: null,
            timestamp: new Date().toISOString(),
            canonRef: null,
            type: "command.task.start",
            payload: { objective: "electron smoke", message: "hello from embedded node" },
          },
        });
        assert.equal(typeof started.runId, "string");
        const after = await client.initialize();
        assert.ok(after.headSeq > init.headSeq, "durable rows were written under Electron Node");
      } finally {
        await client.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      await rm(storage, { recursive: true, force: true }).catch(() => undefined);
    }
  },
);

function pathToFileURLSafe(file) {
  return new URL(`file://${file.replace(/\\/g, "/").replace(/ /g, "%20")}`).href;
}
