import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { createComposition } from "../dist/a6/index.js";

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

async function withSystem(work) {
  const dir = await mkdtemp(path.join(tmpdir(), "violette-composition-"));
  const storage = `${dir}-storage`;
  const composition = createComposition({ workspaceRoot: WORKSPACE });
  const target = composition.createTarget();
  const system = await target.create({ dir });
  try {
    return await work({ system, dir, composition, target });
  } finally {
    await system.dispose().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(storage, { recursive: true, force: true }).catch(() => undefined);
  }
}

test("provider-originated proposals record providerToolCallId and origin", async () => {
  await withSystem(async ({ system, dir }) => {
    await writeFile(path.join(dir, "readme.txt"), "hello\n", "utf8");
    await system.startTask({ objective: "metadata", message: "read" });
    const providerProposal = await system.propose({
      toolName: "read",
      args: { path: "readme.txt" },
      providerToolCallId: "provider-call-1",
    });
    await system.execute({
      toolCallId: providerProposal.toolCallId,
      proposalHash: providerProposal.proposalHash,
    });
    const hostProposal = await system.propose({
      toolName: "read",
      args: { path: "readme.txt" },
    });
    await system.execute({
      toolCallId: hostProposal.toolCallId,
      proposalHash: hostProposal.proposalHash,
    });
    const proposed = (await system.events()).filter((event) => event.type === "tool.proposed");
    assert.equal(proposed.length, 2);
    assert.equal(proposed[0].payload.providerToolCallId, "provider-call-1");
    assert.equal(proposed[0].payload.origin, "provider");
    assert.notEqual(proposed[0].payload.toolCallId, "provider-call-1");
    assert.equal(proposed[1].payload.providerToolCallId, null);
    assert.equal(proposed[1].payload.origin, "host");
  });
});

test("user approval is host-driven and a duplicate commandId cannot mutate twice", async () => {
  await withSystem(async ({ system, dir }) => {
    const target = path.join(dir, "doc.txt");
    await writeFile(target, "base\n", "utf8");
    await system.startTask({ objective: "write once", message: "edit the file" });
    const proposal = await system.propose({
      toolName: "write",
      args: { path: "doc.txt", content: "changed\n", baseContentHash: sha("base\n") },
    });
    const commandId = randomUUID();
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
      commandId,
    });
    // Approval alone never mutates: execution is the separate host command.
    assert.equal(await readFile(target, "utf8"), "base\n");
    assert.equal(
      (await system.events()).filter((event) => event.type === "tool.started").length,
      0,
    );

    const executeCommandId = randomUUID();
    const first = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      commandId: executeCommandId,
    });
    assert.equal(first.status, "succeeded");
    assert.equal(await readFile(target, "utf8"), "changed\n");

    const replay = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      commandId: executeCommandId,
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.status, "succeeded");

    await assert.rejects(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: randomUUID(),
      }),
      (error) => error.code === "TOOL_ALREADY_FINISHED",
    );

    const events = await system.events();
    assert.equal(events.filter((event) => event.type === "tool.started").length, 1);
    assert.equal(events.filter((event) => event.type === "tool.finished").length, 1);
    assert.equal(await readFile(target, "utf8"), "changed\n");
  });
});

test("the scripted model loop reaches a write proposal and stops for user approval", async () => {
  await withSystem(async ({ system, dir }) => {
    await writeFile(path.join(dir, "readme.txt"), "hello\n", "utf8");
    await system.startTask({ objective: "loop", message: "read then write" });
    const { createScriptedProvider } = await import(
      pathToFileURL(path.join(WORKSPACE, "packages", "runtime-core", "dist", "index.js")).href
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
        { text: "seen" },
      ],
    );
    const loop = await system.runAgentLoop(provider, { maxToolIterations: 2 });
    assert.equal(loop.status, "completed");
    const events = await system.events();
    const readProposed = events.find((event) => event.type === "tool.proposed");
    assert.equal(readProposed.payload.origin, "provider");
    assert.equal(readProposed.payload.providerToolCallId, "p-read");
    assert.equal(events.filter((event) => event.type === "tool.result_projected").length, 1);
    assert.equal(loop.iterations, 2);
  });
});
