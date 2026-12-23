import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  PreviewStateStore,
  previewStateFilePath,
} from "../../src/electron-main/preview/state-store";
import type { PreviewStateFileV1 } from "../../src/common/preview";

function tempEnv(): { stateDir: string; cleanup(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "violette-preview-state-"));
  return {
    stateDir: dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("preview state persists only sanitized URL/history/device at the per-project non-Canon path", async () => {
  const env = tempEnv();
  try {
    const store = new PreviewStateStore({ stateDir: env.stateDir, projectId: "project-test" });
    const expectedPath = path.join(env.stateDir, "projects", "project-test", "preview-state.json");
    assert.equal(store.filePath, expectedPath);
    assert.equal(previewStateFilePath(env.stateDir, "project-test"), expectedPath);

    const file: PreviewStateFileV1 = {
      schemaVersion: 1,
      projectId: "project-test",
      tasks: {
        "task-a": {
          url: "http://localhost:5173/app",
          history: [
            { url: "http://localhost:5173/", visitedAt: "2026-12-20T00:00:01.000Z" },
            { url: "http://localhost:5173/app", visitedAt: "2026-12-20T00:00:02.000Z" },
          ],
          historyIndex: 1,
          device: "mobile",
          updatedAt: "2026-12-20T00:00:02.000Z",
        },
      },
    };
    await store.save(file);
    const rawText = fs.readFileSync(expectedPath, "utf8");
    const raw = JSON.parse(rawText) as Record<string, unknown>;
    assert.equal(raw.schemaVersion, 1);
    assert.equal(raw.projectId, "project-test");
    assert.equal(rawText.includes("externalAllowedOrigins"), false);
    assert.equal(rawText.includes("cookies"), false);
    const task = (raw.tasks as Record<string, Record<string, unknown>>)["task-a"];
    assert.deepEqual(Object.keys(task).sort(), [
      "device",
      "history",
      "historyIndex",
      "updatedAt",
      "url",
    ]);
    assert.equal(task.device, "mobile");

    const loaded = await store.load();
    assert.deepEqual(loaded, file);
    const leftovers = fs
      .readdirSync(path.dirname(expectedPath))
      .filter(name => name.includes(".tmp-"));
    assert.deepEqual(leftovers, []);
  } finally {
    env.cleanup();
  }
});

test("loading re-validates sanitized URLs and drops non-loopback/blocked persisted URLs", async () => {
  const env = tempEnv();
  try {
    const store = new PreviewStateStore({ stateDir: env.stateDir, projectId: "project-test" });
    fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
    fs.writeFileSync(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        projectId: "project-test",
        tasks: {
          "task-a": {
            url: "https://external.example/page",
            history: [
              { url: "http://localhost:3000/ok?token=leak#frag", visitedAt: "2026-12-20T00:00:00.000Z" },
              { url: "https://external.example/page", visitedAt: "2026-12-20T00:00:00.000Z" },
              { url: "file:///C:/secret", visitedAt: "2026-12-20T00:00:00.000Z" },
              { url: "http://localhost:3000/next", visitedAt: "not-a-date" },
            ],
            historyIndex: 0,
            device: "tablet",
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
          "bad task id": { url: "http://localhost:3000/" },
        },
      }),
      "utf8",
    );
    const loaded = await store.load();
    assert.ok(loaded !== null);
    if (loaded === null) return;
    const task = loaded.tasks["task-a"];
    assert.ok(task !== undefined);
    assert.equal(task.url, null);
    assert.equal(task.history.length, 2);
    assert.deepEqual(
      task.history.map(item => item.url),
      ["http://localhost:3000/ok", "http://localhost:3000/next"],
    );
    assert.equal(task.historyIndex, -1);
    assert.equal(task.device, "tablet");
    assert.equal(loaded.tasks["bad task id"], undefined);
    assert.equal(JSON.stringify(loaded).includes("external.example"), false);
    assert.equal(JSON.stringify(loaded).includes("token=leak"), false);
  } finally {
    env.cleanup();
  }
});

test("corrupt state files are discarded and history is bounded to 50 entries", async () => {
  const env = tempEnv();
  try {
    const store = new PreviewStateStore({ stateDir: env.stateDir, projectId: "project-test" });
    fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
    fs.writeFileSync(store.filePath, "{not json", "utf8");
    assert.equal(await store.load(), null);

    const history = Array.from({ length: 60 }, (_, index) => ({
      url: `http://localhost:3000/p${index}`,
      visitedAt: "2026-12-20T00:00:00.000Z",
    }));
    await store.save({
      schemaVersion: 1,
      projectId: "project-test",
      tasks: {
        "task-a": {
          url: "http://localhost:3000/p59",
          history,
          historyIndex: 59,
          device: "unknown-device" as never,
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      },
    });
    const loaded = await store.load();
    assert.ok(loaded !== null);
    if (loaded === null) return;
    const task = loaded.tasks["task-a"];
    assert.equal(task.history.length, 50);
    assert.equal(task.device, "desktop");
    assert.equal(task.url, "http://localhost:3000/p59");
    assert.equal(task.historyIndex >= 0 && task.historyIndex < task.history.length, true);
  } finally {
    env.cleanup();
  }
});
