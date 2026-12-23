import assert from "node:assert/strict";
import test from "node:test";
import { link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { referenceTarget } from "@violette/conformance";
import { EMPTY_CONTENT_HASH, sha256Hex } from "@violette/contracts";
import { CONFIG, newDir } from "./util.ts";

/**
 * F11: v1 claimed to reject every reparse point, but realpath had already
 * removed the link before the component walk. v2 adopts the approved policy:
 * links that resolve inside the project are allowed.
 */
test("TEX-7: a junction that resolves inside the project is allowed", async () => {
  const dir = await newDir("internal-junction");
  await mkdir(join(dir, "sub"), { recursive: true });
  await writeFile(join(dir, "sub", "file.txt"), "inside\n");
  await symlink(join(dir, "sub"), join(dir, "link"), "junction");

  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    const proposal = await system.propose({
      toolName: "write",
      args: {
        path: "link/file.txt",
        content: "through the junction\n",
        baseContentHash: sha256Hex(Buffer.from("inside\n", "utf8")),
      },
    });
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    const result = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
    });
    assert.equal(result.status, "succeeded", JSON.stringify(result.error));
    assert.equal(
      await readFile(join(dir, "sub", "file.txt"), "utf8"),
      "through the junction\n",
    );
  } finally {
    await system.dispose();
  }
});

/**
 * Control: a junction that escapes the root is rejected because realpath
 * resolves outside.
 */
test("TEX-7 control: an escaping junction is rejected", async () => {
  const dir = await newDir("escaping-junction");
  const project = join(dir, "project");
  const outside = join(dir, "outside");
  await mkdir(project, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.txt"), "outside\n");
  await symlink(outside, join(project, "escape"), "junction");

  const system = await referenceTarget.create({ dir: project });
  try {
    await system.startTask(CONFIG);
    const proposal = await system.propose({
      toolName: "write",
      args: {
        path: "escape/secret.txt",
        content: "hacked\n",
        baseContentHash: sha256Hex(Buffer.from("outside\n", "utf8")),
      },
    });
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    const result = await system.execute({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
    });
    assert.equal(result.error?.code, "PATH_ESCAPE");
    assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "outside\n");
  } finally {
    await system.dispose();
  }
});

/**
 * F16: v1 did not name hard links; a read through an in-project hard link
 * returned outside content. v2 rejects a target with nlink > 1 where the
 * platform exposes the count.
 */
test("SEC-5: a hard-linked target is rejected where nlink is available", async () => {
  const dir = await newDir("hardlink");
  const project = join(dir, "project");
  const outside = join(dir, "outside");
  await mkdir(project, { recursive: true });
  await mkdir(outside, { recursive: true });
  const outsideFile = join(outside, "shared.txt");
  await writeFile(outsideFile, "outside original\n");
  const linkPath = join(project, "innocent.txt");
  try {
    await link(outsideFile, linkPath);
  } catch (error) {
    if ((error as { code?: string }).code === "EPERM") return;
    throw error;
  }

  const system = await referenceTarget.create({ dir: project });
  try {
    await system.startTask(CONFIG);

    const read = await system.propose({ toolName: "read", args: { path: "innocent.txt" } });
    const readResult = await system.execute({
      toolCallId: read.toolCallId,
      proposalHash: read.proposalHash,
    });
    assert.equal(readResult.status, "failed");
    assert.equal(readResult.error?.code, "PATH_HARD_LINK");

    const write = await system.propose({
      toolName: "write",
      args: {
        path: "fresh.txt",
        content: "ok\n",
        baseContentHash: EMPTY_CONTENT_HASH,
      },
    });
    await system.decide({
      toolCallId: write.toolCallId,
      proposalHash: write.proposalHash,
      decision: "approve",
    });
    const writeResult = await system.execute({
      toolCallId: write.toolCallId,
      proposalHash: write.proposalHash,
    });
    assert.equal(writeResult.status, "succeeded");
    assert.equal(
      await readFile(outsideFile, "utf8"),
      "outside original\n",
      "the outside inode is never touched",
    );
  } finally {
    await system.dispose();
  }
});
