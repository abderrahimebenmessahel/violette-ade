import assert from "node:assert/strict";
import test from "node:test";
import { referenceTarget } from "@violette/conformance";
import {
  createReferenceComposition,
  discoverWorkspaces,
  findWorkspaceRoot,
} from "@violette/verification";

test("the workspace root is discovered from a nested directory", () => {
  const root = findWorkspaceRoot(process.cwd());
  assert.equal(root, process.cwd());
  assert.equal(findWorkspaceRoot(`${process.cwd()}/packages/verification`), process.cwd());
});

test("workspace discovery finds the frozen pack and A6 packages without hard-coded paths", () => {
  const workspaces = discoverWorkspaces(process.cwd());
  const names = workspaces.map((workspace) => workspace.name);
  assert.ok(names.includes("@violette/contracts"));
  assert.ok(names.includes("@violette/conformance"));
  assert.ok(names.includes("@violette/verification"));
  assert.ok(names.includes("@violette/verification-tests"));
  for (const workspace of workspaces) {
    assert.ok(workspace.version.length > 0);
    assert.ok(workspace.relativeDir.length > 0);
  }
});

test("the reference composition satisfies the composition contract and refuses real mode", async () => {
  const composition = createReferenceComposition(process.cwd());
  assert.equal(composition.kind, "reference");
  assert.equal(composition.createSidecar !== undefined, true);
  const target = await composition.createTarget({ workspaceRoot: process.cwd() });
  assert.equal(target, referenceTarget);
  assert.equal(target.capabilities.crashInjection, true);
});
