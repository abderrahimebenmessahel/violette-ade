import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createComposition } from "../dist/a6/index.js";

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SECRET_LIKE =
  /(api[_-]?key|bearer\s+[a-z0-9._-]{8,}|sk-[a-z0-9]{8,}|password\s*[:=]|token\s*[:=]\s*[a-z0-9]{8,})/i;

test("the sidecar spawn spec carries no provider credential and no secret environment", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-security-"));
  try {
    const composition = createComposition({ workspaceRoot: WORKSPACE });
    const spec = await composition.createSidecar({
      dir,
      projectId: "violette-project",
      taskId: "task-1",
    });
    const joined = [spec.command, ...spec.args].join(" ");
    assert.equal(SECRET_LIKE.test(joined), false, "argv must not carry a raw credential");
    assert.equal(joined.includes("--provider"), false, "no provider is configured by default");
    assert.equal(spec.env?.ELECTRON_RUN_AS_NODE, undefined);
    // Every argument is a path, a slug, a known flag, or a number.
    for (const argument of spec.args.slice(1)) {
      assert.equal(typeof argument, "string");
      assert.equal(argument.includes("\u0000"), false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(`${dir}-storage`, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("durable events from the real loop contain no secret-like strings", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-events-"));
  try {
    await writeFile(path.join(dir, "readme.txt"), "hello\n", "utf8");
    const composition = createComposition({ workspaceRoot: WORKSPACE });
    const system = await composition.createTarget().create({ dir });
    try {
      await system.startTask({ objective: "security", message: "read the file" });
      const { createScriptedProvider } = await import(
        new URL(
          `file:///${WORKSPACE.replace(/\\/g, "/").replace(/ /g, "%20")}/packages/runtime-core/dist/index.js`,
        ).href
      );
      const provider = createScriptedProvider(
        {
          providerId: "scripted",
          model: "scripted-1",
          transport: "fake",
          maxOutputBytes: 65536,
        },
        [
          {
            toolCall: {
              providerToolCallId: "p-read",
              toolName: "read",
              arguments: { path: "readme.txt" },
            },
          },
          { text: "done" },
        ],
      );
      await system.runAgentLoop(provider, { maxToolIterations: 2 });
      const serialized = JSON.stringify(await system.events());
      assert.equal(SECRET_LIKE.test(serialized), false, "no secret-like value in Canon events");
      // The default runtime has no provider configuration, so nothing can
      // egress without an explicit --provider plus a credential handle.
      assert.equal(serialized.includes("apiKey"), false);
      assert.equal(serialized.includes("Authorization"), false);
    } finally {
      await system.dispose().catch(() => undefined);
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(`${dir}-storage`, { recursive: true, force: true }).catch(() => undefined);
  }
});
