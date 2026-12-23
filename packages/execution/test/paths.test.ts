import assert from "node:assert/strict";
import { link, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { EMPTY_CONTENT_HASH, sha256Hex, type ToolName } from "@violette/contracts";
import {
  ToolProtocolFailure,
  buildProposalCore,
  computeProposalHash,
  normalizeArguments,
} from "../src/index.ts";
import {
  approvalFor,
  boundaryAction,
  crashAt,
  createFixture,
  makeProposal,
  makeWorkspace,
  readProjectFile,
  SimulatedCrash,
  writeProjectFile,
} from "./helpers/fixture.ts";

function expectProposalRejection(
  toolName: ToolName,
  args: unknown,
  code: string,
): void {
  assert.throws(
    () => normalizeArguments(toolName, args),
    (error: unknown) =>
      error instanceof ToolProtocolFailure && error.error.code === code,
    `expected ${code}`,
  );
}

test("path strings: traversal, absolute, drive, UNC, and control characters are rejected", () => {
  expectProposalRejection("read", { path: "../outside.txt" }, "PATH_ESCAPE");
  expectProposalRejection("read", { path: "..\\outside.txt" }, "PATH_ESCAPE");
  expectProposalRejection("read", { path: "a/../../b" }, "PATH_ESCAPE");
  expectProposalRejection("read", { path: "/etc/passwd" }, "PATH_ESCAPE");
  expectProposalRejection("read", { path: "\\\\server\\share\\file" }, "PATH_ESCAPE");
  expectProposalRejection("read", { path: "C:\\Windows\\system.ini" }, "PATH_ESCAPE");
  expectProposalRejection("read", { path: "C:/Windows/system.ini" }, "PATH_ESCAPE");
  expectProposalRejection("read", { path: "bad\u0000name" }, "INVALID_PARAMS");
  expectProposalRejection("read", { path: "" }, "INVALID_PARAMS");
  expectProposalRejection("read", { path: "." }, "INVALID_PARAMS");
});

test("proposal normalization collapses repeated and dot segments without escaping", () => {
  const normalized = normalizeArguments("read", { path: "./sub//file.txt" });
  assert.deepEqual(normalized.arguments, { path: "sub/file.txt" });
});

test("gateway re-verifies a forged stored proposal and refuses traversal before any I/O", async (t) => {
  const fixture = await createFixture();
  t.after(async () => fixture.workspace.cleanup());

  const normalized = normalizeArguments("write", {
    path: "safe.txt",
    content: "x",
    baseContentHash: EMPTY_CONTENT_HASH,
  });
  const core = buildProposalCore({
    scope: fixture.scope,
    toolName: "write",
    normalized,
  });
  // Forge the core to a traversal path and compute a self-consistent hash, as
  // an attacker with blob-store access could.
  const forgedCore = { ...core, arguments: { ...core.arguments, path: "../outside.txt" } };
  const forged = {
    ...forgedCore,
    proposalHash: computeProposalHash(forgedCore),
    toolCallId: "forged-tool",
    createdAt: "2026-12-14T00:00:00.000Z",
  };

  await assert.rejects(
    fixture.gateway.execute({
      scope: { ...fixture.scope, commandId: "cmd-forged" },
      toolCallId: forged.toolCallId,
      proposalHash: forged.proposalHash,
      proposal: forged,
      approval: {
        toolCallId: forged.toolCallId,
        proposalHash: forged.proposalHash,
        approvalId: "a",
        approvedBy: "user",
      },
    }),
    (error: unknown) =>
      error instanceof ToolProtocolFailure && error.error.code === "PATH_ESCAPE",
  );
  assert.equal(await readProjectFile(fixture.workspace, "outside.txt"), null);
});

test("an internal directory link is allowed and mutations resolve inside the project", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await mkdir(join(workspace.projectRoot, "sub"), { recursive: true });
  await writeProjectFile(workspace, "sub/file.txt", "inside\n");
  await symlink(
    join(workspace.projectRoot, "sub"),
    join(workspace.projectRoot, "link"),
    process.platform === "win32" ? "junction" : "dir",
  );

  const fixture = await createFixture({ workspace });
  const baseHash = sha256Hex(Buffer.from("inside\n", "utf8"));
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "link/file.txt", content: "through link\n", baseContentHash: baseHash },
  });
  const outcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-internal-link" },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: approvalFor(proposal, "user"),
  });
  assert.equal(outcome.status, "succeeded");
  assert.equal(await readProjectFile(workspace, "sub/file.txt"), "through link\n");
});

test("a link that resolves outside the project is rejected and the outside file is untouched", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeFile(join(workspace.outsideRoot, "secret.txt"), "outside\n");
  await symlink(
    workspace.outsideRoot,
    join(workspace.projectRoot, "escape"),
    process.platform === "win32" ? "junction" : "dir",
  );

  const fixture = await createFixture({ workspace });
  const baseHash = sha256Hex(Buffer.from("outside\n", "utf8"));
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "escape/secret.txt", content: "hacked\n", baseContentHash: baseHash },
  });
  const outcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-escape" },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: approvalFor(proposal, "user"),
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "PATH_ESCAPE");
  assert.equal(outcome.sideEffectPossible, false);
  assert.equal(await readProjectFile(workspace, "escape/secret.txt"), "outside\n");
  assert.equal(fixture.host.started.length, 0, "rejection is before tool.started");
});

test("a hard-linked target is rejected where nlink is available", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  const outsideFile = join(workspace.outsideRoot, "shared.txt");
  await writeFile(outsideFile, "outside original\n");
  try {
    await link(outsideFile, join(workspace.projectRoot, "innocent.txt"));
  } catch (error) {
    if ((error as { code?: string }).code === "EPERM") {
      t.skip("filesystem forbids hard links");
      return;
    }
    throw error;
  }

  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "read",
    args: { path: "innocent.txt" },
  });
  const outcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-hardlink" },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: approvalFor(proposal, "policy"),
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "PATH_HARD_LINK");
});

test("a stale base is rejected before tool.started and never mutates", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "stale.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "stale.txt", content: "replacement\n", baseContentHash: baseHash },
  });
  await writeProjectFile(workspace, "stale.txt", "changed externally\n");

  const outcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-stale" },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: approvalFor(proposal, "user"),
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "STALE_BASE");
  assert.equal(outcome.stage, "preflight");
  assert.equal(fixture.host.started.length, 0);
  assert.equal(await readProjectFile(workspace, "stale.txt"), "changed externally\n");
});

test("a link swapped outside during execution is caught by pre-rename revalidation", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await mkdir(join(workspace.projectRoot, "sub"), { recursive: true });
  await writeProjectFile(workspace, "sub/file.txt", "inside\n");
  await writeFile(join(workspace.outsideRoot, "file.txt"), "outside\n");
  const linkPath = join(workspace.projectRoot, "link");
  await symlink(
    join(workspace.projectRoot, "sub"),
    linkPath,
    process.platform === "win32" ? "junction" : "dir",
  );
  const baseHash = sha256Hex(Buffer.from("inside\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: boundaryAction("before_revalidate", async () => {
      await rm(linkPath, { recursive: true, force: true });
      await symlink(
        workspace.outsideRoot,
        linkPath,
        process.platform === "win32" ? "junction" : "dir",
      );
    }),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "link/file.txt", content: "raced\n", baseContentHash: baseHash },
  });
  const outcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-link-race" },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: approvalFor(proposal, "user"),
  });
  assert.equal(outcome.status, "failed");
  assert.ok(
    outcome.error?.code === "PATH_ESCAPE" || outcome.error?.code === "PATH_CHANGED",
    `expected a confinement rejection, got ${outcome.error?.code}`,
  );
  assert.equal(outcome.sideEffectPossible, false);
  assert.equal(await readProjectFile(workspace, "link/file.txt"), "outside\n");
  assert.equal(await readProjectFile(workspace, "sub/file.txt"), "inside\n");
});

test("swapping a link after final revalidation does not redirect the rename", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await mkdir(join(workspace.projectRoot, "sub"), { recursive: true });
  await writeProjectFile(workspace, "sub/file.txt", "inside\n");
  await writeFile(join(workspace.outsideRoot, "file.txt"), "outside\n");
  const linkPath = join(workspace.projectRoot, "link");
  await symlink(
    join(workspace.projectRoot, "sub"),
    linkPath,
    process.platform === "win32" ? "junction" : "dir",
  );
  const baseHash = sha256Hex(Buffer.from("inside\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: boundaryAction("before_rename", async () => {
      await rm(linkPath, { recursive: true, force: true });
      await symlink(
        workspace.outsideRoot,
        linkPath,
        process.platform === "win32" ? "junction" : "dir",
      );
    }),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "link/file.txt", content: "post-revalidation\n", baseContentHash: baseHash },
  });
  const outcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-link-post" },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: approvalFor(proposal, "user"),
  });

  // The rename targets the canonical real path captured before the swap, so
  // the outside directory is never written. This does not eliminate TOCTOU for
  // a replaced directory; it documents that a link swap cannot redirect it.
  assert.equal(outcome.status, "succeeded");
  assert.equal(await readProjectFile(workspace, "sub/file.txt"), "post-revalidation\n");
  assert.equal(await readProjectFile(workspace, "link/file.txt"), "outside\n");
});

test("an internal file symlink is followed for write and the link is preserved", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "real.txt", "base\n");
  try {
    await symlink(
      join(workspace.projectRoot, "real.txt"),
      join(workspace.projectRoot, "alias.txt"),
      "file",
    );
  } catch (error) {
    if ((error as { code?: string }).code === "EPERM") {
      t.skip("filesystem forbids file symlinks");
      return;
    }
    throw error;
  }
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "alias.txt", content: "via alias\n", baseContentHash: baseHash },
  });
  const outcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-file-link" },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: approvalFor(proposal, "user"),
  });
  assert.equal(outcome.status, "succeeded");
  assert.equal(await readProjectFile(workspace, "real.txt"), "via alias\n");
  assert.equal((await lstat(join(workspace.projectRoot, "alias.txt"))).isSymbolicLink(), true);
});

test("an external file symlink is rejected for write", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeFile(join(workspace.outsideRoot, "secret.txt"), "outside\n");
  try {
    await symlink(
      join(workspace.outsideRoot, "secret.txt"),
      join(workspace.projectRoot, "external.txt"),
      "file",
    );
  } catch (error) {
    if ((error as { code?: string }).code === "EPERM") {
      t.skip("filesystem forbids file symlinks");
      return;
    }
    throw error;
  }
  const baseHash = sha256Hex(Buffer.from("outside\n", "utf8"));

  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "external.txt", content: "hacked\n", baseContentHash: baseHash },
  });
  const outcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-external-file-link" },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: approvalFor(proposal, "user"),
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "PATH_ESCAPE");
  assert.equal(
    (await readFile(join(workspace.outsideRoot, "secret.txt"), "utf8")),
    "outside\n",
  );
});

test("evidence can hash a hard-linked target that the tool policy rejects", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  const outsideFile = join(workspace.outsideRoot, "shared.txt");
  const outsideContent = Buffer.from("outside evidence\n", "utf8");
  await writeFile(outsideFile, outsideContent);
  try {
    await link(outsideFile, join(workspace.projectRoot, "innocent.txt"));
  } catch (error) {
    if ((error as { code?: string }).code === "EPERM") {
      t.skip("filesystem forbids hard links");
      return;
    }
    throw error;
  }
  const fixture = await createFixture({ workspace });
  const hash = await fixture.gateway.mutator.hashExisting("innocent.txt");
  assert.equal(hash, sha256Hex(outsideContent));
});

test("temp evidence and cleanup find a temp written through an internal file symlink", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await mkdir(join(workspace.projectRoot, "sub"), { recursive: true });
  await writeProjectFile(workspace, "sub/real.txt", "base\n");
  const linkPath = join(workspace.projectRoot, "alias.txt");
  try {
    await symlink(join(workspace.projectRoot, "sub", "real.txt"), linkPath, "file");
  } catch (error) {
    if ((error as { code?: string }).code === "EPERM") {
      t.skip("filesystem forbids file symlinks");
      return;
    }
    throw error;
  }
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({
    workspace,
    hooks: crashAt("after_temp_fsynced"),
  });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "alias.txt", content: "next\n", baseContentHash: baseHash },
  });
  await assert.rejects(
    fixture.gateway.execute({
      scope: { ...fixture.scope, commandId: "cmd-symlink-temp" },
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      proposal,
      approval: approvalFor(proposal, "user"),
    }),
    SimulatedCrash,
  );

  assert.equal(await readProjectFile(workspace, "sub/real.txt"), "base\n");
  assert.equal(
    await fixture.gateway.mutator.tempPresent("alias.txt", proposal.toolCallId),
    true,
  );
  await fixture.gateway.mutator.cleanupTemp("alias.txt", proposal.toolCallId);
  assert.equal(
    await fixture.gateway.mutator.tempPresent("alias.txt", proposal.toolCallId),
    false,
  );
});

test("a directory target and a missing parent are rejected", async (t) => {  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await mkdir(join(workspace.projectRoot, "dir"), { recursive: true });

  const fixture = await createFixture({ workspace });
  const dirProposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "dir", content: "x", baseContentHash: EMPTY_CONTENT_HASH },
  });
  const dirOutcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-dir" },
    toolCallId: dirProposal.toolCallId,
    proposalHash: dirProposal.proposalHash,
    proposal: dirProposal,
    approval: approvalFor(dirProposal, "user"),
  });
  assert.equal(dirOutcome.status, "failed");
  assert.equal(dirOutcome.error?.code, "TARGET_NOT_FILE");

  const missingParent = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "absent/file.txt", content: "x", baseContentHash: EMPTY_CONTENT_HASH },
  });
  const missingOutcome = await fixture.gateway.execute({
    scope: { ...fixture.scope, commandId: "cmd-missing-parent" },
    toolCallId: missingParent.toolCallId,
    proposalHash: missingParent.proposalHash,
    proposal: missingParent,
    approval: approvalFor(missingParent, "user"),
  });
  assert.equal(missingOutcome.status, "failed");
  assert.equal(missingOutcome.error?.code, "TARGET_NOT_FILE");
});
