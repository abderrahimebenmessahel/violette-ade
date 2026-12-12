import assert from "node:assert/strict";
import test from "node:test";
import { link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { referenceTarget } from "@novaade/conformance";
import { sha256Hex } from "@novaade/contracts";
import { CONFIG, newDir } from "./util.ts";

/**
 * Finding R7: `resolveTarget` calls `realpath()` and then walks the *resolved*
 * path for reparse points. A link is already gone after resolution, so the walk
 * cannot see a link that points inside the project. TEX-7/SEC-5 claim every
 * symlink/junction on the target chain is rejected.
 */
test("TEX-7/SEC-5: a junction on the target chain is rejected even when it points inside the project", async () => {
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
    assert.equal(
      result.error?.code === "PATH_ESCAPE" || result.error?.code === "PATH_CHANGED",
      true,
      `TEX-7 requires rejection of a junction on the chain; got ${result.status}:${result.error?.code ?? "no error"}`,
    );
    assert.equal(await readFile(join(dir, "sub", "file.txt"), "utf8"), "inside\n");
  } finally {
    await system.dispose();
  }
});

/**
 * Control: a junction that escapes the root *is* rejected, because realpath
 * resolves outside. This is why the scenario suite passes while the internal
 * case above is missed.
 */
test("TEX-7/SEC-5 control: an escaping junction is rejected", async () => {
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
 * Observation (Q10, not TEX-7): a hard link inside the project shares storage
 * with a file outside. No path check can distinguish it. `read` therefore
 * returns outside content (a confidentiality escape). `write` is narrower:
 * the atomic rename replaces the *directory entry*, so the outside inode is
 * left unchanged. Q10 documents hard links; CONTRACTS §17's residual-risk list
 * does not mention them, and SEC-5 does not either.
 */
test("SEC-5 residual risk: a hard link exposes outside content to read but not to write", async () => {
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
    // Some CI filesystems forbid hard links; skip only on a real capability gap.
    assert.fail(`environment cannot create a hard link: ${String(error)}`);
  }

  const system = await referenceTarget.create({ dir: project });
  try {
    await system.startTask(CONFIG);

    // Read through the in-project name returns the outside file's bytes.
    const read = await system.propose({ toolName: "read", args: { path: "innocent.txt" } });
    await system.decide({
      toolCallId: read.toolCallId,
      proposalHash: read.proposalHash,
      decision: "approve",
    });
    const readResult = await system.execute({
      toolCallId: read.toolCallId,
      proposalHash: read.proposalHash,
    });
    assert.equal(readResult.status, "succeeded");
    const readFinished = (await system.events()).find(
      (event) => event.type === "tool.finished" && event.payload.toolCallId === read.toolCallId,
    );
    assert.ok(readFinished !== undefined && readFinished.type === "tool.finished");
    const stored = readFinished.payload.result;
    assert.ok(stored !== null);
    const blob = await readFile(join(system.root, ".novaade", "blobs", stored.ref), "utf8");
    assert.equal(blob, "outside original\n", "read escapes through the hard link");

    // Write to the same name replaces the project's directory entry. The
    // outside file keeps the original inode, so rename incidentally protects
    // the outside content from a hard-link write.
    const write = await system.propose({
      toolName: "write",
      args: {
        path: "innocent.txt",
        content: "mutated through the hard link\n",
        baseContentHash: sha256Hex(Buffer.from("outside original\n")),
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
      "rename replaces the directory entry, so the outside inode is unchanged",
    );
    assert.equal(await readFile(linkPath, "utf8"), "mutated through the hard link\n");
  } finally {
    await system.dispose();
  }
});
